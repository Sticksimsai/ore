// Raydium LaunchLab + Jupiter: everything ORE needs from them.
//
//   ORE trades on LaunchLab paired with SOL. ORE's treasury owns its own LaunchLab platform config, so
//   every curve trade pays the platform fee and the creator fee to the treasury (in wrapped SOL).
//   After graduation ORE trades in a Raydium CPMM pool whose creator fee also goes to the treasury.
//   Each cycle the keeper sweeps those fees into the treasury's wSOL account and swaps them to PAXG.
const { PublicKey, VersionedTransaction, Transaction, ComputeBudgetProgram, sendAndConfirmTransaction } = require('@solana/web3.js');
const {
  NATIVE_MINT, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createCloseAccountInstruction,
} = require('@solana/spl-token');
const BN = require('bn.js');
const config = require('./config');

const sdk = () => require('@raydium-io/raydium-sdk-v2');
const PRIORITY = () => ({ units: 400_000, microLamports: Number(process.env.PRIORITY_MICROLAMPORTS || 100_000) });
const POOL_STATUS = { 0: 'curve', 1: 'graduating', 2: 'graduated' };

let cached = null;
async function raydium() {
  const chain = require('./chain');
  const owner = chain.treasury();
  if (cached && cached.owner.equals(owner.publicKey)) return cached.r;
  const { Raydium } = sdk();
  const r = await Raydium.load({
    connection: chain.conn(), owner, cluster: 'mainnet',
    disableFeatureCheck: true, disableLoadToken: true, blockhashCommitment: 'confirmed',
  });
  cached = { owner: owner.publicKey, r };
  return r;
}

const programId = () => sdk().LAUNCHPAD_PROGRAM;
const solConfigId = () => sdk().getPdaLaunchpadConfigId(programId(), NATIVE_MINT, 0, 0).publicKey;
const platformPda = (admin) => sdk().getPdaPlatformId(programId(), admin).publicKey;

async function globalConfig(conn) {
  const id = solConfigId();
  const acc = await conn.getAccountInfo(id);
  if (!acc) throw new Error('LaunchLab SOL config not found');
  return { id, info: sdk().LaunchpadConfig.decode(acc.data) };
}

async function platformInfo(conn, id) {
  const acc = await conn.getAccountInfo(id);
  return acc ? sdk().PlatformConfig.decode(acc.data) : null;
}

// Rates are stored in millionths: 1 bp = 100.
const bpsToRate = (bps) => new BN(Math.round(bps * 100));

async function createPlatform({ web, img }) {
  const chain = require('./chain');
  const owner = chain.treasury().publicKey;
  const r = await raydium();
  const d = config.launchDefaults;
  const { TxVersion } = sdk();
  const { execute, extInfo } = await r.launchpad.createPlatformConfig({
    programId: programId(), platformAdmin: owner, platformClaimFeeWallet: owner, platformLockNftWallet: owner,
    platformVestingWallet: owner, transferFeeExtensionAuth: owner, cpConfigId: new PublicKey(d.cpmmConfigId),
    migrateCpLockNftScale: { platformScale: new BN(d.lpPlatformScale), creatorScale: new BN(0), burnScale: new BN(1_000_000 - d.lpPlatformScale) },
    feeRate: bpsToRate(d.platformFeeBps), creatorFeeRate: bpsToRate(d.creatorFeeBps),
    name: config.brand.name, web, img, txVersion: TxVersion.V0, computeBudgetConfig: PRIORITY(),
  });
  const { txId } = await execute({ sendAndConfirm: true });
  return { sig: txId, platformId: extInfo.platformId.toBase58() };
}

// CPMM pools order their two mints by address. ORE's mint is picked to sort before wSOL, so SOL is
// token1 ("token B") and a creator fee charged only on that side arrives in SOL, ready to swap.
const CREATOR_FEE_ON_SOL = 2;
const sortsBeforeSol = (pk) => Buffer.compare(pk.toBuffer(), NATIVE_MINT.toBuffer()) < 0;

async function createLaunch({ mint, name, symbol, uri, platformId }) {
  const chain = require('./chain');
  const conn = chain.conn();
  const r = await raydium();
  const { TxVersion, LaunchpadPoolInitParam } = sdk();
  if (!sortsBeforeSol(mint.publicKey)) throw new Error('mint must sort before wSOL');
  const { id: configId, info: configInfo } = await globalConfig(conn);
  const platform = await platformInfo(conn, platformId);
  if (!platform) throw new Error('ORE platform config not found');
  let raise = new BN(Math.round(config.launchDefaults.raiseSol * 1e9));
  if (configInfo.minFundRaisingB && raise.lt(configInfo.minFundRaisingB)) raise = configInfo.minFundRaisingB;
  const { execute, extInfo } = await r.launchpad.createLaunchpad({
    programId: programId(), mintA: mint.publicKey, decimals: 6, name, symbol, uri, migrateType: 'cpmm',
    configId, configInfo, mintBDecimals: 9, mintBProgram: TOKEN_PROGRAM_ID, skipCheckMintB: true,
    platformId, platformFeeRate: platform.feeRate, txVersion: TxVersion.V0, slippage: new BN(100),
    buyAmount: new BN(0), createOnly: true, supply: LaunchpadPoolInitParam.supply, totalSellA: LaunchpadPoolInitParam.totalSellA,
    totalFundRaisingB: raise, totalLockedAmount: new BN(0), cliffPeriod: new BN(0), unlockPeriod: new BN(0),
    creatorFeeOn: CREATOR_FEE_ON_SOL, extraSigners: [mint], computeBudgetConfig: { units: 600_000, microLamports: PRIORITY().microLamports },
  });
  const res = await execute({ sequentially: true, sendAndConfirm: true });
  const sig = res.txIds ? res.txIds[res.txIds.length - 1] : res.txId;
  return { sig, poolId: extInfo.address.poolId.toBase58(), raiseSol: Number(raise.toString()) / 1e9 };
}

async function poolState() {
  if (!config.poolId) return null;
  const r = await raydium();
  const p = await r.launchpad.getRpcPoolInfo({ poolId: new PublicKey(config.poolId) });
  const raised = Number(p.realB.toString()) / 1e9;
  const target = Number(p.totalFundRaisingB.toString()) / 1e9;
  return { status: POOL_STATUS[p.status] || 'curve', raisedSol: raised, targetSol: target, progress: target ? Math.min(1, raised / target) : 0 };
}

// --- fee sweeps ------------------------------------------------------------------------------------
const QUIET = /insufficient|zero|nothing|empty|0x1771|0x1\b|NotEnough|InvalidInput|no fee|AccountNotInitialized|could not find account/i;

async function tryTx(name, build, out) {
  try {
    const { execute } = await build();
    const { txId } = await execute({ sendAndConfirm: true });
    out.sigs.push({ name, sig: txId });
  } catch (e) {
    if (!QUIET.test(e.message || '')) out.errors.push(`${name}: ${e.message}`);
  }
}

async function cpmmPool(r) {
  const res = await r.api.fetchPoolByMints({ mint1: config.tokenMint, mint2: NATIVE_MINT.toBase58() });
  const list = res?.data || res || [];
  const cpmm = sdk().CREATE_CPMM_POOL_PROGRAM.toBase58();
  return list.find((p) => p.programId === cpmm) || null;
}

async function sweepFees(stage) {
  const chain = require('./chain');
  const owner = chain.treasury().publicKey;
  const r = await raydium();
  const { TxVersion } = sdk();
  const out = { sigs: [], errors: [] };
  const cb = PRIORITY();
  if (!config.platformId) return out; // launched elsewhere: fees are sent to the treasury, nothing to claim here
  if (config.platformId) {
    const platformId = new PublicKey(config.platformId);
    await tryTx('platform fees', () => r.launchpad.claimVaultPlatformFee({
      programId: programId(), platformId, mintB: NATIVE_MINT, mintBProgram: TOKEN_PROGRAM_ID, claimFeeWallet: owner,
      txVersion: TxVersion.V0, computeBudgetConfig: cb,
    }), out);
    if (config.poolId) {
      await tryTx('platform fees (pool)', () => r.launchpad.claimPlatformFee({
        programId: programId(), platformId, platformClaimFeeWallet: owner, poolId: new PublicKey(config.poolId),
        mintB: NATIVE_MINT, mintBProgram: TOKEN_PROGRAM_ID, txVersion: TxVersion.V0, computeBudgetConfig: cb,
      }), out);
    }
  }
  await tryTx('creator fees', () => r.launchpad.claimCreatorFee({
    programId: programId(), mintB: NATIVE_MINT, mintBProgram: TOKEN_PROGRAM_ID, txVersion: TxVersion.V0, computeBudgetConfig: cb,
  }), out);
  if (stage === 'graduated') {
    try {
      const poolInfo = await cpmmPool(r);
      if (poolInfo) {
        await tryTx('raydium pool creator fees', () => r.cpmm.collectCreatorFees({ poolInfo, txVersion: TxVersion.V0, computeBudgetConfig: cb }), out);
        out.cpmmPool = poolInfo.id;
      }
    } catch (e) { out.errors.push(`raydium pool lookup: ${e.message}`); }
  }
  return out;
}

// --- SOL -> PAXG -----------------------------------------------------------------------------------
const wsolAta = (owner) => getAssociatedTokenAddressSync(NATIVE_MINT, owner);

async function wsolBalance(conn, owner) {
  try { return BigInt((await conn.getTokenAccountBalance(wsolAta(owner))).value.amount); } catch { return 0n; }
}

async function jup(path, body) {
  const base = config.jupApiKey ? 'https://api.jup.ag/swap/v1' : 'https://lite-api.jup.ag/swap/v1';
  const headers = { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...(config.jupApiKey ? { 'x-api-key': config.jupApiKey } : {}) };
  const res = await fetch(base + path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) throw new Error(`Jupiter ${path.split('?')[0]}: ${j.error || res.status}`);
  return j;
}

const quote = (lamports) => jup(`/quote?inputMint=${NATIVE_MINT.toBase58()}&outputMint=${config.paxgMint}&amount=${lamports}&slippageBps=${config.swapSlippageBps}&restrictIntermediateTokens=true`);

// Swap the fees waiting in the treasury's wSOL account into PAXG. While the treasury's own SOL is
// low, a slice of the fees is unwrapped to pay gas instead.
async function swapFeesToPaxg() {
  const chain = require('./chain');
  const conn = chain.conn();
  const payer = chain.treasury();
  const owner = payer.publicKey;
  // ORE launched elsewhere (e.g. Proxima): fees are sent to the treasury, usually as plain SOL.
  if (!config.platformId) return swapNativeExcess(conn, payer);
  const wsol = await wsolBalance(conn, owner);
  const out = { wsol: wsol.toString(), swapped: '0', paxgOut: '0', gasTopUp: '0', sig: null };
  if (wsol < BigInt(Math.round(config.minSwapSol * 1e9))) return out;
  const gasSol = (await conn.getBalance(owner)) / 1e9;
  const skim = gasSol < config.gasFloorSol ? (wsol * BigInt(config.gasSkimBps)) / 10_000n : 0n;
  const amount = wsol - skim;
  const q = await quote(amount.toString());
  const built = await jup('/swap', {
    quoteResponse: q, userPublicKey: owner.toBase58(), wrapAndUnwrapSol: false, dynamicComputeUnitLimit: true,
    prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: 2_000_000, priorityLevel: 'high' } },
  });
  const tx = VersionedTransaction.deserialize(Buffer.from(built.swapTransaction, 'base64'));
  tx.sign([payer]);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  const conf = await conn.confirmTransaction({ signature: sig, blockhash: tx.message.recentBlockhash, lastValidBlockHeight: built.lastValidBlockHeight }, 'confirmed');
  if (conf.value.err) throw new Error('PAXG swap failed: ' + JSON.stringify(conf.value.err));
  Object.assign(out, { sig, swapped: amount.toString(), paxgOut: String(q.outAmount) });
  if (skim > 0n) {
    // Closing the wSOL account turns whatever is left in it back into plain SOL for gas.
    const close = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY().microLamports }),
      createCloseAccountInstruction(wsolAta(owner), owner, owner),
    );
    await sendAndConfirmTransaction(conn, close, [payer], { commitment: 'confirmed' });
    out.gasTopUp = skim.toString();
  }
  return out;
}

// Launched elsewhere: unwrap any wSOL, then swap every lamport above the gas reserve into PAXG.
async function swapNativeExcess(conn, payer) {
  const owner = payer.publicKey;
  const out = { mode: 'external', swapped: '0', paxgOut: '0', gasTopUp: '0', sig: null };
  if ((await wsolBalance(conn, owner)) > 0n) {
    const close = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY().microLamports }),
      createCloseAccountInstruction(wsolAta(owner), owner, owner),
    );
    await sendAndConfirmTransaction(conn, close, [payer], { commitment: 'confirmed' });
  }
  const lamports = BigInt(await conn.getBalance(owner));
  // Keep enough for gas, plus room to open PAXG accounts for new holders and the swap's own fees.
  const keep = BigInt(Math.round(config.gasReserveSol * 1e9));
  if (lamports <= keep) return out;
  const amount = lamports - keep;
  if (amount < BigInt(Math.round(config.minSwapSol * 1e9))) return out;
  const q = await quote(amount.toString());
  const built = await jup('/swap', {
    quoteResponse: q, userPublicKey: owner.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true,
    prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: 2_000_000, priorityLevel: 'high' } },
  });
  const tx = VersionedTransaction.deserialize(Buffer.from(built.swapTransaction, 'base64'));
  tx.sign([payer]);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  const conf = await conn.confirmTransaction({ signature: sig, blockhash: tx.message.recentBlockhash, lastValidBlockHeight: built.lastValidBlockHeight }, 'confirmed');
  if (conf.value.err) throw new Error('PAXG swap failed: ' + JSON.stringify(conf.value.err));
  return { ...out, sig, swapped: amount.toString(), paxgOut: String(q.outAmount) };
}

// The LaunchLab pool for a coin paired with SOL.
const poolFor = (mint) => sdk().getPdaLaunchpadPoolId(programId(), new PublicKey(mint), NATIVE_MINT).publicKey;

module.exports = {
  poolFor, swapNativeExcess,
  raydium, solConfigId, platformPda, globalConfig, platformInfo, createPlatform, createLaunch, poolState,
  sweepFees, swapFeesToPaxg, quote, sortsBeforeSol, bpsToRate, CREATOR_FEE_ON_SOL,
};
