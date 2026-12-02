/**
 * XTM ⇄ TARI submarine swap (hash-lock profile): whether it can be offered here, and — for a swap the user's local
 * Shadow Swap agent is running — where it stands.
 *
 * Settlement does not run in the browser. The escrow is an Ootle output no browser wallet can build yet (it needs the
 * wallet change in tools/ootle-wallet-patch), and the L1 leg needs the user's own console wallet. The local agent drives
 * both, asks the user to approve each step in its own window, and writes a session snapshot this panel can open. The
 * panel shows the snapshot; it never acts on it and offers no control that moves funds.
 */
import { useMemo, useState } from 'react';
import { explainSubmarineRoute } from '@tari-ootle/protocol-client/submarine';
import { useApp } from '../state/AppContext.js';
import { activeDeployment, submarineSwapAvailability } from '../services/protocolDeployment.js';
import { MAX_SESSION_SNAPSHOT_CHARS, type SessionSnapshot, parseSessionSnapshot, roughDuration } from '../lib/submarineSession.js';
import { Badge, Card, CardHeader, DataRow, Notice } from './primitives.js';

const STEP_TONE = { done: 'ok', active: 'info', pending: 'neutral', skipped: 'neutral' } as const;
const REFUND_TONE = { available: 'warn', 'in-flight': 'info', done: 'ok', 'not-needed': 'ok', 'not-yet': 'neutral', 'not-applicable': 'neutral' } as const;

export function SubmarineSwapPanel() {
  const { config } = useApp();
  const network = config.network;
  const [snapshot, setSnapshot] = useState<SessionSnapshot | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  const route = useMemo(() => {
    const deployment = activeDeployment(network);
    const availability =
      deployment === undefined
        ? ({ available: false, kind: 'NOT_VERIFIED', reason: 'The network generation has not been verified in this session, so nothing is offered yet.' } as const)
        : submarineSwapAvailability(deployment);
    return explainSubmarineRoute({ availability });
  }, [network]);

  const open = (text: string) => {
    setError(undefined);
    try {
      setSnapshot(parseSessionSnapshot(text, { network }));
    } catch (e) {
      setSnapshot(undefined);
      setError((e as Error).message);
    }
  };

  const view = snapshot?.view;
  return (
    <Card>
      <CardHeader title="XTM ⇄ TARI submarine swap (hash lock)" actions={<Badge tone="testnet">Experimental</Badge>} />
      <p className="muted">
        Each side locks its own coins: your XTM in a Minotari hash-time-locked output, the other party&apos;s TARI in an
        Ootle escrow bound to the same secret. Claiming the TARI reveals the secret that claims the XTM; if either side
        stops, each refund needs nothing from the other party. No custodian, no wrapped asset.
      </p>

      <h3>Can it be offered here?</h3>
      {route.offered ? (
        <Notice tone="info" title="Offered on this network">Your local agent still checks your wallet and indexer before any funding step.</Notice>
      ) : (
        <ul className="stack" style={{ gap: 'var(--s-2)', paddingLeft: 0, listStyle: 'none' }} aria-label="Why this route is not offered">
          {route.reasons.map((r) => (
            <li key={`${r.source}:${r.text}`} className="row" style={{ gap: 'var(--s-2)', alignItems: 'baseline' }}>
              <Badge tone={r.source.startsWith('network') ? 'danger' : 'warn'}>{r.source}</Badge>
              <span className="hint">{r.text}</span>
            </li>
          ))}
        </ul>
      )}

      <h3>Follow a swap your local agent is running</h3>
      <p className="hint">
        The agent asks you to approve every step that moves funds or reveals the secret, in its own window. It writes a
        session file after each look at the chains; open it here to see progress, deadlines, fees and your refund. Nothing
        in the file is secret, and nothing here acts on it.
      </p>
      <label className="btn">
        Open a session file
        <input
          type="file"
          accept=".json,application/json"
          style={{ display: 'none' }}
          aria-label="Session file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file === undefined) return;
            if (file.size > MAX_SESSION_SNAPSHOT_CHARS) {
              setError('That file is larger than any session snapshot; nothing was read from it.');
              return;
            }
            void file.text().then(open, (err: Error) => setError(err.message));
          }}
        />
      </label>
      {error !== undefined && <Notice tone="danger" title="Not shown">{error}</Notice>}

      {view !== undefined && snapshot !== undefined && (
        <div className="stack" style={{ gap: 'var(--s-3)' }}>
          <Notice tone={view.stage === 'L1_REFUSED' ? 'danger' : view.stage === 'REFUND_AVAILABLE' ? 'warn' : 'info'} title={view.headline}>
            You are the {view.role === 'xtmSeller' ? 'XTM seller' : 'TARI seller'}. Snapshot from {snapshot.writtenAt}
            {view.waitingFor === null ? '' : `; waiting for ${view.waitingFor}`}.
          </Notice>
          <ol className="stack" style={{ gap: 'var(--s-1)', paddingLeft: 'var(--s-4)' }} aria-label="Swap steps">
            {view.steps.map((s) => (
              <li key={s.id}>
                <Badge tone={STEP_TONE[s.state]}>{s.state}</Badge> {s.label}
              </li>
            ))}
          </ol>
          {view.next !== null && (
            <Notice tone={view.next.irreversible ? 'warn' : 'info'} title={`Next: ${view.next.label}`}>
              {view.next.explanation}
              {view.next.disclosures.length > 0 && <> Becomes public: {view.next.disclosures.join('; ')}.</>}
              {' '}
              <strong>Approve it in your local agent{view.next.irreversible ? ' — it cannot be undone once broadcast' : ''}.</strong>
            </Notice>
          )}
          {view.deadlines.map((d) => (
            <DataRow
              key={d.label}
              label={d.label}
              value={[d.l2Epoch === undefined ? null : `epoch ${d.l2Epoch}`, d.l1Height === undefined ? null : `height ${d.l1Height}`, roughDuration(d.etaSeconds) || null]
                .filter(Boolean)
                .join(' · ')}
              tone={d.blocksLeft !== undefined && d.blocksLeft < 20 ? 'warn' : undefined}
            />
          ))}
          {view.fees.map((f) => (
            <DataRow key={f.label} label={f.label} value={f.value} />
          ))}
          <DataRow label="Your refund" value={<><Badge tone={REFUND_TONE[view.refund.status]}>{view.refund.status}</Badge> {view.refund.explanation}</>} />
          {view.warnings.map((w) => (
            <p key={w} className="hint">{w}</p>
          ))}
        </div>
      )}
    </Card>
  );
}
