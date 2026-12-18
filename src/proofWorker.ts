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
  VerificationSuccessfulEvent,
} from './IncomeMatcher.js';
import { OracleService } from './OracleService.js';
import type {
  FetchEventsPayload,
  MobileMemoryConfig,
  OnChainVerificationEvent,
  ProofProgressStage,
  ProveIncomeRequestPayload,
  SubmitTransactionPayload,
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from './proofWorkerTypes.js';

export interface WorkerMessageTarget {
  postMessage(message: WorkerOutboundMessage): void;
}

const UNSIGNED_INT_RE = /^\d+$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_UINT64 = (1n << 64n) - 1n;

function parseUnsignedUInt64(raw: string, label: string): UInt64 {
  if (!UNSIGNED_INT_RE.test(raw)) {
    throw new Error(`Invalid ${label}: expected unsigned integer string`);
  }
  const value = BigInt(raw);
  if (value > MAX_UINT64) {
    throw new Error(`${label} exceeds UInt64 maximum`);
  }
  return UInt64.from(value);
}

function validateGraphqlUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const isLoopback =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error(`Blocked insecure GraphQL endpoint protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

async function verifySha256Hex(
  bytes: Uint8Array,
  expectedHex: string
): Promise<boolean> {
  const normalized = expectedHex.toLowerCase();
  if (!SHA256_HEX_RE.test(normalized)) return false;

  const subtle = (
    (globalThis as Record<string, unknown>).crypto as
      | {
          subtle?: {
            digest(alg: string, data: ArrayBuffer): Promise<ArrayBuffer>;
          };
        }
      | undefined
  )?.subtle;
  if (!subtle) return false;

  const exactBuffer =
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
      ? bytes.buffer
      : bytes.slice().buffer;

  const digest = new Uint8Array(await subtle.digest('SHA-256', exactBuffer));
  let hex = '';
  for (const byte of digest) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex === normalized;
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
  sha256?: string;
}

async function createBrowserCacheAdapter(
  cacheName: string
): Promise<Cache | undefined> {
  const globals = globalThis as Record<string, unknown>;
  const cachesApi = globals.caches as
    | {
        open(name: string): Promise<{
          match(
            req: string
          ): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | undefined>;
          put(req: string, res: unknown): Promise<void>;
          delete?(req: string): Promise<boolean>;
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

  if (fetchFn && origin && origin !== 'null') {
    try {
      const manifestRes = await fetchFn(`${origin}/zk-cache/manifest.json`);
      if (manifestRes.ok) {
        const entries = (await manifestRes.json()) as ZkCacheManifestEntry[];
        let loaded = 0;

        for (const entry of entries) {
          if (!entry.sha256 || !SHA256_HEX_RE.test(entry.sha256.toLowerCase())) {
            console.warn(
              `[zk-cache] Skipping ${entry.persistentId}: missing or invalid SHA-256 digest in manifest`
            );
            continue;
          }

          const key = `/${entry.persistentId}/${entry.uniqueId}`;

          if (cacheStorage) {
            const cachedRes = await cacheStorage.match(key).catch(() => undefined);
            if (cachedRes) {
              const cachedBuf = await cachedRes.arrayBuffer().catch(() => undefined);
              if (cachedBuf) {
                const cachedBytes = new Uint8Array(cachedBuf);
                if (await verifySha256Hex(cachedBytes, entry.sha256)) {
                  memoryMap.set(key, cachedBytes);
                  loaded++;
                  continue;
                }
                console.warn(
                  `[zk-cache] SHA-256 mismatch in CacheStorage for ${entry.persistentId}; evicting`
                );
                await cacheStorage.delete?.(key).catch(() => undefined);
              }
            }
          }

          const cacheBust = entry.sha256.slice(0, 16);
          const fileRes = await fetchFn(
            `${origin}/zk-cache/${encodeURIComponent(entry.persistentId)}?v=${cacheBust}`
          );
          if (!fileRes.ok) {
            console.warn(
              `[zk-cache] Failed to fetch ${entry.persistentId} (HTTP ${fileRes.status})`
            );
            continue;
          }
          const bytes = new Uint8Array(await fileRes.arrayBuffer());
          if (!(await verifySha256Hex(bytes, entry.sha256))) {
            console.warn(
              `[zk-cache] SHA-256 verification failed for downloaded ${entry.persistentId}; ignoring`
            );
            continue;
          }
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

        console.log(
          `[zk-cache] Ready: ${loaded}/${entries.length} SHA-256 verified artifacts loaded.`
        );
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
      // Keep runtime-generated entries in memory only; CacheStorage stores manifest-verified artifacts.
      const key = `/${persistentId}/${uniqueId}`;
      memoryMap.set(key, data.slice());
    },
  };
}

export class ProofWorkerEngine {
  private readonly target: WorkerMessageTarget;
  private compilePromise: Promise<{ hash: string; durationMs: number }> | null =
    null;
  private cachedVkHash: string | null = null;
  private workersConfigured = false;
  private allowDemoWallet = false;
  private configuredNetworkKey: string | null = null;
  private localChain: Awaited<ReturnType<typeof Mina.LocalBlockchain>> | null = null;
  private deployedLocalZkApps = new Set<string>();
  private activeLocalZkApp?: PublicKey;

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
    if (config?.allowDemoWallet !== undefined) {
      this.allowDemoWallet = config.allowDemoWallet;
    }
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
              config?.cacheName ?? 'zk-income-matcher-v2'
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

  private async ensureNetwork(
    graphqlUrl: string | undefined,
    proofsEnabled: boolean,
    senderPublicKey: PublicKey,
    zkAppPublicKey: PublicKey,
    oraclePublicKey: PublicKey,
    allowLocalSimulation: boolean
  ): Promise<void> {
    if (graphqlUrl) {
      const safeUrl = validateGraphqlUrl(graphqlUrl);
      if (this.configuredNetworkKey?.split('|')[0] !== safeUrl) {
        const Network = Mina.Network({ mina: safeUrl });
        Mina.setActiveInstance(Network);
        this.configuredNetworkKey = `${safeUrl}|`;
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
      this.activeLocalZkApp = undefined;
      return;
    }

    if (!allowLocalSimulation) {
      throw new Error(
        'Missing graphqlUrl: local blockchain simulation is disabled.'
      );
    }

    if (!this.localChain) {
      this.localChain = await Mina.LocalBlockchain({ proofsEnabled });
      Mina.setActiveInstance(this.localChain);
    }

    const faucet = this.localChain.testAccounts[0];
    const cacheKey = `${zkAppPublicKey.toBase58()}:${oraclePublicKey.toBase58()}`;

    if (!this.deployedLocalZkApps.has(cacheKey)) {
      const zkAppPriv = PrivateKey.random();
      const adminPriv = PrivateKey.random();
      const targetAddr = zkAppPriv.toPublicKey();
      const setupTx = await Mina.transaction(faucet, async () => {
        const fundSender = AccountUpdate.createSigned(faucet);
        fundSender.send({
          to: senderPublicKey,
          amount: UInt64.from(10_000_000_000),
        });
        AccountUpdate.fundNewAccount(faucet, 2);
        const zkApp = new IncomeMatcher(targetAddr);
        await zkApp.deploy();
        await zkApp.initialize(oraclePublicKey, adminPriv.toPublicKey());
      });
      await setupTx.prove();
      await setupTx.sign([faucet.key, zkAppPriv]).send();

      this.deployedLocalZkApps.add(cacheKey);
      this.activeLocalZkApp = targetAddr;
    }
  }

  async fetchVerificationEvents(
    requestId: string,
    payload: FetchEventsPayload
  ): Promise<void> {
    const startedAt = Date.now();
    try {
      const safeGraphql = validateGraphqlUrl(payload.graphqlUrl);
      const safeArchive = validateGraphqlUrl(payload.archiveUrl);
      const networkKey = `${safeGraphql}|${safeArchive}`;
      if (this.configuredNetworkKey !== networkKey) {
        Mina.setActiveInstance(
          Mina.Network({ mina: safeGraphql, archive: safeArchive })
        );
        this.configuredNetworkKey = networkKey;
      }

      this.emitProgress(
        requestId,
        'Fetching Events',
        40,
        'Querying Mina archive node for VerificationSuccessful events...',
        startedAt
      );

      const zkApp = new IncomeMatcher(PublicKey.fromBase58(payload.zkAppAddress));
      const rawEvents = await zkApp.fetchEvents();

      const events: OnChainVerificationEvent[] = rawEvents
        .filter((ev) => ev.type === 'VerificationSuccessful')
        .map((ev) => {
          const data = ev.event.data as unknown as VerificationSuccessfulEvent;
          const txInfo = (
            ev.event as unknown as {
              transactionInfo?: { transactionHash?: string };
            }
          ).transactionInfo;
          return {
            listingId: data.listingId.toString(),
            tenantPublicKey: data.tenantPublicKey.toBase58(),
            rentThreshold: data.rentThreshold.toString(),
            minTimestamp: data.minTimestamp.toString(),
            oracleVersion: data.oracleVersion.toString(),
            transactionHash: txInfo?.transactionHash ?? '',
            blockHeight: ev.blockHeight.toString(),
          };
        });

      this.emitProgress(
        requestId,
        'Completed',
        100,
        `Loaded ${events.length} on-chain verification event(s).`,
        startedAt
      );

      this.target.postMessage({
        type: 'EVENTS_FETCHED',
        requestId,
        events,
      });
    } catch (err) {
      this.target.postMessage({
        type: 'ERROR',
        requestId,
        stage: 'Fetching Events',
        error: err instanceof Error ? err.message : String(err),
      });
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
        typeof (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated ===
          'boolean' &&
        !(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated
      ) {
        throw new Error(
          'crossOriginIsolated is false. Open via http://localhost:5174 or HTTPS to enable o1js SharedArrayBuffer.'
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
      const rentThreshold = parseUnsignedUInt64(
        payload.rentThreshold,
        'rentThreshold (pence)'
      );
      if (!UNSIGNED_INT_RE.test(payload.listingId)) {
        throw new Error('Invalid listingId: expected unsigned integer string');
      }
      const listingId = Field(payload.listingId);
      const minTimestamp = parseUnsignedUInt64(
        payload.minTimestamp ?? '0',
        'minTimestamp'
      );

      const senderPublicKey = payload.feePayerPublicKey
        ? PublicKey.fromBase58(payload.feePayerPublicKey)
        : attestation.payload.tenantPublicKey;

      await this.ensureNetwork(
        payload.graphqlUrl,
        proofsEnabled,
        senderPublicKey,
        requestedZkApp,
        attestation.oraclePublicKey,
        payload.allowLocalSimulation === true
      );
      const zkAppPublicKey = payload.graphqlUrl
        ? requestedZkApp
        : (this.activeLocalZkApp ?? requestedZkApp);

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
      const fee = payload.fee ? parseUnsignedUInt64(payload.fee, 'fee') : undefined;

      const tx = await Mina.transaction(
        fee ? { sender: senderPublicKey, fee } : senderPublicKey,
        async () => {
          await zkApp.verifyIncome(
            rentThreshold,
            listingId,
            minTimestamp,
            witness
          );
        }
      );
      await tx.prove();

      if (payload.senderPrivateKey) {
        tx.sign([PrivateKey.fromBase58(payload.senderPrivateKey)]);
      }
      const transactionJson = tx.toJSON();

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
      this.target.postMessage({
        type: 'ERROR',
        requestId,
        stage: currentStage,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      // Clear payload object references after use (does not erase immutable JS strings from heap).
      payload.attestation.monthlyIncome = '0';
      payload.attestation.nonce = '0';
      payload.attestation.signature = '';
    }
  }

  async submitTransaction(
    requestId: string,
    payload: SubmitTransactionPayload
  ): Promise<void> {
    const startedAt = Date.now();
    try {
      if (
        typeof (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated ===
          'boolean' &&
        !(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated
      ) {
        throw new Error(
          'crossOriginIsolated is false. Open via http://localhost:5174 or HTTPS to enable o1js SharedArrayBuffer.'
        );
      }
      this.emitProgress(
        requestId,
        'Submitting Transaction',
        90,
        'Submitting signed zero-knowledge transaction...',
        startedAt
      );
      if (payload.graphqlUrl) {
        const safeUrl = validateGraphqlUrl(payload.graphqlUrl);
        if (this.configuredNetworkKey?.split('|')[0] !== safeUrl) {
          Mina.setActiveInstance(Mina.Network({ mina: safeUrl }));
          this.configuredNetworkKey = `${safeUrl}|`;
        }
      }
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
        if (!this.allowDemoWallet) {
          this.target.postMessage({
            type: 'ERROR',
            requestId: msg.requestId,
            stage: 'Initializing Worker',
            error: 'Demo wallet generation is disabled in production builds.',
          });
          break;
        }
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
        this.target.postMessage({
          type: 'ERROR',
          requestId: msg.requestId,
          stage: 'Initializing Worker',
          error:
            'Browser-side oracle signing is disabled; fetch attestations from the server-side oracle.',
        });
        break;
      }
      case 'PROVE_INCOME':
        await this.proveIncome(msg.requestId, msg.payload);
        break;
      case 'SUBMIT_TX':
        await this.submitTransaction(msg.requestId, msg.payload);
        break;
      case 'FETCH_EVENTS':
        await this.fetchVerificationEvents(msg.requestId, msg.payload);
        break;
      case 'DISPOSE':
        this.compilePromise = null;
        this.cachedVkHash = null;
        this.localChain = null;
        this.deployedLocalZkApps.clear();
        this.activeLocalZkApp = undefined;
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
