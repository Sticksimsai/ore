# Ore

A Solana take on mineyourore.com: hold the coin, earn **PAXG** (Paxos gold) every 15 minutes.

The difference from the original is that the coin's trading pair *is* PAXG. It launches on a Meteora
bonding curve quoted in PAXG and graduates to a locked Meteora DAMM v2 pool, so every trading fee arrives
in gold and nothing has to be swapped. A keeper claims those fees each cycle and splits them pro-rata
between holders, with an optional hold mode that pays up to 1.3×.

## What's in here

| Path | What it does |
| --- | --- |
| `src/distribution.js` | Pure payout math (BigInt). Pro-rata split, dust carry-over, hold bonus, reserve. Unit-tested. |
| `src/keeper.js` | The cycle: claim fees → snapshot holders → split → send. Signs and stores each tx signature before sending, so a crash never double-pays. |
| `src/chain.js` | Holder snapshots, Token-2022 PAXG transfers, Meteora DBC and DAMM v2 fee claims. |
| `src/server.js` | Express API + static site. Runs the keeper on a 15-minute clock. |
| `public/` | Home, dashboard (wallet connect, auto/hold toggle, claim), docs, verify feed, terms. |
| `scripts/launch.js` | Creates the PAXG-quoted bonding curve and pool. Checks Meteora token badges first. |

With `TOKEN_MINT` blank the site runs in **preview mode** with clearly labelled sample data.

## Before launch: Meteora token badges (required)

Paxos's PAXG on Solana (`5GgRAEmv8ZxF2PR5hY72Qs5x1bnQ6UK2RbTPoqJ3wSwW`) is a Token-2022 mint with a
Permanent Delegate. Meteora only accepts quote mints like that after it issues a **token badge**, and the
bonding curve (DBC) and the graduated pool (DAMM v2) each need their own. Request both through Meteora's
Token 2022 whitelist form and a ticket in their Discord. `npm run launch` reports whether each badge exists
and refuses to send until both do.

## Run locally

```bash
npm install
cp .env.example .env     # fill in RPC_URL at least
npm test                 # payout math
npm start                # http://localhost:3000 (preview mode until TOKEN_MINT is set)
```

## Launch

1. Make a fresh treasury wallet, fund it with SOL (fees + ~0.002 SOL per new holder PAXG account) and put its key in `TREASURY_SECRET`.
2. Host the token metadata JSON and set `TOKEN_URI`.
3. `npm run launch` — dry run: prints PAXG's extensions, badge status and the curve.
4. `npm run launch:send` — creates the config + pool, writes `launch-output.json`.
5. Set `TOKEN_MINT` and `DBC_POOL` on Render. The keeper starts with the next 15-minute boundary.

Defaults: 1B supply, 1% fee on the curve and after graduation, starts at 1.5 PAXG market cap and graduates
at 18 PAXG (~4 PAXG raised). All fees go to the treasury in PAXG; the treasury's LP is permanently locked.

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
