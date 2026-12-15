import { Field, PrivateKey, PublicKey, Signature, Struct } from 'o1js';
import { PrivateIncomeWitness } from './IncomeMatcher.js';

export interface OpenBankingTransaction {
  transactionId: string;
  bookingDate: string;
  amount: number;
  currency: string;
  creditDebitIndicator: 'Credit' | 'Debit';
  category: 'SALARY' | 'TRANSFER' | 'EXPENSE';
  description: string;
}

export interface OpenBankingApiResponse {
  provider: string;
  consentId: string;
  accountId: string;
  fetchedAt: string;
  transactions: OpenBankingTransaction[];
}

export type OpenBankingFetcher = (
  accountId: string
) => Promise<OpenBankingApiResponse>;

export class OracleIncomePayload extends Struct({
  incomeAmount: Field,
  timestamp: Field,
  tenantPublicKey: PublicKey,
}) {}

export interface SignedIncomeAttestationJSON {
  incomeAmount: string;
  timestamp: string;
  tenantPublicKey: string;
  signature: string;
  oraclePublicKey: string;
}

export interface SignedIncomeAttestation {
  payload: OracleIncomePayload;
  signature: Signature;
  oraclePublicKey: PublicKey;
}

export class OracleService {
  private readonly oraclePrivateKey: PrivateKey;
  private readonly fetcher?: OpenBankingFetcher;
  private readonly providerName: string;

  constructor(
    oraclePrivateKey: PrivateKey,
    options?: { fetcher?: OpenBankingFetcher; providerName?: string }
  ) {
    this.oraclePrivateKey = oraclePrivateKey;
    this.fetcher = options?.fetcher;
    this.providerName = options?.providerName ?? 'UK-OpenBanking-AIS-v3.1';
  }

  get publicKey(): PublicKey {
    return this.oraclePrivateKey.toPublicKey();
  }

  async fetchOpenBankingData(
    accountId: string,
    mockMonthlyIncome = 5000
  ): Promise<OpenBankingApiResponse> {
    if (this.fetcher) {
      return await this.fetcher(accountId);
    }

    return {
      provider: this.providerName,
      consentId: `consent_${accountId}`,
      accountId,
      fetchedAt: new Date().toISOString(),
      transactions: [
        {
          transactionId: 'tx_sal_001',
          bookingDate: '2026-11-01',
          amount: mockMonthlyIncome,
          currency: 'GBP',
          creditDebitIndicator: 'Credit',
          category: 'SALARY',
          description: 'BACS PAYROLL CREDIT',
        },
        {
          transactionId: 'tx_sal_002',
          bookingDate: '2026-12-01',
          amount: mockMonthlyIncome,
          currency: 'GBP',
          creditDebitIndicator: 'Credit',
          category: 'SALARY',
          description: 'BACS PAYROLL CREDIT',
        },
        {
          transactionId: 'tx_exp_003',
          bookingDate: '2026-12-05',
          amount: 120,
          currency: 'GBP',
          creditDebitIndicator: 'Debit',
          category: 'EXPENSE',
          description: 'UTILITY DIRECT DEBIT',
        },
      ],
    };
  }

  extractVerifiedMonthlyIncome(response: OpenBankingApiResponse): bigint {
    const salaryCredits = response.transactions.filter(
      (tx) =>
        tx.creditDebitIndicator === 'Credit' &&
        tx.category === 'SALARY' &&
        Number.isInteger(tx.amount) &&
        tx.amount > 0
    );

    if (salaryCredits.length === 0) {
      throw new Error('No verified SALARY credit transactions found');
    }

    const total = salaryCredits.reduce(
      (sum, tx) => sum + BigInt(tx.amount),
      0n
    );
    return total / BigInt(salaryCredits.length);
  }

  createSignedPayload(
    incomeAmount: bigint | number | Field,
    tenantPublicKey: PublicKey,
    timestampMs: bigint | number = Date.now()
  ): SignedIncomeAttestation {
    const payload = new OracleIncomePayload({
      incomeAmount: Field(incomeAmount),
      timestamp: Field(timestampMs),
      tenantPublicKey,
    });

    const signature = Signature.create(
      this.oraclePrivateKey,
      OracleIncomePayload.toFields(payload)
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
    options?: { mockMonthlyIncome?: number; timestampMs?: bigint | number }
  ): Promise<SignedIncomeAttestation> {
    const response = await this.fetchOpenBankingData(
      accountId,
      options?.mockMonthlyIncome
    );
    const verifiedMonthlyIncome = this.extractVerifiedMonthlyIncome(response);
    return this.createSignedPayload(
      verifiedMonthlyIncome,
      tenantPublicKey,
      options?.timestampMs
    );
  }

  static verifyAttestation(
    attestation: SignedIncomeAttestation,
    expectedOraclePublicKey?: PublicKey
  ): boolean {
    if (
      expectedOraclePublicKey &&
      attestation.oraclePublicKey.toBase58() !==
        expectedOraclePublicKey.toBase58()
    ) {
      return false;
    }

    return attestation.signature
      .verify(
        attestation.oraclePublicKey,
        OracleIncomePayload.toFields(attestation.payload)
      )
      .toBoolean();
  }

  static toPrivateIncomeWitness(
    attestation: SignedIncomeAttestation
  ): PrivateIncomeWitness {
    return new PrivateIncomeWitness({
      monthlyIncome: attestation.payload.incomeAmount,
      timestamp: attestation.payload.timestamp,
      oracleSignature: attestation.signature,
    });
  }

  static serialize(
    attestation: SignedIncomeAttestation
  ): SignedIncomeAttestationJSON {
    return {
      incomeAmount: attestation.payload.incomeAmount.toString(),
      timestamp: attestation.payload.timestamp.toString(),
      tenantPublicKey: attestation.payload.tenantPublicKey.toBase58(),
      signature: attestation.signature.toBase58(),
      oraclePublicKey: attestation.oraclePublicKey.toBase58(),
    };
  }

  static deserialize(
    json: SignedIncomeAttestationJSON
  ): SignedIncomeAttestation {
    return {
      payload: new OracleIncomePayload({
        incomeAmount: Field(json.incomeAmount),
        timestamp: Field(json.timestamp),
        tenantPublicKey: PublicKey.fromBase58(json.tenantPublicKey),
      }),
      signature: Signature.fromBase58(json.signature),
      oraclePublicKey: PublicKey.fromBase58(json.oraclePublicKey),
    };
  }
}
