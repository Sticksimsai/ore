const express = require('express');
const path = require('path');
const crypto = require('crypto');
const nacl = require('tweetnacl');
const bs58 = require('bs58').default || require('bs58');
const config = require('./config');
const store = require('./store');
const runtime = require('./runtime');
const keeper = require('./keeper');
const D = require('./distribution');

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'], maxAge: '5m' }));

const B = (v) => BigInt(v || 0);
const toUi = (raw, dec) => Number(B(raw)) / 10 ** dec;
const nextAt = () => (Math.floor(Date.now() / config.cycleMs) + 1) * config.cycleMs;
const origin = (req) => (config.brand.siteUrl || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

let savedFeeBps = null;
const launchFeeBps = () => savedFeeBps ?? config.launchDefaults.feeBps;
const tradeUrl = () => (config.tokenMint ? `https://raydium.io/launchpad/token/?mint=${config.tokenMint}` : null);

function treasuryAddress() {
  if (process.env.TREASURY_ADDRESS) return process.env.TREASURY_ADDRESS;
  try { return config.treasurySecret ? require('./chain').treasury().publicKey.toBase58() : ''; } catch { return ''; }
}

// Small TTL cache for anything that hits RPC or a price API.
const cache = new Map();
async function cached(key, ms, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ms) return hit.v;
  const v = await fn().catch(() => (hit ? hit.v : null));
  cache.set(key, { t: Date.now(), v });
  return v;
}

const paxgUsd = () => cached('px', 60000, async () => {
  const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${config.paxgMint}`);
  const j = await r.json();
  return j[config.paxgMint]?.usdPrice ?? null;
});

const publicCycle = (c, dec) => ({
  id: c.id, at: c.at, status: c.status, eligibleCount: c.eligibleCount, holderCount: c.holderCount, payoutCount: c.payoutCount,
  funded: toUi(c.funded, dec), toHolders: toUi(c.toHolders, dec), toReserve: toUi(c.toReserve, dec),
  distributed: toUi(c.distributed, dec), failed: toUi(c.failed, dec), txs: c.txs, feeClaim: c.feeClaim || null,
});

// ---------- token metadata (used as the coin's URI at launch) ----------
app.get('/token/metadata.json', (req, res) => {
  const o = origin(req);
  res.json({
    name: config.brand.name, symbol: config.brand.ticker, description: config.launchDefaults.description,
    image: `${o}/img/ore-token.png`, external_url: o,
    ...(config.brand.xUrl ? { twitter: config.brand.xUrl } : {}), website: o,
    properties: { files: [{ uri: `${o}/img/ore-token.png`, type: 'image/png' }], category: 'image' },
  });
});

// ---------- public API ----------
app.get('/api/config', (req, res) => {
  res.json({
    brand: config.brand, prelaunch: config.mockMode, tokenMint: config.tokenMint, paxgMint: config.paxgMint,
    officialPaxg: config.paxgMint === config.OFFICIAL_PAXG_MINT, poolId: config.poolId, platformId: config.platformId, quote: 'SOL',
    treasury: treasuryAddress(), cycleMinutes: config.cycleMinutes, cyclesPerDay: config.cyclesPerDay,
    holdBonusStep: config.holdBonusStep, holdBonusCap: config.holdBonusCap, maxBonusCycles: config.maxBonusCycles,
    bonusReserveBps: config.bonusReserveBps, minHolding: config.minHolding, minPayoutPaxg: config.minPayoutPaxg,
    minPayoutNewAtaPaxg: config.minPayoutNewAtaPaxg, feeBps: launchFeeBps(), supply: config.launchDefaults.supply, venue: 'launchlab',
    migratedFeeBps: config.launchDefaults.migratedFeeBps, tradeUrl: tradeUrl(),
  });
});

app.get('/api/stats', async (req, res) => {
  const s = await store.read();
  const dec = s.paxgDecimals ?? 8;
  const since = Date.now() - 864e5;
  const last24h = s.cycles.filter((c) => c.at >= since).reduce((x, c) => x + toUi(c.distributed, dec), 0);
  const treasuryPaxg = config.mockMode || !config.treasurySecret ? 0 : await cached('tre', 30000, async () => {
    const chain = require('./chain');
    return toUi(await chain.paxgBalance(chain.treasury().publicKey), dec);
  });
  res.json({
    prelaunch: config.mockMode, distributed: toUi(s.totals.distributed, dec), last24h, cycles: s.totals.cycles,
    holders: s.cycles[0]?.eligibleCount ?? 0, nextAt: nextAt(), treasuryPaxg: treasuryPaxg || 0, bonusReserve: toUi(s.bonusReserve, dec),
    lastCycle: s.cycles[0] ? publicCycle(s.cycles[0], dec) : null, paxgUsd: await paxgUsd(),
    eligibleSupply: s.cycles[0] ? toUi(s.cycles[0].eligibleSupply, s.coinDecimals ?? 6) : null,
  });
});

app.get('/api/cycles', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 500);
  const s = await store.read();
  const dec = s.paxgDecimals ?? 8;
  res.json({ prelaunch: config.mockMode, cycles: s.cycles.slice(0, limit).map((c) => publicCycle(c, dec)) });
});

app.get('/api/feed', async (req, res) => {
  const s = await store.read();
  const dec = s.paxgDecimals ?? 8;
  res.json({ prelaunch: config.mockMode, items: (s.feed || []).slice(0, 30).map((f) => ({ ...f, amount: toUi(f.amount, dec) })) });
});

app.get('/api/wallet/:addr', async (req, res) => {
  const wallet = req.params.addr;
  try { if (bs58.decode(wallet).length !== 32) throw 0; } catch { return res.status(400).json({ error: 'Not a Solana address' }); }
  const s = await store.read();
  const dec = s.paxgDecimals ?? 8;
  const coinDec = s.coinDecimals ?? 6;
  const balance = config.mockMode ? '0' : await cached('bal:' + wallet, 15000, async () => {
    const chain = require('./chain');
    const { PublicKey } = require('@solana/web3.js');
    const info = await chain.mintInfo(config.tokenMint);
    const r = await chain.conn().getTokenAccountsByOwner(new PublicKey(wallet), { mint: info.mint });
    return r.value.reduce((x, a) => x + a.account.data.readBigUInt64LE(64), 0n).toString();
  });
  const a = s.accounts[wallet] || { mode: 'auto', owed: '0', accrued: '0', streak: 0, paid: '0', recent: [] };
  const p = keeper.params(coinDec, dec);
  const q = D.claimQuote(s, wallet, p);
  const last = s.cycles[0];
  const share = last && B(last.eligibleSupply) > 0n ? Number(B(balance || 0)) / Number(B(last.eligibleSupply)) : 0;
  res.json({
    prelaunch: config.mockMode, balance: toUi(balance || 0, coinDec), share, mode: a.mode, streak: a.streak || 0,
    multiplier: D.multiplier(a.streak || 0, p), accrued: toUi(a.accrued, dec), owed: toUi(a.owed, dec),
    claimable: toUi(q.total, dec), bonus: toUi(q.bonus, dec), paid: toUi(a.paid, dec),
    estPerCycle: last ? toUi(last.toHolders, dec) * share : 0,
    recent: (a.recent || []).map((r) => ({ ...r, amount: toUi(r.amount, dec) })),
  });
});

// Wallet owners prove control by signing a short, time-limited message.
function verify({ wallet, action, ts, signature }) {
  if (!wallet || !ts || !signature) throw new Error('Missing fields');
  if (Math.abs(Date.now() - Number(ts)) > 5 * 60 * 1000) throw new Error('Signature expired, try again');
  const msg = new TextEncoder().encode(`${config.brand.name} | ${action} | ${wallet} | ${ts}`);
  if (!nacl.sign.detached.verify(msg, bs58.decode(signature), bs58.decode(wallet))) throw new Error('Bad signature');
}

app.post('/api/mode', async (req, res) => {
  try {
    const { wallet, mode } = req.body;
    if (!['auto', 'hold'].includes(mode)) throw new Error('Mode must be auto or hold');
    verify({ ...req.body, action: `mode:${mode}` });
    await store.update((s) => {
      const a = D.account(s, wallet);
      if (mode === 'auto' && a.mode === 'hold') { // accrued gold rejoins auto payouts; unclaimed bonus is forfeited
        a.owed = (B(a.owed) + B(a.accrued)).toString();
        a.accrued = '0';
        a.streak = 0;
      }
      a.mode = mode;
    });
    res.json({ ok: true, mode });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/claim', async (req, res) => {
  try {
    verify({ ...req.body, action: 'claim' });
    const r = await keeper.claim(req.body.wallet);
    const dec = (await store.read()).paxgDecimals ?? 8;
    res.json({ ...r, amount: toUi(r.amount, dec), bonus: toUi(r.bonus, dec) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- admin (header x-admin-key = ADMIN_KEY) ----------
const tries = new Map();
function admin(req, res, next) {
  if (!config.adminKey) return res.status(503).json({ error: 'ADMIN_KEY is not set on the server' });
  const ip = req.ip, t = tries.get(ip) || { n: 0, at: 0 };
  if (t.n >= 8 && Date.now() - t.at < 10 * 60 * 1000) return res.status(429).json({ error: 'Too many attempts, wait 10 minutes' });
  const given = Buffer.from(String(req.get('x-admin-key') || ''));
  const want = Buffer.from(config.adminKey);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    tries.set(ip, { n: t.n + 1, at: Date.now() });
    return res.status(401).json({ error: 'Wrong admin key' });
  }
  tries.delete(ip);
  next();
}

app.get('/api/admin/status', admin, async (req, res) => {
  const s = await store.read();
  const launcher = require('./launcher');
  const pre = await launcher.preflight().catch((e) => ({ ready: false, problems: [e.message], checks: {} }));
  if (!config.databaseUrl) pre.problems.unshift('DATABASE_URL is not set: payouts state would be lost on redeploy');
  res.json({
    launched: !config.mockMode, launch: s.launch || null, tokenMint: config.tokenMint, poolId: config.poolId, platformId: config.platformId, tradeUrl: tradeUrl(),
    database: !!config.databaseUrl, treasurySource: runtime.status.treasurySource, treasuryError: runtime.status.treasuryError,
    rpcHost: (() => { try { return new URL(config.rpcUrl).host; } catch { return ''; } })(),
    metadataUri: `${origin(req)}/token/metadata.json`, keeper: s.keeper || null, cycles: s.totals.cycles,
    pending: (s.pending || []).length, preflight: { ...pre, ready: pre.ready && !!config.databaseUrl },
  });
});

app.post('/api/admin/launch', admin, async (req, res) => {
  try {
    if (req.body?.confirm !== `LAUNCH ${config.brand.ticker}`) throw new Error(`Type LAUNCH ${config.brand.ticker} to confirm`);
    if (!config.databaseUrl) throw new Error('Connect Postgres (DATABASE_URL) first');
    const launcher = require('./launcher');
    const pre = await launcher.preflight();
    if (!pre.ready) throw new Error('Not ready: ' + pre.problems.join('; '));
    const uri = req.body.uri || `${origin(req)}/token/metadata.json`;
    const r = await launcher.launch({ uri, origin: origin(req) });
    if (r.feeBps) savedFeeBps = r.feeBps;
    res.json({ ok: true, ...r });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ORE launched outside this site (e.g. on Proxima): register the mint so the site and keeper go live.
app.post('/api/admin/register', admin, async (req, res) => {
  try {
    if (req.body?.confirm !== 'REGISTER') throw new Error('Type REGISTER to confirm');
    if (config.tokenMint) throw new Error('Already live with ' + config.tokenMint);
    if (!config.databaseUrl) throw new Error('Connect Postgres (DATABASE_URL) first');
    const { PublicKey } = require('@solana/web3.js');
    let mint;
    try { mint = new PublicKey(String(req.body.mint || '').trim()); } catch { throw new Error('That is not a valid mint address'); }
    const chain = require('./chain');
    const conn = chain.conn();
    const acc = await conn.getAccountInfo(mint);
    if (!acc) throw new Error('No token found at that address on mainnet');
    const ray = require('./raydium');
    const pool = ray.poolFor(mint);
    const poolLive = !!(await conn.getAccountInfo(pool));
    const feeBps = Math.round(Number(req.body.feePct) * 100);
    if (!(feeBps > 0 && feeBps <= 1000)) throw new Error('Enter the fee % that goes to the treasury (e.g. 1)');
    const launch = {
      venue: 'launchlab', source: 'proxima', external: true, quote: 'SOL', tokenMint: mint.toBase58(),
      poolId: poolLive ? pool.toBase58() : '', feeBps, launchedAt: Date.now(),
    };
    await runtime.saveLaunch(launch);
    savedFeeBps = feeBps;
    res.json({ ok: true, ...launch, poolFound: poolLive });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/admin/run', admin, async (req, res) => {
  try { res.json(await keeper.runCycle({ force: true })); } catch (e) { res.status(500).json({ error: e.message }); }
});

// Back up the server-generated treasury key. Shown once per request, never logged.
app.post('/api/admin/export-key', admin, (req, res) => {
  if (req.body?.confirm !== 'EXPORT') return res.status(400).json({ error: 'Type EXPORT to confirm' });
  if (!config.treasurySecret) return res.status(404).json({ error: 'No treasury key yet' });
  res.set('Cache-Control', 'no-store').json({ address: treasuryAddress(), secretKey: config.treasurySecret });
});

app.get('/healthz', (req, res) => res.send('ok'));

const port = process.env.PORT || 3000;
store.init().then(() => runtime.init()).then(async () => {
  const s0 = await store.read();
  if (s0.launch?.venue === 'launchlab' && s0.launch.feeBps) savedFeeBps = s0.launch.feeBps;
  app.listen(port, () => console.log(`${config.brand.name} on :${port}${config.mockMode ? ' (waiting for launch)' : ' (live: ' + config.tokenMint + ')'}`));
  keeper.startScheduler();
}).catch((e) => { console.error('startup failed', e); process.exit(1); });
