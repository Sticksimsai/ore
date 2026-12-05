// Solana access: holder snapshots, PAXG transfers and Pump.fun creator-fee claims.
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

// Where the coin trades now. Pump.fun graduates coins to PumpSwap on its own; nothing to trigger.
async function maintainPool() {
  const out = { stage: 'none', actions: [], venue: 'pumpfun' };
  if (!config.tokenMint) return out;
  const { OnlinePumpSdk } = require('@pump-fun/pump-sdk');
  const bc = await new OnlinePumpSdk(conn()).fetchBondingCurve(new PublicKey(config.tokenMint)).catch(() => null);
  if (!bc) return out;
  const sold = bc.tokenTotalSupply.sub(bc.realTokenReserves);
  out.stage = bc.complete ? 'graduated' : 'curve';
  out.progress = bc.complete ? 1 : Math.min(1, Number(sold.muln(10000).div(bc.tokenTotalSupply).toString()) / 10000 / 0.8);
  out.creatorFeeBps = Number(bc.creatorFeeBps?.toString?.() ?? 0);
  return out;
}

async function solBalance() {
  return (await conn().getBalance(treasury().publicKey)) / 1e9;
}

// Pull the coin's PAXG creator fees into the treasury: Pump.fun bonding curve vault and,
// after graduation, the PumpSwap creator vault, in one call.
async function claimFees() {
  const payer = treasury();
  const { OnlinePumpSdk } = require('@pump-fun/pump-sdk');
  const online = new OnlinePumpSdk(conn());
  const info = await mintInfo(config.paxgMint);
  const ixs = await online.collectCoinCreatorFeeV2Instructions(payer.publicKey, info.mint, info.programId, payer.publicKey);
  if (!ixs.length) return { source: 'pumpfun', sig: null };
  const before = await paxgBalance(payer.publicKey);
  const tx = new Transaction().add(...priorityIxs(300000), ...ixs);
  let sig = null;
  try { sig = await sendAndConfirmTransaction(conn(), tx, [payer], { commitment: 'confirmed' }); }
  catch (e) { if (!/empty|zero|nothing|insufficient|0x1771/i.test(e.message)) throw e; } // empty vaults are fine
  const after = await paxgBalance(payer.publicKey);
  return { source: 'pumpfun', sig, collected: (after - before).toString() };
}

module.exports = { conn, treasury, mintInfo, snapshotHolders, paxgBalance, paxgAtaSet, buildPaxgBatch, submit, signatureOutcome, claimFees, maintainPool, solBalance };
