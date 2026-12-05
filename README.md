# Ore

Hold ORE, earn **PAXG** (Paxos gold) every 15 minutes.

ORE launches on **Raydium LaunchLab, paired with SOL**, on ORE's own LaunchLab platform. The treasury owns that
platform and is the coin's creator, so every curve trade pays 3% to the treasury (2.5% platform fee + 0.5% creator fee).
After graduation ORE trades in a Raydium CPMM pool whose 2.1% creator fee also goes to the treasury, and the pool's LP
is locked into the treasury's Fee Key. Every 15 minutes a keeper sweeps those SOL fees, swaps them to **PAXG** through
Jupiter and splits the gold pro-rata between holders, with an optional hold mode that pays up to 1.3×.

| Path | What it does |
| --- | --- |
| `src/distribution.js` | Pure payout math (BigInt): pro-rata split, dust carry-over, hold bonus, reserve. Unit-tested. |
| `src/keeper.js` | The cycle: collect fees → snapshot holders → split → send. Saves each signature before sending, so a crash never double-pays. Pauses when treasury SOL is low. |
| `src/chain.js` | Holder snapshots, Token-2022 PAXG transfers, the fee sweep. |
| `src/raydium.js` | LaunchLab platform + coin creation, fee sweeps (platform, creator, Raydium pool), SOL → PAXG swap via Jupiter. |
| `src/launcher.js` | The two-step launch (ORE's platform, then the coin) and its preflight checks. |
| `src/runtime.js` | Server-generated treasury key (encrypted in Postgres) and launch state, so nothing needs a redeploy. |
| `public/` | Home, dashboard, docs, verify, terms, and the /admin control room. |

## Run locally

```bash
npm install
cp .env.example .env     # fill in RPC_URL at least
npm test                 # payout math
npm start                # http://localhost:3000 (preview mode until TOKEN_MINT is set)
```

## Launch (all from the browser)

1. On Render set `ADMIN_KEY`, `DATABASE_URL` (ore-db → Internal Database URL) and `RPC_URL` (Helius mainnet).
   Optional: `JUP_API_KEY` (free at portal.jup.ag) for the SOL → PAXG swaps.
2. Open `/admin`. The server creates the treasury wallet on first boot (encrypted with `ADMIN_KEY`). **Back up the key.**
3. Send the treasury SOL (≥ 0.05 to launch, ~0.5 recommended for payouts).
4. When every checklist row is green, type `LAUNCH ORE`. ORE's platform and coin are created on Raydium LaunchLab and the site goes live; payouts start at the next 15-minute boundary.

## Deploy on Render

Push to GitHub, then New → Blueprint and pick the repo. `render.yaml` creates the web service and a
Postgres database. Add `RPC_URL`, `TREASURY_SECRET`, `TOKEN_MINT`, `DBC_POOL` and `X_URL` in the dashboard.
Use the Starter plan or above: a free instance sleeps and would miss cycles.

Force a cycle: `curl -X POST https://<site>/api/admin/run -H "x-admin-key: $ADMIN_KEY"`.

## Rules (all in env)

- Cycle every `CYCLE_MINUTES` (15). Only PAXG not already owed counts as new gold.
- Pools, PDAs, the treasury and `EXCLUDE_WALLETS` never earn.
- Auto mode pays once a wallet is owed ≥ `MIN_PAYOUT_PAXG` (or `MIN_PAYOUT_NEW_ATA_PAXG` if it has no PAXG account yet).
- Hold mode: +5% per cycle up to +30%. Selling or claiming resets the count. Bonuses come from a reserve that takes at most 15% of a cycle and only what hold-mode balances need.
