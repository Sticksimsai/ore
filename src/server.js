const express = require('express');
const path = require('path');
const nacl = require('tweetnacl');
const bs58 = require('bs58').default || require('bs58');
const config = require('./config');
const store = require('./store');
const keeper = require('./keeper');
const D = require('./distribution');

const app = express();
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

const B = (v) => BigInt(v || 0);
const toUi = (raw, dec) => Number(B(raw)) / 10 ** dec;
const nextAt = () => (Math.floor(Date.now() / config.cycleMs) + 1) * config.cycleMs;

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

// ---------- preview data (before TOKEN_MINT is set) ----------
function mockCycles(n = 60) {
  const now = Math.floor(Date.now() / config.cycleMs);
  const out = [];
  for (let i = 1; i <= n; i++) {
    const slot = now - i + 1;
    const wobble = Math.sin(slot * 0.23) * 0.45 + Math.cos(slot * 0.071) * 0.3 + Math.sin(slot * 1.3) * 0.08;
    const funded = Math.max(0.0021, 0.0094 + wobble * 0.006);
    out.push({
      id: 9000 + slot % 1000, at: slot * config.cycleMs, funded, toHolders: funded * 0.92, toReserve: funded * 0.08,
      distributed: funded * 0.9, eligibleCount: 1840 + Math.round(wobble * 60), payoutCount: 1310 + Math.round(wobble * 80),
      status: 'done', txs: [], preview: true,
    });
  }
  return out;
}

const publicCycle = (c, dec) => ({
  id: c.id, at: c.at, status: c.status, eligibleCount: c.eligibleCount, holderCount: c.holderCount, payoutCount: c.payoutCount,
  funded: toUi(c.funded, dec), toHolders: toUi(c.toHolders, dec), toReserve: toUi(c.toReserve, dec),
  distributed: toUi(c.distributed, dec), failed: toUi(c.failed, dec), txs: c.txs, feeClaim: c.feeClaim || null,
});

// ---------- API ----------
app.get('/api/config', (req, res) => {
  res.json({
    brand: config.brand, mockMode: config.mockMode, tokenMint: config.tokenMint, paxgMint: config.paxgMint,
    officialPaxg: config.paxgMint === config.OFFICIAL_PAXG_MINT, dbcPool: config.dbcPool, dammPool: config.dammPool,
    treasury: treasuryAddress(), cycleMinutes: config.cycleMinutes, cyclesPerDay: config.cyclesPerDay,
    holdBonusStep: config.holdBonusStep, holdBonusCap: config.holdBonusCap, maxBonusCycles: config.maxBonusCycles,
    bonusReserveBps: config.bonusReserveBps, minHolding: config.minHolding, minPayoutPaxg: config.minPayoutPaxg, minPayoutNewAtaPaxg: config.minPayoutNewAtaPaxg,
  });
});

app.get('/api/stats', async (req, res) => {
  const price = await paxgUsd();
  if (config.mockMode) {
    const cycles = mockCycles(96);
    const day = cycles.reduce((s, c) => s + c.distributed, 0);
    return res.json({ preview: true, distributed: 156.4873 + (Date.now() % 1e7) / 1e9, last24h: day, cycles: 18422, holders: cycles[0].eligibleCount,
      nextAt: nextAt(), treasuryPaxg: 0.8124, bonusReserve: 0.0931, lastCycle: cycles[0], paxgUsd: price ?? 4200, eligibleSupply: 8.12e8 });
  }
  const s = await store.read();
  const dec = s.paxgDecimals ?? 8;
  const since = Date.now() - 864e5;
  const last24h = s.cycles.filter((c) => c.at >= since).reduce((x, c) => x + toUi(c.distributed, dec), 0);
  const treasuryPaxg = await cached('tre', 30000, async () => {
    const chain = require('./chain');
    return toUi(await chain.paxgBalance(chain.treasury().publicKey), dec);
  });
  res.json({
    preview: false, distributed: toUi(s.totals.distributed, dec), last24h, cycles: s.totals.cycles,
    holders: s.cycles[0]?.eligibleCount ?? 0, nextAt: nextAt(), treasuryPaxg, bonusReserve: toUi(s.bonusReserve, dec),
    lastCycle: s.cycles[0] ? publicCycle(s.cycles[0], dec) : null, paxgUsd: price,
    eligibleSupply: s.cycles[0] ? toUi(s.cycles[0].eligibleSupply, s.coinDecimals ?? 6) : null,
  });
});

app.get('/api/cycles', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 500);
  if (config.mockMode) return res.json({ preview: true, cycles: mockCycles(limit) });
  const s = await store.read();
  const dec = s.paxgDecimals ?? 8;
  res.json({ preview: false, cycles: s.cycles.slice(0, limit).map((c) => publicCycle(c, dec)) });
});

app.get('/api/feed', async (req, res) => {
  if (config.mockMode) {
    const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    const slot = Math.floor(Date.now() / 60000);
    const items = Array.from({ length: 24 }, (_, i) => {
      let x = (slot * 7919 + i * 104729) >>> 0; let w = '';
      for (let k = 0; k < 44; k++) { x = (x * 1103515245 + 12345) >>> 0; w += A[x % 58]; }
      return { wallet: w, amount: 0.0000012 + ((x % 9000) / 9000) * 0.00004, at: Date.now() - i * 37000, sig: null };
    });
    return res.json({ preview: true, items });
  }
  const s = await store.read();
  const dec = s.paxgDecimals ?? 8;
  res.json({ preview: false, items: (s.feed || []).slice(0, 30).map((f) => ({ ...f, amount: toUi(f.amount, dec) })) });
});

app.get('/api/wallet/:addr', async (req, res) => {
  const wallet = req.params.addr;
  try { bs58.decode(wallet).length === 32 || (() => { throw 0; })(); } catch { return res.status(400).json({ error: 'Not a Solana address' }); }
  if (config.mockMode) {
    return res.json({ preview: true, balance: 500000, share: 0.0005, mode: 'auto', streak: 3, multiplier: 1.15,
      claimable: 0, owed: 0.0000031, paid: 0.0124, estPerCycle: 0.0000046, recent: [] });
  }
  const s = await store.read();
  const dec = s.paxgDecimals ?? 8;
  const coinDec = s.coinDecimals ?? 6;
  const balance = await cached('bal:' + wallet, 15000, async () => {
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
    preview: false, balance: toUi(balance || 0, coinDec), share, mode: a.mode, streak: a.streak || 0,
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
    if (config.mockMode) return res.json({ ok: true, preview: true, mode });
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

app.post('/api/admin/run', async (req, res) => {
  if (!config.adminKey || req.get('x-admin-key') !== config.adminKey) return res.status(401).json({ error: 'unauthorized' });
  try { res.json(await keeper.runCycle({ force: true })); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/healthz', (req, res) => res.send('ok'));

const port = process.env.PORT || 3000;
store.init().then(() => {
  app.listen(port, () => console.log(`${config.brand.name} on :${port}${config.mockMode ? ' (preview mode)' : ''}`));
  keeper.startScheduler();
});
