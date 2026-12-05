// Solana access: holder snapshots, PAXG transfers and Meteora fee claims.
const {
  Connection, Keypair, PublicKey, Transaction, ComputeBudgetProgram, sendAndConfirmTransaction,
} = require('@solana/web3.js');
const {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getMint, getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedWithTransferHookInstruction,
  getExtensionTypes, ExtensionType,
} = require('@solana/spl-token');
const BN = require('bn.js');
const bs58 = require('bs58').default || require('bs58');
const config = require('./config');

let connection;
const conn = () => (connection ||= new Connection(config.rpcUrl, 'confirmed'));

function treasury() {
  if (!config.treasurySecret) throw new Error('TREASURY_SECRET is not set');
  const s = config.treasurySecret.trim();
  const bytes = s.startsWith('[') ? Uint8Array.from(JSON.parse(s)) : bs58.decode(s);
  return Keypair.fromSecretKey(bytes);
}

const mintCache = {};
async function mintInfo(mintAddr) {
  if (mintCache[mintAddr]) return mintCache[mintAddr];
  const mint = new PublicKey(mintAddr);
  const acc = await conn().getAccountInfo(mint);
  if (!acc) throw new Error(`Mint ${mintAddr} not found`);
  const programId = acc.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const m = await getMint(conn(), mint, 'confirmed', programId);
  let extensions = [];
  if (programId.equals(TOKEN_2022_PROGRAM_ID)) {
    extensions = getExtensionTypes(m.tlvData).map((t) => ExtensionType[t] || String(t));
  }
  return (mintCache[mintAddr] = { mint, programId, decimals: m.decimals, supply: m.supply, extensions });
}

// Every wallet holding the coin, merged per owner. Off-curve owners (pool vaults, PDAs),
// the treasury and EXCLUDE_WALLETS are left out, so pools never "earn" gold.
async function snapshotHolders() {
  const info = await mintInfo(config.tokenMint);
  const filters = [{ memcmp: { offset: 0, bytes: info.mint.toBase58() } }];
  if (info.programId.equals(TOKEN_PROGRAM_ID)) filters.push({ dataSize: 165 });
  const accounts = await conn().getProgramAccounts(info.programId, { filters, encoding: 'base64' });
  const excluded = new Set([...config.excludeWallets, treasury().publicKey.toBase58()]);
  const byOwner = new Map();
  for (const { account } of accounts) {
    const data = account.data;
    const owner = new PublicKey(data.subarray(32, 64));
    const amount = data.readBigUInt64LE(64);
    if (amount === 0n) continue;
    const key = owner.toBase58();
    if (excluded.has(key) || !PublicKey.isOnCurve(owner.toBytes())) continue;
    byOwner.set(key, (byOwner.get(key) || 0n) + amount);
  }
  return { holders: [...byOwner].map(([wallet, balance]) => ({ wallet, balance })), decimals: info.decimals, supply: info.supply };
}

async function paxgBalance(owner) {
  const info = await mintInfo(config.paxgMint);
  const ata = getAssociatedTokenAddressSync(info.mint, owner, true, info.programId);
  try {
    const b = await conn().getTokenAccountBalance(ata);
    return BigInt(b.value.amount);
  } catch {
    return 0n;
  }
}

// Which wallets already have a PAXG account (so paying them costs no rent).
async function paxgAtaSet(wallets) {
  const info = await mintInfo(config.paxgMint);
  const have = new Set();
  for (let i = 0; i < wallets.length; i += 100) {
    const chunk = wallets.slice(i, i + 100);
    const atas = chunk.map((w) => getAssociatedTokenAddressSync(info.mint, new PublicKey(w), true, info.programId));
    const res = await conn().getMultipleAccountsInfo(atas);
    res.forEach((r, j) => r && have.add(chunk[j]));
  }
  return have;
}

function priorityIxs(units) {
  const micro = Number(process.env.PRIORITY_MICROLAMPORTS || 20000);
  return [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: micro })];
}

// Build and sign (but don't send) a PAXG transfer to a batch of wallets, so the signature
// can be saved before anything goes on chain. Creates recipient accounts when missing.
async function buildPaxgBatch(batch) {
  const payer = treasury();
  const info = await mintInfo(config.paxgMint);
  const source = getAssociatedTokenAddressSync(info.mint, payer.publicKey, true, info.programId);
  const tx = new Transaction().add(...priorityIxs(60000 * batch.length + 20000));
  for (const { wallet, amount } of batch) {
    const owner = new PublicKey(wallet);
    const dest = getAssociatedTokenAddressSync(info.mint, owner, true, info.programId);
    tx.add(createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, dest, owner, info.mint, info.programId));
    tx.add(await createTransferCheckedWithTransferHookInstruction(
      conn(), source, info.mint, dest, payer.publicKey, BigInt(amount), info.decimals, [], 'confirmed', info.programId,
    ));
  }
  const { blockhash, lastValidBlockHeight } = await conn().getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.feePayer = payer.publicKey;
  tx.sign(payer);
  return { tx, sig: bs58.encode(tx.signature), blockhash, lastValidBlockHeight };
}

async function submit(built) {
  const raw = built.tx.serialize();
  await conn().sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
  const res = await conn().confirmTransaction(
    { signature: built.sig, blockhash: built.blockhash, lastValidBlockHeight: built.lastValidBlockHeight }, 'confirmed',
  );
  if (res.value.err) throw new Error('Transfer failed: ' + JSON.stringify(res.value.err));
  return built.sig;
}

// 'ok' | 'failed' | 'unknown' for a signature saved before a crash.
async function signatureOutcome(sig, lastValidBlockHeight) {
  const st = (await conn().getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
  if (st) return st.err ? 'failed' : (st.confirmationStatus ? 'ok' : 'unknown');
  const height = await conn().getBlockHeight('confirmed');
  return height > lastValidBlockHeight ? 'failed' : 'unknown';
}

// Keep the pool moving without anyone watching:
//  - when the bonding curve fills, trigger the migration to DAMM v2 ourselves (anyone may call it)
//  - after migration, pull the partner's share of any surplus PAXG into the treasury
async function maintainPool() {
  const out = { stage: 'none', actions: [] };
  if (!config.dbcPool) return out;
  const { DynamicBondingCurveClient } = require('@meteora-ag/dynamic-bonding-curve-sdk');
  const client = new DynamicBondingCurveClient(conn(), 'confirmed');
  const payer = treasury();
  const pool = await client.state.getPool(config.dbcPool);
  if (!pool) return out;
  const migrated = !!Number(pool.isMigrated);
  if (!migrated) {
    const threshold = await client.state.getPoolMigrationQuoteThreshold(config.dbcPool);
    const progress = threshold.isZero() ? 0 : Math.min(1, Number(pool.quoteReserve.muln(10000).div(threshold).toString()) / 10000);
    out.stage = 'curve'; out.progress = progress;
    if (pool.quoteReserve.gte(threshold)) {
      const { transaction, firstPositionNftKeypair, secondPositionNftKeypair } = await client.migration.migrateToDammV2({ payer: payer.publicKey, pool: new PublicKey(config.dbcPool) });
      transaction.instructions.unshift(...priorityIxs(1_000_000));
      const sig = await sendAndConfirmTransaction(conn(), transaction, [payer, firstPositionNftKeypair, secondPositionNftKeypair], { commitment: 'confirmed' });
      out.actions.push({ type: 'migrate', sig }); out.stage = 'graduated';
    }
    return out;
  }
  out.stage = 'graduated'; out.progress = 1;
  if (!Number(pool.isPartnerWithdrawSurplus)) {
    try {
      const tx = await client.partner.partnerWithdrawSurplus({ feeClaimer: payer.publicKey, pool: new PublicKey(config.dbcPool) });
      const sig = await sendAndConfirmTransaction(conn(), tx, [payer], { commitment: 'confirmed' });
      out.actions.push({ type: 'surplus', sig });
    } catch (e) { out.actions.push({ type: 'surplus', error: e.message }); }
  }
  return out;
}

async function solBalance() {
  return (await conn().getBalance(treasury().publicKey)) / 1e9;
}

// Pull PAXG trading fees into the treasury from wherever the coin trades now.
async function claimFees() {
  const payer = treasury();
  const out = { source: null, sig: null };
  if (config.dbcPool) {
    const { DynamicBondingCurveClient } = require('@meteora-ag/dynamic-bonding-curve-sdk');
    const client = new DynamicBondingCurveClient(conn(), 'confirmed');
    const pool = await client.state.getPool(config.dbcPool);
    if (pool && !pool.isMigrated) {
      const m = await client.state.getPoolFeeMetrics(config.dbcPool);
      if (m.current.partnerQuoteFee.gtn(0)) {
        const tx = await client.partner.claimPartnerTradingFee({
          pool: new PublicKey(config.dbcPool), feeClaimer: payer.publicKey, payer: payer.publicKey,
          maxBaseAmount: new BN(0), maxQuoteAmount: new BN('18446744073709551615'), receiver: payer.publicKey,
        });
        out.sig = await sendAndConfirmTransaction(conn(), tx, [payer], { commitment: 'confirmed' });
      }
      out.source = 'bonding-curve';
      return out;
    }
  }
  const { CpAmm, getUnClaimLpFee, getTokenProgram } = require('@meteora-ag/cp-amm-sdk');
  const amm = new CpAmm(conn());
  const positions = await amm.getPositionsByUser(payer.publicKey);
  const paxg = new PublicKey(config.paxgMint);
  const coin = new PublicKey(config.tokenMint);
  for (const p of positions) {
    const poolAddr = p.positionState.pool;
    if (config.dammPool && !poolAddr.equals(new PublicKey(config.dammPool))) continue;
    const ps = await amm.fetchPoolState(poolAddr);
    const pair = [ps.tokenAMint.toBase58(), ps.tokenBMint.toBase58()];
    if (!pair.includes(paxg.toBase58()) || !pair.includes(coin.toBase58())) continue;
    const fee = getUnClaimLpFee(ps, p.positionState);
    if (fee.feeTokenA.isZero() && fee.feeTokenB.isZero()) { out.source = 'amm'; continue; }
    const tx = await amm.claimPositionFee({
      owner: payer.publicKey, position: p.position, pool: poolAddr, positionNftAccount: p.positionNftAccount,
      tokenAMint: ps.tokenAMint, tokenBMint: ps.tokenBMint, tokenAVault: ps.tokenAVault, tokenBVault: ps.tokenBVault,
      tokenAProgram: getTokenProgram(ps.tokenAFlag), tokenBProgram: getTokenProgram(ps.tokenBFlag),
      receiver: payer.publicKey, feePayer: payer.publicKey,
    });
    out.sig = await sendAndConfirmTransaction(conn(), tx, [payer], { commitment: 'confirmed' });
    out.source = 'amm';
  }
  return out;
}

module.exports = { conn, treasury, mintInfo, snapshotHolders, paxgBalance, paxgAtaSet, buildPaxgBatch, submit, signatureOutcome, claimFees, maintainPool, solBalance };
