/**
 * Persistent swap history: shows all cross-layer swaps this browser has tracked, with their
 * current stage, next recommended action, and links to reload a specific swap.
 *
 * This panel exists for safety as much as UX: a user who closes the tab mid-swap should be able
 * to find their incomplete trade and act on it without having to remember a swap ID.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  assessSwap,
  marketplaceCurrentEpoch,
  TERMINAL_STAGES,
  type CrossLayerSwapRecord,
  type ObservedChainPosition,
} from '@tari-ootle/protocol-client';
import { useApp } from '../state/AppContext.js';
import { formatAddress } from '../lib/format.js';
import { loadHistory, pruneHistory, removeFromHistory } from '../services/swapHistory.js';
import { Card, CardHeader, DataRow, Notice } from './primitives.js';

function formatAge(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

function stageTone(record: CrossLayerSwapRecord): 'info' | 'warn' | 'danger' {
  if (record.stage === 'BLOCKED' || record.stage === 'UNKNOWN') return 'danger';
  if (record.revealAttempt !== undefined) return 'warn';
  return 'info';
}

interface SwapRowProps {
  record: CrossLayerSwapRecord;
  position: ObservedChainPosition;
  onResume: (swapId: string) => void;
  onRemove: (swapId: string) => void;
}

function SwapRow({ record, position, onResume, onRemove }: SwapRowProps) {
  const assessment = useMemo(() => assessSwap(record, position), [record, position]);
  const tone = stageTone(record);
  const isTerminal = TERMINAL_STAGES.includes(record.stage);

  return (
    <div className={`swap-history-row swap-history-row--${tone}`} style={{ borderLeft: `3px solid var(--color-${tone === 'info' ? 'border' : tone === 'warn' ? 'warn' : 'danger'})`, padding: '0.75rem', marginBottom: '0.5rem', borderRadius: '4px', background: 'var(--color-surface-raised)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 600, fontSize: '0.875rem', marginBottom: '0.25rem' }}>
            {record.direction === 'L2_TO_L1' ? 'TARI → XTM' : 'XTM → TARI'}
            {' · '}
            <span style={{ fontFamily: 'monospace', fontSize: '0.8rem' }}>{formatAddress(record.swapId)}</span>
          </div>
          <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginBottom: '0.25rem' }}>
            Stage: <strong>{record.stage}</strong>
            {record.revealAttempt !== undefined && (
              <span style={{ color: 'var(--color-warn)', marginLeft: '0.5rem' }}>
                ⚠ {record.revealAttempt.attempts} claim attempt(s) — secret is public
              </span>
            )}
          </div>
          {assessment.action !== 'NOTHING' && (
            <div style={{ fontSize: '0.8rem', color: 'var(--color-text-secondary)', marginBottom: '0.25rem' }}>
              <strong>Next:</strong> {assessment.reason}
            </div>
          )}
          {record.warnings && record.warnings.length > 0 && (
            <div style={{ fontSize: '0.75rem', color: 'var(--color-warn)', marginTop: '0.25rem' }}>
              {record.warnings.map((w, i) => <div key={i}>{w}</div>)}
            </div>
          )}
        </div>
        <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', whiteSpace: 'nowrap' }}>
          {formatAge(record.updatedAtUnixMs)}
        </div>
      </div>
      <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.5rem' }}>
        {!isTerminal && (
          <button
            className="btn btn--sm btn--primary"
            onClick={() => onResume(record.swapId)}
            aria-label={`Resume swap ${record.swapId}`}
          >
            Resume
          </button>
        )}
        {isTerminal && (
          <button
            className="btn btn--sm btn--ghost"
            onClick={() => onRemove(record.swapId)}
            aria-label={`Remove swap ${record.swapId} from history`}
          >
            Remove
          </button>
        )}
      </div>
    </div>
  );
}

interface SwapHistoryPanelProps {
  /** Called when the user wants to resume a specific swap; the panel hands off the swap ID. */
  onResumeSwap?: (swapId: string) => void;
}

export function SwapHistoryPanel({ onResumeSwap }: SwapHistoryPanelProps) {
  const { config, wallet } = useApp();
  const [records, setRecords] = useState<CrossLayerSwapRecord[]>([]);

  const account = wallet.account;
  const network = wallet.networkId ?? config.network;

  useEffect(() => {
    if (account === undefined) return;
    pruneHistory({ network, l2Account: account });
    setRecords(loadHistory({ network, l2Account: account }));
  }, [account, network]);

  const position = useMemo<ObservedChainPosition>(() => {
    const epoch = marketplaceCurrentEpoch();
    return /^\d+$/.test(epoch) && epoch !== '0' ? { l2CurrentEpoch: Number(epoch) } : {};
  }, [wallet.identityEpoch]);

  const handleResume = useCallback((swapId: string) => {
    onResumeSwap?.(swapId);
  }, [onResumeSwap]);

  const handleRemove = useCallback((swapId: string) => {
    removeFromHistory(swapId);
    setRecords((prev) => prev.filter((r) => r.swapId !== swapId));
  }, []);

  if (account === undefined) {
    return (
      <Card>
        <CardHeader title="Swap history" />
        <Notice tone="info" title="Connect a wallet">
          Connect a wallet to load your cross-layer swap history.
        </Notice>
      </Card>
    );
  }

  const open = records.filter((r) => !TERMINAL_STAGES.includes(r.stage));
  const closed = records.filter((r) => TERMINAL_STAGES.includes(r.stage));
  const urgent = open.filter((r) => r.revealAttempt !== undefined || r.stage === 'BLOCKED' || r.stage === 'UNKNOWN');

  return (
    <Card>
      <CardHeader title="Swap history" />

      {urgent.length > 0 && (
        <Notice tone="danger" title="Swaps need attention">
          {urgent.length} swap(s) require immediate action: a secret has been disclosed or a trade is in an error state.
          Resume each one and follow the instructions.
        </Notice>
      )}

      {records.length === 0 && (
        <p style={{ color: 'var(--color-text-muted)', fontSize: '0.875rem' }}>
          No cross-layer swap history for this account on {network}.
        </p>
      )}

      {open.length > 0 && (
        <div>
          <h4 style={{ fontSize: '0.8rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--color-text-muted)', marginBottom: '0.5rem' }}>
            In progress ({open.length})
          </h4>
          {open.map((r) => (
            <SwapRow
              key={r.swapId}
              record={r}
              position={position}
              onResume={handleResume}
              onRemove={handleRemove}
            />
          ))}
        </div>
      )}

      {closed.length > 0 && (
        <div style={{ marginTop: open.length > 0 ? '1rem' : 0 }}>
          <h4 style={{ fontSize: '0.8rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--color-text-muted)', marginBottom: '0.5rem' }}>
            Completed ({closed.length})
          </h4>
          {closed.map((r) => (
            <SwapRow
              key={r.swapId}
              record={r}
              position={position}
              onResume={handleResume}
              onRemove={handleRemove}
            />
          ))}
        </div>
      )}

      <DataRow label="Account" value={formatAddress(account)} />
      <DataRow label="Network" value={network} />
    </Card>
  );
}
