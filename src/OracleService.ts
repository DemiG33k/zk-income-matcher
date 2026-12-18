import { Field, PrivateKey, PublicKey, Signature, Struct, UInt64 } from 'o1js';
import {
  ATTESTATION_DOMAIN,
  PrivateIncomeWitness,
} from './IncomeMatcher.js';

export type PayFrequency =
  | 'MONTHLY'
  | 'FOUR_WEEKLY'
  | 'FORTNIGHTLY'
  | 'WEEKLY';

export interface OpenBankingTransaction {
  transactionId: string;
  bookingDate: string; // ISO date string (YYYY-MM-DD or ISO-8601)
  amount: number; // Major currency units (e.g. 2500.50), max 2 decimal places
  currency: string;
  creditDebitIndicator: 'Credit' | 'Debit';
  category: 'SALARY' | 'TRANSFER' | 'EXPENSE';
  description: string;
  frequency?: PayFrequency;
}

export interface OpenBankingApiResponse {
  provider: string;
  consentId: string;
  accountId: string;
  ownerTenantPublicKey: string;
  fetchedAt: string;
  transactions: OpenBankingTransaction[];
}

export type OpenBankingFetcher = (
  accountId: string,
  tenantPublicKey: PublicKey
) => Promise<OpenBankingApiResponse>;

export class OracleIncomePayload extends Struct({
  monthlyIncome: UInt64, // Integer pence (e.g. £2,500.50 = 250050)
  timestamp: UInt64, // Unix epoch ms issued
  expiresAt: UInt64, // Unix epoch ms expiry upper bound
  nonce: Field, // Random 248-bit field nonce
  tenantPublicKey: PublicKey,
}) {}

export interface SignedIncomeAttestationJSON {
  monthlyIncome: string;
  timestamp: string;
  expiresAt: string;
  nonce: string;
  tenantPublicKey: string;
  signature: string;
  oraclePublicKey: string;
}

export interface SignedIncomeAttestation {
  payload: OracleIncomePayload;
  signature: Signature;
  oraclePublicKey: PublicKey;
}

export interface OracleServiceOptions {
  fetcher?: OpenBankingFetcher;
  providerName?: string;
  expectedCurrency?: string;
  lookbackDays?: number;
  defaultTtlMs?: number;
}

const DEFAULT_LOOKBACK_DAYS = 90;
const DEFAULT_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MS_PER_DAY = 86_400_000;
const MAX_UINT64 = (1n << 64n) - 1n;
const UNSIGNED_INT_RE = /^\d+$/;

function generateNonce(): Field {
  const bytes = new Uint8Array(31); // 248 bits < Pallas scalar/base field modulus
  globalThis.crypto.getRandomValues(bytes);
  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }
  return Field(value);
}

function toPence(amount: number, transactionId: string): bigint {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    throw new Error(
      `Invalid salary amount for transaction ${transactionId}: ${String(amount)}`
    );
  }
  const scaled = amount * 100;
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) > 1e-6) {
    throw new Error(
      `Salary amount has more than 2 decimal places for transaction ${transactionId}: ${amount}`
    );
  }
  if (!Number.isSafeInteger(rounded) || rounded <= 0) {
    throw new Error(
      `Salary amount out of safe integer pence range for transaction ${transactionId}`
    );
  }
  return BigInt(rounded);
}

function normalizeToMonthlyPence(
  pence: bigint,
  frequency: PayFrequency = 'MONTHLY'
): bigint {
  switch (frequency) {
    case 'MONTHLY':
      return pence;
    case 'FOUR_WEEKLY':
      return (pence * 13n) / 12n;
    case 'FORTNIGHTLY':
      return (pence * 26n) / 12n;
    case 'WEEKLY':
      return (pence * 52n) / 12n;
    default: {
      const exhaustive: never = frequency;
      throw new Error(`Unsupported pay frequency: ${String(exhaustive)}`);
    }
  }
}

export function incomePayloadToSignatureFields(
  payload: OracleIncomePayload
): Field[] {
  return [
    ATTESTATION_DOMAIN,
    payload.monthlyIncome.value,
    payload.timestamp.value,
    payload.expiresAt.value,
    payload.nonce,
    ...payload.tenantPublicKey.toFields(),
  ];
}

function parseUnsignedUInt64(value: string, label: string): UInt64 {
  if (!UNSIGNED_INT_RE.test(value)) {
    throw new Error(`Invalid ${label}: expected unsigned integer string`);
  }
  const n = BigInt(value);
  if (n > MAX_UINT64) {
    throw new Error(`${label} exceeds UInt64 maximum`);
  }
  return UInt64.from(n);
}

export class OracleService {
  private readonly oraclePrivateKey: PrivateKey;
  private readonly fetcher?: OpenBankingFetcher;
  private readonly expectedCurrency: string;
  private readonly lookbackDays: number;
  private readonly defaultTtlMs: number;
  readonly providerName: string;

  constructor(oraclePrivateKey: PrivateKey, options?: OracleServiceOptions) {
    this.oraclePrivateKey = oraclePrivateKey;
    this.fetcher = options?.fetcher;
    this.providerName = options?.providerName ?? 'UK-OpenBanking-AIS-v3.1';
    this.expectedCurrency = (options?.expectedCurrency ?? 'GBP').toUpperCase();
    this.lookbackDays = options?.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
    this.defaultTtlMs = options?.defaultTtlMs ?? DEFAULT_TTL_MS;

    if (!Number.isFinite(this.lookbackDays) || this.lookbackDays <= 0) {
      throw new Error('lookbackDays must be a positive number');
    }
    if (!Number.isInteger(this.defaultTtlMs) || this.defaultTtlMs <= 0) {
      throw new Error('defaultTtlMs must be a positive integer');
    }
  }

  get publicKey(): PublicKey {
    return this.oraclePrivateKey.toPublicKey();
  }

  async fetchOpenBankingData(
    accountId: string,
    tenantPublicKey: PublicKey
  ): Promise<OpenBankingApiResponse> {
    if (!accountId || !accountId.trim()) {
      throw new Error('accountId is required');
    }
    if (!this.fetcher) {
      throw new Error(
        'Open Banking fetcher is not configured (fail-closed: mock fallback is disabled).'
      );
    }

    const response = await this.fetcher(accountId, tenantPublicKey);

    if (response.accountId !== accountId) {
      throw new Error(
        `Account binding mismatch: expected ${accountId}, received ${response.accountId}`
      );
    }
    if (response.ownerTenantPublicKey !== tenantPublicKey.toBase58()) {
      throw new Error(
        'Tenant binding mismatch: Open Banking account does not belong to this tenant public key'
      );
    }

    return response;
  }

  extractVerifiedMonthlyIncomePence(
    response: OpenBankingApiResponse,
    referenceTimeMs: bigint | number = Date.now()
  ): bigint {
    const refMs = Number(referenceTimeMs);
    if (!Number.isFinite(refMs) || refMs <= 0) {
      throw new Error('Invalid referenceTimeMs');
    }
    const minDateMs = refMs - this.lookbackDays * MS_PER_DAY;
    const maxDateMs = refMs + MS_PER_DAY; // Allow up to 1 day timezone/posting skew

    const seenIds = new Set<string>();
    const normalizedMonthlyPence: bigint[] = [];

    for (const tx of response.transactions) {
      if (tx.creditDebitIndicator !== 'Credit' || tx.category !== 'SALARY') {
        continue;
      }
      if (!tx.transactionId || seenIds.has(tx.transactionId)) {
        throw new Error(
          `Duplicate or missing SALARY transactionId: ${String(tx.transactionId)}`
        );
      }
      if (tx.currency.toUpperCase() !== this.expectedCurrency) {
        continue;
      }

      const bookingMs = Date.parse(tx.bookingDate);
      if (!Number.isFinite(bookingMs)) {
        throw new Error(
          `Invalid bookingDate for SALARY transaction ${tx.transactionId}: ${tx.bookingDate}`
        );
      }
      if (bookingMs < minDateMs || bookingMs > maxDateMs) {
        continue;
      }

      const pence = toPence(tx.amount, tx.transactionId);
      const monthlyPence = normalizeToMonthlyPence(pence, tx.frequency);
      if (monthlyPence > MAX_UINT64) {
        throw new Error(
          `Normalized monthly income exceeds UInt64 for transaction ${tx.transactionId}`
        );
      }

      seenIds.add(tx.transactionId);
      normalizedMonthlyPence.push(monthlyPence);
    }

    if (normalizedMonthlyPence.length === 0) {
      throw new Error(
        `No verified ${this.expectedCurrency} SALARY credit transactions found within the last ${this.lookbackDays} days`
      );
    }

    normalizedMonthlyPence.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const mid = Math.floor(normalizedMonthlyPence.length / 2);
    if (normalizedMonthlyPence.length % 2 === 1) {
      return normalizedMonthlyPence[mid];
    }
    return (normalizedMonthlyPence[mid - 1] + normalizedMonthlyPence[mid]) / 2n;
  }

  createSignedPayload(
    monthlyIncomePence: bigint | UInt64,
    tenantPublicKey: PublicKey,
    options?: {
      timestampMs?: bigint | number;
      ttlMs?: bigint | number;
      nonce?: Field;
    }
  ): SignedIncomeAttestation {
    const incomeUInt64 =
      monthlyIncomePence instanceof UInt64
        ? monthlyIncomePence
        : (() => {
            if (monthlyIncomePence < 0n || monthlyIncomePence > MAX_UINT64) {
              throw new Error('monthlyIncomePence out of UInt64 range');
            }
            return UInt64.from(monthlyIncomePence);
          })();

    const tsBig = BigInt(options?.timestampMs ?? Date.now());
    const ttlBig = BigInt(options?.ttlMs ?? this.defaultTtlMs);
    if (tsBig <= 0n || tsBig > MAX_UINT64) {
      throw new Error('Invalid timestampMs');
    }
    if (ttlBig <= 0n || tsBig + ttlBig > MAX_UINT64) {
      throw new Error('Invalid ttlMs');
    }

    const payload = new OracleIncomePayload({
      monthlyIncome: incomeUInt64,
      timestamp: UInt64.from(tsBig),
      expiresAt: UInt64.from(tsBig + ttlBig),
      nonce: options?.nonce ?? generateNonce(),
      tenantPublicKey,
    });

    const signature = Signature.create(
      this.oraclePrivateKey,
      incomePayloadToSignatureFields(payload)
    );

    return {
      payload,
      signature,
      oraclePublicKey: this.publicKey,
    };
  }

  async attestFromOpenBanking(
    accountId: string,
    tenantPublicKey: PublicKey,
    options?: {
      timestampMs?: bigint | number;
      ttlMs?: bigint | number;
      nonce?: Field;
    }
  ): Promise<SignedIncomeAttestation> {
    const timestampMs = options?.timestampMs ?? Date.now();
    const response = await this.fetchOpenBankingData(
      accountId,
      tenantPublicKey
    );
    const verifiedMonthlyPence = this.extractVerifiedMonthlyIncomePence(
      response,
      timestampMs
    );
    return this.createSignedPayload(verifiedMonthlyPence, tenantPublicKey, {
      timestampMs,
      ttlMs: options?.ttlMs,
      nonce: options?.nonce,
    });
  }

  static verifyAttestation(
    attestation: SignedIncomeAttestation,
    expectedOraclePublicKey?: PublicKey,
    options?: { nowMs?: bigint | number }
  ): boolean {
    if (
      expectedOraclePublicKey &&
      attestation.oraclePublicKey.toBase58() !==
        expectedOraclePublicKey.toBase58()
    ) {
      return false;
    }

    const ts = attestation.payload.timestamp.toBigInt();
    const expiresAt = attestation.payload.expiresAt.toBigInt();
    if (expiresAt <= ts) {
      return false;
    }
    if (options?.nowMs !== undefined && BigInt(options.nowMs) > expiresAt) {
      return false;
    }

    return attestation.signature
      .verify(
        attestation.oraclePublicKey,
        incomePayloadToSignatureFields(attestation.payload)
      )
      .toBoolean();
  }

  static toPrivateIncomeWitness(
    attestation: SignedIncomeAttestation
  ): PrivateIncomeWitness {
    return new PrivateIncomeWitness({
      monthlyIncome: attestation.payload.monthlyIncome,
      timestamp: attestation.payload.timestamp,
      expiresAt: attestation.payload.expiresAt,
      nonce: attestation.payload.nonce,
      oracleSignature: attestation.signature,
    });
  }

  static serialize(
    attestation: SignedIncomeAttestation
  ): SignedIncomeAttestationJSON {
    return {
      monthlyIncome: attestation.payload.monthlyIncome.toString(),
      timestamp: attestation.payload.timestamp.toString(),
      expiresAt: attestation.payload.expiresAt.toString(),
      nonce: attestation.payload.nonce.toString(),
      tenantPublicKey: attestation.payload.tenantPublicKey.toBase58(),
      signature: attestation.signature.toBase58(),
      oraclePublicKey: attestation.oraclePublicKey.toBase58(),
    };
  }

  static deserialize(
    json: SignedIncomeAttestationJSON
  ): SignedIncomeAttestation {
    const monthlyIncome = parseUnsignedUInt64(
      json.monthlyIncome,
      'monthlyIncome'
    );
    const timestamp = parseUnsignedUInt64(json.timestamp, 'timestamp');
    const expiresAt = parseUnsignedUInt64(json.expiresAt, 'expiresAt');
    if (expiresAt.toBigInt() <= timestamp.toBigInt()) {
      throw new Error('Attestation expiresAt must be greater than timestamp');
    }
    if (!UNSIGNED_INT_RE.test(json.nonce)) {
      throw new Error('Invalid nonce: expected unsigned integer string');
    }

    return {
      payload: new OracleIncomePayload({
        monthlyIncome,
        timestamp,
        expiresAt,
        nonce: Field(json.nonce),
        tenantPublicKey: PublicKey.fromBase58(json.tenantPublicKey),
      }),
      signature: Signature.fromBase58(json.signature),
      oraclePublicKey: PublicKey.fromBase58(json.oraclePublicKey),
    };
  }
}
