import {
  AccountUpdate,
  Cache,
  Field,
  fetchAccount,
  Mina,
  PrivateKey,
  PublicKey,
  UInt64,
  setNumberOfWorkers,
} from 'o1js';
import {
  IncomeMatcher,
  clearPrivateIncomeWitness,
  withPrivateIncomeWitness,
} from './IncomeMatcher.js';
import { OracleService } from './OracleService.js';
import type {
  MobileMemoryConfig,
  ProofProgressStage,
  ProveIncomeRequestPayload,
  SubmitTransactionPayload,
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from './proofWorkerTypes.js';

export interface WorkerMessageTarget {
  postMessage(message: WorkerOutboundMessage): void;
}

export function resolveMobileWorkerCount(
  override?: number,
  env?: { userAgent?: string; deviceMemory?: number; hardwareConcurrency?: number }
): number {
  if (override !== undefined && override >= 1) {
    return Math.floor(override);
  }

  const nav = (globalThis as Record<string, unknown>).navigator as
    | { userAgent?: string; deviceMemory?: number; hardwareConcurrency?: number }
    | undefined;

  const ua = env?.userAgent ?? nav?.userAgent ?? '';
  const deviceMemory = env?.deviceMemory ?? nav?.deviceMemory;
  const cores = env?.hardwareConcurrency ?? nav?.hardwareConcurrency ?? 2;

  const isMobileSafari =
    /iPhone|iPad|iPod/i.test(ua) ||
    (/Safari/i.test(ua) && !/Chrome|CriOS|Android/i.test(ua));
  const isMobile = isMobileSafari || /Android|Mobile/i.test(ua);

  if (isMobileSafari || (deviceMemory !== undefined && deviceMemory <= 4)) {
    return 1;
  }
  if (isMobile) {
    return Math.min(2, Math.max(1, Math.floor(cores / 2)));
  }
  return Math.min(2, Math.max(1, cores));
}

export function getEstimatedHeapMB(): number | undefined {
  const perf = (globalThis as Record<string, unknown>).performance as
    | { memory?: { usedJSHeapSize?: number } }
    | undefined;
  const used = perf?.memory?.usedJSHeapSize;
  return typeof used === 'number'
    ? Math.round((used / (1024 * 1024)) * 10) / 10
    : undefined;
}

export function signProvedTransaction(
  provedTransactionJson: string,
  signerKey: PrivateKey
): string {
  const tx = Mina.Transaction.fromJSON(JSON.parse(provedTransactionJson));
  const rawTx = tx.transaction as {
    feePayer: { lazyAuthorization?: { kind: 'lazy-signature' } };
    accountUpdates: Array<{
      body: { authorizationKind: { isSigned: { toBoolean(): boolean } } };
      lazyAuthorization?: { kind: 'lazy-signature' };
    }>;
  };
  rawTx.feePayer.lazyAuthorization = { kind: 'lazy-signature' };
  for (const au of rawTx.accountUpdates) {
    if (au.body.authorizationKind.isSigned.toBoolean()) {
      au.lazyAuthorization = { kind: 'lazy-signature' };
    }
  }
  tx.sign([signerKey]);
  return tx.toJSON();
}

interface ZkCacheManifestEntry {
  persistentId: string;
  uniqueId: string;
  size?: number;
}

async function createBrowserCacheAdapter(
  cacheName: string
): Promise<Cache | undefined> {
  const globals = globalThis as Record<string, unknown>;
  const cachesApi = globals.caches as
    | {
        open(name: string): Promise<{
          keys(): Promise<Array<{ url: string }>>;
          match(
            req: string
          ): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | undefined>;
          put(req: string, res: unknown): Promise<void>;
        }>;
      }
    | undefined;
  const ResponseCtor = globals.Response as
    | (new (
        body: Uint8Array,
        init?: { headers?: Record<string, string> }
      ) => unknown)
    | undefined;
  const fetchFn = globals.fetch as
    | ((input: string) => Promise<{
        ok: boolean;
        status: number;
        json(): Promise<unknown>;
        arrayBuffer(): Promise<ArrayBuffer>;
      }>)
    | undefined;
  const origin = (globals.location as { origin?: string } | undefined)?.origin;

  if (!cachesApi && !origin) {
    return undefined;
  }

  const memoryMap = new Map<string, Uint8Array>();
  const cacheStorage = cachesApi
    ? await cachesApi.open(cacheName).catch(() => undefined)
    : undefined;

  if (cacheStorage) {
    const requests = await cacheStorage.keys().catch(() => []);
    for (const req of requests) {
      const pathname = new URL(req.url).pathname;
      const res = await cacheStorage.match(pathname).catch(() => undefined);
      if (res) {
        const buf = await res.arrayBuffer().catch(() => undefined);
        if (buf) memoryMap.set(pathname, new Uint8Array(buf));
      }
    }
  }

  if (fetchFn && origin && origin !== 'null') {
    try {
      const manifestRes = await fetchFn(`${origin}/zk-cache/manifest.json`);
      if (manifestRes.ok) {
        const entries = (await manifestRes.json()) as ZkCacheManifestEntry[];
        let loaded = 0;
        for (const entry of entries) {
          const key = `/${entry.persistentId}/${entry.uniqueId}`;
          if (memoryMap.has(key)) {
            loaded++;
            continue;
          }
          const fileRes = await fetchFn(
            `${origin}/zk-cache/${encodeURIComponent(entry.persistentId)}`
          );
          if (!fileRes.ok) {
            console.warn(
              `[zk-cache] Failed to fetch ${entry.persistentId} (HTTP ${fileRes.status})`
            );
            continue;
          }
          const bytes = new Uint8Array(await fileRes.arrayBuffer());
          memoryMap.set(key, bytes);
          loaded++;
          if (cacheStorage && ResponseCtor) {
            await cacheStorage
              .put(
                key,
                new ResponseCtor(bytes.slice(), {
                  headers: { 'Content-Type': 'application/octet-stream' },
                })
              )
              .catch(() => undefined);
          }
        }
        console.log(`[zk-cache] Ready: ${loaded}/${entries.length} artifacts loaded.`);
      } else {
        console.warn(
          `[zk-cache] manifest.json unavailable (HTTP ${manifestRes.status}).`
        );
      }
    } catch (err) {
      console.warn('[zk-cache] Preload error:', err);
    }
  }

  return {
    canWrite: true,
    debug: false,
    read({ persistentId, uniqueId }) {
      const key = `/${persistentId}/${uniqueId}`;
      const hit = memoryMap.get(key);
      if (!hit) {
        console.warn('[zk-cache] MISS:', key);
      }
      return hit;
    },
    write({ persistentId, uniqueId }, data) {
      const key = `/${persistentId}/${uniqueId}`;
      const copy = data.slice();
      memoryMap.set(key, copy);
      if (cacheStorage && ResponseCtor) {
        void cacheStorage
          .put(
            key,
            new ResponseCtor(copy.slice(), {
              headers: { 'Content-Type': 'application/octet-stream' },
            })
          )
          .catch(() => undefined);
      }
    },
  };
}

export class ProofWorkerEngine {
  private readonly target: WorkerMessageTarget;
  private compilePromise: Promise<{ hash: string; durationMs: number }> | null =
    null;
  private cachedVkHash: string | null = null;
  private workersConfigured = false;
  private configuredNetworkUrl: string | null = null;

  constructor(target: WorkerMessageTarget) {
    this.target = target;
  }

  private emitProgress(
    requestId: string,
    stage: ProofProgressStage,
    progress: number,
    message: string,
    startedAt: number
  ): void {
    this.target.postMessage({
      type: 'PROGRESS',
      event: {
        requestId,
        stage,
        progress,
        message,
        elapsedMs: Date.now() - startedAt,
        estimatedHeapMB: getEstimatedHeapMB(),
      },
    });
  }

  configureMemory(config?: MobileMemoryConfig): void {
    if (this.workersConfigured && config?.maxWasmWorkers === undefined) {
      return;
    }
    const workerCount = resolveMobileWorkerCount(config?.maxWasmWorkers);
    setNumberOfWorkers(workerCount);
    this.workersConfigured = true;
  }

  async ensureCompiled(
    requestId: string,
    startedAt: number,
    config?: MobileMemoryConfig
  ): Promise<{ hash: string; durationMs: number }> {
    this.configureMemory(config);

    if (this.cachedVkHash) {
      return { hash: this.cachedVkHash, durationMs: 0 };
    }

    if (!this.compilePromise) {
      this.compilePromise = (async () => {
        const t0 = Date.now();
        this.emitProgress(
          requestId,
          'Compiling Circuit',
          15,
          'Compiling IncomeMatcher Pickles circuit in background worker...',
          startedAt
        );

        const useCache = config?.useBrowserCache ?? true;
        const cache = useCache
          ? await createBrowserCacheAdapter(
              config?.cacheName ?? 'zk-income-matcher-v1'
            )
          : undefined;

        const { verificationKey } = await IncomeMatcher.compile(
          cache ? { cache } : undefined
        );
        this.cachedVkHash = verificationKey.hash.toString();
        return { hash: this.cachedVkHash, durationMs: Date.now() - t0 };
      })().catch((err) => {
        this.compilePromise = null;
        throw err;
      });
    }

    return await this.compilePromise;
  }

  private localChain: Awaited<ReturnType<typeof Mina.LocalBlockchain>> | null = null;
  private deployedLocalZkApps = new Set<string>();

  private async ensureNetwork(
    graphqlUrl: string | undefined,
    proofsEnabled: boolean,
    senderPublicKey: PublicKey,
    zkAppPublicKey: PublicKey,
    oraclePublicKey: PublicKey
  ): Promise<void> {
    if (graphqlUrl) {
      if (this.configuredNetworkUrl !== graphqlUrl) {
        const Network = Mina.Network({ mina: graphqlUrl });
        Mina.setActiveInstance(Network);
        this.configuredNetworkUrl = graphqlUrl;
      }
      await fetchAccount({ publicKey: zkAppPublicKey });
      await fetchAccount({ publicKey: senderPublicKey });
      return;
    }

    let accountExistsOnActiveInstance = false;
    try {
      Mina.getAccount(zkAppPublicKey);
      accountExistsOnActiveInstance = true;
    } catch {
      accountExistsOnActiveInstance = false;
    }

    if (accountExistsOnActiveInstance) {
      (this as unknown as { activeLocalZkApp?: PublicKey }).activeLocalZkApp = undefined;
      return;
    }

    if (!this.localChain) {
      this.localChain = await Mina.LocalBlockchain({ proofsEnabled });
      Mina.setActiveInstance(this.localChain);
    }

    const faucet = this.localChain.testAccounts[0];
    const zkAppKeyBase58 = `${zkAppPublicKey.toBase58()}:${oraclePublicKey.toBase58()}`;

    if (!this.deployedLocalZkApps.has(zkAppKeyBase58)) {
      const zkAppPriv = PrivateKey.random();
      const targetAddr = zkAppPriv.toPublicKey();
      // Fund sender and deploy a local IncomeMatcher instance
      const setupTx = await Mina.transaction(faucet, async () => {
        const fundSender = AccountUpdate.createSigned(faucet);
        fundSender.send({ to: senderPublicKey, amount: UInt64.from(10_000_000_000) });
        AccountUpdate.fundNewAccount(faucet, 2);
        const zkApp = new IncomeMatcher(targetAddr);
        await zkApp.deploy();
      });
      await setupTx.prove();
      await setupTx.sign([faucet.key, zkAppPriv]).send();

      const initTx = await Mina.transaction(faucet, async () => {
        const zkApp = new IncomeMatcher(targetAddr);
        await zkApp.initOracle(oraclePublicKey);
      });
      await initTx.prove();
      await initTx.sign([faucet.key]).send();
      this.deployedLocalZkApps.add(zkAppKeyBase58);
      (this as unknown as { activeLocalZkApp: PublicKey }).activeLocalZkApp = targetAddr;
    }
  }

  async proveIncome(
    requestId: string,
    payload: ProveIncomeRequestPayload
  ): Promise<void> {
    const startedAt = Date.now();
    let currentStage: ProofProgressStage = 'Initializing Worker';

    try {
      if (
        typeof (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === 'boolean' &&
        !(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated
      ) {
        throw new Error(
          'crossOriginIsolated is false on plain LAN HTTP. Open via http://localhost:5174 (SSH tunnel) or an HTTPS URL to enable o1js SharedArrayBuffer.'
        );
      }
      this.emitProgress(
        requestId,
        'Initializing Worker',
        5,
        'Preparing mobile ZK prover runtime...',
        startedAt
      );

      const proofsEnabled = payload.proofsEnabled ?? true;
      let compileDurationMs = 0;
      let verificationKeyHash: string | undefined;

      if (proofsEnabled) {
        currentStage = 'Compiling Circuit';
        const compiled = await this.ensureCompiled(requestId, startedAt);
        compileDurationMs = compiled.durationMs;
        verificationKeyHash = compiled.hash;
      }

      const requestedZkApp = PublicKey.fromBase58(payload.zkAppAddress);
      const attestation = OracleService.deserialize(payload.attestation);
      const senderPublicKey = payload.feePayerPublicKey
        ? PublicKey.fromBase58(payload.feePayerPublicKey)
        : attestation.payload.tenantPublicKey;

      await this.ensureNetwork(
        payload.graphqlUrl,
        proofsEnabled,
        senderPublicKey,
        requestedZkApp,
        attestation.oraclePublicKey
      );
      const zkAppPublicKey = payload.graphqlUrl
        ? requestedZkApp
        : ((this as unknown as { activeLocalZkApp?: PublicKey }).activeLocalZkApp ?? requestedZkApp);

      if (payload.graphqlUrl) {
        currentStage = 'Fetching Account';
        this.emitProgress(
          requestId,
          'Fetching Account',
          40,
          'Syncing zkApp and tenant account state...',
          startedAt
        );
        await fetchAccount({ publicKey: zkAppPublicKey });
        await fetchAccount({ publicKey: senderPublicKey });
      }

      currentStage = 'Generating Proof';
      this.emitProgress(
        requestId,
        'Generating Proof',
        55,
        'Generating zero-knowledge income proof off-chain...',
        startedAt
      );

      const proveStart = Date.now();
      const witness = OracleService.toPrivateIncomeWitness(attestation);
      const zkApp = new IncomeMatcher(zkAppPublicKey);
      const fee = payload.fee ? UInt64.from(payload.fee) : undefined;

      const transactionJson = await withPrivateIncomeWitness(
        witness,
        async () => {
          const tx = await Mina.transaction(
            fee ? { sender: senderPublicKey, fee } : senderPublicKey,
            async () => {
              await zkApp.verifyIncome(
                Field(payload.rentThreshold),
                Field(payload.listingId),
                Field(payload.minTimestamp ?? '0')
              );
            }
          );
          await tx.prove();

          if (payload.senderPrivateKey) {
            tx.sign([PrivateKey.fromBase58(payload.senderPrivateKey)]);
          }
          return tx.toJSON();
        }
      );

      payload.attestation.incomeAmount = '0';
      payload.attestation.signature = '';
      clearPrivateIncomeWitness();

      const proveDurationMs = Date.now() - proveStart;
      let transactionHash: string | undefined;

      if (payload.autoSubmit && payload.senderPrivateKey) {
        currentStage = 'Submitting Transaction';
        this.emitProgress(
          requestId,
          'Submitting Transaction',
          90,
          'Broadcasting proved transaction to Mina network...',
          startedAt
        );
        const sent = await Mina.Transaction.fromJSON(
          JSON.parse(transactionJson)
        ).send();
        transactionHash = sent.hash;
      }

      currentStage = 'Completed';
      this.emitProgress(
        requestId,
        'Completed',
        100,
        'Zero-knowledge proof ready.',
        startedAt
      );

      this.target.postMessage({
        type: 'PROVED',
        requestId,
        result: {
          transactionJson,
          verificationKeyHash,
          transactionHash,
          compileDurationMs,
          proveDurationMs,
        },
      });
    } catch (err) {
      clearPrivateIncomeWitness();
      this.target.postMessage({
        type: 'ERROR',
        requestId,
        stage: currentStage,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async submitTransaction(
    requestId: string,
    payload: SubmitTransactionPayload
  ): Promise<void> {
    const startedAt = Date.now();
    try {
      if (
        typeof (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === 'boolean' &&
        !(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated
      ) {
        throw new Error(
          'crossOriginIsolated is false on plain LAN HTTP. Open via http://localhost:5174 (SSH tunnel) or an HTTPS URL to enable o1js SharedArrayBuffer.'
        );
      }
      this.emitProgress(
        requestId,
        'Submitting Transaction',
        90,
        'Submitting signed zero-knowledge transaction...',
        startedAt
      );
      if (payload.graphqlUrl && this.configuredNetworkUrl !== payload.graphqlUrl) { Mina.setActiveInstance(Mina.Network({ mina: payload.graphqlUrl })); this.configuredNetworkUrl = payload.graphqlUrl; }
      const tx = Mina.Transaction.fromJSON(
        JSON.parse(payload.signedTransactionJson)
      );
      const pending = await tx.send();

      this.emitProgress(
        requestId,
        'Completed',
        100,
        'Transaction submitted to Mina network.',
        startedAt
      );
      this.target.postMessage({
        type: 'SUBMITTED',
        requestId,
        transactionHash: pending.hash,
      });
    } catch (err) {
      this.target.postMessage({
        type: 'ERROR',
        requestId,
        stage: 'Submitting Transaction',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async handleMessage(msg: WorkerInboundMessage): Promise<void> {
    switch (msg.type) {
      case 'INIT':
        this.configureMemory(msg.config);
        break;
      case 'COMPILE': {
        const startedAt = Date.now();
        try {
          const { hash, durationMs } = await this.ensureCompiled(
            msg.requestId,
            startedAt,
            msg.config
          );
          this.target.postMessage({
            type: 'COMPILED',
            requestId: msg.requestId,
            verificationKeyHash: hash,
            compileDurationMs: durationMs,
          });
        } catch (err) {
          this.target.postMessage({
            type: 'ERROR',
            requestId: msg.requestId,
            stage: 'Compiling Circuit',
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case 'CREATE_DEMO_WALLET': {
        const key = PrivateKey.random();
        this.target.postMessage({
          type: 'DEMO_WALLET_CREATED',
          requestId: msg.requestId,
          publicKey: key.toPublicKey().toBase58(),
          privateKey: key.toBase58(),
        });
        break;
      }
      case 'ATTEST_ORACLE': {
        try {
          const oracleKey = msg.payload.oraclePrivateKey
            ? PrivateKey.fromBase58(msg.payload.oraclePrivateKey)
            : PrivateKey.random();
          const oracle = new OracleService(oracleKey);
          const signed = await oracle.attestFromOpenBanking(
            msg.payload.accountId,
            PublicKey.fromBase58(msg.payload.tenantPublicKey),
            { mockMonthlyIncome: msg.payload.mockMonthlyIncome }
          );
          this.target.postMessage({
            type: 'ORACLE_ATTESTED',
            requestId: msg.requestId,
            attestation: OracleService.serialize(signed),
          });
        } catch (err) {
          this.target.postMessage({
            type: 'ERROR',
            requestId: msg.requestId,
            stage: 'Initializing Worker',
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case 'PROVE_INCOME':
        await this.proveIncome(msg.requestId, msg.payload);
        break;
      case 'SUBMIT_TX':
        await this.submitTransaction(msg.requestId, msg.payload);
        break;
      case 'DISPOSE':
        clearPrivateIncomeWitness();
        this.compilePromise = null;
        this.cachedVkHash = null;
        this.target.postMessage({
          type: 'DISPOSED',
          requestId: msg.requestId,
        });
        break;
    }
  }
}

const workerGlobal = globalThis as unknown as {
  document?: unknown;
  postMessage?: (message: WorkerOutboundMessage) => void;
  onmessage?: ((ev: { data: WorkerInboundMessage }) => void) | null;
};

if (
  typeof workerGlobal.document === 'undefined' &&
  typeof workerGlobal.postMessage === 'function'
) {
  const engine = new ProofWorkerEngine({
    postMessage: (message) => workerGlobal.postMessage!(message),
  });
  workerGlobal.onmessage = (event) => {
    void engine.handleMessage(event.data);
  };
}
