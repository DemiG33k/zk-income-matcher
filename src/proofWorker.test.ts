import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AccountUpdate, Field, Mina, PrivateKey } from 'o1js';
import {
  IncomeMatcher,
  VerificationSuccessfulEvent,
} from './IncomeMatcher.js';
import { OracleService } from './OracleService.js';
import {
  ProofWorkerEngine,
  resolveMobileWorkerCount,
  signProvedTransaction,
} from './proofWorker.js';
import { ProofWorkerClient, WorkerLike } from './proofWorkerClient.js';
import type {
  ProofProgressStage,
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from './proofWorkerTypes.js';

const TEST_NOW_MS = 1797624000000n; // 2026-12-18

function createTestOracle(salaryPounds: number) {
  return new OracleService(PrivateKey.random(), {
    fetcher: async (accountId, tenantPublicKey) => ({
      provider: 'Test-OpenBanking',
      consentId: 'consent_worker_test',
      accountId,
      ownerTenantPublicKey: tenantPublicKey.toBase58(),
      fetchedAt: '2026-12-18T12:00:00Z',
      transactions: [
        {
          transactionId: 'tx_w_1',
          bookingDate: '2026-12-01',
          amount: salaryPounds,
          currency: 'GBP',
          creditDebitIndicator: 'Credit',
          category: 'SALARY',
          description: 'PAYROLL',
        },
      ],
    }),
  });
}

function createInMemoryWorker(): {
  worker: WorkerLike;
  terminatedCount: () => number;
} {
  let terminated = 0;
  let engine: ProofWorkerEngine | null = null;

  const worker: WorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(msg: WorkerInboundMessage) {
      queueMicrotask(() => {
        void engine?.handleMessage(msg);
      });
    },
    terminate() {
      terminated += 1;
      worker.onmessage = null;
    },
  };

  engine = new ProofWorkerEngine({
    postMessage(out: WorkerOutboundMessage) {
      worker.onmessage?.({ data: out });
    },
  });

  return { worker, terminatedCount: () => terminated };
}

describe('Mobile ZK Proof Worker & Client', () => {
  it('caps WASM worker threads safely on iOS Safari and low-RAM mobile Chrome', () => {
    const safariThreads = resolveMobileWorkerCount(undefined, {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      hardwareConcurrency: 6,
    });
    assert.equal(safariThreads, 1);

    const lowRamAndroidThreads = resolveMobileWorkerCount(undefined, {
      userAgent:
        'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
      deviceMemory: 4,
      hardwareConcurrency: 8,
    });
    assert.equal(lowRamAndroidThreads, 1);

    const highRamAndroidThreads = resolveMobileWorkerCount(undefined, {
      userAgent:
        'Mozilla/5.0 (Linux; Android 15; Pixel 9 Pro) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
      deviceMemory: 12,
      hardwareConcurrency: 8,
    });
    assert.equal(highRamAndroidThreads, 2);
  });

  it('streams progress callbacks, clears DTO references, and emits pence threshold', async () => {
    const Local = await Mina.LocalBlockchain({ proofsEnabled: false });
    Mina.setActiveInstance(Local);
    const [deployer, tenant] = Local.testAccounts;

    const oracle = createTestOracle(5400);
    const zkAppKey = PrivateKey.random();
    const adminKey = PrivateKey.random();
    const zkAppAddress = zkAppKey.toPublicKey();
    const zkApp = new IncomeMatcher(zkAppAddress);

    const deployTx = await Mina.transaction(deployer, async () => {
      AccountUpdate.fundNewAccount(deployer);
      await zkApp.deploy();
      await zkApp.initialize(oracle.publicKey, adminKey.toPublicKey());
    });
    await deployTx.prove();
    await deployTx.sign([deployer.key, zkAppKey]).send();

    const attestation = await oracle.attestFromOpenBanking(
      'acc_mobile_01',
      tenant,
      { timestampMs: TEST_NOW_MS }
    );
    const serializedAttestation = OracleService.serialize(attestation);

    const stages: ProofProgressStage[] = [];
    const client = new ProofWorkerClient({
      workerFactory: () => createInMemoryWorker().worker,
      memoryConfig: { idleTimeoutMs: 0 },
      onProgress: (ev) => stages.push(ev.stage),
    });

    const result = await client.proveSignAndSubmit(
      {
        attestation: serializedAttestation,
        zkAppAddress: zkAppAddress.toBase58(),
        rentThreshold: '150000', // £1,500.00 in pence
        listingId: '404',
        minTimestamp: String(TEST_NOW_MS - 60_000n),
        proofsEnabled: false,
      },
      async (provedTxJson) => signProvedTransaction(provedTxJson, tenant.key)
    );

    assert.ok(result.transactionHash.length > 0);
    assert.deepEqual(stages, [
      'Initializing Worker',
      'Generating Proof',
      'Completed',
      'Submitting Transaction',
      'Completed',
    ]);
    assert.equal(serializedAttestation.monthlyIncome, '0');
    assert.equal(serializedAttestation.nonce, '0');
    assert.equal(serializedAttestation.signature, '');

    const events = await zkApp.fetchEvents();
    assert.equal(events.length, 1);
    const eventData = events[0].event
      .data as unknown as VerificationSuccessfulEvent;
    assert.deepEqual(eventData.listingId, Field(404));
    assert.equal(eventData.tenantPublicKey.toBase58(), tenant.toBase58());
    assert.equal(eventData.rentThreshold.toBigInt(), 150000n);
    assert.equal(eventData.oracleVersion.toBigInt(), 1n);

    client.releaseMemory();
  });

  it('rejects browser oracle signing and disabled demo wallet creation', async () => {
    const client = new ProofWorkerClient({
      workerFactory: () => createInMemoryWorker().worker,
      memoryConfig: { idleTimeoutMs: 0 },
    });

    await assert.rejects(
      async () => await client.createDemoWallet(),
      /disabled/i
    );

    await assert.rejects(
      async () =>
        await client.attestOracle({
          accountId: 'acc_1',
          tenantPublicKey: PrivateKey.random().toPublicKey().toBase58(),
          mockMonthlyIncome: 5000,
        }),
      /disabled/i
    );

    client.releaseMemory();
  });

  it('automatically terminates idle worker to reclaim WASM memory and respawns cleanly on next call', async () => {
    let spawnCount = 0;
    let totalTerminated = 0;

    const client = new ProofWorkerClient({
      workerFactory: () => {
        spawnCount += 1;
        const { worker, terminatedCount } = createInMemoryWorker();
        const origTerminate = worker.terminate.bind(worker);
        worker.terminate = () => {
          origTerminate();
          totalTerminated += terminatedCount();
        };
        return worker;
      },
      memoryConfig: { idleTimeoutMs: 40 },
    });

    const Local = await Mina.LocalBlockchain({ proofsEnabled: false });
    Mina.setActiveInstance(Local);
    const [deployer, tenant] = Local.testAccounts;

    const oracle = createTestOracle(5000);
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

    const att1 = OracleService.serialize(
      await oracle.attestFromOpenBanking('acc_1', tenant, {
        timestampMs: TEST_NOW_MS,
      })
    );

    await client.generateProof({
      attestation: att1,
      zkAppAddress: zkAppKey.toPublicKey().toBase58(),
      rentThreshold: '150000',
      listingId: '1',
      proofsEnabled: false,
    });

    assert.equal(spawnCount, 1);
    assert.equal(client.isWorkerAlive, true);

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(client.isWorkerAlive, false);
    assert.equal(totalTerminated, 1);

    const att2 = OracleService.serialize(
      await oracle.attestFromOpenBanking('acc_1', tenant, {
        timestampMs: TEST_NOW_MS,
      })
    );
    await client.generateProof({
      attestation: att2,
      zkAppAddress: zkAppKey.toPublicKey().toBase58(),
      rentThreshold: '150000',
      listingId: '2',
      proofsEnabled: false,
    });

    assert.equal(spawnCount, 2);
    client.releaseMemory();
  });
});
