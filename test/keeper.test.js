// Runs the real keeper against an in-memory fake chain and a temp JSON store.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');

process.env.TOKEN_MINT = 'FakeMint111111111111111111111111111111111111';
process.env.DATA_FILE = path.join(os.tmpdir(), `ore-test-${process.pid}.json`);
process.env.DATABASE_URL = '';
process.env.MIN_PAYOUT_PAXG = '0.000001';
process.env.MIN_PAYOUT_NEW_ATA_PAXG = '0.000001';

const ledger = { treasury: 0n, wallets: {}, sent: [], failNext: false, landed: new Set() };
const holders = [{ wallet: 'A', balance: 600n }, { wallet: 'B', balance: 300n }, { wallet: 'C', balance: 100n }];
const fake = {
  treasury: () => ({ publicKey: { toBase58: () => 'T' } }),
  claimFees: async () => { ledger.treasury += 1_000_000n; return { source: 'test', sig: 'feeSig' }; },
  maintainPool: async () => ({ stage: 'curve', progress: 0.4, actions: [] }),
  solBalance: async () => ledger.sol ?? 1,
  snapshotHolders: async () => ({ holders, decimals: 6, supply: 1000n }),
  mintInfo: async () => ({ decimals: 8 }),
  paxgBalance: async () => ledger.treasury,
  paxgAtaSet: async (ws) => new Set(ws),
  buildPaxgBatch: async (items) => ({ items, sig: 'sig' + ledger.sent.length + Math.random().toString(36).slice(2, 6), lastValidBlockHeight: 1 }),
  submit: async (b) => {
    if (ledger.failNext) { ledger.failNext = false; throw new Error('rpc down'); }
    for (const it of b.items) { ledger.treasury -= BigInt(it.amount); ledger.wallets[it.wallet] = (ledger.wallets[it.wallet] || 0n) + BigInt(it.amount); }
    ledger.sent.push(b.sig); ledger.landed.add(b.sig); return b.sig;
  },
  signatureOutcome: async (sig) => (ledger.landed.has(sig) ? 'ok' : 'failed'),
};
require.cache[require.resolve('../src/chain')] = { id: 'chain', filename: 'chain', loaded: true, exports: fake };

const store = require('../src/store');
const keeper = require('../src/keeper');
const config = require('../src/config');
const D = require('../src/distribution');

test('cycle pays pro-rata and never runs twice in one slot', async () => {
  await store.init();
  const r = await keeper.runCycle();
  assert.equal(r.cycle, 1);
  assert.deepEqual(await keeper.runCycle(), { skipped: 'cycle already run' });
  assert.equal(ledger.wallets.A, 600000n);
  assert.equal(ledger.wallets.B, 300000n);
  assert.equal(ledger.wallets.C, 100000n);
  const s = await store.read();
  assert.equal(s.cycles[0].status, 'done');
  assert.equal(s.totals.distributed, '1000000');
});

test('failed send is credited back and paid next cycle', async () => {
  ledger.failNext = true;
  await keeper.runCycle({ force: true });
  let s = await store.read();
  assert.equal(s.accounts.A.owed, '600000');
  await keeper.runCycle({ force: true });
  s = await store.read();
  assert.equal(ledger.wallets.A, 600000n * 3n);
  assert.equal(D.liabilities(s), 0n);
  assert.equal(ledger.treasury, 0n);
});

test('hold mode accrues, claim pays bonus from reserve, books balance', async () => {
  await store.update((s) => { D.account(s, 'C').mode = 'hold'; });
  for (let i = 0; i < 6; i++) await keeper.runCycle({ force: true });
  const before = ledger.wallets.C;
  const s0 = await store.read();
  const q = D.claimQuote(s0, 'C', keeper.params(6, 8));
  assert.equal(q.multiplier, 1.3);
  const r = await keeper.claim('C');
  assert.ok(r.ok);
  assert.equal(ledger.wallets.C - before, q.total);
  const s = await store.read();
  assert.equal(s.accounts.C.accrued, '0');
  // treasury always covers what it owes; only rounding dust is left over
  const gap = ledger.treasury - D.liabilities(s);
  assert.ok(gap >= 0n && gap < 10n, `treasury must cover liabilities (gap ${gap})`);
});

test('crash after signing: recovery settles from the saved signature', async () => {
  await store.update((s) => { s.pending.push({ id: 'x', kind: 'cycle', cycleId: s.cycles[0].id, items: [{ wallet: 'B', amount: '5' }], status: 'submitting', sig: 'neverLanded', lvbh: 1 }); });
  await keeper.runCycle({ force: true });
  const s = await store.read();
  assert.equal(s.pending.length, 0);
  assert.ok(config.mockMode === false);
});

test('low SOL pauses payouts and the gold carries to the next cycle', async () => {
  const before = { ...ledger.wallets };
  ledger.sol = 0.001;
  await assert.rejects(keeper.runCycle({ force: true }), /low on SOL/);
  assert.deepEqual(ledger.wallets, before);
  ledger.sol = 1;
  await keeper.runCycle({ force: true });
  const s = await store.read();
  assert.ok(ledger.treasury - D.liabilities(s) < 10n); // both cycles' fees went out
});
