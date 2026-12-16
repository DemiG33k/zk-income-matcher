import React, { useCallback, useEffect, useState } from 'react';
import type { WorkerDebugLog } from '../../src/proofWorkerTypes.js';
import { DEPLOYMENT_CONFIG } from './config/deployment.js';
import { DebugConsole } from './components/DebugConsole.js';
import { LandlordView, ListingParams } from './components/LandlordView.js';
import { TenantView } from './components/TenantView.js';

export const App: React.FC = () => {
  const search = new URLSearchParams(window.location.search);
  const initialMode = search.get('mode') === 'tenant' ? 'tenant' : 'landlord';

  const [role, setRole] = useState<'landlord' | 'tenant'>(initialMode);
  const [logs, setLogs] = useState<WorkerDebugLog[]>([]);
  const [params, setParams] = useState<ListingParams>({
    listingId: search.get('l') ?? '1042',
    rentThreshold: search.get('r') ?? '1500',
    zkAppAddress: search.get('z') || DEPLOYMENT_CONFIG.zkAppAddress,
    oraclePublicKey: search.get('o') || DEPLOYMENT_CONFIG.oraclePublicKey,
    graphqlUrl: search.get('g') || DEPLOYMENT_CONFIG.graphqlUrl,
  });

  const pushLog = useCallback((entry: WorkerDebugLog) => {
    setLogs((prev) => [...prev.slice(-99), entry]);
  }, []);

  useEffect(() => {
    const onErr = (ev: ErrorEvent) => {
      pushLog({
        source: 'main',
        level: 'error',
        message: `Uncaught: ${ev.message} (${ev.filename}:${ev.lineno}:${ev.colno})`,
        stack: ev.error?.stack,
        timestamp: new Date().toISOString(),
      });
    };
    const onRej = (ev: PromiseRejectionEvent) => {
      const r = ev.reason;
      pushLog({
        source: 'main',
        level: 'error',
        message: `Unhandled rejection: ${r instanceof Error ? r.message : String(r)}`,
        stack: r instanceof Error ? r.stack : undefined,
        timestamp: new Date().toISOString(),
      });
    };
    window.addEventListener('error', onErr);
    window.addEventListener('unhandledrejection', onRej);
    return () => {
      window.removeEventListener('error', onErr);
      window.removeEventListener('unhandledrejection', onRej);
    };
  }, [pushLog]);

  return (
    <main className="app-shell">
      <header className="header">
        <div>
          <h1 className="brand-title">ZK-Income Matcher</h1>
          <p className="brand-sub">Mina Protocol &bull; Private 3x Rent Proof</p>
        </div>
        <span className={`status-badge ${params.zkAppAddress && params.graphqlUrl ? "verified" : "unverified"}`}>
          {params.zkAppAddress && params.graphqlUrl
            ? `Live: ${DEPLOYMENT_CONFIG.network || "devnet"}`
            : "Local Demo"}
        </span>
      </header>

      <nav className="role-tabs" aria-label="Role switcher">
        <button
          className={`role-tab ${role === 'landlord' ? 'active' : ''}`}
          onClick={() => setRole('landlord')}
        >
          Landlord
        </button>
        <button
          className={`role-tab ${role === 'tenant' ? 'active' : ''}`}
          onClick={() => setRole('tenant')}
        >
          Tenant
        </button>
      </nav>

      {role === 'landlord' ? (
        <LandlordView
          params={params}
          onChangeParams={setParams}
          onSwitchToTenant={() => {
            pushLog({
              source: 'main',
              level: 'info',
              message: 'Switched to Tenant tab',
              timestamp: new Date().toISOString(),
            });
            setRole('tenant');
          }}
        />
      ) : (
        <TenantView
          params={params}
          onProofVerified={() => setRole('landlord')}
          onDebugLog={pushLog}
        />
      )}

      <DebugConsole logs={logs} onClear={() => setLogs([])} />
    </main>
  );
};
