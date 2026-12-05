// Launch the coin on a Meteora bonding curve quoted in PAXG.
//   node scripts/launch.js            -> checks + prints the plan (no transaction)
//   node scripts/launch.js --send     -> creates the config and pool on mainnet
//
// Fees: all trading fees go to the treasury (partner), in PAXG only. After the curve fills,
// liquidity migrates to DAMM v2 and the treasury's LP position is permanently locked,
// so it keeps earning PAXG fees that the keeper claims each cycle.
require('dotenv').config();
const fs = require('fs');
const { Keypair, PublicKey, sendAndConfirmTransaction } = require('@solana/web3.js');
const {
  DynamicBondingCurveClient, buildCurveWithMarketCap, deriveTokenBadgeAddress, TokenType, TokenDecimal,
  TokenAuthorityOption, BaseFeeMode, CollectFeeMode, MigrationOption, MigrationFeeOption, MigratedCollectFeeMode,
  DammV2DynamicFeeMode, ActivationType,
} = require('@meteora-ag/dynamic-bonding-curve-sdk');
const config = require('../src/config');

const SEND = process.argv.includes('--send');
const DAMM_V2 = new PublicKey('cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG');

const L = {
  name: process.env.TOKEN_NAME || config.brand.name,
  symbol: config.brand.ticker,
  uri: process.env.TOKEN_URI || '', // metadata JSON (name, symbol, image, website, twitter)
  supply: Number(process.env.TOTAL_SUPPLY || 1_000_000_000),
  feeBps: Number(process.env.TRADING_FEE_BPS || 100), // 1% on the curve
  migratedFeeBps: Number(process.env.MIGRATED_FEE_BPS || 100), // 1% after graduation
  startMcapPaxg: Number(process.env.START_MCAP_PAXG || 1.5), // ~ $6k at $4k/oz
  migrateMcapPaxg: Number(process.env.MIGRATE_MCAP_PAXG || 18), // ~ $72k at $4k/oz
};

function curve(quoteDecimals) {
  return buildCurveWithMarketCap({
    token: {
      tokenType: TokenType.SPLToken, tokenBaseDecimal: TokenDecimal.SIX, tokenQuoteDecimal: quoteDecimals,
      tokenAuthorityOption: TokenAuthorityOption.Immutable, totalTokenSupply: L.supply, leftover: 0,
    },
    fee: {
      baseFeeParams: { baseFeeMode: BaseFeeMode.FeeSchedulerLinear, feeSchedulerParam: { startingFeeBps: L.feeBps, endingFeeBps: L.feeBps, numberOfPeriod: 0, totalDuration: 0 } },
      dynamicFeeEnabled: false, collectFeeMode: CollectFeeMode.QuoteToken, creatorTradingFeePercentage: 0,
      poolCreationFee: 0, enableFirstSwapWithMinFee: false,
    },
    migration: {
      migrationOption: MigrationOption.MET_DAMM_V2, migrationFeeOption: MigrationFeeOption.Customizable,
      migrationFee: { feePercentage: 0, creatorFeePercentage: 0 },
      migratedPoolFee: { collectFeeMode: MigratedCollectFeeMode.QuoteToken, dynamicFee: DammV2DynamicFeeMode.Disabled, poolFeeBps: L.migratedFeeBps },
    },
    liquidityDistribution: {
      partnerPermanentLockedLiquidityPercentage: 100, partnerLiquidityPercentage: 0,
      creatorPermanentLockedLiquidityPercentage: 0, creatorLiquidityPercentage: 0,
    },
    lockedVesting: { totalLockedVestingAmount: 0, numberOfVestingPeriod: 0, cliffUnlockAmount: 0, totalVestingDuration: 0, cliffDurationFromMigrationTime: 0 },
    activationType: ActivationType.Timestamp,
    initialMarketCap: L.startMcapPaxg,
    migrationMarketCap: L.migrateMcapPaxg,
  });
}

async function main() {
  if (process.argv.includes('--offline')) { // validate curve maths without RPC
    const c = curve(Number(process.env.PAXG_DECIMALS || 8));
    require('@meteora-ag/dynamic-bonding-curve-sdk').validateConfigParameters({ ...c, leftoverReceiver: Keypair.generate().publicKey });
    console.log('Curve OK. migrationQuoteThreshold:', c.migrationQuoteThreshold.toString(), 'points:', c.curve.length);
    return;
  }
  const chain = require('../src/chain');
  const conn = chain.conn();
  const treasury = chain.treasury();
  const paxg = await chain.mintInfo(config.paxgMint);
  console.log('PAXG mint', config.paxgMint, paxg.programId.equals(require('@solana/spl-token').TOKEN_2022_PROGRAM_ID) ? 'Token-2022' : 'SPL',
    'decimals', paxg.decimals, 'extensions', paxg.extensions.join(', ') || 'none');
  if (config.paxgMint !== config.OFFICIAL_PAXG_MINT) console.warn('WARNING: PAXG_MINT is not the Paxos-issued mint.');

  // Meteora needs a token badge for quote mints with extensions like PermanentDelegate.
  const client = new DynamicBondingCurveClient(conn, 'confirmed');
  const dbcBadge = await client.state.getTokenBadge(config.paxgMint).catch(() => null);
  const [dammBadge] = PublicKey.findProgramAddressSync([Buffer.from('token_badge'), paxg.mint.toBuffer()], DAMM_V2);
  const dammBadgeOk = !!(await conn.getAccountInfo(dammBadge));
  console.log('DBC token badge  ', deriveTokenBadgeAddress(paxg.mint).toBase58(), dbcBadge ? 'FOUND' : 'MISSING');
  console.log('DAMM v2 token badge', dammBadge.toBase58(), dammBadgeOk ? 'FOUND' : 'MISSING');
  const needsBadge = paxg.extensions.some((e) => !['MetadataPointer', 'TokenMetadata', 'TransferFeeConfig'].includes(e));
  if (needsBadge && (!dbcBadge || !dammBadgeOk)) {
    console.error('\nPAXG needs Meteora token badges for both DBC and DAMM v2 before launch.\n'
      + 'Request them via Meteora\'s Token 2022 whitelist form and a Discord ticket (docs.meteora.ag > DBC > Token 2022 support).');
    if (SEND) process.exit(1);
  }

  const params = curve(paxg.decimals);
  console.log('\nPlan:', { ...L, treasury: treasury.publicKey.toBase58(), migrationQuoteThreshold: params.migrationQuoteThreshold.toString() });
  if (!SEND) return console.log('\nDry run only. Re-run with --send to create the pool.');
  if (!L.uri) throw new Error('Set TOKEN_URI to your metadata JSON first');

  const cfgKp = Keypair.generate();
  const mintKp = Keypair.generate();
  const tx = await client.partner.createConfigAndPool({
    ...params, config: cfgKp.publicKey, feeClaimer: treasury.publicKey, leftoverReceiver: treasury.publicKey,
    quoteMint: paxg.mint, payer: treasury.publicKey,
    preCreatePoolParam: { name: L.name, symbol: L.symbol, uri: L.uri, poolCreator: treasury.publicKey, baseMint: mintKp.publicKey },
  });
  const sig = await sendAndConfirmTransaction(conn, tx, [treasury, cfgKp, mintKp], { commitment: 'confirmed' });
  const pool = await client.state.getPoolByBaseMint(mintKp.publicKey);
  const out = { sig, config: cfgKp.publicKey.toBase58(), tokenMint: mintKp.publicKey.toBase58(), dbcPool: pool?.publicKey.toBase58() };
  fs.writeFileSync('launch-output.json', JSON.stringify(out, null, 2));
  console.log('\nLaunched:', out, '\nSet TOKEN_MINT and DBC_POOL on Render to these values.');
}

main().catch((e) => { console.error(e); process.exit(1); });
