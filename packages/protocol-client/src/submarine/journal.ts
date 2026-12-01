/**
 * The durable record of one submarine swap, as one party sees it.
 *
 * Write-ahead: an irreversible step's journal flag is set and persisted BEFORE the step is taken
 * (`recordIntent`), so a crash between the two leaves a record that over-states rather than under-states what was done.
 * On restart `decideSubmarineActions` re-derives everything from the record and the chains; re-issuing a step that did
 * happen is harmless because every step is idempotent (the same transaction re-broadcast, the same message re-sent).
 *
 * The record never holds a secret — not the preimage, not t, not a private key. Secrets live only in the
 * secret store (`crosschain/secret.ts`), and `serializeSwapRecord` refuses to emit a record that contains one.
 */

import { assertNoSecretInJson } from '../crosschain/secret.js';
import {
  EMPTY_JOURNAL,
  type SettlementProfile,
  type SubmarineAction,
  type SubmarineJournalState,
  type SwapRole,
} from './protocol.js';
import { type SubmarineTerms, transcriptHash } from './transcript.js';

export const SUBMARINE_RECORD_SCHEMA = 'shadow-swap/submarine-swap/v1';

export interface SubmarineEvent {
  readonly seq: number;
  readonly at: string;
  readonly kind: SubmarineAction | 'CREATED' | 'ABANDONED';
  /** `intent` is written before the action is taken, `acknowledged` once the node or counterparty accepted it. */
  readonly phase?: 'intent' | 'acknowledged';
}

export interface SubmarineSwapRecord {
  readonly schema: typeof SUBMARINE_RECORD_SCHEMA;
  readonly transcriptHash: string;
  readonly role: SwapRole;
  readonly profile: SettlementProfile;
  readonly terms: SubmarineTerms;
  readonly journal: SubmarineJournalState;
  readonly events: readonly SubmarineEvent[];
}

export class SubmarineRecordError extends Error {}

export async function newSwapRecord(terms: SubmarineTerms, role: SwapRole, at: string): Promise<SubmarineSwapRecord> {
  return {
    schema: SUBMARINE_RECORD_SCHEMA,
    transcriptHash: await transcriptHash(terms),
    role,
    profile: terms.profile,
    terms,
    journal: EMPTY_JOURNAL,
    events: [{ seq: 0, at, kind: 'CREATED' }],
  };
}

/** The journal flag an action sets, if it is irreversible. */
function journalPatch(record: SubmarineSwapRecord, action: SubmarineAction): Partial<SubmarineJournalState> {
  switch (action) {
    case 'FUND_L1':
      return { l1FundingBroadcast: true };
    case 'FUND_L2':
      return { l2FundingBroadcast: true };
    case 'REQUEST_PRESIG':
      return { presigRequested: true };
    case 'SEND_PRESIG':
      return { presigSent: true };
    case 'RELEASE_PREIMAGE':
      return { preimageReleased: true };
    case 'BROADCAST_L2_CLAIM':
    case 'BROADCAST_L1_CLAIM':
      return revealsSecret(record, action) ? { revealed: true } : {};
    default:
      return {};
  }
}

/** Whether `action` is the one that reveals this party's secret (and so has an acknowledgement worth recording). */
function revealsSecret(record: SubmarineSwapRecord, action: SubmarineAction): boolean {
  return (
    (action === 'BROADCAST_L2_CLAIM' && record.profile === 'sha256-stock-htlc' && record.role === 'xtmSeller') ||
    (action === 'BROADCAST_L1_CLAIM' && record.profile === 'rfc0310-ptlc' && record.role === 'tariSeller')
  );
}

const ROLE_ACTIONS: Readonly<Record<SwapRole, readonly SubmarineAction[]>> = {
  xtmSeller: ['FUND_L1', 'REQUEST_PRESIG', 'RELEASE_PREIMAGE', 'BROADCAST_L2_CLAIM', 'BROADCAST_L1_REFUND'],
  tariSeller: ['FUND_L2', 'SEND_PRESIG', 'BROADCAST_L1_CLAIM', 'BROADCAST_L2_REFUND'],
};

/** Records the intent to take `action`. Persist the returned record, THEN take the action. */
export function recordIntent(record: SubmarineSwapRecord, action: SubmarineAction, at: string): SubmarineSwapRecord {
  if (!ROLE_ACTIONS[record.role].includes(action)) {
    throw new SubmarineRecordError(`a ${record.role} never takes ${action}`);
  }
  return {
    ...record,
    journal: { ...record.journal, ...journalPatch(record, action) },
    events: [...record.events, { seq: record.events.length, at, kind: action, phase: 'intent' }],
  };
}

/**
 * Records that the node (or counterparty) accepted `action`. For the secret-revealing broadcast this is what lets the
 * decision function treat the secret as possibly public; an intent alone does not.
 */
export function recordAcknowledged(record: SubmarineSwapRecord, action: SubmarineAction, at: string): SubmarineSwapRecord {
  if (!ROLE_ACTIONS[record.role].includes(action)) {
    throw new SubmarineRecordError(`a ${record.role} never takes ${action}`);
  }
  const intended = record.events.some((e) => e.kind === action && e.phase !== 'acknowledged');
  if (!intended) throw new SubmarineRecordError(`${action} was acknowledged without a recorded intent`);
  return {
    ...record,
    journal: revealsSecret(record, action) ? { ...record.journal, revealAcknowledged: true } : record.journal,
    events: [...record.events, { seq: record.events.length, at, kind: action, phase: 'acknowledged' }],
  };
}

/** Serialises the record, refusing if any of `secretsHex` appears in it. */
export function serializeSwapRecord(record: SubmarineSwapRecord, secretsHex: readonly string[]): string {
  const json = JSON.stringify(record);
  for (const secret of secretsHex) assertNoSecretInJson(json, secret);
  return json;
}

/** Parses a stored record, refusing one whose transcript hash does not match its own terms (tampered or corrupt). */
export async function parseSwapRecord(json: string): Promise<SubmarineSwapRecord> {
  let parsed: SubmarineSwapRecord;
  try {
    parsed = JSON.parse(json) as SubmarineSwapRecord;
  } catch {
    throw new SubmarineRecordError('record is not JSON');
  }
  if (parsed.schema !== SUBMARINE_RECORD_SCHEMA) throw new SubmarineRecordError('unknown record schema');
  if (parsed.role !== 'xtmSeller' && parsed.role !== 'tariSeller') throw new SubmarineRecordError('unknown role');
  if ((await transcriptHash(parsed.terms)) !== parsed.transcriptHash) {
    throw new SubmarineRecordError('record transcript hash does not match its terms');
  }
  if (parsed.profile !== parsed.terms.profile) throw new SubmarineRecordError('record profile does not match its terms');
  for (const key of Object.keys(EMPTY_JOURNAL) as (keyof SubmarineJournalState)[]) {
    if (typeof parsed.journal?.[key] !== 'boolean') throw new SubmarineRecordError(`journal.${key} is missing`);
  }
  parsed.events.forEach((e, i) => {
    if (e.seq !== i) throw new SubmarineRecordError('events are not a contiguous append-only log');
  });
  return parsed;
}
