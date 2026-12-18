import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ProofWorkerClient, WorkerLike } from '../../../src/proofWorkerClient.js';
import type { WorkerDebugLog } from '../../../src/proofWorkerTypes.js';
import { DEPLOYMENT_CONFIG } from '../config/deployment.js';
import {
  VerificationReceipt,
  filterVerifiedEvents,
  formatPenceAsPounds,
  poundsToPenceString,
} from '../services/minaVerifier.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { QrCodeSvg } from '../utils/qrCode.js';

export interface ListingParams {
  listingId: string;
  rentThreshold: string; // GBP string (e.g. "1500" or "1500.50")
  zkAppAddress: string;
  oraclePublicKey: string;
  graphqlUrl: string;
}

export const LandlordView: React.FC<{
  params: ListingParams;
  onChangeParams: (next: ListingParams) => void;
  onSwitchToTenant: () => void;
  onDebugLog?: (log: WorkerDebugLog) => void;
}> = ({ params, onChangeParams, onSwitchToTenant, onDebugLog }) => {
  const [copied, setCopied] = useState(false);
  const [tenantFilter, setTenantFilter] = useState('');
  const [maxAgeDays, setMaxAgeDays] = useState('30');
  const [receipt, setReceipt] = useState<VerificationReceipt | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [lastCheckedKey, setLastCheckedKey] = useState<string | null>(null);

  const workerClientRef = useRef<ProofWorkerClient | null>(null);
  useEffect(() => {
    const client = new ProofWorkerClient({
      workerFactory: () =>
        new Worker(new URL('../worker/zkWorker.ts', import.meta.url), {
          type: 'module',
        }) as unknown as WorkerLike,
      memoryConfig: { idleTimeoutMs: 45_000, useBrowserCache: true },
      onDebugLog,
    });
    workerClientRef.current = client;
    return () => client.releaseMemory();
  }, [onDebugLog]);

  const currentFilterKey = `${params.listingId}|${params.rentThreshold}|${maxAgeDays}|${tenantFilter.trim()}`;
  const isStale = lastCheckedKey !== null && lastCheckedKey !== currentFilterKey;

  const shareUrl = useMemo(() => {
    const base = `${window.location.origin}${window.location.pathname}`;
    const q = new URLSearchParams({
      mode: 'tenant',
      l: /^\d+$/.test(params.listingId) ? params.listingId : '1042',
      r: params.rentThreshold || '1500',
    });
    return `${base}?${q.toString()}`;
  }, [params.listingId, params.rentThreshold]);

  const requiredIncomeLabel = useMemo(() => {
    try {
      const pence = BigInt(poundsToPenceString(params.rentThreshold));
      return formatPenceAsPounds((pence * 3n).toString());
    } catch {
      return '—';
    }
  }, [params.rentThreshold]);

  const refreshStatus = useCallback(async () => {
    if (!workerClientRef.current) return;
    setCheckError(null);
    setChecking(true);
    try {
      if (!DEPLOYMENT_CONFIG.zkAppAddress || !DEPLOYMENT_CONFIG.archiveUrl) {
        throw new Error('Deployment archive configuration is missing.');
      }
      const expectedRentPence = poundsToPenceString(params.rentThreshold);
      const parsedAge = Number(maxAgeDays);
      if (!Number.isInteger(parsedAge) || parsedAge < 1 || parsedAge > 365) {
        throw new Error('Max attestation age must be between 1 and 365 days.');
      }

      const events = await workerClientRef.current.fetchVerificationEvents({
        zkAppAddress: DEPLOYMENT_CONFIG.zkAppAddress,
        graphqlUrl: DEPLOYMENT_CONFIG.graphqlUrl,
        archiveUrl: DEPLOYMENT_CONFIG.archiveUrl,
      });

      const found = filterVerifiedEvents(events, {
        listingId: params.listingId,
        expectedRentPence,
        maxAgeDays: parsedAge,
        minOracleVersion: DEPLOYMENT_CONFIG.minOracleVersion,
        zkAppAddress: DEPLOYMENT_CONFIG.zkAppAddress,
        tenantPublicKey: tenantFilter || undefined,
      });
      setReceipt(found);
      setLastCheckedKey(currentFilterKey);
    } catch (e) {
      setReceipt(null);
      setCheckError(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  }, [params.listingId, params.rentThreshold, maxAgeDays, tenantFilter, currentFilterKey]);

  useEffect(() => {
    void refreshStatus();
  }, []);

  const handleCopy = async () => {
    await copyToClipboard(shareUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleShare = async () => {
    if (navigator.share) {
      await navigator.share({
        title: `Income Check - Listing #${params.listingId}`,
        text: `Verify 3x rent affordability (£${params.rentThreshold}/mo) privately with ZK proof:`,
        url: shareUrl,
      });
    } else {
      await handleCopy();
    }
  };

  return (
    <div>
      <div className="card">
        <h2>1. Create Tenant Verification Request</h2>
        <label className="field-label">Property Listing ID</label>
        <input
          className="input"
          inputMode="numeric"
          value={params.listingId}
          onChange={(e) =>
            onChangeParams({
              ...params,
              listingId: e.target.value.replace(/[^\d]/g, ''),
            })
          }
          placeholder="1042"
        />

        <label className="field-label">Monthly Rent Threshold (£)</label>
        <input
          className="input"
          type="text"
          inputMode="decimal"
          value={params.rentThreshold}
          onChange={(e) =>
            onChangeParams({ ...params, rentThreshold: e.target.value })
          }
          placeholder="1500"
        />
        <p className="hint">
          Circuit requires applicant income &ge; <strong>3x rent</strong> (
          {requiredIncomeLabel}/mo) without exposing exact bank balances. Contract
          and oracle keys are pinned to the deployed config.
        </p>

        <div className="qr-wrap">
          <QrCodeSvg value={shareUrl} size={184} />
          <div className="mono-box">{shareUrl}</div>
        </div>

        <div className="btn-row">
          <button className="btn btn-secondary" onClick={handleCopy}>
            {copied ? 'Copied!' : 'Copy Link'}
          </button>
          <button className="btn" onClick={handleShare}>
            Share / Send
          </button>
        </div>
        <button
          className="btn btn-secondary"
          style={{ marginTop: 8 }}
          onClick={onSwitchToTenant}
        >
          Preview Tenant Link &rarr;
        </button>
      </div>

      <div className="card">
        <div className="step-header">
          <h2 style={{ margin: 0 }}>2. On-Chain Applicant Verification</h2>
          <span
            className={`badge ${receipt && !isStale ? 'verified' : 'unverified'}`}
          >
            {receipt && !isStale
              ? '● Verified On-Chain'
              : isStale
                ? '○ Refresh Needed'
                : '○ Unverified'}
          </span>
        </div>

        <label className="field-label">
          Filter by Tenant Mina Address (optional)
        </label>
        <input
          className="input"
          value={tenantFilter}
          onChange={(e) => setTenantFilter(e.target.value)}
          placeholder="B62q..."
        />

        <label className="field-label">Max Attestation Age (days)</label>
        <input
          className="input"
          type="number"
          min={1}
          max={365}
          inputMode="numeric"
          value={maxAgeDays}
          onChange={(e) => setMaxAgeDays(e.target.value)}
        />

        {receipt && !isStale ? (
          <div className="mono-box">
            <div>
              <strong>Status:</strong> Verified on Mina (&ge; 3x{' '}
              {formatPenceAsPounds(receipt.rentThresholdPence)})
            </div>
            <div>
              <strong>Tenant:</strong> {receipt.tenantPublicKey}
            </div>
            <div>
              <strong>Oracle Version:</strong> {receipt.oracleVersion}
            </div>
            <div>
              <strong>Attestation Issued:</strong>{' '}
              {new Date(Number(receipt.minTimestampMs)).toISOString()}
            </div>
            <div>
              <strong>Block Height:</strong> {receipt.blockHeight}
            </div>
            {receipt.transactionHash && (
              <div>
                <strong>Tx Hash:</strong>{' '}
                <a
                  href={`https://minascan.io/devnet/tx/${encodeURIComponent(receipt.transactionHash)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {receipt.transactionHash}
                </a>
              </div>
            )}
          </div>
        ) : (
          <p className="hint">
            No matching on-chain <code>VerificationSuccessful</code> event found
            for Listing #{params.listingId} at &ge; £{params.rentThreshold}/mo
            within the last {maxAgeDays} day(s) (oracle v
            {DEPLOYMENT_CONFIG.minOracleVersion}+).
          </p>
        )}

        {checkError && <div className="error-text">{checkError}</div>}

        <button
          className="btn btn-secondary"
          style={{ marginTop: 10 }}
          onClick={refreshStatus}
          disabled={checking}
        >
          {checking ? 'Checking Mina Archive...' : 'Refresh On-Chain Status'}
        </button>
      </div>
    </div>
  );
};
