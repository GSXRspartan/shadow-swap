/**
 * The cross-layer exchange lifecycle, and its recovery.
 *
 * A cross-layer trade spans two chains and four transactions. A browser closing must never
 * destroy the ability to recover funds, so every stage is reconstructible from durable
 * non-secret state plus fresh chain reads — and the stages that rest on a user's word say so in
 * their names.
 *
 * WHERE THE PREIMAGE LIVES, which is the one genuinely hard question here.
 *
 * `send_sha_atomic_swap` generates the preimage inside the L1 wallet and returns it ONCE. Whoever
 * funds L1 holds it, and needs it later to claim the counterparty's L2 escrow. So it cannot
 * simply be discarded — but it must not sit in browser storage either, where it is readable by
 * anything with access to the origin and survives in backups.
 *
 * The resolution: **the preimage's durable home is the local companion beside the L1 wallet**,
 * which is where it was produced. The browser holds only its HASH (public, and already committed
 * on both chains) and fetches the preimage from the companion at the moment it builds a claim.
 * `CrossLayerSwapRecord` therefore has no preimage field at all, and `assertRecordIsSafe` refuses
 * to persist anything shaped like one. On reload the browser recovers the stage from chain and
 * re-fetches the secret only when it is about to be spent.
 *
 * An ambiguous submission is UNKNOWN, never failed: a cross-layer leg that may have committed
 * must be checked against chain state before anything is retried, because retrying a funded
 * escrow would fund a second one.
 */

import { checkProposedTimeouts, type SwapDirection } from './atomicSwap.js';

/**
 * Stages, in the order a successful exchange passes through them. Ordered so a UI can show
 * progress and a test can assert monotonicity.
 */
export type SwapStage =
  /** Terms agreed, nothing funded. Either side may still walk away at no cost. */
  | 'QUOTED'
  /** The L1 leg has been submitted but not confirmed. May or may not have committed. */
  | 'L1_FUNDING_SUBMITTED'
  /** The L1 escrow is confirmed on chain, with its amount and hash lock verified by a read. */
  | 'L1_FUNDED'
  /** The L2 leg has been submitted. */
  | 'L2_FUNDING_SUBMITTED'
  /** Both escrows exist and have been verified against each other. */
  | 'BOTH_FUNDED'
  /** The secret holder has claimed the L2 escrow, publishing the preimage on L2. */
  | 'PREIMAGE_REVEALED'
  /** The second claim is in: both sides settled, balances reconciled. */
  | 'SETTLED'
  /** An L2 escrow was recovered by its funder after expiry. */
  | 'L2_REFUNDED'
  /** An L1 escrow was recovered by its funder after its height. */
  | 'L1_REFUNDED'
  /** A submission's outcome could not be established. Requires a chain read, never a retry. */
  | 'UNKNOWN'
  /** Something checkable disagrees; `blockers` says what. */
  | 'BLOCKED';

export const SWAP_STAGES: readonly SwapStage[] = [
  'QUOTED',
  'L1_FUNDING_SUBMITTED',
  'L1_FUNDED',
  'L2_FUNDING_SUBMITTED',
  'BOTH_FUNDED',
  'PREIMAGE_REVEALED',
  'SETTLED',
  'L2_REFUNDED',
  'L1_REFUNDED',
  'UNKNOWN',
  'BLOCKED',
];

/** Stages from which no further action is possible. */
export const TERMINAL_STAGES: readonly SwapStage[] = ['SETTLED', 'L2_REFUNDED', 'L1_REFUNDED'];

/**
 * The durable record. ONLY non-secret identifiers and public chain data.
 *
 * No preimage field exists, by construction — see the module comment. The hash lock IS here
 * because it is committed in both escrows and is public on both chains.
 */
export interface CrossLayerSwapRecord {
  readonly swapId: string;
  readonly direction: SwapDirection;
  readonly network: string;
  readonly stage: SwapStage;
  /** Who this client is in the trade. Decides which legs it may sign. */
  readonly role: 'USER' | 'MAKER';
  readonly l2Account: string;
  readonly l1Address: string;
  readonly counterpartyL2PublicKey: string;
  readonly counterpartyL1Address: string;
  readonly hashLockHex: string;
  readonly l2ResourceAddress: string;
  readonly l2RawAmount: string;
  readonly l1MicroAmount: string;
  /** Deadlines, both absolute and both derived rather than chosen. */
  readonly l2ExpiresAtEpoch: number;
  readonly l1RefundHeight: number;
  /** Chain references, filled in as each leg lands. */
  readonly l1OutputHashHex?: string;
  readonly l1FundingTxId?: string;
  readonly l2EscrowComponent?: string;
  readonly l2FundingTxId?: string;
  readonly l2ClaimTxId?: string;
  readonly l1ClaimTxId?: string;
  readonly refundTxId?: string;
  /** Balance baselines, so a receipt is reconciled against a delta rather than a guess. */
  readonly l2BaselineRaw?: string;
  readonly l1BaselineMicro?: string;
  readonly blockers?: readonly string[];
  /**
   * Durable, non-blocking facts a user must keep seeing — for example that the L1 output
   * disappeared in a reorganisation after the L2 leg was funded. Unlike `blockers`, a warning
   * never removes a refund path.
   */
  readonly warnings?: readonly string[];
  /**
   * Write-ahead marker for a submission in flight, saved BEFORE the wallet is asked. A reload or
   * a second click then resumes or resolves this one instead of creating another. `requestId` is
   * the wallet's own approval-request id where the wallet has one (L2), so the same request is
   * resumed rather than re-created.
   */
  readonly pending?: {
    readonly action: 'FUND_L1' | 'FUND_L2' | 'CLAIM_L2' | 'CLAIM_L1' | 'REFUND_L2' | 'REFUND_L1';
    readonly requestId?: string;
    readonly startedAtUnixMs: number;
  };
  /**
   * Write-ahead record that this client has handed its secret to a wallet in an L2 claim, saved
   * BEFORE the wallet is asked. From that moment the secret must be treated as public whatever
   * the claim's fate: a rejected, dropped, expired or never-approved claim still carried it in a
   * transaction body, a dry run or a wallet's request queue. The only safe response is then to
   * keep claiming until a claim commits or the escrow expires — never to fall back to "too close
   * to claim, wait", which is right only BEFORE the first disclosure.
   *
   * Local only: `mergeCompanionRecord` never adopts it from an imported file.
   */
  readonly revealAttempt?: {
    readonly firstAtUnixMs: number;
    readonly attempts: number;
    readonly lastAtUnixMs: number;
  };
  /**
   * The last L1 tip the local companion actually read, and when. A browser cannot read the L1
   * tip, so it may use this — only conservatively (see `conservativeL1TipEstimate`).
   */
  readonly l1TipObservation?: { readonly height: number; readonly atUnixMs: number };
  /**
   * How this client PROVED the L1 leg holds the agreed amount, and when. Written only by a
   * chain observation that carried the evidence (`applyL1Observation`); never by an import, and
   * dropped whenever an observation fails to re-prove it. `agreedMicro` is recorded with it so
   * a proof for one amount can never be read as a proof for a larger one.
   */
  readonly l1AmountProof?: {
    readonly basis: 'MINIMUM_VALUE_PROMISE' | 'COMMITMENT_OPENING';
    readonly atLeastMicro: string;
    readonly agreedMicro: string;
    readonly outputHashHex: string;
    readonly observedAtUnixMs: number;
  };
  /**
   * The maker-signed wall-clock expiry from the quote invitation, if one was present. Stored so
   * the pre-submission guard survives a browser restart without requiring the invitation to be
   * re-imported. Only enforced for FUND actions, never for CLAIM or REFUND, which must remain
   * reachable regardless of when the quote was issued.
   */
  readonly quoteExpiresAtMs?: number;
  /** This client's own L2 public key (hex), from its account's owner rule — chain data. */
  readonly ownL2PublicKey?: string;
  /** The recorded CrossLayerHtlc template the L2 escrow must be an instance of. */
  readonly l2TemplateAddress?: string;
  /**
   * The exact evidence `SETTLED` rests on: this client's own claim transaction, tied to this
   * trade's escrow or output. A balance increase alone never settles a trade.
   */
  readonly settlementEvidence?: {
    readonly kind: 'L2_ESCROW_CLAIMED' | 'L1_OUTPUT_CLAIMED';
    readonly transactionId: string;
    readonly confirmations?: number;
  };
  readonly updatedAtUnixMs: number;
}

/**
 * Whole L2 epochs that must remain before the L2 deadline for the secret holder to submit its
 * claim. A claim transaction carries the preimage in its body, so a claim that is broadcast and
 * then FAILS (because it landed in the expiry epoch) has disclosed the secret without taking the
 * escrow: the counterparty could then claim the L1 output with it AND recover its own L2 escrow.
 * One clear epoch of margin means a FIRST claim is never attempted where that can happen.
 *
 * It bounds WHEN a first claim may be sent. It cannot bound whether that claim commits: the
 * preimage is public from the moment the wallet broadcasts it (Ootle gossips every transaction on
 * one network-wide topic before executing it), and a third party can contend for the escrow's
 * substate lock. So this is a risk reduction, not a guarantee, and once `revealAttempt` is set it
 * is deliberately ignored — see docs/CROSS_LAYER_ATOMICITY_REVIEW.md.
 */
export const CLAIM_L2_SAFETY_EPOCHS = 1;

export class SwapRecordError extends Error {}

/**
 * Field names that may never be persisted. Matched as substrings so `preImageHex`,
 * `swapSecret` and `spend_key` are all caught; `hashLockHex` is not, because a hash lock is
 * public and committed on both chains.
 */
const SECRET_PATTERN = /(pre.?image|secret|mnemonic|seed|private.?key|view.?key|spend.?key|signing.?key|mask)/i;

/** Refuses to persist anything secret-shaped, whatever a caller passes. */
export function assertRecordIsSafe(record: Readonly<Record<string, unknown>>): void {
  for (const key of Object.keys(record)) {
    if (SECRET_PATTERN.test(key)) {
      throw new SwapRecordError(
        `A cross-layer swap record may never carry "${key}". The preimage's durable home is the local companion beside the L1 wallet, not browser storage.`,
      );
    }
  }
}

export function serializeSwap(record: CrossLayerSwapRecord): string {
  assertRecordIsSafe(record as unknown as Record<string, unknown>);
  return JSON.stringify(record);
}

/**
 * Restores a record, or `undefined` when it cannot be trusted. Never throws: a swap's truth is on
 * chain, so an unusable aid must degrade to "nothing recovered" rather than to an error a user
 * cannot act on. Browser storage is attacker-writable in a shared browser, so each rejection is
 * explicit.
 */
export function restoreSwap(
  raw: string | null | undefined,
  expect: { readonly network: string; readonly l2Account: string },
): CrossLayerSwapRecord | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const r = parsed as Record<string, unknown>;
  if (r.network !== expect.network || r.l2Account !== expect.l2Account) return undefined;
  if (!SWAP_STAGES.includes(r.stage as SwapStage)) return undefined;
  if (typeof r.swapId !== 'string' || r.swapId.length === 0) return undefined;
  if (typeof r.updatedAtUnixMs !== 'number' || !Number.isFinite(r.updatedAtUnixMs)) return undefined;
  try {
    assertRecordIsSafe(r);
  } catch {
    return undefined;
  }
  return r as unknown as CrossLayerSwapRecord;
}

/**
 * What this client may do right now, given the record and the live chain position.
 *
 * Deliberately the single source of "can I act": a UI that decided per-button would eventually
 * offer a claim on an expired escrow or a refund on a live one.
 */
export type SwapAction =
  | 'FUND_L1'
  | 'FUND_L2'
  | 'CLAIM_L2'
  | 'CLAIM_L1'
  | 'REFUND_L2'
  | 'REFUND_L1'
  | 'RESOLVE_UNKNOWN'
  | 'WAIT'
  | 'NOTHING';

export interface ChainPosition {
  readonly l2CurrentEpoch: number;
  readonly l1TipHeight: number;
  /**
   * The indexer's own epoch, when `l2CurrentEpoch` has been raised by an L1 cross-check
   * (`reconcileClocks`). A raised epoch is the cautious figure for FIRST disclosure; for a claim
   * whose secret is already out, the cautious act is to keep trying while consensus may still
   * accept it, so that decision uses this figure.
   */
  readonly l2IndexerEpoch?: number;
}

export interface ActionVerdict {
  readonly action: SwapAction;
  /** Shown verbatim. For WAIT and NOTHING it is what is being waited for, or why not. */
  readonly reason: string;
}

/**
 * Which leg each role funds, from the direction. The L1 funder is always the secret holder
 * because L1 generates the preimage, so this is forced rather than chosen.
 */
function l1FunderRole(direction: SwapDirection): 'USER' | 'MAKER' {
  return direction === 'L2_TO_L1' ? 'MAKER' : 'USER';
}

/** True when the record shows this client committed the L1 leg (it funds L1 and an output or submission exists). */
function ownL1Committed(record: CrossLayerSwapRecord): boolean {
  return record.l1OutputHashHex !== undefined || record.l1FundingTxId !== undefined;
}

/** True when the record shows this client committed the L2 leg. */
function ownL2Committed(record: CrossLayerSwapRecord): boolean {
  return record.l2FundingTxId !== undefined || record.l2EscrowComponent !== undefined;
}

/**
 * The L1 funder's way home. Exists in every stage where its L1 output may still be locked,
 * because "WAIT" with no end is exactly the trap a cross-layer route must never set.
 */
function l1FunderRecovery(record: CrossLayerSwapRecord, l1Refundable: boolean, why: string): ActionVerdict {
  return l1Refundable
    ? { action: 'REFUND_L1', reason: `${why} Your L1 output is past its refund height (${record.l1RefundHeight}); recover it now.` }
    : { action: 'WAIT', reason: `${why} Your L1 output becomes refundable at height ${record.l1RefundHeight}; nothing can be done before then.` };
}

function l2FunderRecovery(record: CrossLayerSwapRecord, l2Expired: boolean, why: string): ActionVerdict {
  return l2Expired
    ? { action: 'REFUND_L2', reason: `${why} Your L2 escrow expired at epoch ${record.l2ExpiresAtEpoch}; recover it now.` }
    : { action: 'WAIT', reason: `${why} Your L2 escrow becomes refundable at epoch ${record.l2ExpiresAtEpoch}; nothing can be done before then.` };
}

/** Maps a network label to the timing constants `checkProposedTimeouts` knows. */
function timingNetwork(network: string): 'esmeralda' | 'mainnet' | undefined {
  const base = network.split('@')[0]?.trim().toLowerCase();
  return base === 'esmeralda' || base === 'mainnet' ? base : undefined;
}

export function nextAction(record: CrossLayerSwapRecord, position: ChainPosition): ActionVerdict {
  const l1Funder = l1FunderRole(record.direction);
  const isL1Funder = record.role === l1Funder;
  const l2Expired = position.l2CurrentEpoch >= record.l2ExpiresAtEpoch;
  const l1Refundable = position.l1TipHeight >= record.l1RefundHeight;

  if (record.stage === 'UNKNOWN') {
    // An ambiguous CLAIM (from a record written before claims stopped being marked UNKNOWN) is
    // not a funding: retrying it cannot double anything, and not retrying can lose everything.
    if (isL1Funder && record.revealAttempt !== undefined && record.l2EscrowComponent !== undefined) {
      return nextAction({ ...record, stage: 'BOTH_FUNDED' }, position);
    }
    return {
      action: 'RESOLVE_UNKNOWN',
      reason:
        'A submission\'s outcome could not be established. Read the chain for this escrow before doing anything else: retrying could fund a second escrow, and that loss would not be recoverable by this protocol.',
    };
  }
  if (record.stage === 'BLOCKED') {
    // A blocked trade still owes this client its own funds back. Blocking must stop the trade,
    // never the refund.
    const why = (record.blockers ?? ['This exchange cannot proceed.']).join(' ');
    if (isL1Funder && ownL1Committed(record)) return l1FunderRecovery(record, l1Refundable, why);
    if (!isL1Funder && record.l2FundingTxId !== undefined) return l2FunderRecovery(record, l2Expired, why);
    return { action: 'NOTHING', reason: why };
  }
  if (record.stage === 'SETTLED') {
    return { action: 'NOTHING', reason: 'This exchange is finished (settled).' };
  }
  if (record.stage === 'L2_REFUNDED') {
    // The L2 leg came home. For the L2 funder that is the end; the L1 funder still has an output out.
    if (isL1Funder && ownL1Committed(record)) {
      return l1FunderRecovery(record, l1Refundable, 'The L2 escrow was refunded, so this trade will not complete.');
    }
    return { action: 'NOTHING', reason: 'This exchange is finished (l2 refunded).' };
  }
  if (record.stage === 'L1_REFUNDED') {
    if (!isL1Funder && ownL2Committed(record)) {
      return l2FunderRecovery(record, l2Expired, 'The L1 output was refunded to its funder, so this trade will not complete.');
    }
    return { action: 'NOTHING', reason: 'This exchange is finished (l1 refunded).' };
  }

  switch (record.stage) {
    case 'QUOTED':
      return isL1Funder
        ? { action: 'FUND_L1', reason: 'You hold the secret for this trade, so you fund the L1 leg first. Your escrow has the LATER deadline, which is what gives your counterparty time to act after you reveal.' }
        : { action: 'WAIT', reason: 'Waiting for your counterparty to fund the L1 leg. Nothing of yours is committed yet, and you can walk away at no cost.' };
    case 'L1_FUNDING_SUBMITTED':
      if (isL1Funder && l1Refundable) {
        return {
          action: 'RESOLVE_UNKNOWN',
          reason: `Your L1 funding was never seen confirmed and the chain is now past its refund height (${record.l1RefundHeight}). Read the chain: if the output exists it is refundable now; if it does not, it never committed and nothing is locked.`,
        };
      }
      return { action: 'WAIT', reason: 'The L1 escrow has been submitted but not confirmed. Do not fund the L2 leg until the L1 output is confirmed and its amount and hash lock have been read from chain.' };
    case 'L1_FUNDED': {
      if (isL1Funder) {
        return l1FunderRecovery(record, l1Refundable, 'Waiting for your counterparty to fund the L2 escrow against the hash in your L1 output.');
      }
      if (l2Expired) {
        return { action: 'NOTHING', reason: `The L2 deadline (epoch ${record.l2ExpiresAtEpoch}) has already passed, so funding now would create an escrow that could be refunded before it could be claimed. Do not fund.` };
      }
      // Re-check the deadlines against the LIVE position at the moment of commitment: the L1
      // funder chose them, and time has passed since the offer was read.
      const network = timingNetwork(record.network);
      if (network === undefined) {
        return { action: 'NOTHING', reason: `No chain timing is recorded for ${record.network}, so the deadlines cannot be checked. Do not fund.` };
      }
      const check = checkProposedTimeouts(
        { l1RefundHeight: record.l1RefundHeight, l2ExpiresAtEpoch: record.l2ExpiresAtEpoch },
        { network, l1TipHeight: position.l1TipHeight, l2CurrentEpoch: position.l2CurrentEpoch },
      );
      if (!check.safe) return { action: 'NOTHING', reason: `${check.reason} Do not fund.` };
      return { action: 'FUND_L2', reason: 'The L1 escrow is confirmed and its hash lock matches. Funding the L2 leg commits your side; you recover it only after its deadline if the trade does not complete.' };
    }
    case 'L2_FUNDING_SUBMITTED':
      if (isL1Funder) {
        // L1 refundable implies the (earlier) L2 deadline has also passed, so a refund cannot race a claim.
        return l1Refundable
          ? l1FunderRecovery(record, true, 'Your counterparty\'s L2 funding was never confirmed.')
          : { action: 'WAIT', reason: 'The L2 escrow has been submitted but not confirmed.' };
      }
      if (l2Expired) {
        return {
          action: 'RESOLVE_UNKNOWN',
          reason: `Your L2 funding was never seen confirmed and its deadline (epoch ${record.l2ExpiresAtEpoch}) has passed. Read the chain: if the escrow exists it is refundable now; if it does not, it never committed and nothing is locked.`,
        };
      }
      return { action: 'WAIT', reason: 'The L2 escrow has been submitted but not confirmed.' };
    case 'BOTH_FUNDED':
      if (isL1Funder) {
        if (record.revealAttempt !== undefined) {
          // The secret is already out. Holding back now cannot un-disclose it; it can only
          // guarantee the loss. Claim again for as long as consensus could still accept it.
          const indexerEpoch = position.l2IndexerEpoch ?? position.l2CurrentEpoch;
          if (indexerEpoch < record.l2ExpiresAtEpoch) {
            return {
              action: 'CLAIM_L2',
              reason: `URGENT: your secret was already handed to the wallet in a claim (${record.revealAttempt.attempts} attempt(s)) that has not committed, so treat it as public. Claim again now, before epoch ${record.l2ExpiresAtEpoch}: once the escrow expires your counterparty can refund it AND use the secret to take your L1 output.`,
            };
          }
          return l1Refundable
            ? { action: 'REFUND_L1', reason: `Your secret was disclosed by a claim that never committed, and the L2 escrow has expired. Your counterparty can now take your L1 output with it, so recover it at once: past height ${record.l1RefundHeight} the refund races their claim.` }
            : { action: 'WAIT', reason: `Your secret was disclosed by a claim that never committed, and the L2 escrow has expired. Your L1 output can be refunded from height ${record.l1RefundHeight}; until then your counterparty can claim it with the secret. Refund at the first block you can.` };
        }
        if (!l2Expired && position.l2CurrentEpoch + CLAIM_L2_SAFETY_EPOCHS < record.l2ExpiresAtEpoch) {
          return { action: 'CLAIM_L2', reason: 'Claim the L2 escrow with your preimage. This publishes the preimage on L2, which is what lets your counterparty take the L1 side.' };
        }
        if (!l2Expired) {
          return {
            action: 'WAIT',
            reason: `The L2 escrow expires at epoch ${record.l2ExpiresAtEpoch}, too close to claim safely: a claim that lands at expiry fails but still discloses your secret. Do not claim. Your counterparty will recover the L2 escrow, and your L1 output becomes refundable at height ${record.l1RefundHeight}.`,
          };
        }
        return l1Refundable
          ? l1FunderRecovery(record, true, `The L2 escrow expired at epoch ${record.l2ExpiresAtEpoch} unclaimed, so this trade will not complete.`)
          : { action: 'WAIT', reason: `The L2 escrow expired at epoch ${record.l2ExpiresAtEpoch}, so it can no longer be claimed and your counterparty will recover it. Your own L1 escrow becomes refundable at height ${record.l1RefundHeight}.` };
      }
      return l2Expired
        ? { action: 'REFUND_L2', reason: `Your L2 escrow expired at epoch ${record.l2ExpiresAtEpoch} unclaimed. Recover it.` }
        : { action: 'WAIT', reason: 'Waiting for your counterparty to claim the L2 escrow, which publishes the preimage you need for the L1 side.' };
    case 'PREIMAGE_REVEALED':
      // The L1 funder already holds the L2 funds; refunding L1 now would take both sides, so it
      // is never offered here even though the script would allow it after the refund height.
      if (isL1Funder) return { action: 'WAIT', reason: 'You have the L2 funds. Waiting for your counterparty to claim the L1 side with the revealed preimage.' };
      return l1Refundable
        ? { action: 'CLAIM_L1', reason: `The preimage is public on L2. Claim the L1 output NOW: it is already past its refund height (${record.l1RefundHeight}), so the funder may recover it at any moment and you would be racing them.` }
        : { action: 'CLAIM_L1', reason: `The preimage is public on L2. Claim the L1 output before height ${record.l1RefundHeight}, after which the funder can recover it.` };
    default:
      return { action: 'NOTHING', reason: `No action is defined for stage ${record.stage}.` };
  }
}

/**
 * Promotes a submitted leg only on a chain read that reconciles.
 *
 * The amount and hash lock are BOTH checked: a counterparty who funded the right hash for the
 * wrong amount, or the right amount against a hash no L2 escrow could use, must not advance the
 * trade. This is the check that stops a user committing their own side against a bad leg.
 */
export function confirmL1Funding(
  record: CrossLayerSwapRecord,
  observed: { readonly outputHashHex: string; readonly microAmount: string; readonly hashLockHex: string; readonly confirmations: number },
  requiredConfirmations: number,
  now = Date.now(),
): CrossLayerSwapRecord {
  if (record.stage !== 'L1_FUNDING_SUBMITTED' && record.stage !== 'QUOTED' && record.stage !== 'UNKNOWN') return record;
  const blockers: string[] = [];
  if (observed.hashLockHex.toLowerCase() !== record.hashLockHex.toLowerCase()) {
    blockers.push(`The L1 output commits to hash ${observed.hashLockHex}, not the ${record.hashLockHex} this trade agreed. Do not fund the L2 leg: a preimage for that hash would not open your escrow.`);
  }
  if (BigInt(observed.microAmount) < BigInt(record.l1MicroAmount)) {
    blockers.push(`The L1 output holds ${observed.microAmount}, below the ${record.l1MicroAmount} agreed. Do not fund the L2 leg.`);
  }
  if (blockers.length > 0) return { ...record, stage: 'BLOCKED', blockers, updatedAtUnixMs: now };
  if (observed.confirmations < requiredConfirmations) {
    return { ...record, stage: 'L1_FUNDING_SUBMITTED', l1OutputHashHex: observed.outputHashHex, updatedAtUnixMs: now };
  }
  return { ...record, stage: 'L1_FUNDED', l1OutputHashHex: observed.outputHashHex, updatedAtUnixMs: now };
}

/**
 * Marks a submission whose outcome is unknown. Never 'failed': it may have committed.
 *
 * Named for this module because the existing execution layer already exports a `markUnknown`
 * for single-chain operations, and the two must not be interchangeable: a cross-layer leg that
 * may have committed has a counterparty waiting on it.
 */
export function markSwapUnknown(record: CrossLayerSwapRecord, what: string, now = Date.now()): CrossLayerSwapRecord {
  return {
    ...record,
    stage: 'UNKNOWN',
    blockers: [`${what} was submitted but its outcome could not be established. Read the chain before retrying: a retry could fund or claim twice.`],
    updatedAtUnixMs: now,
  };
}

/**
 * Reconciles a receipt against a balance delta, which is the only evidence that counts.
 *
 * A transaction id proves a submission, not an arrival. So settlement is recorded only when the
 * destination's balance has risen by at least the agreed amount since the baseline.
 */
export function reconcileSettlement(
  record: CrossLayerSwapRecord,
  observed: { readonly l2BalanceRaw?: string; readonly l1BalanceMicro?: string },
  now = Date.now(),
): CrossLayerSwapRecord {
  if (TERMINAL_STAGES.includes(record.stage)) return record;
  // A balance delta is corroboration, never proof: an unrelated deposit of the same size would
  // otherwise "settle" a trade whose claim never landed. `confirmSettlement` (swapRecovery.ts)
  // is the only way to attach the exact claim evidence this requires.
  if (record.settlementEvidence === undefined) return record;
  const wantsL2 = record.direction === 'L1_TO_L2' ? record.role === 'USER' : record.role === 'MAKER';
  if (wantsL2) {
    if (observed.l2BalanceRaw === undefined || record.l2BaselineRaw === undefined) return record;
    const gained = BigInt(observed.l2BalanceRaw) - BigInt(record.l2BaselineRaw);
    if (gained < BigInt(record.l2RawAmount)) return record;
  } else {
    if (observed.l1BalanceMicro === undefined || record.l1BaselineMicro === undefined) return record;
    const gained = BigInt(observed.l1BalanceMicro) - BigInt(record.l1BaselineMicro);
    if (gained < BigInt(record.l1MicroAmount)) return record;
  }
  return { ...record, stage: 'SETTLED', updatedAtUnixMs: now };
}

/** One line for a UI, stating evidence rather than implying more than exists. */
export function describeSwap(record: CrossLayerSwapRecord, position: ChainPosition): string {
  const verdict = nextAction(record, position);
  const where = record.direction === 'L2_TO_L1' ? 'L2 TARI for L1 XTM' : 'L1 XTM for L2 TARI';
  return `${where}, stage ${record.stage}: ${verdict.reason}`;
}
