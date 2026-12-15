import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  AccountUpdate,
  Cache,
  Field,
  Mina,
  PrivateKey,
  setNumberOfWorkers,
} from 'o1js';
import {
  IncomeMatcher,
  VerificationSuccessfulEvent,
  withPrivateIncomeWitness,
} from './IncomeMatcher.js';
import { OracleService } from './OracleService.js';

describe('IncomeMatcher Pickles SNARK proving (proofsEnabled: true)', () => {
  let Local: Awaited<ReturnType<typeof Mina.LocalBlockchain>>;

  before(async () => {
    setNumberOfWorkers(2);
    Local = await Mina.LocalBlockchain({ proofsEnabled: true });
    Mina.setActiveInstance(Local);
    await IncomeMatcher.compile({ cache: Cache.FileSystem('./cache') });
  });

  it('compiles, generates, and verifies a valid SNARK proof from an OracleService attestation', async () => {
    const [deployerAccount, tenantAccount] = Local.testAccounts;
    const oracle = new OracleService(PrivateKey.random());

    const zkAppPrivateKey = PrivateKey.random();
    const zkApp = new IncomeMatcher(zkAppPrivateKey.toPublicKey());

    const deployTxn = await Mina.transaction(deployerAccount, async () => {
      AccountUpdate.fundNewAccount(deployerAccount);
      await zkApp.deploy();
    });
    await deployTxn.prove();
    await deployTxn.sign([deployerAccount.key, zkAppPrivateKey]).send();

    const attestation = await oracle.attestFromOpenBanking(
      'acc_uk_snark',
      tenantAccount,
      { mockMonthlyIncome: 5000 }
    );
    const witness = OracleService.toPrivateIncomeWitness(attestation);

    await withPrivateIncomeWitness(witness, async () => {
      const tx = await Mina.transaction(tenantAccount, async () => {
        await zkApp.verifyIncome(Field(1500), Field(1042), oracle.publicKey);
      });
      await tx.prove();
      await tx.sign([tenantAccount.key]).send();
    });

    const events = await zkApp.fetchEvents();
    assert.equal(events.length, 1);
    const eventData = events[0].event
      .data as unknown as VerificationSuccessfulEvent;
    assert.deepEqual(eventData.listingId, Field(1042));
    assert.equal(
      eventData.tenantPublicKey.toBase58(),
      tenantAccount.toBase58()
    );
  });
});
