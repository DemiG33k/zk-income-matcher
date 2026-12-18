import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { SignedIncomeAttestationJSON } from '../../../src/OracleService.js';
import { ProofWorkerClient, WorkerLike } from '../../../src/proofWorkerClient.js';
import type { ProofProgressEvent, WorkerDebugLog } from '../../../src/proofWorkerTypes.js';
import { DEPLOYMENT_CONFIG } from '../config/deployment.js';
import {
  ConnectedWallet,
  broadcastWithAuro,
  connectAuroWallet,
  getAuroMobileDeepLink,
  isAuroInstalled,
} from '../services/auroWallet.js';
import {
  formatPenceAsPounds,
  poundsToPenceString,
} from '../services/minaVerifier.js';
import { ListingParams } from './LandlordView.js';

const BUILD_ENV = (
  import.meta as { env?: { DEV?: boolean; VITE_ORACLE_API_URL?: string } }
).env;
const IS_DEV_BUILD = BUILD_ENV?.DEV === true;
const ORACLE_API_BASE = (BUILD_ENV?.VITE_ORACLE_API_URL ?? '').replace(/\/+$/, '');
const UNSIGNED_INT_RE = /^\d+$/;

function parseAndValidateAttestation(
  rawJson: string,
  expectedTenantPublicKey: string,
  expectedOraclePublicKey: string
): SignedIncomeAttestationJSON {
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  const requiredFields = [
    'monthlyIncome',
    'timestamp',
    'expiresAt',
    'nonce',
    'tenantPublicKey',
    'signature',
    'oraclePublicKey',
  ] as const;

  for (const field of requiredFields) {
    if (typeof parsed[field] !== 'string' || !parsed[field]) {
      throw new Error(`Attestation missing valid string field: ${field}`);
    }
  }

  const att: SignedIncomeAttestationJSON = {
    monthlyIncome: parsed.monthlyIncome as string,
    timestamp: parsed.timestamp as string,
    expiresAt: parsed.expiresAt as string,
    nonce: parsed.nonce as string,
    tenantPublicKey: parsed.tenantPublicKey as string,
    signature: parsed.signature as string,
    oraclePublicKey: parsed.oraclePublicKey as string,
  };

  if (
    !UNSIGNED_INT_RE.test(att.monthlyIncome) ||
    !UNSIGNED_INT_RE.test(att.timestamp) ||
    !UNSIGNED_INT_RE.test(att.expiresAt) ||
    !UNSIGNED_INT_RE.test(att.nonce)
  ) {
    throw new Error('Attestation numeric fields must be unsigned integer strings.');
  }

  const ts = BigInt(att.timestamp);
  const exp = BigInt(att.expiresAt);
  if (exp <= ts) {
    throw new Error('Attestation expiresAt must be greater than timestamp.');
  }
  if (BigInt(Date.now()) > exp) {
    throw new Error('Attestation has already expired.');
  }
  if (att.tenantPublicKey !== expectedTenantPublicKey) {
    throw new Error('Attestation is bound to a different tenant Mina address.');
  }
  if (att.oraclePublicKey !== expectedOraclePublicKey) {
    throw new Error(
      'Attestation oracle public key does not match the pinned contract oracle.'
    );
  }

  return att;
}

export const TenantView: React.FC<{
  params: ListingParams;
  onProofVerified: () => void;
  onDebugLog?: (log: WorkerDebugLog) => void;
}> = ({ params, onProofVerified, onDebugLog }) => {
  const [wallet, setWallet] = useState<ConnectedWallet | null>(null);
  const [attestation, setAttestation] =
    useState<SignedIncomeAttestationJSON | null>(null);
  const [attestationInput, setAttestationInput] = useState('');
  const [progress, setProgress] = useState<ProofProgressEvent | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const workerClientRef = useRef<ProofWorkerClient | null>(null);
  useEffect(() => {
    const client = new ProofWorkerClient({
      workerFactory: () =>
        new Worker(new URL('../worker/zkWorker.ts', import.meta.url), {
          type: 'module',
        }) as unknown as WorkerLike,
      memoryConfig: {
        idleTimeoutMs: 45_000,
        useBrowserCache: true,
        allowDemoWallet: IS_DEV_BUILD,
      },
      onProgress: (ev) => {
        onDebugLog?.({
          source: 'worker',
          level: 'info',
          message: `[${ev.stage}] ${ev.progress}% - ${ev.message}`,
          timestamp: new Date().toISOString(),
        });
        setProgress(ev);
      },
      onDebugLog,
    });
    workerClientRef.current = client;
    return () => client.releaseMemory();
  }, [onDebugLog]);

  const requiredMinLabel = useMemo(() => {
    try {
      const pence = BigInt(poundsToPenceString(params.rentThreshold));
      return formatPenceAsPounds((pence * 3n).toString());
    } catch {
      return '—';
    }
  }, [params.rentThreshold]);

  const handleConnectAuro = async () => {
    setError(null);
    try {
      setWallet(await connectAuroWallet());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleConnectDemoWallet = async () => {
    if (!IS_DEV_BUILD || !workerClientRef.current) return;
    setError(null);
    setBusy(true);
    try {
      const demo = await workerClientRef.current.createDemoWallet();
      setWallet({
        publicKey: demo.publicKey,
        mode: 'demo',
        demoPrivateKey: demo.privateKey,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleFetchServerAttestation = async () => {
    if (!wallet) return;
    setError(null);
    setBusy(true);
    try {
      const res = await fetch(`${ORACLE_API_BASE}/api/oracle/attest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ tenantPublicKey: wallet.publicKey }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(
          `Oracle API returned HTTP ${res.status}${body ? `: ${body.slice(0, 160)}` : ' (server-side oracle endpoint not running yet).'}`
        );
      }
      const rawText = await res.text();
      const validated = parseAndValidateAttestation(
        rawText,
        wallet.publicKey,
        DEPLOYMENT_CONFIG.oraclePublicKey
      );
      setAttestation(validated);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleImportAttestation = () => {
    if (!wallet) return;
    setError(null);
    try {
      const validated = parseAndValidateAttestation(
        attestationInput,
        wallet.publicKey,
        DEPLOYMENT_CONFIG.oraclePublicKey
      );
      setAttestation(validated);
      setAttestationInput('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleProveAndSubmit = async () => {
    if (!wallet || !attestation || !workerClientRef.current) return;
    setError(null);
    setBusy(true);

    try {
      if (!DEPLOYMENT_CONFIG.zkAppAddress || !DEPLOYMENT_CONFIG.graphqlUrl) {
        throw new Error('Deployment configuration is incomplete.');
      }
      const rentThresholdPence = poundsToPenceString(params.rentThreshold);
      if (!UNSIGNED_INT_RE.test(params.listingId)) {
        throw new Error('Listing ID must be an unsigned integer.');
      }

      const attestationCopy: SignedIncomeAttestationJSON = { ...attestation };
      const proved = await workerClientRef.current.generateProof({
        attestation: attestationCopy,
        zkAppAddress: DEPLOYMENT_CONFIG.zkAppAddress,
        rentThreshold: rentThresholdPence,
        listingId: params.listingId,
        minTimestamp: attestation.timestamp,
        feePayerPublicKey: wallet.publicKey,
        senderPrivateKey: wallet.demoPrivateKey,
        graphqlUrl: DEPLOYMENT_CONFIG.graphqlUrl,
        proofsEnabled: true,
        allowLocalSimulation: false,
      });

      const finalHash =
        wallet.mode === 'auro'
          ? await broadcastWithAuro(proved.transactionJson, params.listingId)
          : await workerClientRef.current.submitSignedTransaction(
              proved.transactionJson,
              DEPLOYMENT_CONFIG.graphqlUrl
            );

      setTxHash(finalHash);
      setAttestation(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="card">
        <h2>Property Affordability Check</h2>
        <p className="hint">
          Listing <strong>#{params.listingId}</strong> &bull; Rent:{' '}
          <strong>£{params.rentThreshold}/mo</strong> &bull; Proves income &ge;{' '}
          <strong>{requiredMinLabel}/mo</strong> without disclosing your exact
          salary on-chain or to the landlord.
        </p>
      </div>

      <div className="card">
        <div className="step-header">
          <h2 style={{ margin: 0 }}>Step 1: Connect Mina Wallet</h2>
          <span className={`step-pill ${wallet ? 'done' : ''}`}>
            {wallet ? 'Connected' : 'Required'}
          </span>
        </div>

        {wallet ? (
          <div className="mono-box">
            <strong>{wallet.mode === 'auro' ? 'Auro Wallet' : 'Demo Wallet (dev)'}:</strong>{' '}
            {wallet.publicKey}
          </div>
        ) : (
          <>
            <button className="btn" onClick={handleConnectAuro} disabled={busy}>
              {isAuroInstalled()
                ? 'Connect Auro Wallet'
                : 'Connect Auro Extension'}
            </button>
            <div className="btn-row">
              <a
                className="btn btn-secondary"
                style={{ textAlign: 'center', textDecoration: 'none' }}
                href={getAuroMobileDeepLink(window.location.href)}
              >
                Open in Auro Mobile
              </a>
              {IS_DEV_BUILD && (
                <button
                  className="btn btn-secondary"
                  onClick={handleConnectDemoWallet}
                  disabled={busy}
                >
                  Use Dev Demo Wallet
                </button>
              )}
            </div>
          </>
        )}
      </div>

      <div className="card">
        <div className="step-header">
          <h2 style={{ margin: 0 }}>Step 2: Server-Signed Income Attestation</h2>
          <span className={`step-pill ${attestation ? 'done' : ''}`}>
            {attestation ? 'Loaded' : 'Pending'}
          </span>
        </div>

        <button
          className="btn"
          disabled={!wallet || busy}
          onClick={handleFetchServerAttestation}
        >
          {attestation
            ? 'Re-Fetch Signed Attestation'
            : 'Fetch Bank Attestation (Oracle API)'}
        </button>

        <details style={{ marginTop: 10 }}>
          <summary className="hint" style={{ cursor: 'pointer' }}>
            Paste signed attestation JSON manually (testing)
          </summary>
          <textarea
            className="input"
            rows={4}
            style={{ marginTop: 8, fontFamily: 'monospace', fontSize: '0.75rem' }}
            value={attestationInput}
            onChange={(e) => setAttestationInput(e.target.value)}
            placeholder='{"monthlyIncome":"450000","timestamp":"...","expiresAt":"...","nonce":"...","tenantPublicKey":"B62q...","signature":"7mX...","oraclePublicKey":"B62q..."}'
            disabled={!wallet || busy}
          />
          <button
            className="btn btn-secondary"
            disabled={!wallet || !attestationInput.trim() || busy}
            onClick={handleImportAttestation}
          >
            Validate &amp; Load Attestation
          </button>
        </details>

        {attestation && (
          <p className="hint" style={{ color: '#34d399' }}>
            Attestation matched to your wallet and pinned oracle (expires{' '}
            {new Date(Number(attestation.expiresAt)).toISOString()}). Your exact
            salary stays off-chain and hidden from the landlord; it is held in
            this browser tab&apos;s memory only while generating the proof.
          </p>
        )}
      </div>

      <div className="card">
        <div className="step-header">
          <h2 style={{ margin: 0 }}>Step 3: Prove &amp; Submit to Mina</h2>
          <span className={`step-pill ${txHash ? 'done' : ''}`}>
            {txHash ? 'Submitted' : 'ZK Worker'}
          </span>
        </div>

        <button
          className="btn"
          disabled={!wallet || !attestation || busy}
          onClick={handleProveAndSubmit}
        >
          {busy ? 'Running ZK Worker...' : 'Generate ZK Proof & Submit'}
        </button>

        {progress && (
          <div>
            <div className="progress-track">
              <div
                className="progress-fill"
                style={{ width: `${progress.progress}%` }}
              />
            </div>
            <p className="hint">
              <strong>{progress.stage}</strong> ({progress.progress}%) &mdash;{' '}
              {progress.message}
            </p>
          </div>
        )}

        {txHash && (
          <div style={{ marginTop: 10 }}>
            <div className="mono-box">
              <strong>Transaction Hash:</strong>{' '}
              <a
                href={`https://minascan.io/devnet/tx/${encodeURIComponent(txHash)}`}
                target="_blank"
                rel="noreferrer"
              >
                {txHash}
              </a>
            </div>
            <p className="hint">
              Once confirmed in a Devnet block (~2–4 mins), the landlord badge
              updates automatically from on-chain events.
            </p>
            <button
              className="btn btn-secondary"
              style={{ marginTop: 8 }}
              onClick={onProofVerified}
            >
              View Landlord On-Chain Status &rarr;
            </button>
          </div>
        )}

        {error && <div className="error-text">{error}</div>}
      </div>
    </div>
  );
};
