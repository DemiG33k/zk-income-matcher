import type { SignedIncomeAttestationJSON } from './OracleService.js';
import type {
  AttestOraclePayload,
  FetchEventsPayload,
  MobileMemoryConfig,
  OnChainVerificationEvent,
  ProofProgressCallback,
  ProveIncomeRequestPayload,
  ProveIncomeResult,
  WorkerDebugLog,
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from './proofWorkerTypes.js';

export interface WorkerLike {
  postMessage(message: WorkerInboundMessage): void;
  terminate(): void;
  onmessage: ((event: { data: WorkerOutboundMessage }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
}

export interface ProofWorkerClientOptions {
  workerFactory: () => WorkerLike;
  memoryConfig?: MobileMemoryConfig;
  onProgress?: ProofProgressCallback;
  onDebugLog?: (log: WorkerDebugLog) => void;
}

export class ProofWorkerClient {
  private readonly workerFactory: () => WorkerLike;
  private readonly memoryConfig: MobileMemoryConfig;
  private readonly defaultOnProgress?: ProofProgressCallback;
  private readonly onDebugLog?: (log: WorkerDebugLog) => void;

  private worker: WorkerLike | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private reqCounter = 0;

  private pending = new Map<
    string,
    {
      resolve: (msg: WorkerOutboundMessage) => void;
      reject: (err: Error) => void;
      onProgress?: ProofProgressCallback;
    }
  >();

  constructor(options: ProofWorkerClientOptions) {
    this.workerFactory = options.workerFactory;
    this.memoryConfig = {
      idleTimeoutMs: 60_000,
      useBrowserCache: true,
      ...options.memoryConfig,
    };
    this.defaultOnProgress = options.onProgress;
    this.onDebugLog = options.onDebugLog;
  }

  get isWorkerAlive(): boolean {
    return this.worker !== null;
  }

  private nextRequestId(): string {
    this.reqCounter += 1;
    return `zk_req_${Date.now()}_${this.reqCounter}`;
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const timeout = this.memoryConfig.idleTimeoutMs ?? 0;
    if (timeout > 0 && this.pending.size === 0 && this.worker) {
      this.idleTimer = setTimeout(() => {
        this.releaseMemory();
      }, timeout);
    }
  }

  private ensureWorker(): WorkerLike {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.worker) {
      return this.worker;
    }

    const w = this.workerFactory();
    w.onmessage = (event) => {
      const msg = event.data;
      if (msg.type === 'DEBUG') {
        this.onDebugLog?.(msg.log);
        return;
      }
      if (msg.type === 'PROGRESS') {
        const entry = this.pending.get(msg.event.requestId);
        entry?.onProgress?.(msg.event);
        this.defaultOnProgress?.(msg.event);
        return;
      }

      const entry = this.pending.get(msg.requestId);
      if (!entry) return;
      this.pending.delete(msg.requestId);
      this.resetIdleTimer();

      if (msg.type === 'ERROR') {
        entry.reject(new Error(`[${msg.stage}] ${msg.error}`));
      } else {
        entry.resolve(msg);
      }
    };

    w.onerror = (err) => {
      console.error('[ZK Worker Error]', err);
      const detail =
        (err as { error?: Error }).error?.stack ||
        err.message ||
        'Web Worker crashed';
      const failure = new Error(detail);
      for (const [, entry] of this.pending) {
        entry.reject(failure);
      }
      this.pending.clear();
      this.releaseMemory();
    };

    this.worker = w;
    w.postMessage({
      type: 'INIT',
      requestId: this.nextRequestId(),
      config: this.memoryConfig,
    });
    return w;
  }

  private sendRequest(
    buildMessage: (requestId: string) => WorkerInboundMessage,
    onProgress?: ProofProgressCallback
  ): Promise<WorkerOutboundMessage> {
    const requestId = this.nextRequestId();
    const w = this.ensureWorker();

    return new Promise<WorkerOutboundMessage>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject, onProgress });
      w.postMessage(buildMessage(requestId));
    });
  }

  async createDemoWallet(): Promise<{ publicKey: string; privateKey: string }> {
    const res = await this.sendRequest((requestId) => ({
      type: 'CREATE_DEMO_WALLET',
      requestId,
    }));
    if (res.type !== 'DEMO_WALLET_CREATED') {
      throw new Error(`Unexpected worker response: ${res.type}`);
    }
    return { publicKey: res.publicKey, privateKey: res.privateKey };
  }

  async attestOracle(
    payload: AttestOraclePayload
  ): Promise<SignedIncomeAttestationJSON> {
    const res = await this.sendRequest((requestId) => ({
      type: 'ATTEST_ORACLE',
      requestId,
      payload,
    }));
    if (res.type !== 'ORACLE_ATTESTED') {
      throw new Error(`Unexpected worker response: ${res.type}`);
    }
    return res.attestation;
  }

  async compile(onProgress?: ProofProgressCallback): Promise<{
    verificationKeyHash: string;
    compileDurationMs: number;
  }> {
    const res = await this.sendRequest(
      (requestId) => ({
        type: 'COMPILE',
        requestId,
        config: this.memoryConfig,
      }),
      onProgress
    );
    if (res.type !== 'COMPILED') {
      throw new Error(`Unexpected worker response: ${res.type}`);
    }
    return {
      verificationKeyHash: res.verificationKeyHash,
      compileDurationMs: res.compileDurationMs,
    };
  }

  async fetchVerificationEvents(
    payload: FetchEventsPayload,
    onProgress?: ProofProgressCallback
  ): Promise<OnChainVerificationEvent[]> {
    const res = await this.sendRequest(
      (requestId) => ({
        type: 'FETCH_EVENTS',
        requestId,
        payload,
      }),
      onProgress
    );
    if (res.type !== 'EVENTS_FETCHED') {
      throw new Error(`Unexpected worker response: ${res.type}`);
    }
    return res.events;
  }

  async generateProof(
    payload: ProveIncomeRequestPayload,
    onProgress?: ProofProgressCallback
  ): Promise<ProveIncomeResult> {
    const res = await this.sendRequest(
      (requestId) => ({
        type: 'PROVE_INCOME',
        requestId,
        payload,
      }),
      onProgress
    );
    if (res.type !== 'PROVED') {
      throw new Error(`Unexpected worker response: ${res.type}`);
    }
    return res.result;
  }

  async submitSignedTransaction(
    signedTransactionJson: string,
    graphqlUrl?: string,
    onProgress?: ProofProgressCallback
  ): Promise<string> {
    const res = await this.sendRequest(
      (requestId) => ({
        type: 'SUBMIT_TX',
        requestId,
        payload: { signedTransactionJson, graphqlUrl },
      }),
      onProgress
    );
    if (res.type !== 'SUBMITTED') {
      throw new Error(`Unexpected worker response: ${res.type}`);
    }
    return res.transactionHash;
  }

  async proveSignAndSubmit(
    payload: ProveIncomeRequestPayload,
    signWithWallet: (provedTransactionJson: string) => Promise<string>,
    onProgress?: ProofProgressCallback
  ): Promise<ProveIncomeResult & { transactionHash: string }> {
    const proved = await this.generateProof(
      { ...payload, autoSubmit: false },
      onProgress
    );
    const signedTransactionJson = await signWithWallet(proved.transactionJson);
    const transactionHash = await this.submitSignedTransaction(
      signedTransactionJson,
      payload.graphqlUrl,
      onProgress
    );
    return {
      ...proved,
      transactionHash,
    };
  }

  releaseMemory(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}
