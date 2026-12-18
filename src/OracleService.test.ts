import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AccountUpdate, Field, Mina, PrivateKey, UInt64 } from 'o1js';
import {
  OracleIncomePayload,
  OracleService,
  SignedIncomeAttestation,
} from './OracleService.js';
import {
  IncomeMatcher,
  VerificationSuccessfulEvent,
} from './IncomeMatcher.js';

const FIXED_TS = 1797624000000n; // 2026-12-18

describe('OracleService', () => {
  const oracleKey = PrivateKey.random();
  const tenantKey = PrivateKey.random();
  const tenantPublicKey = tenantKey.toPublicKey();

  it('fails closed when no Open Banking fetcher is configured', async () => {
    const oracleWithoutFetcher = new OracleService(oracleKey);
    await assert.rejects(
      async () =>
        await oracleWithoutFetcher.attestFromOpenBanking(
          'acc_uk_001',
          tenantPublicKey
        ),
      /fail-closed/
    );
  });

  it('enforces accountId and tenant public key bindings', async () => {
    const mismatchAccount = new OracleService(oracleKey, {
      fetcher: async () => ({
        provider: 'TestBank',
        consentId: 'c1',
        accountId: 'different_account',
        ownerTenantPublicKey: tenantPublicKey.toBase58(),
        fetchedAt: '2026-12-18T12:00:00Z',
        transactions: [],
      }),
    });
    await assert.rejects(
      async () =>
        await mismatchAccount.attestFromOpenBanking('acc_uk_001', tenantPublicKey),
      /Account binding mismatch/
    );

    const mismatchTenant = new OracleService(oracleKey, {
      fetcher: async (accountId) => ({
        provider: 'TestBank',
        consentId: 'c1',
        accountId,
        ownerTenantPublicKey: PrivateKey.random().toPublicKey().toBase58(),
        fetchedAt: '2026-12-18T12:00:00Z',
        transactions: [],
      }),
    });
    await assert.rejects(
      async () =>
        await mismatchTenant.attestFromOpenBanking('acc_uk_001', tenantPublicKey),
      /Tenant binding mismatch/
    );
  });

  it('computes median in integer pence, resists bonus spikes, ignores non-GBP/stale credits, and serializes cleanly', async () => {
    const oracle = new OracleService(oracleKey, {
      fetcher: async (accountId, tenantPk) => ({
        provider: 'TrueLayer',
        consentId: 'consent_99',
        accountId,
        ownerTenantPublicKey: tenantPk.toBase58(),
        fetchedAt: '2026-12-18T12:00:00Z',
        transactions: [
          {
            transactionId: 'sal_1',
            bookingDate: '2026-10-01',
            amount: 3200.5,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'SALARY',
            description: 'PAYROLL',
          },
          {
            transactionId: 'sal_2',
            bookingDate: '2026-11-01',
            amount: 3200.5,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'SALARY',
            description: 'PAYROLL',
          },
          {
            transactionId: 'sal_bonus',
            bookingDate: '2026-12-01',
            amount: 15000,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'SALARY',
            description: 'ONE-OFF BONUS',
          },
          {
            transactionId: 'sal_old',
            bookingDate: '2026-01-01',
            amount: 99999,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'SALARY',
            description: 'STALE (>90d)',
          },
          {
            transactionId: 'sal_usd',
            bookingDate: '2026-12-02',
            amount: 99999,
            currency: 'USD',
            creditDebitIndicator: 'Credit',
            category: 'SALARY',
            description: 'WRONG CURRENCY',
          },
          {
            transactionId: 'xfer_1',
            bookingDate: '2026-12-03',
            amount: 9999,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'TRANSFER',
            description: 'IGNORED',
          },
        ],
      }),
    });

    const att = await oracle.attestFromOpenBanking('acc_uk_001', tenantPublicKey, {
      timestampMs: FIXED_TS,
    });

    assert.equal(att.payload.monthlyIncome.toBigInt(), 320050n);
    assert.equal(att.payload.timestamp.toBigInt(), FIXED_TS);
    assert.ok(att.payload.expiresAt.toBigInt() > FIXED_TS);
    assert.equal(
      OracleService.verifyAttestation(att, oracle.publicKey, {
        nowMs: FIXED_TS + 1000n,
      }),
      true
    );
    assert.equal(
      OracleService.verifyAttestation(att, oracle.publicKey, {
        nowMs: att.payload.expiresAt.toBigInt() + 1n,
      }),
      false
    );

    const restored = OracleService.deserialize(OracleService.serialize(att));
    assert.equal(
      OracleService.verifyAttestation(restored, oracle.publicKey),
      true
    );
  });

  it('normalizes weekly/four-weekly pay frequencies and rejects duplicate IDs or >2 decimals', async () => {
    const weeklyOracle = new OracleService(oracleKey, {
      fetcher: async (accountId, tenantPk) => ({
        provider: 'TestBank',
        consentId: 'c_weekly',
        accountId,
        ownerTenantPublicKey: tenantPk.toBase58(),
        fetchedAt: '2026-12-18T12:00:00Z',
        transactions: [
          {
            transactionId: 'w1',
            bookingDate: '2026-12-10',
            amount: 1000,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'SALARY',
            description: 'WEEKLY PAY',
            frequency: 'WEEKLY',
          },
        ],
      }),
    });
    const weeklyAtt = await weeklyOracle.attestFromOpenBanking(
      'acc_w',
      tenantPublicKey,
      { timestampMs: FIXED_TS }
    );
    // (100000 * 52) / 12 = 433333n pence (£4,333.33)
    assert.equal(weeklyAtt.payload.monthlyIncome.toBigInt(), 433333n);

    const dupOracle = new OracleService(oracleKey, {
      fetcher: async (accountId, tenantPk) => ({
        provider: 'TestBank',
        consentId: 'c_dup',
        accountId,
        ownerTenantPublicKey: tenantPk.toBase58(),
        fetchedAt: '2026-12-18T12:00:00Z',
        transactions: [
          {
            transactionId: 'dup',
            bookingDate: '2026-11-01',
            amount: 4000,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'SALARY',
            description: 'PAYROLL',
          },
          {
            transactionId: 'dup',
            bookingDate: '2026-12-01',
            amount: 4000,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'SALARY',
            description: 'PAYROLL',
          },
        ],
      }),
    });
    await assert.rejects(
      async () =>
        await dupOracle.attestFromOpenBanking('acc_dup', tenantPublicKey, {
          timestampMs: FIXED_TS,
        }),
      /Duplicate/
    );

    const subPennyOracle = new OracleService(oracleKey, {
      fetcher: async (accountId, tenantPk) => ({
        provider: 'TestBank',
        consentId: 'c_sub',
        accountId,
        ownerTenantPublicKey: tenantPk.toBase58(),
        fetchedAt: '2026-12-18T12:00:00Z',
        transactions: [
          {
            transactionId: 'p1',
            bookingDate: '2026-12-01',
            amount: 4000.123,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'SALARY',
            description: 'PAYROLL',
          },
        ],
      }),
    });
    await assert.rejects(
      async () =>
        await subPennyOracle.attestFromOpenBanking('acc_sub', tenantPublicKey, {
          timestampMs: FIXED_TS,
        }),
      /2 decimal places/
    );
  });

  it('rejects signatures when any field or oracle key is tampered with', async () => {
    const mkOracle = (k: PrivateKey) =>
      new OracleService(k, {
        fetcher: async (accountId, tenantPk) => ({
          provider: 'TestBank',
          consentId: 'c_t',
          accountId,
          ownerTenantPublicKey: tenantPk.toBase58(),
          fetchedAt: '2026-12-18T12:00:00Z',
          transactions: [
            {
              transactionId: 't1',
              bookingDate: '2026-12-01',
              amount: 5200,
              currency: 'GBP',
              creditDebitIndicator: 'Credit',
              category: 'SALARY',
              description: 'PAYROLL',
            },
          ],
        }),
      });

    const oracle = mkOracle(oracleKey);
    const valid = await oracle.attestFromOpenBanking(
      'acc_uk_001',
      tenantPublicKey,
      { timestampMs: FIXED_TS }
    );

    const tampered: SignedIncomeAttestation[] = [
      {
        ...valid,
        payload: new OracleIncomePayload({
          ...valid.payload,
          monthlyIncome: UInt64.from(850000n),
        }),
      },
      {
        ...valid,
        payload: new OracleIncomePayload({
          ...valid.payload,
          timestamp: UInt64.from(FIXED_TS + 1000n),
        }),
      },
      {
        ...valid,
        payload: new OracleIncomePayload({
          ...valid.payload,
          expiresAt: valid.payload.expiresAt.add(UInt64.from(1)),
        }),
      },
      {
        ...valid,
        payload: new OracleIncomePayload({
          ...valid.payload,
          nonce: valid.payload.nonce.add(Field(1)),
        }),
      },
      {
        ...valid,
        payload: new OracleIncomePayload({
          ...valid.payload,
          tenantPublicKey: PrivateKey.random().toPublicKey(),
        }),
      },
    ];

    for (const candidate of tampered) {
      assert.equal(OracleService.verifyAttestation(candidate), false);
    }

    const rogueAtt = await mkOracle(PrivateKey.random()).attestFromOpenBanking(
      'acc_uk_001',
      tenantPublicKey,
      { timestampMs: FIXED_TS }
    );
    assert.equal(
      OracleService.verifyAttestation(rogueAtt, oracle.publicKey),
      false
    );
  });

  it('integrates end-to-end inside IncomeMatcher circuit', async () => {
    const Local = await Mina.LocalBlockchain({ proofsEnabled: false });
    Mina.setActiveInstance(Local);
    const [deployer, applicant] = Local.testAccounts;

    const oracle = new OracleService(oracleKey, {
      fetcher: async (accountId, tenantPk) => ({
        provider: 'TestBank',
        consentId: 'c_e2e',
        accountId,
        ownerTenantPublicKey: tenantPk.toBase58(),
        fetchedAt: '2026-12-18T12:00:00Z',
        transactions: [
          {
            transactionId: 'e1',
            bookingDate: '2026-12-01',
            amount: 4800,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'SALARY',
            description: 'PAYROLL',
          },
        ],
      }),
    });

    const zkAppKey = PrivateKey.random();
    const adminKey = PrivateKey.random();
    const zkApp = new IncomeMatcher(zkAppKey.toPublicKey());

    const deployTx = await Mina.transaction(deployer, async () => {
      AccountUpdate.fundNewAccount(deployer);
      await zkApp.deploy();
      await zkApp.initialize(oracle.publicKey, adminKey.toPublicKey());
    });
    await deployTx.prove();
    await deployTx.sign([deployer.key, zkAppKey]).send();

    const att = await oracle.attestFromOpenBanking('acc_uk_777', applicant, {
      timestampMs: FIXED_TS,
    });
    const witness = OracleService.toPrivateIncomeWitness(att);

    const tx = await Mina.transaction(applicant, async () => {
      await zkApp.verifyIncome(
        UInt64.from(150000n),
        Field(2026),
        UInt64.from(FIXED_TS - 60_000n),
        witness
      );
    });
    await tx.prove();
    await tx.sign([applicant.key]).send();

    const events = await zkApp.fetchEvents();
    assert.equal(events.length, 1);
    const data = events[0].event.data as unknown as VerificationSuccessfulEvent;
    assert.deepEqual(data.listingId, Field(2026));
    assert.equal(data.tenantPublicKey.toBase58(), applicant.toBase58());
    assert.equal(data.rentThreshold.toBigInt(), 150000n);
  });
});
