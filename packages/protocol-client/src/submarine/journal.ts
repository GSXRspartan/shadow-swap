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
  readonly kind: SubmarineAction | 'CREATED' | 'ABANDONED' | 'LOCK_BOUND' | 'FUND_L2_NOT_LANDED';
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

/**
 * sha256-stock-htlc with the stock Minotari wallet: the wallet generates the preimage when it funds the HTLC, so the
 * hash lock does not exist when the terms are agreed. The terms are agreed with this placeholder and bound, once, to the
 * hash the funded HTLC carries (`bindShaLock`). Nothing that depends on the lock — the escrow — can be built before.
 */
export const UNBOUND_SHA256_LOCK = '0'.repeat(64);

export function shaLockIsBound(terms: SubmarineTerms): boolean {
  return terms.lock.kind !== 'sha256' || terms.lock.hash !== UNBOUND_SHA256_LOCK;
}

/**
 * Binds an unbound sha256 lock to the hash the funded L1 HTLC carries, and re-derives the transcript hash. The journal
 * and events carry over; the binding is itself an event. Refuses a lock that is already bound (it can never change).
 */
export async function bindShaLock(record: SubmarineSwapRecord, hashHex: string, at: string): Promise<SubmarineSwapRecord> {
  if (record.terms.profile !== 'sha256-stock-htlc' || record.terms.lock.kind !== 'sha256') {
    throw new SubmarineRecordError('only a sha256-stock-htlc swap binds its lock after funding');
  }
  if (shaLockIsBound(record.terms)) throw new SubmarineRecordError('the hash lock is already bound');
  const hash = hashHex.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash) || hash === UNBOUND_SHA256_LOCK) throw new SubmarineRecordError('not a SHA-256 hash lock');
  const terms: SubmarineTerms = { ...record.terms, lock: { kind: 'sha256', hash } };
  return {
    ...record,
    terms,
    transcriptHash: await transcriptHash(terms),
    events: [...record.events, { seq: record.events.length, at, kind: 'LOCK_BOUND' }],
  };
}

/** Records the intent to take `action`. Persist the returned record, THEN take the action. */
export function recordIntent(record: SubmarineSwapRecord, action: SubmarineAction, at: string): SubmarineSwapRecord {
  if (!ROLE_ACTIONS[record.role].includes(action)) {
    throw new SubmarineRecordError(`a ${record.role} never takes ${action}`);
  }
  if (!shaLockIsBound(record.terms) && action !== 'FUND_L1' && action !== 'BROADCAST_L1_REFUND') {
    throw new SubmarineRecordError(`${action} needs the hash lock bound to the funded HTLC first`);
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

/**
 * Evidence that an escrow funding did not land: the validators report the escrow's substate as never created, and either
 * the submission was refused outright or the commit window for it has passed.
 */
export interface EscrowNotLandedEvidence {
  /** A validator's committed answer for the agreed escrow id (NOT an indexer cache): the substate does not exist. */
  readonly escrowState: 'DoesNotExist';
  readonly why: 'submission-refused' | 'commit-window-passed';
}

/**
 * Re-opens `FUND_L2` after a funding that provably did not land, so the tariSeller can fund again while funding is still
 * useful (`decideSubmarineActions` re-checks the deadline).
 *
 * Safe for this action alone: the escrow's id is the commitment of the transcript-derived mask and the agreed amount,
 * so every funding of a swap creates the SAME substate. If an earlier attempt commits after all, a later one fails as a
 * duplicate instead of paying twice. `FUND_L1` is never re-opened: the stock wallet makes a fresh preimage and a fresh
 * output each time, so a second funding would lock a second amount.
 */
export function recordFundL2NotLanded(record: SubmarineSwapRecord, evidence: EscrowNotLandedEvidence, at: string): SubmarineSwapRecord {
  if (record.role !== 'tariSeller') throw new SubmarineRecordError('only the tariSeller funds the escrow');
  if (!record.journal.l2FundingBroadcast) throw new SubmarineRecordError('no escrow funding is recorded');
  if (evidence.escrowState !== 'DoesNotExist') throw new SubmarineRecordError('the escrow exists or its state is not known');
  if (evidence.why !== 'submission-refused' && evidence.why !== 'commit-window-passed') {
    throw new SubmarineRecordError('not evidence that the funding did not land');
  }
  return {
    ...record,
    journal: { ...record.journal, l2FundingBroadcast: false },
    events: [...record.events, { seq: record.events.length, at, kind: 'FUND_L2_NOT_LANDED' }],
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
