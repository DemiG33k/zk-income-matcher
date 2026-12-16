import React, { useEffect, useRef, useState } from 'react';
import type { SignedIncomeAttestationJSON } from '../../../src/OracleService.js';
import { ProofWorkerClient, WorkerLike } from '../../../src/proofWorkerClient.js';
import type { ProofProgressEvent, WorkerDebugLog } from '../../../src/proofWorkerTypes.js';
import {
  ConnectedWallet,
  broadcastWithAuro,
  connectAuroWallet,
  getAuroMobileDeepLink,
  isAuroInstalled,
} from '../services/auroWallet.js';
import { saveLocalVerificationReceipt } from '../services/minaVerifier.js';
import { ListingParams } from './LandlordView.js';

export const TenantView: React.FC<{
  params: ListingParams;
  onProofVerified: () => void;
  onDebugLog?: (log: WorkerDebugLog) => void;
}> = ({ params, onProofVerified, onDebugLog }) => {
  const [wallet, setWallet] = useState<ConnectedWallet | null>(null);
  const [mockSalary, setMockSalary] = useState('5200');
  const [attestation, setAttestation] =
    useState<SignedIncomeAttestationJSON | null>(null);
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
      memoryConfig: { idleTimeoutMs: 45_000, useBrowserCache: true },
      onProgress: (ev) => {
        onDebugLog?.({ source: 'worker', level: 'info', message: `[${ev.stage}] ${ev.progress}% - ${ev.message}`, timestamp: new Date().toISOString() });
        setProgress(ev);
      },
      onDebugLog,
    });
    workerClientRef.current = client;
    return () => client.releaseMemory();
  }, []);

  const handleConnectAuro = async () => {
    setError(null);
    try {
      setWallet(await connectAuroWallet());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleConnectDemoWallet = async () => {
    onDebugLog?.({ source: 'main', level: 'info', message: 'Clicked Use Demo Wallet', timestamp: new Date().toISOString() });
    if (!workerClientRef.current) return;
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

  const handleConnectBankOracle = async () => {
    if (!wallet || !workerClientRef.current) return;
    setError(null);
    setBusy(true);
    try {
      const devOraclePriv = (
        import.meta as { env?: Record<string, string | undefined> }
      ).env?.VITE_DEV_ORACLE_PRIVATE_KEY;
      const signed = await workerClientRef.current.attestOracle({
        accountId: 'uk_openbanking_ais_01',
        tenantPublicKey: wallet.publicKey,
        mockMonthlyIncome: Number(mockSalary || 0),
        oraclePrivateKey: devOraclePriv || undefined,
      });
      setAttestation(signed);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleProveAndSubmit = async () => {
    if (!wallet || !attestation || !workerClientRef.current) return;
    setError(null);
    setBusy(true);

    const activeZkApp =
      params.zkAppAddress ||
      'B62qiy32p8kAKnny8ZFwoMhYpBppM1DWVCqAPBYNcXnsAHhnfAAuXgg';
    const isLiveNetwork = Boolean(params.graphqlUrl && params.zkAppAddress);

    try {
      const attestationCopy: SignedIncomeAttestationJSON = { ...attestation };
      const proved = await workerClientRef.current.generateProof({
        attestation: attestationCopy,
        zkAppAddress: activeZkApp,
        rentThreshold: params.rentThreshold || '1500',
        listingId: params.listingId || '1042',
        minTimestamp: String(Date.now() - 30 * 24 * 60 * 60 * 1000),
        feePayerPublicKey: wallet.publicKey,
        senderPrivateKey: wallet.demoPrivateKey,
        graphqlUrl: isLiveNetwork ? params.graphqlUrl : undefined,
        proofsEnabled: isLiveNetwork,
      });

      let finalHash = `zk_local_${Date.now().toString(16)}`;
      if (isLiveNetwork) {
        finalHash =
          wallet.mode === 'auro'
            ? await broadcastWithAuro(proved.transactionJson, params.listingId)
            : await workerClientRef.current.submitSignedTransaction(
                proved.transactionJson,
                params.graphqlUrl
              );
      } else {
        setProgress({
          requestId: 'local_submit',
          stage: 'Completed',
          progress: 100,
          message: 'Proof verified & receipt recorded for landlord.',
          elapsedMs: proved.proveDurationMs,
        });
      }

      setTxHash(finalHash);
      saveLocalVerificationReceipt({
        listingId: params.listingId || '1042',
        tenantPublicKey: wallet.publicKey,
        zkAppAddress: activeZkApp,
        transactionHash: finalHash,
        verifiedAt: new Date().toISOString(),
        network: isLiveNetwork ? 'mina-mesa' : 'local-demo',
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const requiredMin = Number(params.rentThreshold || 0) * 3;

  return (
    <div>
      <div className="card">
        <h2>Property Affordability Check</h2>
        <p className="hint">
          Listing <strong>#{params.listingId}</strong> &bull; Rent:{' '}
          <strong>£{params.rentThreshold}/mo</strong> &bull; Proves income &ge;{' '}
          <strong>£{requiredMin.toLocaleString()}/mo</strong> with zero salary
          disclosure.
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
            <strong>{wallet.mode === 'auro' ? 'Auro Wallet' : 'Demo Wallet'}:</strong>{' '}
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
              <button
                className="btn btn-secondary"
                onClick={handleConnectDemoWallet}
                disabled={busy}
              >
                Use Demo Wallet
              </button>
            </div>
          </>
        )}
      </div>

      <div className="card">
        <div className="step-header">
          <h2 style={{ margin: 0 }}>Step 2: Connect Bank (Oracle Bridge)</h2>
          <span className={`step-pill ${attestation ? 'done' : ''}`}>
            {attestation ? 'Signed' : 'Pending'}
          </span>
        </div>
        <label className="field-label">
          Open Banking Verified Monthly Salary (kept private on-device)
        </label>
        <input
          className="input"
          type="number"
          inputMode="numeric"
          value={mockSalary}
          onChange={(e) => setMockSalary(e.target.value)}
          disabled={!wallet || busy}
        />
        <button
          className="btn"
          disabled={!wallet || busy}
          onClick={handleConnectBankOracle}
        >
          {attestation ? 'Re-Fetch Signed Bank Attestation' : 'Fetch & Sign Bank Income'}
        </button>
        {attestation && (
          <p className="hint" style={{ color: '#34d399' }}>
            Oracle attestation signed for your wallet. Raw salary stays inside
            local device memory only.
          </p>
        )}
      </div>

      <div className="card">
        <div className="step-header">
          <h2 style={{ margin: 0 }}>Step 3: Prove & Submit to Mina</h2>
          <span className={`step-pill ${txHash ? 'done' : ''}`}>
            {txHash ? 'Verified' : 'ZK Worker'}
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
              <strong>Verification Receipt:</strong> {txHash}
            </div>
            <button
              className="btn btn-secondary"
              style={{ marginTop: 8 }}
              onClick={onProofVerified}
            >
              View Landlord Verified Badge &rarr;
            </button>
          </div>
        )}

        {error && <div className="error-text">{error}</div>}
      </div>
    </div>
  );
};
