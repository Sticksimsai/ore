// Launch ORE on Raydium LaunchLab, paired with SOL, from the treasury wallet.
//
// Two steps, both signed by the treasury:
//   1. ORE's own LaunchLab platform config (once). The treasury is its admin and fee wallet, so the
//      platform fee on every trade goes to the treasury; the creator fee does too, because the
//      treasury is also the coin's creator. At graduation the LP is locked into the treasury's Fee Key.
//   2. The coin and its bonding curve, on that platform.
// The keeper then sweeps those SOL fees every 15 minutes, swaps them to PAXG and pays holders.
const { Keypair, PublicKey, LAMPORTS_PER_SOL } = require('@solana/web3.js');
const { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } = require('@solana/spl-token');
const config = require('./config');

const MIN_SOL_TO_LAUNCH = 0.05;
const CAPS = { platformFeeBps: 500, creatorFeeBps: 50 }; // LaunchLab limits (creator cap rises to 100 on 7 Dec 2026)

// A mint address that sorts before wSOL, so the post-graduation creator fee is taken in SOL.
function grindMint() {
  const ray = require('./raydium');
  for (let i = 0; i < 20000; i++) {
    const kp = Keypair.generate();
    if (ray.sortsBeforeSol(kp.publicKey)) return kp;
  }
  throw new Error('could not generate a suitable mint address');
}

function feePlan() {
  const d = config.launchDefaults;
  const platform = Math.min(d.platformFeeBps, CAPS.platformFeeBps);
  const creator = d.creatorFeeBps; // checked on-chain; above the cap the platform step fails before anything launches
  return {
    platformBps: platform, creatorBps: creator, bps: platform + creator, migratedBps: d.migratedFeeBps,
    note: `${(platform + creator) / 100}% of every curve trade to the treasury (${platform / 100}% platform + ${creator / 100}% creator), ` +
      `then about ${d.migratedFeeBps / 100}% after graduation to Raydium. Raydium's own 0.25% is separate.`,
  };
}

async function preflight() {
  const chain = require('./chain');
  const ray = require('./raydium');
  const out = { ready: false, problems: [], checks: {} };
  const problem = (m) => out.problems.push(m);
  let conn;
  try { conn = chain.conn(); out.checks.rpc = { ok: true, slot: await conn.getSlot() }; }
  catch (e) { out.checks.rpc = { ok: false, error: e.message }; problem('RPC unreachable'); return out; }

  try {
    await conn.getProgramAccounts(TOKEN_PROGRAM_ID, { filters: [{ dataSize: 1 }], dataSlice: { offset: 0, length: 0 } });
    out.checks.rpc.holderScans = true;
  } catch {
    out.checks.rpc.holderScans = false;
    problem('RPC_URL does not allow holder scans (getProgramAccounts). Use a Helius mainnet URL.');
  }

  try {
    const { id, info } = await ray.globalConfig(conn);
    out.checks.venue = { ok: true, config: id.toBase58(), quote: 'SOL', tradeFeeBps: Number(info.tradeFeeRate.toString()) / 100 };
  } catch (e) { out.checks.venue = { ok: false, error: e.message }; problem('Raydium LaunchLab SOL config not found'); }

  out.checks.fee = feePlan();
  if (config.launchDefaults.platformFeeBps > CAPS.platformFeeBps) problem(`PLATFORM_FEE_BPS is above LaunchLab's ${CAPS.platformFeeBps / 100}% cap`);

  try {
    const paxg = await conn.getAccountInfo(new PublicKey(config.paxgMint));
    const q = await ray.quote(String(LAMPORTS_PER_SOL / 10));
    out.checks.swap = {
      ok: !!paxg && Number(q.outAmount) > 0, mint: config.paxgMint, official: config.paxgMint === config.OFFICIAL_PAXG_MINT,
      program: paxg?.owner.equals(TOKEN_2022_PROGRAM_ID) ? 'Token-2022' : 'SPL', perTenthSol: Number(q.outAmount) / 1e8,
      route: (q.routePlan || []).map((r) => r.swapInfo?.label).filter(Boolean).join(' → '), impactPct: Number(q.priceImpactPct || 0) * 100,
    };
    if (!out.checks.swap.ok) problem('No SOL → PAXG route on Jupiter right now');
  } catch (e) { out.checks.swap = { ok: false, error: e.message }; problem('Jupiter SOL → PAXG quote failed: ' + e.message); }

  try {
    const kp = chain.treasury();
    const sol = (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
    const platformId = config.platformId || ray.platformPda(kp.publicKey).toBase58();
    const exists = !!(await ray.platformInfo(conn, new PublicKey(platformId)));
    out.checks.treasury = { address: kp.publicKey.toBase58(), sol };
    out.checks.platform = { id: platformId, exists };
    if (sol < MIN_SOL_TO_LAUNCH) problem(`Treasury needs at least ${MIN_SOL_TO_LAUNCH} SOL (has ${sol.toFixed(4)})`);
  } catch (e) { out.checks.treasury = { error: e.message }; problem(e.message); }

  if (config.tokenMint) problem('Already launched: ' + config.tokenMint);
  out.ready = out.problems.length === 0;
  return out;
}

async function launch({ uri, origin, name = config.brand.name, symbol = config.brand.ticker }) {
  const chain = require('./chain');
  const ray = require('./raydium');
  const runtime = require('./runtime');
  if (config.tokenMint) throw new Error('Already launched: ' + config.tokenMint);
  const conn = chain.conn();
  const treasury = chain.treasury();
  const steps = [];

  let platformId = config.platformId || ray.platformPda(treasury.publicKey).toBase58();
  if (!(await ray.platformInfo(conn, new PublicKey(platformId)))) {
    const p = await ray.createPlatform({ web: origin || config.brand.siteUrl || '', img: `${origin || config.brand.siteUrl || ''}/img/ore-token.png` });
    platformId = p.platformId;
    steps.push({ step: 'platform', sig: p.sig });
  }
  config.platformId = platformId;
  await runtime.saveLaunch({ platformId }); // so a retry after a failed coin step reuses the platform

  const mint = grindMint();
  const l = await ray.createLaunch({ mint, name, symbol, uri, platformId: new PublicKey(platformId) });
  steps.push({ step: 'coin', sig: l.sig });
  const fee = feePlan();
  const result = {
    venue: 'launchlab', quote: 'SOL', sig: l.sig, steps, tokenMint: mint.publicKey.toBase58(), poolId: l.poolId, platformId,
    raiseSol: l.raiseSol, feeBps: fee.bps, platformFeeBps: fee.platformBps, creatorFeeBps: fee.creatorBps, migratedFeeBps: fee.migratedBps,
    uri, launchedAt: Date.now(),
  };
  await runtime.saveLaunch(result);
  return result;
}

module.exports = { preflight, launch, feePlan, grindMint };
