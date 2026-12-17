# ZK-Income Matcher

Privacy-preserving rental income verification built on **Mina Protocol** (`o1js 3.1.0`). Tenants generate a client-side zero-knowledge proof inside a Web Worker proving their Open Banking verified monthly salary is at least **3x** a landlord's rent threshold—without exposing their exact salary, bank transactions, or account details on-chain.

---

## Live Mina Devnet Deployment

`ui/src/config/deployment.ts` is preconfigured with the live Devnet contract:

| Parameter | Value |
| :--- | :--- |
| **Network** | Mina Devnet (Mesa-compatible) |
| **zkApp Address** | `B62qq5SSqL8zqKw3nfhTmD3xsQS4qRgSkUSKkzQ2NYRq2FspPWQY4Qx` |
| **Pinned Oracle Public Key** | `B62qqCXCeJnXbUekb6RaBAUGfreN8VWgrKePmK7vmK8r4NBLh2weFf7` |
| **GraphQL RPC** | `https://mina-devnet-graphql.aurowallet.com/graphql` |
| **Archive RPC** | `https://mina-devnet-archive.aurowallet.com/graphql` |
| **Explorer** | [View on Minascan](https://minascan.io/devnet/account/B62qq5SSqL8zqKw3nfhTmD3xsQS4qRgSkUSKkzQ2NYRq2FspPWQY4Qx) |

---

## Architecture & Security Model

- **Smart Contract (`src/IncomeMatcher.ts`):**
  - **On-Chain Oracle Pinning:** Stores a trusted `oraclePublicKey` on-chain via a one-time `initOracle` method (`PublicKey.empty()` guard blocks re-initialization).
  - **Attestation Freshness:** Enforces `timestamp >= minTimestamp` inside the circuit to reject expired bank attestations.
  - **3x Rent Verification:** Proves `monthlyIncome >= rentThreshold * 3` privately and emits a `VerificationSuccessful` event containing only the tenant's public key, rent threshold, and attestation timestamp.
- **Open Banking Oracle (`src/OracleService.ts`):**
  - Aggregates verified `SALARY` credits from Open Banking transaction records and signs `(tenantPublicKey, monthlyIncome, timestamp)` using Mina Schnorr signatures.
- **Mobile-First Proof Worker (`src/proofWorker.ts`):**
  - Caps WASM Rayon worker threads safely on iOS Safari and low-RAM mobile browsers, scrubs private income witnesses from memory immediately after proving, and terminates idle workers to reclaim WASM heap.
  - **Browser ZK Cache (`/zk-cache/`):** Serves precomputed Kimchi SRS, Lagrange basis, and Pickles circuit artifacts from `./cache` (and `ui/dist/zk-cache/` in production builds) into browser `CacheStorage`, bypassing disabled web WASM Lagrange generation and accelerating startup.
- **Deployment Pipeline (`src/deploy.ts`):**
  - Generates gitignored keypairs (`keys/devnet-keys.json`), compiles with filesystem caching (`./cache`), caches signed transactions (`keys/signed-deploy-tx.json`), deploys `IncomeMatcher`, pins the oracle public key, and exports public defaults to `ui/src/config/deployment.ts`.

---

## Project Structure

```text
zk-income-matcher/
├── deploy/
│   └── nginx.conf               # Static UI & /zk-cache Nginx config with COOP/COEP headers
├── docker-compose.yml           # Isolated Nginx container serving ui/dist on 127.0.0.1:5174
├── src/
│   ├── IncomeMatcher.ts         # o1js 3.1.0 zkApp circuit & security constraints
│   ├── IncomeMatcher.test.ts    # Circuit, security, and full Pickles SNARK tests
│   ├── OracleService.ts         # Open Banking salary aggregation & Schnorr signer
│   ├── OracleService.test.ts    # Oracle attestation & tamper-resistance tests
│   ├── proofWorker.ts           # Mobile-aware Web Worker proving engine & cache loader
│   ├── proofWorkerClient.ts     # Main-thread worker lifecycle & progress bridge
│   ├── proofWorker.test.ts      # Worker thread-cap, witness scrubbing & idle tests
│   └── deploy.ts                # Devnet keygen, cached compilation & 2-step deploy script
└── ui/
    ├── vite.config.ts           # COOP/COEP headers & /zk-cache artifact server
    └── src/
        ├── App.tsx              # Landlord / Tenant router & live network status
        ├── config/deployment.ts # Active Devnet contract & RPC defaults
        ├── utils/qrCode.tsx     # Scannable QR code component (qrcode.react)
        └── components/          # Landlord QR generator, Tenant prover & DebugConsole
```

---

## Quick Start

### 1. Install Dependencies

```bash
npm install
npm --prefix ui install
```

### 2. Compile Circuit & Run Test Suite

Running the test suite (or `npm run deploy:devnet`) generates the `./cache` directory required by the browser worker:

```bash
npm test
```

### 3. Build & Run the Web UI

```bash
npm run ui:build
npm run ui:dev
```

- Open `http://localhost:5174/` (or `http://<LAN-IP>:5174/` on your local network).
- Connect **Auro Wallet** switched to **Devnet** (funded with at least `0.2` Testnet MINA for transaction fees).
- *(Optional, dev-only)* To test local attestation signing against the pinned Devnet oracle, add your oracle private key to `ui/.env.local` (gitignored):
  ```env
  VITE_DEV_ORACLE_PRIVATE_KEY=<ORACLE_PRIVATE_KEY>
  ```
  > **Security warning:** Vite embeds `VITE_*` variables directly into the compiled `ui/dist/assets/index-*.js` bundle. Do **not** expose a build created with `ui/.env.local` to the public internet without an authentication gate (such as Cloudflare Access) until signing is moved server-side.

---

## Self-Hosted Production UI (Docker + Nginx)

Build the static bundle (including the ~156 MB `ui/dist/zk-cache/` artifact directory) and launch the isolated Nginx container bound to `127.0.0.1:5174`:

```bash
npm run ui:build
docker compose -f docker-compose.yml up -d
```

- **Cross-Origin Isolation (`SharedArrayBuffer`):** `deploy/nginx.conf` sets `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, and `Cross-Origin-Resource-Policy: cross-origin` across all routes so multi-threaded WASM proving works over HTTPS.
- **Caching Strategy:** `/` and `/zk-cache/manifest.json` use `Cache-Control: no-cache`, `/zk-cache/*` uses `public, max-age=3600`, and hashed `/assets/*` files use `public, max-age=31536000, immutable`.
- **CDN / Cloudflare Tunnel Tip:** Because the `/zk-cache/` artifacts are extensionless binaries, add a CDN Cache Rule for `/zk-cache/*` (excluding `/zk-cache/manifest.json`) with **Eligible for cache** and Browser TTL set to **Respect origin** so repeat visitors pull artifacts from edge cache instead of origin upload bandwidth. Purge cached `/zk-cache/` entries after recompiling `IncomeMatcher`.
- **Public Exposure:** Before opening a reverse proxy or tunnel publicly without an access gate, ensure `ui/.env.local` is removed and rebuild `ui/dist` so no oracle private key is baked into the client bundle.

---

## Deploying Your Own Contract Instance

1. **Generate Deployer, zkApp, and Oracle keypairs** (saved to gitignored `keys/devnet-keys.json`):
   ```bash
   npm run deploy:keygen
   ```
2. **Fund the printed `Deployer Address`** with at least `2.5` Testnet MINA from the [Mina Testnet Faucet](https://faucet.minaprotocol.com/) (select **Devnet**).
3. **Deploy `IncomeMatcher` and pin the Oracle on-chain:**
   ```bash
   npm run deploy:devnet
   ```
4. **Rebuild the UI** to embed your new contract address and oracle key into `ui/src/config/deployment.ts`:
   ```bash
   npm run ui:build && npm run ui:dev
   ```

### Custom RPC Configuration (Optional)

Create a `.env` file in the repository root to override default endpoints or fees:

```env
MINA_NETWORK=devnet
MINA_GRAPHQL_URL=[https://mina-devnet-graphql.aurowallet.com/graphql](https://mina-devnet-graphql.aurowallet.com/graphql)
MINA_ARCHIVE_URL=[https://mina-devnet-archive.aurowallet.com/graphql](https://mina-devnet-archive.aurowallet.com/graphql)
MINA_TX_FEE=0.1
```
