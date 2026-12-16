import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AccountUpdate, Field, Mina, PrivateKey } from 'o1js';
import {
  IncomeMatcher,
  PrivateIncomeWitness,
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
      'acc_snark_01',
      tenant,
      { mockMonthlyIncome: 4800 }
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
      await zkApp.initOracle(attestation.oraclePublicKey);
    });
    await initTx.prove();
    await initTx.sign([deployer.key]).send();

    const minTimestamp = attestation.payload.timestamp.sub(Field(60_000));
    const witness = OracleService.toPrivateIncomeWitness(attestation);

    await withPrivateIncomeWitness(witness, async () => {
      const tx = await Mina.transaction(tenant, async () => {
        await zkApp.verifyIncome(Field(1500), Field(101), minTimestamp);
      });
      await tx.prove();
      await tx.sign([tenant.key]).send();
    });

    const events = await zkApp.fetchEvents();
    assert.equal(events.length, 1);
    const eventData = events[0].event
      .data as unknown as VerificationSuccessfulEvent;
    assert.deepEqual(eventData.listingId, Field(101));
    assert.equal(eventData.tenantPublicKey.toBase58(), tenant.toBase58());
    assert.deepEqual(eventData.minTimestamp, minTimestamp);
  });
});

describe('IncomeMatcher circuit & security constraints', () => {
  async function setupContract(oraclePublicKey?: ReturnType<PrivateKey['toPublicKey']>) {
    const Local = await Mina.LocalBlockchain({ proofsEnabled: false });
    Mina.setActiveInstance(Local);
    const [deployer, tenant, attacker] = Local.testAccounts;

    const zkAppKey = PrivateKey.random();
    const zkApp = new IncomeMatcher(zkAppKey.toPublicKey());

    const deployTx = await Mina.transaction(deployer, async () => {
      AccountUpdate.fundNewAccount(deployer);
      await zkApp.deploy();
    });
    await deployTx.prove();
    await deployTx.sign([deployer.key, zkAppKey]).send();

    if (oraclePublicKey) {
      const initTx = await Mina.transaction(deployer, async () => {
        await zkApp.initOracle(oraclePublicKey);
      });
      await initTx.prove();
      await initTx.sign([deployer.key]).send();
    }

    return { deployer, tenant, attacker, zkApp };
  }

  it('succeeds when monthlyIncome equals 3x rentThreshold', async () => {
    const oracle = new OracleService(PrivateKey.random());
    const [deployer, tenant] = (
      await Mina.LocalBlockchain({ proofsEnabled: false })
    ).testAccounts;
    void deployer;
    const attestation = await oracle.attestFromOpenBanking('acc_1', tenant, {
      mockMonthlyIncome: 4500,
    });
    const { tenant: t, zkApp } = await setupContract(
      attestation.oraclePublicKey
    );

    const freshAtt = await oracle.attestFromOpenBanking('acc_1', t, {
      mockMonthlyIncome: 4500,
    });
    const witness = OracleService.toPrivateIncomeWitness(freshAtt);

    await withPrivateIncomeWitness(witness, async () => {
      const tx = await Mina.transaction(t, async () => {
        await zkApp.verifyIncome(
          Field(1500),
          Field(7),
          freshAtt.payload.timestamp
        );
      });
      await tx.prove();
      await tx.sign([t.key]).send();
    });

    const events = await zkApp.fetchEvents();
    assert.equal(events.length, 1);
  });

  it('fails when monthlyIncome is below 3x rentThreshold', async () => {
    const oracle = new OracleService(PrivateKey.random());
    const sample = await oracle.attestFromOpenBanking(
      'acc_1',
      PrivateKey.random().toPublicKey(),
      { mockMonthlyIncome: 4499 }
    );
    const { tenant, zkApp } = await setupContract(sample.oraclePublicKey);

    const attestation = await oracle.attestFromOpenBanking('acc_1', tenant, {
      mockMonthlyIncome: 4499,
    });
    const witness = OracleService.toPrivateIncomeWitness(attestation);

    await assert.rejects(async () => {
      await withPrivateIncomeWitness(witness, async () => {
        const tx = await Mina.transaction(tenant, async () => {
          await zkApp.verifyIncome(Field(1500), Field(8), Field(0));
        });
        await tx.prove();
        await tx.sign([tenant.key]).send();
      });
    }, /below 3x rent threshold/);
  });

  it('fails if applicant inflates monthlyIncome or alters timestamp', async () => {
    const oracle = new OracleService(PrivateKey.random());
    const sample = await oracle.attestFromOpenBanking(
      'acc_1',
      PrivateKey.random().toPublicKey(),
      { mockMonthlyIncome: 3000 }
    );
    const { tenant, zkApp } = await setupContract(sample.oraclePublicKey);

    const attestation = await oracle.attestFromOpenBanking('acc_1', tenant, {
      mockMonthlyIncome: 3000,
    });
    const tamperedWitness = new PrivateIncomeWitness({
      monthlyIncome: Field(6000),
      timestamp: attestation.payload.timestamp,
      oracleSignature: attestation.signature,
    });

    await assert.rejects(async () => {
      await withPrivateIncomeWitness(tamperedWitness, async () => {
        const tx = await Mina.transaction(tenant, async () => {
          await zkApp.verifyIncome(Field(1500), Field(9), Field(0));
        });
        await tx.prove();
        await tx.sign([tenant.key]).send();
      });
    }, /Invalid oracle signature/);
  });

  it('fails if another tenant replays the oracle signature', async () => {
    const oracle = new OracleService(PrivateKey.random());
    const sample = await oracle.attestFromOpenBanking(
      'acc_1',
      PrivateKey.random().toPublicKey(),
      { mockMonthlyIncome: 6000 }
    );
    const { tenant, attacker, zkApp } = await setupContract(
      sample.oraclePublicKey
    );

    const attestation = await oracle.attestFromOpenBanking('acc_1', tenant, {
      mockMonthlyIncome: 6000,
    });
    const witness = OracleService.toPrivateIncomeWitness(attestation);

    await assert.rejects(async () => {
      await withPrivateIncomeWitness(witness, async () => {
        const tx = await Mina.transaction(attacker, async () => {
          await zkApp.verifyIncome(Field(1500), Field(10), Field(0));
        });
        await tx.prove();
        await tx.sign([attacker.key]).send();
      });
    }, /Invalid oracle signature/);
  });

  it('rejects proofs signed by a rogue oracle key not pinned on-chain', async () => {
    const trustedOracle = new OracleService(PrivateKey.random());
    const rogueOracle = new OracleService(PrivateKey.random());

    const trustedSample = await trustedOracle.attestFromOpenBanking(
      'acc_1',
      PrivateKey.random().toPublicKey(),
      { mockMonthlyIncome: 5000 }
    );
    const { tenant, zkApp } = await setupContract(
      trustedSample.oraclePublicKey
    );

    const rogueAttestation = await rogueOracle.attestFromOpenBanking(
      'acc_rogue',
      tenant,
      { mockMonthlyIncome: 9000 }
    );
    const witness = OracleService.toPrivateIncomeWitness(rogueAttestation);

    await assert.rejects(async () => {
      await withPrivateIncomeWitness(witness, async () => {
        const tx = await Mina.transaction(tenant, async () => {
          await zkApp.verifyIncome(Field(1500), Field(11), Field(0));
        });
        await tx.prove();
        await tx.sign([tenant.key]).send();
      });
    }, /Invalid oracle signature/);
  });

  it('prevents overwriting the pinned oracle public key after initialization', async () => {
    const oracle1 = PrivateKey.random().toPublicKey();
    const oracle2 = PrivateKey.random().toPublicKey();
    const { deployer, zkApp } = await setupContract(oracle1);

    await assert.rejects(async () => {
      const tx = await Mina.transaction(deployer, async () => {
        await zkApp.initOracle(oracle2);
      });
      await tx.prove();
      await tx.sign([deployer.key]).send();
    }, /already initialized/);
  });

  it('rejects expired attestations older than minTimestamp', async () => {
    const oracle = new OracleService(PrivateKey.random());
    const sample = await oracle.attestFromOpenBanking(
      'acc_1',
      PrivateKey.random().toPublicKey(),
      { mockMonthlyIncome: 6000 }
    );
    const { tenant, zkApp } = await setupContract(sample.oraclePublicKey);

    const attestation = await oracle.attestFromOpenBanking('acc_1', tenant, {
      mockMonthlyIncome: 6000,
    });
    const witness = OracleService.toPrivateIncomeWitness(attestation);
    const futureMinTimestamp = attestation.payload.timestamp.add(Field(1));

    await assert.rejects(async () => {
      await withPrivateIncomeWitness(witness, async () => {
        const tx = await Mina.transaction(tenant, async () => {
          await zkApp.verifyIncome(Field(1500), Field(12), futureMinTimestamp);
        });
        await tx.prove();
        await tx.sign([tenant.key]).send();
      });
    }, /attestation has expired/);
  });
});
