# ZK-Income Matcher

Privacy-preserving rental income verification on **Mina Protocol** (`o1js 3.1.0`). Tenants generate a client-side zero-knowledge proof inside a Web Worker proving their Open Banking verified monthly salary is at least **3x** a landlord's rent threshold—without exposing exact salary, transactions, or account details on-chain or to the landlord.

## Live Mina Devnet Deployment

`ui/src/config/deployment.ts` is preconfigured with the audited Devnet contract (public keys only):

| Parameter | Value |
| :--- | :--- |
| **Network** | Mina Devnet (Mesa-compatible) |
| **zkApp Address** | `B62qoPjGDju6GsVHboC4HeHjXpmP4wRSjsLn47cwchNSmnnVCVDSS2n` |
| **Oracle Public Key** | `B62qqzcSYsiHuZ2NaExDKGvDrUPTQNoawG4JzuQMzWkXMh6SLFV1uWa` |
| **Admin Public Key** | `B62qma94Ynw6UhVHUxHGNWg9NXgzbC8FLPFwuXiaSkhFcnLQb87CoMa` |
| **Oracle Version** | `1` |
| **Deploy + Init Tx** | `5JuusbQUW1QJqHdW5QXMn3H2c95UkfnD56rJexgFbk573QhX4HSR` |
| **Deployed At** | `2026-12-18T21:22:56.739Z` |
| **GraphQL RPC** | `https://mina-devnet-graphql.aurowallet.com/graphql` |
| **Archive RPC** | `https://mina-devnet-archive.aurowallet.com/graphql` |
| **Explorer** | [Minascan](https://minascan.io/devnet/account/B62qoPjGDju6GsVHboC4HeHjXpmP4wRSjsLn47cwchNSmnnVCVDSS2n) |

## Architecture & Security Model

- **Contract (`src/IncomeMatcher.ts`):** Atomic `deploy()` + `initialize(oracle, admin)` with pure preconditions (`provedState === false`, empty keys, `oracleVersion === 0`). Locks `setVerificationKey` and `setPermissions`; `editState`/`send` require proofs. Domain-separated `rotateOracle` increments `oracleVersion`. `verifyIncome` proves `UInt64` pence `monthlyIncome >= rentThreshold * 3`, `expiresAt > timestamp >= minTimestamp`, and `ATTESTATION_DOMAIN` Schnorr signature bound to `sender`. Emits `VerificationSuccessfulEvent` with no salary.
- **Oracle (`src/OracleService.ts`, `src/oracleServer.ts`):** Median GBP `SALARY` income in pence (rejects non-GBP, stale, duplicate, or >2-decimal entries; normalizes weekly/four-weekly pay). Least-privilege HTTP service (`keys/oracle.env` only) with `timingSafeEqual` Bearer auth, 4 KB/1 MB limits, 20 req/min/IP limit, `no-store`, and TLS 1.2+. Fails closed (`503`) until `OPEN_BANKING_API_URL` and `ORACLE_API_TOKEN` are set.
- **Worker & UI (`src/proofWorker.ts`, `ui/`):** Caps WASM threads on mobile, clears private DTO fields after proving, terminates idle workers, and queries Mina Archive directly (no `localStorage` receipts). Loads 12 SHA-256 verified `/zk-cache/` artifacts (~222.8 MB) via `manifest.json`. Pins `ui/src/config/deployment.ts` (ignores `?z=`, `?o=`, `?g=`) and gates demo wallets behind `import.meta.env.DEV`.

## Quick Start

```bash
npm install && npm --prefix ui install
npm test            # 18 tests / 4 suites incl. Pickles SNARK proof
npm run ui:build    # builds ui/dist + SHA-256 /zk-cache/manifest.json
npm run ui:dev      # local dev server at http://localhost:5174/
```

In Step 2, use **Paste signed attestation JSON manually (testing)** while the live oracle API fails closed (`503`).

## Self-Hosted Docker Stack

```bash
npm run build && npm run ui:build
docker compose -f docker-compose.yml up -d
```

- **`zk-income-matcher-ui` (`nginx:alpine`):** Bound to `127.0.0.1:5174:8080`, proxies `/api/oracle/` internally, sets COOP/COEP/CORP, strict CSP (`'wasm-unsafe-eval'`), `X-Frame-Options: DENY`, `nosniff`, and `no-referrer`.
- **`zk-income-matcher-oracle` (`node:22-slim`):** No host ports, read-only, `cap_drop: ALL`, `no-new-privileges:true`, reads `keys/oracle.env` only.
- **Health:** `curl http://127.0.0.1:5174/api/oracle/health` reports `minTlsVersion: "TLSv1.2"`.
- **Tunnel note:** Purge `/zk-cache/*` edge cache after recompiling, and lift/bypass Cloudflare Access if external tenants or Auro Mobile should open share links directly.

## Deploying Your Own Instance

1. `node build/src/deploy.js --keygen` (writes `keys/devnet-keys.json`, mode `0600`). Create `keys/oracle.env` (`0600`) with only `ORACLE_PRIVATE_KEY` and a 64-hex `ORACLE_API_TOKEN`.
2. Fund the deployer address with >= 2.5 Testnet MINA at https://faucet.minaprotocol.com/.
3. `node build/src/deploy.js` (compiles, atomically deploys + initializes, updates `ui/src/config/deployment.ts`).
4. `npm run ui:build && docker compose -f docker-compose.yml up -d --force-recreate`.

Optional `.env` overrides: `MINA_NETWORK`, `MINA_GRAPHQL_URL`, `MINA_ARCHIVE_URL`, `MINA_TX_FEE`.

## Testing Step 2: Generating a Signed Attestation JSON

The browser **cannot** generate the attestation JSON for Step 2. Signing requires `ORACLE_PRIVATE_KEY`, which stays server-side so tenants cannot forge salaries and bypass the proof.

- **Outside testers on the live Devnet URL:** Without this instance's `ORACLE_PRIVATE_KEY`, you cannot sign a valid attestation for `B62qoPjGDju6GsVHboC4HeHjXpmP4wRSjsLn47cwchNSmnnVCVDSS2n`. Deploy your own instance first until an Open Banking OAuth flow (or gated demo endpoint) is enabled.
- **Self-hosters / local testing:** Run the helper on the server holding `keys/devnet-keys.json` (or with `ORACLE_PRIVATE_KEY` in env):

```bash
npm run -s attest:test -- <TENANT_PUBLIC_KEY> 5400
```

Copy the single-line JSON output (stdout), expand **Paste signed attestation JSON manually (testing)** under Step 2, paste it in, and click **Validate & Load Attestation**. Omit the salary argument to default to `£5400/mo` (clears up to £1,800/mo rent at 3x).

> **Security note:** Never paste `ORACLE_PRIVATE_KEY` into the browser or commit `keys/devnet-keys.json`.
