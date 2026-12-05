require('dotenv').config();

const env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);
const num = (k, d) => Number(env(k, d));
const list = (k) => env(k, '').split(',').map((s) => s.trim()).filter(Boolean);

// Paxos-issued PAXG on Solana (Token-2022). Source: docs.paxos.com/guides/stablecoin/paxg/mainnet
const OFFICIAL_PAXG_MINT = '5GgRAEmv8ZxF2PR5hY72Qs5x1bnQ6UK2RbTPoqJ3wSwW';

const config = {
  brand: {
    name: env('BRAND_NAME', 'Ore'),
    ticker: env('TOKEN_TICKER', 'ORE'),
    tagline: env('BRAND_TAGLINE', 'Struck from the chain, paid out in gold.'),
    xUrl: env('X_URL', ''),
    siteUrl: env('SITE_URL', ''),
  },
  rpcUrl: env('RPC_URL', 'https://api.mainnet-beta.solana.com'),
  tokenMint: env('TOKEN_MINT', ''), // the coin holders keep
  paxgMint: env('PAXG_MINT', OFFICIAL_PAXG_MINT),
  dbcPool: '', // unused since the move to Pump.fun (kept so older saved state still loads)
  dammPool: '',
  treasurySecret: env('TREASURY_SECRET', ''), // base58 or JSON array; fee claimer + payout wallet
  databaseUrl: env('DATABASE_URL', ''),
  dataFile: env('DATA_FILE', './data/state.json'),
  adminKey: env('ADMIN_KEY', ''),

  cycleMinutes: num('CYCLE_MINUTES', 15),
  runKeeperInProcess: env('KEEPER_IN_PROCESS', 'true') === 'true',

  // Distribution rules
  minHolding: num('MIN_HOLDING', 0), // whole tokens needed to be eligible
  holdBonusStep: num('HOLD_BONUS_STEP', 0.05), // +5% per cycle in hold mode
  holdBonusCap: num('HOLD_BONUS_CAP', 0.3), // capped at +30% (6 cycles)
  bonusReserveBps: num('BONUS_RESERVE_BPS', 1500), // share of each cycle set aside to fund hold bonuses
  minPayoutPaxg: num('MIN_PAYOUT_PAXG', 0.00005), // smallest auto payout to a wallet that already holds PAXG
  minPayoutNewAtaPaxg: num('MIN_PAYOUT_NEW_ATA_PAXG', 0.0005), // wallets without a PAXG account (rent ~0.002 SOL)
  transfersPerTx: num('TRANSFERS_PER_TX', 8),
  excludeWallets: list('EXCLUDE_WALLETS'),
};

// Before launch there's no coin: the site shows real (empty) state and the keeper idles.
Object.defineProperty(config, 'mockMode', { get() { return !config.tokenMint; }, enumerable: true });
config.env = { tokenMint: !!config.tokenMint, dbcPool: !!config.dbcPool, treasurySecret: !!config.treasurySecret };
config.launchDefaults = {
  supply: num('TOTAL_SUPPLY', 1_000_000_000),
  creatorFeeBps: num('CREATOR_FEE_BPS', 300), // asked for at launch; Pump.fun caps it
  feeBps: num('CREATOR_FEE_BPS', 300),
  migratedFeeBps: num('MIGRATED_FEE_BPS', 100),
  startMcapPaxg: num('START_MCAP_PAXG', 1.5),
  migrateMcapPaxg: num('MIGRATE_MCAP_PAXG', 18),
  description: env('TOKEN_DESCRIPTION', 'Hold ORE, earn PAXG — real gold — every 15 minutes. Every trade pays its fee in gold, split between holders.'),
};
config.cycleMs = config.cycleMinutes * 60 * 1000;
config.cyclesPerDay = Math.round((24 * 60) / config.cycleMinutes);
config.maxBonusCycles = Math.round(config.holdBonusCap / config.holdBonusStep);
config.OFFICIAL_PAXG_MINT = OFFICIAL_PAXG_MINT;

module.exports = config;
