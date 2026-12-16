import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AccountUpdate, Field, Mina, PrivateKey } from 'o1js';
import {
  IncomeMatcher,
  VerificationSuccessfulEvent,
  withPrivateIncomeWitness,
} from './IncomeMatcher.js';
import { OracleService } from './OracleService.js';

describe('IncomeMatcher Pickles SNARK proving (proofsEnabled: true)', () => {
  it('compiles, generates, and verifies a valid SNARK proof from an OracleService attestation', async () => {
    const Local = await Mina.LocalBlockchain({ proofsEnabled: true });
    Mina.setActiveInstance(Local);
    const [deployer, tenant] = Local.testAccounts;

    const oracle = new OracleService(PrivateKey.random());
    const attestation = await oracle.attestFromOpenBanking(
      'acc_proof_01',
      tenant,
      { mockMonthlyIncome: 5100 }
    );

    const zkAppKey = PrivateKey.random();
    const zkApp = new IncomeMatcher(zkAppKey.toPublicKey());
    await IncomeMatcher.compile();

    const deployTx = await Mina.transaction(deployer, async () => {
      AccountUpdate.fundNewAccount(deployer);
      await zkApp.deploy();
    });
    await deployTx.prove();
    await deployTx.sign([deployer.key, zkAppKey]).send();

    const initTx = await Mina.transaction(deployer, async () => {
      await zkApp.initOracle(oracle.publicKey);
    });
    await initTx.prove();
    await initTx.sign([deployer.key]).send();

    const minTimestamp = attestation.payload.timestamp.sub(Field(60_000));
    const witness = OracleService.toPrivateIncomeWitness(attestation);

    await withPrivateIncomeWitness(witness, async () => {
      const tx = await Mina.transaction(tenant, async () => {
        await zkApp.verifyIncome(Field(1500), Field(1042), minTimestamp);
      });
      await tx.prove();
      await tx.sign([tenant.key]).send();
    });

    const events = await zkApp.fetchEvents();
    assert.equal(events.length, 1);
    const eventData = events[0].event
      .data as unknown as VerificationSuccessfulEvent;
    assert.deepEqual(eventData.listingId, Field(1042));
    assert.equal(eventData.tenantPublicKey.toBase58(), tenant.toBase58());
    assert.deepEqual(eventData.minTimestamp, minTimestamp);
  });
});
