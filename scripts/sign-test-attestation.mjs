import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PrivateKey, PublicKey } from 'o1js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const servicePath = path.join(rootDir, 'build', 'src', 'OracleService.js');
const keysPath = path.join(rootDir, 'keys', 'devnet-keys.json');

const tenantArg = (process.argv[2] || process.env.TENANT_PK || '').trim();
const salaryArg = (process.argv[3] || process.env.SALARY_GBP || '5400').trim();

if (!tenantArg) {
  console.error('Usage: npm run -s attest:test -- <TENANT_PUBLIC_KEY> [SALARY_GBP=5400]');
  process.exit(1);
}
if (!/^\d+(?:\.\d{1,2})?$/.test(salaryArg) || Number(salaryArg) <= 0) {
  console.error('Invalid SALARY_GBP: expected positive GBP amount with up to 2 decimals.');
  process.exit(1);
}
if (!fs.existsSync(servicePath)) {
  console.error('Missing build/src/OracleService.js — run "npm run build" first.');
  process.exit(1);
}

let tenantKey;
try {
  tenantKey = PublicKey.fromBase58(tenantArg);
} catch {
  console.error('Invalid tenant Mina public key (expected Base58 B62q...).');
  process.exit(1);
}

let rawOracleKey = process.env.ORACLE_PRIVATE_KEY?.trim() || '';
if (!rawOracleKey && fs.existsSync(keysPath)) {
  const keys = JSON.parse(fs.readFileSync(keysPath, 'utf8'));
  rawOracleKey = typeof keys.oraclePrivateKey === 'string' ? keys.oraclePrivateKey.trim() : '';
}
if (!rawOracleKey) {
  console.error('No oracle key found. Set ORACLE_PRIVATE_KEY or run "node build/src/deploy.js --keygen".');
  process.exit(1);
}

let oracleKey;
try {
  oracleKey = PrivateKey.fromBase58(rawOracleKey);
} catch {
  console.error('Invalid ORACLE_PRIVATE_KEY format.');
  process.exit(1);
}

const { OracleService } = await import(pathToFileURL(servicePath).href);
const oracle = new OracleService(oracleKey, {
  fetcher: async (accountId, tenantPublicKey) => ({
    provider: 'Local-Test',
    consentId: 'consent_local_test',
    accountId,
    ownerTenantPublicKey: tenantPublicKey.toBase58(),
    fetchedAt: new Date().toISOString(),
    transactions: [{
      transactionId: `tx_test_${Date.now()}`,
      bookingDate: new Date().toISOString().slice(0, 10),
      amount: Number(salaryArg),
      currency: 'GBP',
      creditDebitIndicator: 'Credit',
      category: 'SALARY',
      description: 'PAYROLL',
    }],
  }),
});

const att = await oracle.attestFromOpenBanking('acc_test_01', tenantKey, {
  timestampMs: BigInt(Date.now()),
});
console.error(`Signed test attestation | salary=£${salaryArg}/mo | oracle=${oracleKey.toPublicKey().toBase58()}`);
console.log(JSON.stringify(OracleService.serialize(att)));
