import React, { useState } from 'react';
import { copyToClipboard } from '../utils/clipboard.js';
import type { WorkerDebugLog } from '../../../src/proofWorkerTypes.js';

export const DebugConsole: React.FC<{
  logs: WorkerDebugLog[];
  onClear: () => void;
}> = ({ logs, onClear }) => {
  const [copied, setCopied] = useState(false);

  const envSummary = `origin=${window.location.origin} | crossOriginIsolated=${String(
    window.crossOriginIsolated
  )} | SharedArrayBuffer=${typeof SharedArrayBuffer} | window.mina=${typeof window.mina}`;

  const copyAll = async () => {
    const text = [
      `ENV: ${envSummary}`,
      ...logs.map(
        (l) =>
          `[${l.timestamp}] [${l.source.toUpperCase()}] [${l.level.toUpperCase()}] ${l.message}${
            l.stack ? `\n${l.stack}` : ''
          }`
      ),
    ].join('\n');
    await copyToClipboard(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="card" style={{ borderColor: '#334155' }}>
      <div className="step-header">
        <h2 style={{ margin: 0, fontSize: '0.9rem' }}>
          Debug Console ({logs.length})
        </h2>
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            className="btn btn-secondary"
            style={{ padding: '4px 10px', fontSize: '0.75rem', width: 'auto' }}
            onClick={copyAll}
          >
            {copied ? 'Copied' : 'Copy Log'}
          </button>
          <button
            className="btn btn-secondary"
            style={{ padding: '4px 10px', fontSize: '0.75rem', width: 'auto' }}
            onClick={onClear}
          >
            Clear
          </button>
        </div>
      </div>

      <div className="mono-box" style={{ marginBottom: 8, fontSize: '0.7rem' }}>
        {envSummary}
      </div>

      <div
        className="mono-box"
        style={{
          maxHeight: 220,
          overflowY: 'auto',
          fontSize: '0.7rem',
          lineHeight: 1.45,
        }}
      >
        {logs.length === 0 ? (
          <span style={{ color: '#64748b' }}>
            Waiting for actions... click a button above to trace execution.
          </span>
        ) : (
          logs.map((l, i) => (
            <div
              key={i}
              style={{
                marginBottom: 6,
                color:
                  l.level === 'error'
                    ? '#f87171'
                    : l.level === 'warn'
                      ? '#fbbf24'
                      : '#cbd5e1',
              }}
            >
              <div>
                <strong>
                  [{l.timestamp.split('T')[1]?.replace('Z', '')}] [{l.source}]
                </strong>{' '}
                {l.message}
              </div>
              {l.stack && (
                <pre
                  style={{
                    margin: '3px 0 0',
                    whiteSpace: 'pre-wrap',
                    color: '#fca5a5',
                    fontSize: '0.67rem',
                  }}
                >
                  {l.stack}
                </pre>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
};
