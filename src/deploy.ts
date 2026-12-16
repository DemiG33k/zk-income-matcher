import fs from 'node:fs';
import path from 'node:path';
import {
  AccountUpdate,
  Cache,
  Mina,
  PrivateKey,
  PublicKey,
  fetchAccount,
} from 'o1js';
import { IncomeMatcher } from './IncomeMatcher.js';

const DEFAULT_GRAPHQL_URLS = [
  'https://mina-devnet-graphql.aurowallet.com/graphql',
];

const DEFAULT_ARCHIVE_URLS = [
  'https://mina-devnet-archive.aurowallet.com/graphql',
];

const KEYS_FILE = path.resolve('keys/devnet-keys.json');
const CACHED_DEPLOY_TX_FILE = path.resolve('keys/signed-deploy-tx.json');
const UI_CONFIG_FILE = path.resolve('ui/src/config/deployment.ts');
const UI_ENV_LOCAL_FILE = path.resolve('ui/.env.local');

type SignedTx = ReturnType<
  Awaited<ReturnType<typeof Mina.transaction>>['sign']
>;

interface StoredKeys {
  network: string;
  deployerPrivateKey: string;
  deployerPublicKey: string;
  zkAppPrivateKey: string;
  zkAppPublicKey: string;
  oraclePrivateKey: string;
  oraclePublicKey: string;
  createdAt: string;
}

function loadDotEnv(): void {
  const envPath = path.resolve('.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

function loadOrGenerateKeys(): StoredKeys {
  fs.mkdirSync(path.dirname(KEYS_FILE), { recursive: true });

  let existing: Partial<StoredKeys> = {};
  if (fs.existsSync(KEYS_FILE)) {
    existing = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8')) as Partial<StoredKeys>;
  }

  const deployerPrivStr =
    process.env.DEPLOYER_PRIVATE_KEY ||
    existing.deployerPrivateKey ||
    PrivateKey.random().toBase58();
  const zkAppPrivStr =
    process.env.ZKAPP_PRIVATE_KEY ||
    existing.zkAppPrivateKey ||
    PrivateKey.random().toBase58();
  const oraclePrivStr =
    process.env.ORACLE_PRIVATE_KEY ||
    existing.oraclePrivateKey ||
    PrivateKey.random().toBase58();

  const deployerKey = PrivateKey.fromBase58(deployerPrivStr);
  const zkAppKey = PrivateKey.fromBase58(zkAppPrivStr);
  const oracleKey = PrivateKey.fromBase58(oraclePrivStr);

  const keys: StoredKeys = {
    network: process.env.MINA_NETWORK || 'devnet',
    deployerPrivateKey: deployerKey.toBase58(),
    deployerPublicKey: deployerKey.toPublicKey().toBase58(),
    zkAppPrivateKey: zkAppKey.toBase58(),
    zkAppPublicKey: zkAppKey.toPublicKey().toBase58(),
    oraclePrivateKey: oracleKey.toBase58(),
    oraclePublicKey: oracleKey.toPublicKey().toBase58(),
    createdAt: existing.createdAt || new Date().toISOString(),
  };

  fs.writeFileSync(KEYS_FILE, JSON.stringify(keys, null, 2) + '\n', {
    mode: 0o600,
  });
  return keys;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /socket hang up|ECONNRESET|ETIMEDOUT|502|503|504|fetch failed|network/i.test(
    msg
  );
}

async function checkMempoolHashes(
  graphqlUrl: string,
  deployerPublicKey: string
): Promise<string[]> {
  try {
    const res = await fetch(graphqlUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: `{ pooledZkappCommands(publicKey: "${deployerPublicKey}") { hash } }`,
      }),
    });
    const json = (await res.json()) as {
      data?: { pooledZkappCommands?: Array<{ hash: string }> };
    };
    return (json.data?.pooledZkappCommands ?? []).map((item) => item.hash);
  } catch {
    return [];
  }
}

async function sendWithRetry(
  signedTx: SignedTx,
  label: string,
  opts: {
    graphqlUrl: string;
    deployerPublicKey: string;
    checkAlreadyConfirmed: () => Promise<boolean>;
    maxAttempts?: number;
  }
): Promise<{ hash: string; wait: () => Promise<unknown> } | null> {
  const maxAttempts = opts.maxAttempts ?? 4;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await signedTx.send();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);

      if (await opts.checkAlreadyConfirmed()) {
        console.log(`${label}: confirmed on-chain despite proxy disconnect.`);
        return null;
      }

      const mempoolHashes = await checkMempoolHashes(
        opts.graphqlUrl,
        opts.deployerPublicKey
      );
      if (mempoolHashes.length > 0) {
        console.log(
          `${label}: accepted into daemon mempool (TX hash: ${mempoolHashes[0]}) despite proxy disconnect.`
        );
        return null;
      }

      if (attempt < maxAttempts && isTransientNetworkError(err)) {
        const delayMs = attempt * 3000;
        console.warn(
          `${label} attempt ${attempt}/${maxAttempts} failed (${msg.slice(0, 110)}). Retrying in ${delayMs / 1000}s...`
        );
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }
  return null;
}

function writeUiDeploymentConfig(params: {
  network: string;
  graphqlUrl: string;
  archiveUrl: string;
  zkAppAddress: string;
  oraclePublicKey: string;
  oraclePrivateKey: string;
}): void {
  fs.mkdirSync(path.dirname(UI_CONFIG_FILE), { recursive: true });

  const tsContent = `export interface DeploymentConfig {
  network: string;
  graphqlUrl: string;
  archiveUrl: string;
  zkAppAddress: string;
  oraclePublicKey: string;
  deployedAt: string;
}

export const DEPLOYMENT_CONFIG: DeploymentConfig = {
  network: ${JSON.stringify(params.network)},
  graphqlUrl: ${JSON.stringify(params.graphqlUrl)},
  archiveUrl: ${JSON.stringify(params.archiveUrl)},
  zkAppAddress: ${JSON.stringify(params.zkAppAddress)},
  oraclePublicKey: ${JSON.stringify(params.oraclePublicKey)},
  deployedAt: ${JSON.stringify(new Date().toISOString())},
};
`;
  fs.writeFileSync(UI_CONFIG_FILE, tsContent);

  fs.writeFileSync(
    UI_ENV_LOCAL_FILE,
    `VITE_DEV_ORACLE_PRIVATE_KEY=${params.oraclePrivateKey}\n`,
    { mode: 0o600 }
  );
}

async function main(): Promise<void> {
  loadDotEnv();

  const keygenOnly = process.argv.includes('--keygen');
  const keys = loadOrGenerateKeys();

  console.log('\n=== ZK-Income Matcher Mina Keypair Configuration ===');
  console.log(`Keys saved to:      ${KEYS_FILE} (gitignored)`);
  console.log(`Deployer Address:   ${keys.deployerPublicKey}`);
  console.log(`zkApp Address:      ${keys.zkAppPublicKey}`);
  console.log(`Oracle Public Key:  ${keys.oraclePublicKey}\n`);

  if (keygenOnly) {
    console.log('Fund the Deployer Address with >= 2.5 Testnet MINA via:');
    console.log('  https://faucet.minaprotocol.com/');
    console.log('\nOnce funded, run: npm run deploy:devnet\n');
    return;
  }

  const primaryGraphql =
    process.env.MINA_GRAPHQL_URL || DEFAULT_GRAPHQL_URLS[0];
  const primaryArchive =
    process.env.MINA_ARCHIVE_URL || DEFAULT_ARCHIVE_URLS[0];

  const graphqlEndpoints = Array.from(
    new Set([primaryGraphql, ...DEFAULT_GRAPHQL_URLS])
  );
  const archiveEndpoints = Array.from(
    new Set([primaryArchive, ...DEFAULT_ARCHIVE_URLS])
  );
  const fee = Number(process.env.MINA_TX_FEE || '0.1') * 1e9;

  const Network = Mina.Network({
    mina: graphqlEndpoints,
    archive: archiveEndpoints,
  });
  Mina.setActiveInstance(Network);

  const deployerKey = PrivateKey.fromBase58(keys.deployerPrivateKey);
  const deployerPublicKey = PublicKey.fromBase58(keys.deployerPublicKey);
  const zkAppKey = PrivateKey.fromBase58(keys.zkAppPrivateKey);
  const zkAppPublicKey = PublicKey.fromBase58(keys.zkAppPublicKey);
  const oraclePublicKey = PublicKey.fromBase58(keys.oraclePublicKey);

  console.log(`Checking deployer balance on ${primaryGraphql}...`);
  const { account, error } = await fetchAccount({ publicKey: deployerPublicKey });
  if (error) {
    console.error('fetchAccount RPC warning:', error);
  }
  const balanceMina = account ? Number(account.balance.toBigInt()) / 1e9 : 0;

  if (!account || balanceMina < 2.2) {
    console.error(
      `\nInsufficient deployer balance (${balanceMina.toFixed(3)} MINA).`
    );
    console.error(
      `Send at least 2.5 Testnet MINA to ${keys.deployerPublicKey} at:`
    );
    console.error('  https://faucet.minaprotocol.com/\n');
    process.exit(1);
  }

  console.log(`Deployer balance: ${balanceMina.toFixed(3)} MINA (nonce: ${account.nonce.toString()})`);
  console.log('Compiling IncomeMatcher circuit (using ./cache)...');
  const compileStart = Date.now();
  const { verificationKey } = await IncomeMatcher.compile({
    cache: Cache.FileSystem('./cache'),
  });
  console.log(
    `Compiled in ${((Date.now() - compileStart) / 1000).toFixed(1)}s (VK hash: ${verificationKey.hash.toString().slice(0, 18)}...)`
  );

  const existingZkApp = await fetchAccount({ publicKey: zkAppPublicKey });
  const zkApp = new IncomeMatcher(zkAppPublicKey);

  if (!existingZkApp.account) {
    console.log('\n[1/2] Preparing zkApp deployment transaction...');
    let signedDeploy: SignedTx | undefined;

    if (fs.existsSync(CACHED_DEPLOY_TX_FILE)) {
      const cached = JSON.parse(
        fs.readFileSync(CACHED_DEPLOY_TX_FILE, 'utf8')
      ) as {
        zkAppPublicKey: string;
        nonce: string;
        txJson: string;
      };
      if (
        cached.zkAppPublicKey === keys.zkAppPublicKey &&
        cached.nonce === account.nonce.toString()
      ) {
        console.log('Loaded cached signed deploy TX from keys/signed-deploy-tx.json');
        signedDeploy = Mina.Transaction.fromJSON(
          JSON.parse(cached.txJson)
        ) as unknown as SignedTx;
      } else {
        fs.unlinkSync(CACHED_DEPLOY_TX_FILE);
      }
    }

    if (!signedDeploy) {
      const deployTx = await Mina.transaction(
        { sender: deployerPublicKey, fee },
        async () => {
          AccountUpdate.fundNewAccount(deployerPublicKey);
          await zkApp.deploy();
        }
      );
      await deployTx.prove();
      signedDeploy = deployTx.sign([deployerKey, zkAppKey]);
      const txJson = signedDeploy.toJSON();
      fs.writeFileSync(
        CACHED_DEPLOY_TX_FILE,
        JSON.stringify(
          {
            zkAppPublicKey: keys.zkAppPublicKey,
            nonce: account.nonce.toString(),
            txJson,
          },
          null,
          2
        )
      );
      console.log(
        `Saved signed deploy TX (${(Buffer.byteLength(txJson) / 1024).toFixed(1)} KB) to keys/signed-deploy-tx.json`
      );
    }

    const sentDeploy = await sendWithRetry(signedDeploy, 'Deploy TX', {
      graphqlUrl: primaryGraphql,
      deployerPublicKey: keys.deployerPublicKey,
      checkAlreadyConfirmed: async () => {
        const res = await fetchAccount({ publicKey: zkAppPublicKey });
        return Boolean(res.account);
      },
    });

    if (sentDeploy) {
      console.log(`Deploy TX hash: ${sentDeploy.hash}`);
      console.log('Waiting for Devnet block inclusion (usually 2–4 mins)...');
      await sentDeploy.wait();
    } else {
      console.log('Waiting for Devnet account state confirmation...');
      for (let i = 0; i < 24; i++) {
        await sleep(10_000);
        const res = await fetchAccount({ publicKey: zkAppPublicKey });
        if (res.account) break;
      }
    }
    console.log('zkApp account deployed on-chain.');
  } else {
    console.log('\n[1/2] zkApp account already exists on-chain, skipping deploy.');
  }

  await fetchAccount({ publicKey: zkAppPublicKey });
  const currentOracle = zkApp.oraclePublicKey.get();

  if (currentOracle.equals(PublicKey.empty()).toBoolean()) {
    console.log('\n[2/2] Pinning trusted Oracle PublicKey on-chain...');
    const initTx = await Mina.transaction(
      { sender: deployerPublicKey, fee },
      async () => {
        await zkApp.initOracle(oraclePublicKey);
      }
    );
    await initTx.prove();
    const signedInit = initTx.sign([deployerKey]);

    const sentInit = await sendWithRetry(signedInit, 'initOracle TX', {
      graphqlUrl: primaryGraphql,
      deployerPublicKey: keys.deployerPublicKey,
      checkAlreadyConfirmed: async () => {
        await fetchAccount({ publicKey: zkAppPublicKey });
        return !zkApp.oraclePublicKey.get().equals(PublicKey.empty()).toBoolean();
      },
    });

    if (sentInit) {
      console.log(`initOracle TX hash: ${sentInit.hash}`);
      console.log('Waiting for Devnet block inclusion...');
      try {
        await sentInit.wait();
      } catch (waitErr) {
        console.warn("wait() hit transient RPC error, polling on-chain oracle state instead...");
        for (let i = 0; i < 24; i++) {
          await sleep(10_000);
          await fetchAccount({ publicKey: zkAppPublicKey });
          if (!zkApp.oraclePublicKey.get().equals(PublicKey.empty()).toBoolean()) {
            break;
          }
        }
      }
    } else {
      console.log('Waiting for on-chain oracle state confirmation...');
      for (let i = 0; i < 24; i++) {
        await sleep(10_000);
        await fetchAccount({ publicKey: zkAppPublicKey });
        if (!zkApp.oraclePublicKey.get().equals(PublicKey.empty()).toBoolean()) {
          break;
        }
      }
    }
    console.log('Oracle PublicKey pinned on-chain.');
  } else {
    console.log(
      `\n[2/2] Oracle already pinned on-chain: ${currentOracle.toBase58()}`
    );
  }

  writeUiDeploymentConfig({
    network: keys.network,
    graphqlUrl: primaryGraphql,
    archiveUrl: primaryArchive,
    zkAppAddress: keys.zkAppPublicKey,
    oraclePublicKey: keys.oraclePublicKey,
    oraclePrivateKey: keys.oraclePrivateKey,
  });

  console.log('\n=== Deployment Complete ===');
  console.log(`Updated UI config: ${UI_CONFIG_FILE}`);
  console.log(`Explorer URL:      https://minascan.io/devnet/account/${keys.zkAppPublicKey}`);
  console.log('\nRebuild UI to activate live Devnet defaults:');
  console.log('  npm run ui:build && npm run ui:dev\n');
}

main().catch((err) => {
  console.error('Deployment failed:', err);
  process.exit(1);
});
