import type { SignedIncomeAttestationJSON } from './OracleService.js';

export type ProofProgressStage =
  | 'Initializing Worker'
  | 'Compiling Circuit'
  | 'Fetching Account'
  | 'Fetching Events'
  | 'Generating Proof'
  | 'Submitting Transaction'
  | 'Completed'
  | 'Error';

export interface ProofProgressEvent {
  requestId: string;
  stage: ProofProgressStage;
  progress: number;
  message: string;
  elapsedMs: number;
  estimatedHeapMB?: number;
}

export type ProofProgressCallback = (event: ProofProgressEvent) => void;

export interface MobileMemoryConfig {
  maxWasmWorkers?: number;
  useBrowserCache?: boolean;
  cacheName?: string;
  idleTimeoutMs?: number;
  allowDemoWallet?: boolean;
}

export interface ProveIncomeRequestPayload {
  attestation: SignedIncomeAttestationJSON;
  zkAppAddress: string;
  rentThreshold: string; // Integer pence (e.g. "150000" for £1,500.00)
  listingId: string;
  minTimestamp?: string;
  feePayerPublicKey?: string;
  fee?: string;
  graphqlUrl?: string;
  proofsEnabled?: boolean;
  senderPrivateKey?: string;
  autoSubmit?: boolean;
  allowLocalSimulation?: boolean;
}

export interface SubmitTransactionPayload {
  signedTransactionJson: string;
  graphqlUrl?: string;
}

export interface FetchEventsPayload {
  zkAppAddress: string;
  graphqlUrl: string;
  archiveUrl: string;
}

export interface OnChainVerificationEvent {
  listingId: string;
  tenantPublicKey: string;
  rentThreshold: string; // Integer pence
  minTimestamp: string; // Unix epoch ms
  oracleVersion: string;
  transactionHash: string;
  blockHeight: string;
}

/** @deprecated Browser-side oracle signing is disabled; use the server-side oracle API. */
export interface AttestOraclePayload {
  accountId: string;
  tenantPublicKey: string;
  mockMonthlyIncome: number;
  oraclePrivateKey?: string;
}

export type WorkerInboundMessage =
  | {
      type: 'INIT';
      requestId: string;
      config?: MobileMemoryConfig;
    }
  | {
      type: 'COMPILE';
      requestId: string;
      config?: MobileMemoryConfig;
    }
  | {
      type: 'CREATE_DEMO_WALLET';
      requestId: string;
    }
  | {
      type: 'ATTEST_ORACLE';
      requestId: string;
      payload: AttestOraclePayload;
    }
  | {
      type: 'PROVE_INCOME';
      requestId: string;
      payload: ProveIncomeRequestPayload;
    }
  | {
      type: 'SUBMIT_TX';
      requestId: string;
      payload: SubmitTransactionPayload;
    }
  | {
      type: 'FETCH_EVENTS';
      requestId: string;
      payload: FetchEventsPayload;
    }
  | {
      type: 'DISPOSE';
      requestId: string;
    };

export interface ProveIncomeResult {
  transactionJson: string;
  verificationKeyHash?: string;
  transactionHash?: string;
  compileDurationMs: number;
  proveDurationMs: number;
}

export interface WorkerDebugLog {
  source: 'worker' | 'main';
  level: 'info' | 'warn' | 'error';
  message: string;
  stack?: string;
  timestamp: string;
}

export type WorkerOutboundMessage =
  | {
      type: 'DEBUG';
      log: WorkerDebugLog;
    }
  | {
      type: 'PROGRESS';
      event: ProofProgressEvent;
    }
  | {
      type: 'COMPILED';
      requestId: string;
      verificationKeyHash: string;
      compileDurationMs: number;
    }
  | {
      type: 'DEMO_WALLET_CREATED';
      requestId: string;
      publicKey: string;
      privateKey: string;
    }
  | {
      type: 'ORACLE_ATTESTED';
      requestId: string;
      attestation: SignedIncomeAttestationJSON;
    }
  | {
      type: 'PROVED';
      requestId: string;
      result: ProveIncomeResult;
    }
  | {
      type: 'SUBMITTED';
      requestId: string;
      transactionHash: string;
    }
  | {
      type: 'EVENTS_FETCHED';
      requestId: string;
      events: OnChainVerificationEvent[];
    }
  | {
      type: 'DISPOSED';
      requestId: string;
    }
  | {
      type: 'ERROR';
      requestId: string;
      stage: ProofProgressStage;
      error: string;
    };
