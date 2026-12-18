import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AccountUpdate, Field, Mina, PrivateKey, UInt64 } from 'o1js';
import { IncomeMatcher, VerificationSuccessfulEvent } from './IncomeMatcher.js';
import { OracleService } from './OracleService.js';

describe('IncomeMatcher Pickles SNARK proving (proofsEnabled: true)', () => {
  it('atomically deploys, initializes, proves, and verifies a valid SNARK proof', async () => {
    const Local = await Mina.LocalBlockchain({ proofsEnabled: true });
    Mina.setActiveInstance(Local);
    const [deployer, tenant] = Local.testAccounts;

    const oracle = new OracleService(PrivateKey.random(), {
      fetcher: async (accountId, tenantPublicKey) => ({
        provider: 'Test-OpenBanking',
        consentId: 'consent_proof',
        accountId,
        ownerTenantPublicKey: tenantPublicKey.toBase58(),
        fetchedAt: '2026-12-18T12:00:00Z',
        transactions: [
          {
            transactionId: 'tx_proof_1',
            bookingDate: '2026-12-01',
            amount: 5100.25,
            currency: 'GBP',
            creditDebitIndicator: 'Credit',
            category: 'SALARY',
            description: 'PAYROLL',
          },
        ],
      }),
    });

    const timestampMs = 1797624000000n;
    const attestation = await oracle.attestFromOpenBanking(
      'acc_proof_01',
      tenant,
      { timestampMs }
    );

    const zkAppKey = PrivateKey.random();
    const adminKey = PrivateKey.random();
    const zkApp = new IncomeMatcher(zkAppKey.toPublicKey());
    await IncomeMatcher.compile();

    const deployTx = await Mina.transaction(deployer, async () => {
      AccountUpdate.fundNewAccount(deployer);
      await zkApp.deploy();
      await zkApp.initialize(oracle.publicKey, adminKey.toPublicKey());
    });
    await deployTx.prove();
    await deployTx.sign([deployer.key, zkAppKey]).send();

    const minTimestamp = UInt64.from(timestampMs - 60_000n);
    const rentThreshold = UInt64.from(150000n); // £1,500.00
    const witness = OracleService.toPrivateIncomeWitness(attestation);

    const tx = await Mina.transaction(tenant, async () => {
      await zkApp.verifyIncome(
        rentThreshold,
        Field(1042),
        minTimestamp,
        witness
      );
    });
    await tx.prove();
    await tx.sign([tenant.key]).send();

    const events = await zkApp.fetchEvents();
    assert.equal(events.length, 1);
    const ev = events[0].event.data as unknown as VerificationSuccessfulEvent;
    assert.deepEqual(ev.listingId, Field(1042));
    assert.equal(ev.tenantPublicKey.toBase58(), tenant.toBase58());
    assert.equal(ev.rentThreshold.toBigInt(), 150000n);
    assert.equal(ev.minTimestamp.toBigInt(), timestampMs - 60_000n);
    assert.equal(ev.oracleVersion.toBigInt(), 1n);
  });
});
