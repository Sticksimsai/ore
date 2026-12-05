// Launch ORE on Pump.fun, paired with Paxos's PAXG (a Pump.fun "custom pair"), from the treasury wallet.
// The treasury is the coin's creator, so every trade's creator fee lands in its Pump.fun creator
// vault in PAXG. The keeper collects it each cycle and pays holders. Pump.fun graduates the coin
// to PumpSwap by itself; creator fees keep accruing there and are collected the same way.
const { Keypair, PublicKey, LAMPORTS_PER_SOL, Transaction, ComputeBudgetProgram, sendAndConfirmTransaction } = require('@solana/web3.js');
const { TOKEN_2022_PROGRAM_ID } = require('@solana/spl-token');
const BN = require('bn.js');
const config = require('./config');

const MIN_SOL_TO_LAUNCH = 0.05;
const pump = () => require('@pump-fun/pump-sdk');

// The fee we ask for and the fee Pump.fun will actually store for this quote.
async function feePlan(online, resolved) {
  const want = config.launchDefaults.creatorFeeBps;
  const global = await online.fetchGlobal();
  const max = Number(global.maxConfigurableCreatorFeeBps?.toString?.() ?? 0);
  const configurable = !!global.creatorFeeConfigurable;
  const viaQuoteControl = resolved && String(resolved.source).toLowerCase().includes('quote');
  if (configurable && viaQuoteControl && max > 0) {
    const bps = Math.min(want, max);
    return { bps, configurable, max, viaQuoteControl, note: bps < want ? `Pump.fun caps custom creator fees at ${max / 100}%` : null };
  }
  return { bps: 0, configurable, max, viaQuoteControl, note: 'Custom creator fee not available for this pair right now; Pump.fun\'s standard creator rate applies' };
}

async function preflight() {
  const chain = require('./chain');
  const out = { ready: false, problems: [], checks: {} };
  const problem = (m) => out.problems.push(m);
  let conn;
  try { conn = chain.conn(); out.checks.rpc = { ok: true, slot: await conn.getSlot() }; }
  catch (e) { out.checks.rpc = { ok: false, error: e.message }; problem('RPC unreachable'); return out; }

  try {
    await conn.getProgramAccounts(TOKEN_2022_PROGRAM_ID, { filters: [{ dataSize: 1 }], dataSlice: { offset: 0, length: 0 } });
    out.checks.rpc.holderScans = true;
  } catch {
    out.checks.rpc.holderScans = false;
    problem('RPC_URL does not allow holder scans (getProgramAccounts). Use a Helius mainnet URL.');
  }

  const { OnlinePumpSdk } = pump();
  const online = new OnlinePumpSdk(conn);
  let resolved = null;
  try {
    resolved = await online.resolveQuoteMint(new PublicKey(config.paxgMint));
    out.checks.pair = { mint: config.paxgMint, official: config.paxgMint === config.OFFICIAL_PAXG_MINT, supported: true,
      source: String(resolved.source), decimals: resolved.decimals,
      program: resolved.quoteTokenProgram?.equals?.(TOKEN_2022_PROGRAM_ID) ? 'Token-2022' : 'SPL' };
  } catch (e) {
    out.checks.pair = { mint: config.paxgMint, supported: false, error: e.message };
    problem('Pump.fun does not currently accept PAXG as a pair');
  }

  try { out.checks.fee = await feePlan(online, resolved); }
  catch (e) { out.checks.fee = { error: e.message }; }

  try {
    const kp = chain.treasury();
    const sol = (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
    out.checks.treasury = { address: kp.publicKey.toBase58(), sol };
    if (sol < MIN_SOL_TO_LAUNCH) problem(`Treasury needs at least ${MIN_SOL_TO_LAUNCH} SOL (has ${sol.toFixed(4)})`);
  } catch (e) { out.checks.treasury = { error: e.message }; problem(e.message); }

  if (config.tokenMint) problem('Already launched: ' + config.tokenMint);
  out.ready = out.problems.length === 0;
  return out;
}

async function launch({ uri, name = config.brand.name, symbol = config.brand.ticker }) {
  const chain = require('./chain');
  const runtime = require('./runtime');
  if (config.tokenMint) throw new Error('Already launched: ' + config.tokenMint);
  const conn = chain.conn();
  const treasury = chain.treasury();
  const { OnlinePumpSdk, PUMP_SDK, bondingCurvePda } = pump();
  const online = new OnlinePumpSdk(conn);
  const quoteMint = new PublicKey(config.paxgMint);
  const resolved = await online.resolveQuoteMint(quoteMint);
  const fee = await feePlan(online, resolved);
  const mint = Keypair.generate();
  const ix = await PUMP_SDK.createV2Instruction({
    mint: mint.publicKey, name, symbol, uri, creator: treasury.publicKey, user: treasury.publicKey,
    mayhemMode: false, quoteMint, quoteTokenProgram: resolved.quoteTokenProgram,
    creatorFeeBps: new BN(fee.bps), holderReward: false,
  });
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: Number(process.env.PRIORITY_MICROLAMPORTS || 50000) }),
    ix,
  );
  const sig = await sendAndConfirmTransaction(conn, tx, [treasury, mint], { commitment: 'confirmed' });
  const bc = await online.fetchBondingCurve(mint.publicKey).catch(() => null);
  const result = {
    venue: 'pumpfun', sig, tokenMint: mint.publicKey.toBase58(), bondingCurve: bondingCurvePda(mint.publicKey).toBase58(),
    creatorFeeBps: bc ? Number(bc.creatorFeeBps.toString()) : fee.bps, uri, launchedAt: Date.now(),
  };
  await runtime.saveLaunch(result);
  return result;
}

module.exports = { preflight, launch, feePlan };
