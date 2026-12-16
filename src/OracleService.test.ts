import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AccountUpdate, Field, Mina, PrivateKey } from 'o1js';
import {
  OracleIncomePayload,
  OracleService,
  SignedIncomeAttestation,
} from './OracleService.js';
import {
  IncomeMatcher,
  VerificationSuccessfulEvent,
  withPrivateIncomeWitness,
} from './IncomeMatcher.js';

describe('OracleService', () => {
  const oracleKey = PrivateKey.random();
  const oracle = new OracleService(oracleKey);
  const tenantKey = PrivateKey.random();
  const tenantPublicKey = tenantKey.toPublicKey();

  it('fetches Open Banking data, averages verified SALARY credits, and produces a valid signature', async () => {
    const customOracle = new OracleService(oracleKey, {
      fetcher: async (accountId) => ({
        provider: 'TrueLayer-Sandbox',
        consentId: 'consent_99',
        accountId,
        fetchedAt: '2026-12-15T20:00:00Z',
        transactions: [
          {
            transactionId: '1',
            bookingDate: '2026-11-01',
            amount: 4600,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'SALARY',
            description: 'ACME LTD PAYROLL',
          },
          {
            transactionId: '2',
            bookingDate: '2026-12-01',
            amount: 5000,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'SALARY',
            description: 'ACME LTD PAYROLL',
          },
          {
            transactionId: '3',
            bookingDate: '2026-12-03',
            amount: 9999,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'TRANSFER',
            description: 'FRIEND TRANSFER (IGNORED)',
          },
        ],
      }),
    });

    const fixedTimestamp = 1797364800000n;
    const attestation = await customOracle.attestFromOpenBanking(
      'acc_uk_001',
      tenantPublicKey,
      { timestampMs: fixedTimestamp }
    );

    assert.equal(attestation.payload.incomeAmount.toBigInt(), 4800n);
    assert.equal(attestation.payload.timestamp.toBigInt(), fixedTimestamp);
    assert.equal(
      attestation.payload.tenantPublicKey.toBase58(),
      tenantPublicKey.toBase58()
    );
    assert.equal(
      OracleService.verifyAttestation(attestation, oracle.publicKey),
      true
    );

    const restored = OracleService.deserialize(
      OracleService.serialize(attestation)
    );
    assert.equal(
      OracleService.verifyAttestation(restored, oracle.publicKey),
      true
    );
  });

  it('rejects Open Banking responses containing no verified SALARY credits', async () => {
    const emptyOracle = new OracleService(oracleKey, {
      fetcher: async (accountId) => ({
        provider: 'MockBank',
        consentId: 'consent_empty',
        accountId,
        fetchedAt: '2026-12-15T20:00:00Z',
        transactions: [
          {
            transactionId: '1',
            bookingDate: '2026-12-01',
            amount: 2500,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'TRANSFER',
            description: 'UNVERIFIED P2P TRANSFER',
          },
        ],
      }),
    });

    await assert.rejects(
      async () =>
        await emptyOracle.attestFromOpenBanking('acc_002', tenantPublicKey),
      /No verified SALARY credit transactions found/
    );
  });

  it('rejects signatures when incomeAmount, timestamp, tenantPublicKey, or oracle key is tampered with', async () => {
    const valid = await oracle.attestFromOpenBanking(
      'acc_uk_001',
      tenantPublicKey,
      { mockMonthlyIncome: 5200, timestampMs: 1797364800000n }
    );

    const tamperedIncome: SignedIncomeAttestation = {
      ...valid,
      payload: new OracleIncomePayload({
        incomeAmount: Field(8500),
        timestamp: valid.payload.timestamp,
        tenantPublicKey: valid.payload.tenantPublicKey,
      }),
    };
    assert.equal(OracleService.verifyAttestation(tamperedIncome), false);

    const tamperedTimestamp: SignedIncomeAttestation = {
      ...valid,
      payload: new OracleIncomePayload({
        incomeAmount: valid.payload.incomeAmount,
        timestamp: Field(1797451200000n),
        tenantPublicKey: valid.payload.tenantPublicKey,
      }),
    };
    assert.equal(OracleService.verifyAttestation(tamperedTimestamp), false);

    const otherTenant = PrivateKey.random().toPublicKey();
    const tamperedTenant: SignedIncomeAttestation = {
      ...valid,
      payload: new OracleIncomePayload({
        incomeAmount: valid.payload.incomeAmount,
        timestamp: valid.payload.timestamp,
        tenantPublicKey: otherTenant,
      }),
    };
    assert.equal(OracleService.verifyAttestation(tamperedTenant), false);

    const rogueOracle = new OracleService(PrivateKey.random());
    const rogueAttestation = await rogueOracle.attestFromOpenBanking(
      'acc_uk_001',
      tenantPublicKey,
      { mockMonthlyIncome: 5200, timestampMs: 1797364800000n }
    );
    assert.equal(
      OracleService.verifyAttestation(rogueAttestation, oracle.publicKey),
      false
    );
  });

  it('verifies OracleService attestation end-to-end inside IncomeMatcher circuit', async () => {
    const Local = await Mina.LocalBlockchain({ proofsEnabled: false });
    Mina.setActiveInstance(Local);
    const [deployer, applicant] = Local.testAccounts;

    const zkAppKey = PrivateKey.random();
    const zkApp = new IncomeMatcher(zkAppKey.toPublicKey());

    const deployTx = await Mina.transaction(deployer, async () => {
      AccountUpdate.fundNewAccount(deployer);
      await zkApp.deploy();
    });
    await deployTx.prove();
    await deployTx.sign([deployer.key, zkAppKey]).send();

    const attestation = await oracle.attestFromOpenBanking(
      'acc_uk_777',
      applicant,
      { mockMonthlyIncome: 4800 }
    );

    const initTx = await Mina.transaction(deployer, async () => {
      await zkApp.initOracle(attestation.oraclePublicKey);
    });
    await initTx.prove();
    await initTx.sign([deployer.key]).send();
    const witness = OracleService.toPrivateIncomeWitness(attestation);

    await withPrivateIncomeWitness(witness, async () => {
      const tx = await Mina.transaction(applicant, async () => {
        await zkApp.verifyIncome(Field(1500), Field(2026), Field(0));
      });
      await tx.prove();
      await tx.sign([applicant.key]).send();
    });

    const events = await zkApp.fetchEvents();
    assert.equal(events.length, 1);
    const data = events[0].event
      .data as unknown as VerificationSuccessfulEvent;
    assert.deepEqual(data.listingId, Field(2026));
    assert.equal(data.tenantPublicKey.toBase58(), applicant.toBase58());
  });
});
