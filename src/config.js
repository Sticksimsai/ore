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
    xUrl: env('X_URL', 'https://x.com/mineyourore'),
    siteUrl: env('SITE_URL', ''),
  },
  rpcUrl: env('RPC_URL', 'https://api.mainnet-beta.solana.com'),
  tokenMint: env('TOKEN_MINT', ''), // the coin holders keep
  paxgMint: env('PAXG_MINT', OFFICIAL_PAXG_MINT),
  poolId: env('POOL_ID', ''), // LaunchLab bonding-curve pool (filled in automatically at launch)
  platformId: env('PLATFORM_ID', ''), // ORE's LaunchLab platform config, owned by the treasury
  dbcPool: '', // unused (older venues); kept so older saved state still loads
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

  // Fees arrive in SOL; each cycle the keeper swaps them to PAXG through Jupiter.
  jupApiKey: env('JUP_API_KEY', ''), // optional; without it the public rate-limited endpoint is used
  swapSlippageBps: num('SWAP_SLIPPAGE_BPS', 100),
  minSwapSol: num('MIN_SWAP_SOL', 0.002), // smaller fee balances wait for the next cycle
  gasFloorSol: num('GAS_FLOOR_SOL', 0.1),
  gasReserveSol: num('GAS_RESERVE_SOL', 0.1), // coin launched elsewhere: SOL above this in the treasury counts as fees // below this, part of the fees tops up the treasury's gas
  gasSkimBps: num('GAS_SKIM_BPS', 1000), // share kept as SOL while topping up (10%)
};

// Before launch there's no coin: the site shows real (empty) state and the keeper idles.
Object.defineProperty(config, 'mockMode', { get() { return !config.tokenMint; }, enumerable: true });
config.env = { tokenMint: !!config.tokenMint, poolId: !!config.poolId, platformId: !!config.platformId, treasurySecret: !!config.treasurySecret };
config.launchDefaults = {
  supply: num('TOTAL_SUPPLY', 1_000_000_000),
  // Raydium LaunchLab, paired with SOL. Both fees go to the treasury and are paid out as PAXG.
  platformFeeBps: num('PLATFORM_FEE_BPS', 250), // ORE's platform fee on every curve trade (LaunchLab max 5%)
  creatorFeeBps: num('CREATOR_FEE_BPS', 50), // creator fee on every curve trade (LaunchLab max 0.5%, 1% from 7 Dec 2026)
  // After graduation: Raydium CPMM config with a 0.2% LP fee and a 2.1% creator fee paid to the treasury.
  cpmmConfigId: env('CPMM_CONFIG_ID', '2LUhdN19zFJU7fUjWyRB5CfHmGSsA32NhL7qHmNj2rnB'),
  migratedFeeBps: num('MIGRATED_FEE_BPS', 211),
  lpPlatformScale: num('LP_PLATFORM_SCALE', 1_000_000), // LP at graduation: locked into the treasury's Fee Key, none burned
  raiseSol: num('RAISE_SOL', 85), // SOL raised on the curve before ORE graduates to Raydium
  description: env('TOKEN_DESCRIPTION', 'Hold ORE, earn PAXG — real gold — every 15 minutes. Every trade pays its fee in gold, split between holders.'),
};
config.launchDefaults.feeBps = num('FEE_BPS', config.launchDefaults.platformFeeBps + config.launchDefaults.creatorFeeBps); // FEE_BPS: fee share sent to the treasury when ORE launched elsewhere
config.cycleMs = config.cycleMinutes * 60 * 1000;
config.cyclesPerDay = Math.round((24 * 60) / config.cycleMinutes);
config.maxBonusCycles = Math.round(config.holdBonusCap / config.holdBonusStep);
config.OFFICIAL_PAXG_MINT = OFFICIAL_PAXG_MINT;

module.exports = config;
