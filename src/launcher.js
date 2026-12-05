// Launch the coin on a Meteora bonding curve quoted in PAXG, from the treasury wallet.
// All trading fees go to the treasury in PAXG. When the curve fills, liquidity migrates to
// Meteora DAMM v2 and the treasury's LP position is permanently locked but keeps earning fees.
const { Keypair, PublicKey, LAMPORTS_PER_SOL, sendAndConfirmTransaction } = require('@solana/web3.js');
const { TOKEN_2022_PROGRAM_ID } = require('@solana/spl-token');
const config = require('./config');

const DAMM_V2 = new PublicKey('cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG');
const MIN_SOL_TO_LAUNCH = 0.05;

function sdk() { return require('@meteora-ag/dynamic-bonding-curve-sdk'); }

function curve(quoteDecimals, p = config.launchDefaults) {
  const s = sdk();
  return s.buildCurveWithMarketCap({
    token: {
      tokenType: s.TokenType.SPLToken, tokenBaseDecimal: s.TokenDecimal.SIX, tokenQuoteDecimal: quoteDecimals,
      tokenAuthorityOption: s.TokenAuthorityOption.Immutable, totalTokenSupply: p.supply, leftover: 0,
    },
    fee: {
      baseFeeParams: { baseFeeMode: s.BaseFeeMode.FeeSchedulerLinear, feeSchedulerParam: { startingFeeBps: p.feeBps, endingFeeBps: p.feeBps, numberOfPeriod: 0, totalDuration: 0 } },
      dynamicFeeEnabled: false, collectFeeMode: s.CollectFeeMode.QuoteToken, creatorTradingFeePercentage: 0,
      poolCreationFee: 0, enableFirstSwapWithMinFee: false,
    },
    migration: {
      migrationOption: s.MigrationOption.MET_DAMM_V2, migrationFeeOption: s.MigrationFeeOption.Customizable,
      migrationFee: { feePercentage: 0, creatorFeePercentage: 0 },
      migratedPoolFee: { collectFeeMode: s.MigratedCollectFeeMode.QuoteToken, dynamicFee: s.DammV2DynamicFeeMode.Disabled, poolFeeBps: p.migratedFeeBps },
    },
    liquidityDistribution: {
      partnerPermanentLockedLiquidityPercentage: 100, partnerLiquidityPercentage: 0,
      creatorPermanentLockedLiquidityPercentage: 0, creatorLiquidityPercentage: 0,
    },
    lockedVesting: { totalLockedVestingAmount: 0, numberOfVestingPeriod: 0, cliffUnlockAmount: 0, totalVestingDuration: 0, cliffDurationFromMigrationTime: 0 },
    activationType: s.ActivationType.Timestamp,
    initialMarketCap: p.startMcapPaxg,
    migrationMarketCap: p.migrateMcapPaxg,
  });
}

// Everything the launch depends on, as one report. Never throws: failures become entries.
async function preflight() {
  const chain = require('./chain');
  const out = { ready: false, problems: [], checks: {} };
  const problem = (m) => out.problems.push(m);
  let conn;
  try { conn = chain.conn(); out.checks.rpc = { ok: true, slot: await conn.getSlot() }; }
  catch (e) { out.checks.rpc = { ok: false, error: e.message }; problem('RPC unreachable'); return out; }

  // The keeper snapshots holders with getProgramAccounts; the free public RPC refuses that.
  try {
    await conn.getProgramAccounts(TOKEN_2022_PROGRAM_ID, { filters: [{ dataSize: 1 }], dataSlice: { offset: 0, length: 0 } });
    out.checks.rpc.holderScans = true;
  } catch (e) {
    out.checks.rpc.holderScans = false;
    problem('RPC_URL does not allow holder scans (getProgramAccounts). Use a Helius mainnet URL.');
  }

  let paxg;
  try {
    paxg = await chain.mintInfo(config.paxgMint);
    out.checks.paxg = { mint: config.paxgMint, official: config.paxgMint === config.OFFICIAL_PAXG_MINT, decimals: paxg.decimals,
      program: paxg.programId.equals(TOKEN_2022_PROGRAM_ID) ? 'Token-2022' : 'SPL', extensions: paxg.extensions };
  } catch (e) { out.checks.paxg = { error: e.message }; problem('PAXG mint not readable'); }

  if (paxg) {
    const client = new (sdk().DynamicBondingCurveClient)(conn, 'confirmed');
    const dbc = await client.state.getTokenBadge(config.paxgMint).catch(() => null);
    const [dammPda] = PublicKey.findProgramAddressSync([Buffer.from('token_badge'), paxg.mint.toBuffer()], DAMM_V2);
    const damm = !!(await conn.getAccountInfo(dammPda).catch(() => null));
    const needs = paxg.extensions.some((e) => !['MetadataPointer', 'TokenMetadata', 'TransferFeeConfig'].includes(e));
    out.checks.badges = { needed: needs, dbc: !!dbc, damm };
    if (needs && !dbc) problem('Meteora has not issued the bonding-curve (DBC) token badge for PAXG yet');
    if (needs && !damm) problem('Meteora has not issued the DAMM v2 token badge for PAXG yet');
  }

  try {
    const kp = chain.treasury();
    const sol = (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
    const paxgBal = paxg ? Number(await chain.paxgBalance(kp.publicKey)) / 10 ** paxg.decimals : 0;
    out.checks.treasury = { address: kp.publicKey.toBase58(), sol, paxg: paxgBal };
    if (sol < MIN_SOL_TO_LAUNCH) problem(`Treasury needs at least ${MIN_SOL_TO_LAUNCH} SOL (has ${sol.toFixed(4)})`);
  } catch (e) { out.checks.treasury = { error: e.message }; problem(e.message); }

  if (paxg) {
    try {
      const c = curve(paxg.decimals);
      out.checks.curve = { ok: true, ...config.launchDefaults, raiseToGraduatePaxg: Number(c.migrationQuoteThreshold.toString()) / 10 ** paxg.decimals };
    } catch (e) { out.checks.curve = { ok: false, error: e.message }; problem('Curve settings invalid: ' + e.message); }
  }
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
  const paxg = await chain.mintInfo(config.paxgMint);
  const s = sdk();
  const client = new s.DynamicBondingCurveClient(conn, 'confirmed');
  const params = curve(paxg.decimals);
  const cfgKp = Keypair.generate();
  const mintKp = Keypair.generate();
  const tx = await client.partner.createConfigAndPool({
    ...params, config: cfgKp.publicKey, feeClaimer: treasury.publicKey, leftoverReceiver: treasury.publicKey,
    quoteMint: paxg.mint, payer: treasury.publicKey,
    preCreatePoolParam: { name, symbol, uri, poolCreator: treasury.publicKey, baseMint: mintKp.publicKey },
  });
  const sig = await sendAndConfirmTransaction(conn, tx, [treasury, cfgKp, mintKp], { commitment: 'confirmed' });
  const pool = await client.state.getPoolByBaseMint(mintKp.publicKey).catch(() => null);
  const result = { sig, config: cfgKp.publicKey.toBase58(), tokenMint: mintKp.publicKey.toBase58(), dbcPool: pool?.publicKey?.toBase58() || null, uri, launchedAt: Date.now() };
  await runtime.saveLaunch(result);
  return result;
}

// After launch, fill in the pool address if it wasn't indexed yet when the launch confirmed.
async function discoverPools() {
  if (!config.tokenMint || config.dbcPool) return;
  const chain = require('./chain');
  const client = new (sdk().DynamicBondingCurveClient)(chain.conn(), 'confirmed');
  const pool = await client.state.getPoolByBaseMint(new PublicKey(config.tokenMint)).catch(() => null);
  if (pool) await require('./runtime').saveLaunch({ dbcPool: pool.publicKey.toBase58() });
}

module.exports = { curve, preflight, launch, discoverPools };
