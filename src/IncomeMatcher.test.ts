import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  AccountUpdate,
  Field,
  Mina,
  PrivateKey,
  PublicKey,
  Signature,
} from 'o1js';
import {
  IncomeMatcher,
  PrivateIncomeWitness,
  VerificationSuccessfulEvent,
  withPrivateIncomeWitness,
} from './IncomeMatcher.js';

describe('IncomeMatcher circuit & security constraints', () => {
  let deployerAccount: Mina.TestPublicKey;
  let deployerKey: PrivateKey;
  let tenantAccount: Mina.TestPublicKey;
  let tenantKey: PrivateKey;
  let otherTenantAccount: Mina.TestPublicKey;
  let otherTenantKey: PrivateKey;

  let oracleKey: PrivateKey;
  let oraclePublicKey: PublicKey;

  let zkAppPrivateKey: PrivateKey;
  let zkApp: IncomeMatcher;

  const listingId = Field(1042);
  const rentThreshold = Field(1500);
  const timestamp = Field(1797364800000n);

  function signIncomeAttestation(
    signerKey: PrivateKey,
    monthlyIncome: Field,
    ts: Field,
    tenant: PublicKey
  ): Signature {
    return Signature.create(signerKey, [
      monthlyIncome,
      ts,
      ...tenant.toFields(),
    ]);
  }

  beforeEach(async () => {
    const Local = await Mina.LocalBlockchain({ proofsEnabled: false });
    Mina.setActiveInstance(Local);

    [deployerAccount, tenantAccount, otherTenantAccount] = Local.testAccounts;
    deployerKey = deployerAccount.key;
    tenantKey = tenantAccount.key;
    otherTenantKey = otherTenantAccount.key;

    oracleKey = PrivateKey.random();
    oraclePublicKey = oracleKey.toPublicKey();

    zkAppPrivateKey = PrivateKey.random();
    zkApp = new IncomeMatcher(zkAppPrivateKey.toPublicKey());

    const deployTxn = await Mina.transaction(deployerAccount, async () => {
      AccountUpdate.fundNewAccount(deployerAccount);
      await zkApp.deploy();
    });
    await deployTxn.prove();
    await deployTxn.sign([deployerKey, zkAppPrivateKey]).send();
  });

  it('succeeds when monthlyIncome equals 3x rentThreshold', async () => {
    const monthlyIncome = Field(4500);
    const oracleSignature = signIncomeAttestation(
      oracleKey,
      monthlyIncome,
      timestamp,
      tenantAccount
    );

    await withPrivateIncomeWitness(
      new PrivateIncomeWitness({ monthlyIncome, timestamp, oracleSignature }),
      async () => {
        const tx = await Mina.transaction(tenantAccount, async () => {
          await zkApp.verifyIncome(rentThreshold, listingId, oraclePublicKey);
        });
        await tx.prove();
        await tx.sign([tenantKey]).send();
      }
    );

    const events = await zkApp.fetchEvents();
    assert.equal(events.length, 1);
    const eventData = events[0].event
      .data as unknown as VerificationSuccessfulEvent;
    assert.deepEqual(eventData.listingId, listingId);
    assert.equal(
      eventData.tenantPublicKey.toBase58(),
      tenantAccount.toBase58()
    );
  });

  it('fails when monthlyIncome is below 3x rentThreshold', async () => {
    const insufficientIncome = Field(4499);
    const oracleSignature = signIncomeAttestation(
      oracleKey,
      insufficientIncome,
      timestamp,
      tenantAccount
    );

    await assert.rejects(async () => {
      await withPrivateIncomeWitness(
        new PrivateIncomeWitness({
          monthlyIncome: insufficientIncome,
          timestamp,
          oracleSignature,
        }),
        async () => {
          const tx = await Mina.transaction(tenantAccount, async () => {
            await zkApp.verifyIncome(rentThreshold, listingId, oraclePublicKey);
          });
          await tx.prove();
          await tx.sign([tenantKey]).send();
        }
      );
    });
  });

  it('fails if applicant inflates monthlyIncome or alters timestamp', async () => {
    const oracleSignature = signIncomeAttestation(
      oracleKey,
      Field(3000),
      timestamp,
      tenantAccount
    );

    await assert.rejects(
      async () => {
        await withPrivateIncomeWitness(
          new PrivateIncomeWitness({
            monthlyIncome: Field(9000),
            timestamp,
            oracleSignature,
          }),
          async () => {
            const tx = await Mina.transaction(tenantAccount, async () => {
              await zkApp.verifyIncome(
                rentThreshold,
                listingId,
                oraclePublicKey
              );
            });
            await tx.prove();
            await tx.sign([tenantKey]).send();
          }
        );
      },
      /Invalid oracle income signature/
    );
  });

  it('fails if another tenant replays the oracle signature', async () => {
    const monthlyIncome = Field(5500);
    const aliceSignature = signIncomeAttestation(
      oracleKey,
      monthlyIncome,
      timestamp,
      tenantAccount
    );

    await assert.rejects(
      async () => {
        await withPrivateIncomeWitness(
          new PrivateIncomeWitness({
            monthlyIncome,
            timestamp,
            oracleSignature: aliceSignature,
          }),
          async () => {
            const tx = await Mina.transaction(otherTenantAccount, async () => {
              await zkApp.verifyIncome(
                rentThreshold,
                listingId,
                oraclePublicKey
              );
            });
            await tx.prove();
            await tx.sign([otherTenantKey]).send();
          }
        );
      },
      /Invalid oracle income signature/
    );
  });
});
