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

Before launch the site shows real, empty state ("Launching soon"). After launch everything is live data.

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

## Launch (all from the browser)

Everything runs from **/admin** (password: the `ADMIN_KEY` env var). No redeploys needed.

1. On Render, set `ADMIN_KEY` (a long random password), `DATABASE_URL` (ore-db → Internal Database URL) and `RPC_URL` (your Helius mainnet URL).
2. Open `/admin`. The server creates the treasury wallet on first boot and stores its key encrypted (AES-256-GCM, keyed by `ADMIN_KEY`) in Postgres. **Back up the key** with the button there. Changing `ADMIN_KEY` later makes the stored key unreadable, so keep the backup.
3. Send SOL to the treasury address shown (≥ 0.05 SOL to launch, plus extra for payouts and new PAXG accounts).
4. Once Meteora has issued both PAXG token badges, every checklist row turns green. Type `LAUNCH ORE` and press Launch.
5. The coin, config and pool are saved to the database. The site switches from "Launching soon" to live straight away and the keeper starts paying at the next 15-minute boundary.

The coin's metadata is served from `/token/metadata.json` with the image at `/img/ore-token.png`. `npm run launch` / `npm run launch:send` do the same from a terminal.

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
