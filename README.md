# ZK-Income Matcher

Privacy-preserving rental affordability verification built on **Mina Protocol** and **o1js** (v3.x / Mesa-compatible). Tenants prove in zero knowledge that their verified monthly income meets or exceeds **3× the landlord's monthly rent threshold** without disclosing their exact salary, bank balance, employer, or transaction history.

---

## Key Features

* **Zero-Knowledge Affordability Circuit (`IncomeMatcher`):** Enforces `monthlyIncome >= rentThreshold * 3` inside an `o1js` `SmartContract` `@method`, keeping `monthlyIncome`, `timestamp`, and the oracle's cryptographic `Signature` strictly as private circuit witnesses.
* **Identity & Replay Protection:** Authenticates the applicant via `this.sender.getAndRequireSignature()` and verifies a Mina `Signature` bound to `(incomeAmount, timestamp, tenantPublicKey)`, preventing signature replay across different wallets or tampered timestamps.
* **Open Banking Oracle Bridge (`OracleService`):** Parses Open Banking account credit feeds, averages verified `SALARY` credits, and signs attestations formatted for direct ingestion by the `IncomeMatcher` circuit.
* **Mobile-First Web Worker Prover (`ProofWorkerEngine` & `ProofWorkerClient`):**
  * Offloads `IncomeMatcher.compile()` and Pickles SNARK proof generation to a background Dedicated Web Worker so the mobile UI stays responsive.
  * Caps WASM Rayon worker threads (`1` on iOS Safari and ≤4 GB RAM mobile Chrome; max `2` on higher-RAM devices) to prevent mobile WebKit/Chrome WASM linear-heap out-of-memory crashes.
  * Caches prover/verifier keys in browser `CacheStorage` and automatically terminates idle workers after a configurable timeout so mobile browsers reclaim `WebAssembly.Memory`.
  * Scrubs private income witnesses and oracle signatures from memory immediately after proof generation.
* **Landlord & Tenant Mobile Web App (`ui/`):**
  * **Landlord Portal:** Set `listingId` and `rentThreshold`, generate a shareable URL and scannable SVG QR code, and inspect live **Verified / Unverified** status via local receipts or Mina GraphQL `VerificationSuccessful` events.
  * **Tenant Portal:** Guided 3-step flow supporting **Auro Wallet** (browser extension and mobile deep link) or an ephemeral **Demo Wallet**, Open Banking attestation signing, live worker stage progress, and an on-screen **Debug Console**.

---

## Architecture

```text
┌───────────────────┐     Shareable URL / QR Code      ┌──────────────────────────┐
│  Landlord Portal  │ ───────────────────────────────▶ │      Tenant Portal       │
│  (rentThreshold,  │   ?mode=tenant&l=1042&r=1500     │  (Auro / Demo Wallet)    │
│    listingId)     │                                  └────────────┬─────────────┘
└─────────▲─────────┘                                               │
          │                                                         ▼
          │                                            ┌──────────────────────────┐
          │                                            │  Open Banking Oracle     │
          │                                            │  Signs (income, ts, pk)  │
          │                                            └────────────┬─────────────┘
          │                                                         │ Private Witness
          │                                                         ▼
          │                                            ┌──────────────────────────┐
          │                                            │  Background Web Worker   │
          │                                            │  IncomeMatcher.prove()   │
          │                                            │  (Scrubs salary & sig)   │
          │                                            └────────────┬─────────────┘
          │                                                         │ ZkappCommand + Proof
          │                                                         ▼
          │        Queries VerificationSuccessful      ┌──────────────────────────┐
          └─────────────────────────────────────────── │  Mina Protocol Network   │
                    (listingId, tenantPublicKey)       │  (IncomeMatcher zkApp)   │
                                                       └──────────────────────────┘
```

---

## Project Structure

```text
zk-income-matcher/
├── src/
│   ├── IncomeMatcher.ts        # o1js SmartContract & @method verifyIncome circuit
│   ├── IncomeMatcher.test.ts   # Circuit constraint & Pickles SNARK proving tests
│   ├── OracleService.ts        # Open Banking parser & Mina cryptographic signer
│   ├── OracleService.test.ts   # Attestation & tampering rejection tests
│   ├── proofWorkerTypes.ts     # Typed Web Worker message & progress protocol
│   ├── proofWorker.ts          # Off-chain prover engine, mobile RAM cap & cache adapter
│   ├── proofWorkerClient.ts    # Main-thread worker controller & idle memory cleanup
│   ├── proofWorker.test.ts     # Worker thread capping, progress & lifecycle tests
│   └── index.ts                # Public library exports
├── ui/
│   ├── src/
│   │   ├── components/
│   │   │   ├── LandlordView.tsx  # Threshold config, QR generator & verification badge
│   │   │   ├── TenantView.tsx    # 3-step wallet, oracle & ZK worker flow
│   │   │   └── DebugConsole.tsx  # Live main/worker telemetry & log exporter
│   │   ├── services/
│   │   │   ├── auroWallet.ts     # Auro Wallet browser/mobile deep-link integration
│   │   │   └── minaVerifier.ts   # On-chain GraphQL event & receipt verification
│   │   ├── utils/
│   │   │   ├── qrCode.tsx        # Zero-dependency Reed-Solomon SVG QR encoder
│   │   │   └── clipboard.ts      # Clipboard API + HTTP fallback helper
│   │   ├── worker/
│   │   │   └── zkWorker.ts       # Dedicated Web Worker entrypoint
│   │   ├── App.tsx
│   │   ├── main.tsx
│   │   └── styles.css
│   ├── index.html
│   ├── tsconfig.json
│   └── vite.config.ts            # Cross-Origin Isolation (COOP/COEP/CORP) middleware
├── package.json
└── tsconfig.json
```

---

## Getting Started

### Prerequisites
* **Node.js** `>= 20`
* **npm** `>= 10`

### 1. Install Dependencies
```bash
npm install
npm --prefix ui install
```

### 2. Compile & Run All Tests
Builds the TypeScript smart contract, oracle, and worker modules, then executes all 12 unit and Pickles SNARK integration tests (`proofsEnabled: true` and `false`):
```bash
npm test
```

### 3. Build & Run the Web Interface
```bash
npm run build
npm run ui:build
npm run ui:dev
```
Vite serves the frontend on port `5174` (`http://localhost:5174`).

---

## Cross-Origin Isolation & `SharedArrayBuffer`

`o1js` WebAssembly proving relies on `SharedArrayBuffer`, which requires `window.crossOriginIsolated === true`. `ui/vite.config.ts` automatically injects the required `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, and `Cross-Origin-Resource-Policy: cross-origin` headers on all responses.

* **Localhost / SSH Tunnel:** Open `http://localhost:5174` (or forward via `ssh -L 5174:localhost:5174 user@host`) for an automatic browser secure context.
* **Mobile Devices (iOS Safari / Android Chrome):** Expose port `5174` over **HTTPS** (such as via a Cloudflare Tunnel) before scanning the Landlord QR code on a phone.
* **LAN IP Testing in Desktop Chrome:** If opening over plain `http://192.168.x.x:5174`, add the origin to `chrome://flags/#unsafely-treat-insecure-origin-as-secure` and fully restart Chrome.

---

## Shareable Link Query Parameters

Landlord verification links support pre-filling listing and Mina network settings via URL query parameters:

| Parameter | Description | Example |
| :--- | :--- | :--- |
| `mode` | Opens directly in `tenant` or `landlord` view | `tenant` |
| `l` | Property `listingId` (`Field`) | `1042` |
| `r` | Monthly `rentThreshold` (`Field`) | `1500` |
| `z` | Deployed `IncomeMatcher` zkApp `PublicKey` | `B62q...` |
| `o` | Trusted Oracle `PublicKey` | `B62q...` |
| `g` | Mina GraphQL endpoint URL (enables live network submission) | `https://...` |

---

## Security Notes

* **Production Oracle Deployment:** `OracleService` includes a deterministic mock fetcher for local testing and CI. In production, host `OracleService` inside an isolated backend service integrated with a regulated Open Banking Account Information Service (AIS) provider (e.g., TrueLayer, Plaid, Yapily) or pair it with a zkTLS / TLSNotary proof so raw banking credentials never touch the oracle.
* **Transaction Signing:** Production frontends should never supply `senderPrivateKey`; delegate transaction signing exclusively to **Auro Wallet** (`window.mina.sendTransaction`).
