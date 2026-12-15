import React, { useEffect, useState } from 'react';
import { copyToClipboard } from '../utils/clipboard.js';
import { QrCodeSvg } from '../utils/qrCode.js';
import {
  VerificationReceipt,
  checkListingVerificationStatus,
} from '../services/minaVerifier.js';

export interface ListingParams {
  listingId: string;
  rentThreshold: string;
  zkAppAddress: string;
  oraclePublicKey: string;
  graphqlUrl: string;
}

export const LandlordView: React.FC<{
  params: ListingParams;
  onChangeParams: (next: ListingParams) => void;
  onSwitchToTenant: () => void;
}> = ({ params, onChangeParams, onSwitchToTenant }) => {
  const [copied, setCopied] = useState(false);
  const [tenantFilter, setTenantFilter] = useState('');
  const [receipt, setReceipt] = useState<VerificationReceipt | null>(null);
  const [checking, setChecking] = useState(false);

  const shareUrl = React.useMemo(() => {
    const base = `${window.location.origin}${window.location.pathname}`;
    const q = new URLSearchParams({
      mode: 'tenant',
      l: params.listingId || '1042',
      r: params.rentThreshold || '1500',
    });
    if (params.zkAppAddress) q.set('z', params.zkAppAddress);
    if (params.oraclePublicKey) q.set('o', params.oraclePublicKey);
    return `${base}?${q.toString()}`;
  }, [params]);

  const refreshStatus = async () => {
    setChecking(true);
    try {
      const found = await checkListingVerificationStatus({
        listingId: params.listingId,
        tenantPublicKey: tenantFilter || undefined,
        zkAppAddress: params.zkAppAddress || undefined,
        graphqlUrl: params.graphqlUrl || undefined,
      });
      setReceipt(found);
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void refreshStatus();
  }, [params.listingId, tenantFilter]);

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

  const requiredIncome = (Number(params.rentThreshold || 0) * 3).toLocaleString();

  return (
    <div>
      <div className="card">
        <h2>1. Create Tenant Verification Request</h2>
        <label className="field-label">Property Listing ID</label>
        <input
          className="input"
          value={params.listingId}
          onChange={(e) =>
            onChangeParams({ ...params, listingId: e.target.value })
          }
          placeholder="1042"
        />

        <label className="field-label">Monthly Rent Threshold (£ / $)</label>
        <input
          className="input"
          type="number"
          inputMode="numeric"
          value={params.rentThreshold}
          onChange={(e) =>
            onChangeParams({ ...params, rentThreshold: e.target.value })
          }
          placeholder="1500"
        />
        <p className="hint">
          Circuit requires applicant income &ge; <strong>3x rent</strong> (
          {requiredIncome}/mo) without exposing exact bank balances.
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
          <h2 style={{ margin: 0 }}>2. Applicant Verification Status</h2>
          <span className={`badge ${receipt ? 'verified' : 'unverified'}`}>
            {receipt ? '● Verified' : '○ Unverified'}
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

        {receipt ? (
          <div className="mono-box">
            <div>
              <strong>Status:</strong> Verified (&ge; 3x rent proven)
            </div>
            <div>
              <strong>Tenant:</strong> {receipt.tenantPublicKey}
            </div>
            <div>
              <strong>Tx Hash:</strong> {receipt.transactionHash}
            </div>
            <div>
              <strong>Verified At:</strong> {receipt.verifiedAt}
            </div>
          </div>
        ) : (
          <p className="hint">
            No valid <code>VerificationSuccessful</code> proof recorded for
            Listing #{params.listingId} yet.
          </p>
        )}

        <button
          className="btn btn-secondary"
          style={{ marginTop: 10 }}
          onClick={refreshStatus}
          disabled={checking}
        >
          {checking ? 'Checking Mina Events...' : 'Refresh Verification Badge'}
        </button>
      </div>
    </div>
  );
};
