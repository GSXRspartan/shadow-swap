/**
 * A hash-lock submarine swap is driven by the user's LOCAL Shadow Swap agent (it holds the wallets' gRPC, the swap
 * journal and the secret, and asks the user to approve each step). The agent writes a session snapshot after every
 * look at the two chains: `describeSubmarineSession`'s view, nothing secret. The app opens that file to show progress.
 *
 * The snapshot is untrusted input to the page: it is size-limited, schema-checked, and refused when it is for another
 * network than the one the app is on. It can only ever be DISPLAYED; nothing in it is acted on.
 */
import type { SessionView } from '@tari-ootle/protocol-client/submarine';

export const SESSION_SNAPSHOT_SCHEMA = 'shadow-swap/submarine-session-view/v1';
export const MAX_SESSION_SNAPSHOT_CHARS = 64 * 1024;

export interface SessionSnapshot {
  readonly schema: typeof SESSION_SNAPSHOT_SCHEMA;
  readonly writtenAt: string;
  /** The Minotari network the swap runs on (`localnet`, `esmeralda`, …). */
  readonly network: string;
  readonly transcriptHash: string;
  readonly view: SessionView;
}

const STAGES = new Set([
  'READY_TO_FUND_L1', 'WAITING_FOR_L1_FUNDING', 'WAITING_FOR_L1_CONFIRMATIONS', 'L1_REFUSED', 'READY_TO_FUND_L2',
  'WAITING_FOR_ESCROW', 'READY_TO_CLAIM_L2', 'WAITING_FOR_CLAIM', 'READY_TO_CLAIM_L1', 'CONFIRMING_SETTLEMENT',
  'SETTLED', 'REFUND_WAITING', 'REFUND_AVAILABLE', 'REFUNDING', 'REFUNDED', 'CHAINS_UNREADABLE', 'EXPIRED_UNFUNDED',
]);
const REFUND = new Set(['not-applicable', 'not-yet', 'available', 'in-flight', 'done', 'not-needed']);

const isStr = (v: unknown): v is string => typeof v === 'string';
const strArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

/** Front-end network ids that map to a Minotari network name. */
export function minotariNetworkOf(frontendNetwork: string): string {
  return frontendNetwork === 'localnet' || frontendNetwork === 'localtest' ? 'localnet' : frontendNetwork;
}

export function parseSessionSnapshot(text: string, expected: { readonly network: string }): SessionSnapshot {
  if (text.length > MAX_SESSION_SNAPSHOT_CHARS) throw new Error('That file is larger than any session snapshot; nothing was read from it.');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('Not a session snapshot (not JSON).');
  }
  const s = raw as Partial<SessionSnapshot>;
  if (s?.schema !== SESSION_SNAPSHOT_SCHEMA) throw new Error('Not a Shadow Swap submarine session snapshot.');
  if (!isStr(s.network) || !isStr(s.writtenAt) || !isStr(s.transcriptHash) || !/^[0-9a-f]{64}$/.test(s.transcriptHash)) {
    throw new Error('The snapshot is missing its network, time or swap identity.');
  }
  if (s.network !== minotariNetworkOf(expected.network)) {
    throw new Error(`This snapshot is for ${s.network}; the app is on ${expected.network}. It is not shown.`);
  }
  const v = s.view as Partial<SessionView> | undefined;
  if (
    v === undefined ||
    (v.role !== 'xtmSeller' && v.role !== 'tariSeller') ||
    !isStr(v.stage) || !STAGES.has(v.stage) ||
    !isStr(v.headline) ||
    !Array.isArray(v.steps) || !v.steps.every((x) => isStr(x?.id) && isStr(x?.label) && ['done', 'active', 'pending', 'skipped'].includes(x?.state as string)) ||
    !Array.isArray(v.deadlines) || !Array.isArray(v.fees) || !v.fees.every((f) => isStr(f?.label) && isStr(f?.value)) ||
    v.refund === undefined || !REFUND.has(v.refund.status) || !isStr(v.refund.explanation) ||
    !strArr(v.warnings) ||
    (v.next !== null && (v.next === undefined || !isStr(v.next.label) || !isStr(v.next.explanation) || !strArr(v.next.disclosures) || v.next.approval !== 'required'))
  ) {
    throw new Error('The snapshot does not have the shape of a session view; it is not shown.');
  }
  return s as SessionSnapshot;
}

/** "about 2 h 5 min" from seconds; the heights and epochs beside it are the facts. */
export function roughDuration(seconds: number | undefined): string {
  if (seconds === undefined) return '';
  if (seconds <= 0) return 'now';
  const m = Math.round(seconds / 60);
  if (m < 60) return `about ${m} min`;
  const h = Math.floor(m / 60);
  return `about ${h} h${m % 60 === 0 ? '' : ` ${m % 60} min`}`;
}
