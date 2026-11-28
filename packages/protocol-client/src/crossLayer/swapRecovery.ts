/**
 * Cross-layer recovery: turning chain observations into lifecycle stages, and deciding what to
 * do when part of the chain position is not known.
 *
 * `swapLifecycle.ts` answers "given this stage and this chain position, what may I do?". This
 * module supplies the two things that question was missing in practice:
 *
 *   1. HOW A STAGE ADVANCES. Until now only the L1 funding read (`confirmL1Funding`) and the
 *      balance-delta settlement (`reconcileSettlement`) moved a record. Nothing recorded the L2
 *      escrow landing, the preimage being revealed, a refund, or an L1 reorganisation, so a
 *      record could not reach `BOTH_FUNDED`, `PREIMAGE_REVEALED`, `L1_REFUNDED` or `L2_REFUNDED`
 *      at all. The reducers below do, from chain reads only, and they are:
 *        - IDEMPOTENT: the same observation twice returns the same object (a duplicate poll, a
 *          re-delivered event or a double-clicked "refresh" changes nothing);
 *        - MONOTONIC: a stale read (an escrow still "Funded" after it was seen "Claimed") never
 *          moves a record backwards — except for an L1 reorganisation, which is the one case in
 *          which the chain itself genuinely moved backwards and the record must follow it;
 *        - VERIFYING: a revealed preimage is accepted only if SHA-256 of it equals the hash lock.
 *          It is then NOT stored. It is public on L2, and is re-read from chain when the L1 claim
 *          is built, so nothing secret-shaped ever enters browser storage.
 *
 *   2. WHAT TO DO WITHOUT A FULL CHAIN POSITION. A browser can read the current L2 epoch from a
 *      verified indexer, but it cannot read the Minotari L1 tip at all — no browser wallet
 *      exposes it (`docs/UPSTREAM_L1_DAPP_BRIDGE.md`). Callers previously substituted ZERO for
 *      the unknown values. Zero is conservative for one question ("is an L1 refund available?")
 *      and dangerous for another ("is the L2 deadline still ahead, so may I fund?"). `assessSwap`
 *      instead evaluates the decision at BOTH extremes of every unknown value and returns an
 *      action only when the answer does not depend on what is unknown. Otherwise it names the
 *      read that is missing. This is exact rather than heuristic: every deadline comparison in
 *      `nextAction` is monotonic in the position, so the extremes bound every possible answer.
 */

import { CHAIN_TIMING, checkProposedTimeouts, l1BlockSeconds, l1RefundWindowSeconds, CLAIM_MARGIN_FRACTION } from './atomicSwap.js';
import type { CrossLayerEscrowState } from './escrowSubstate.js';
import type { QuoteResult } from './quoteEngine.js';
import {
  confirmL1Funding,
  nextAction,
  type ActionVerdict,
  type CrossLayerSwapRecord,
  type SwapAction,
  type SwapStage,
} from './swapLifecycle.js';
import { bytesToHex, hexToBytes, sha256 } from '../crosschain/secret.js';

// ---------------------------------------------------------------------------------------------
// Network timing and confirmation policy
// ---------------------------------------------------------------------------------------------

/**
 * Maps a record's network label (`esmeralda`, `esmeralda@v049`, `mainnet`) to the chain timing
 * this protocol has constants for. Anything else is `undefined`, and every check that needs
 * timing then refuses rather than guessing.
 */
export function timingNetworkFor(network: string): 'esmeralda' | 'mainnet' | undefined {
  const base = network.split('@')[0]?.trim().toLowerCase();
  if (base === 'esmeralda') return 'esmeralda';
  if (base === 'mainnet') return 'mainnet';
  return undefined;
}

/**
 * L1 confirmations Shadow Swap requires before a counterparty may fund L2 against an L1 escrow.
 *
 * The Minotari wallet's own default (`num_confirmations_required: 3`, recorded in
 * `networks/registry.ts`) decides when a WALLET shows a payment as confirmed. Funding a second,
 * irreversible leg against an L1 output is a stronger commitment: if a reorganisation removes the
 * output afterwards, the counterparty has escrowed L2 funds against nothing. So this policy is
 * deliberately stricter than the wallet default. It is a Shadow Swap policy, not a Tari
 * consensus constant, and `assertConfirmationPolicyFitsMargin` proves it costs only a small
 * fraction of the claim margin on each network.
 */
export const CROSS_LAYER_L1_CONFIRMATIONS: Readonly<Record<'esmeralda' | 'mainnet', number>> = {
  esmeralda: 10,
  mainnet: 10,
};

/** Required L1 confirmations for a network label, or `undefined` when it has no timing. */
export function requiredL1Confirmations(network: string): number | undefined {
  const n = timingNetworkFor(network);
  return n === undefined ? undefined : CROSS_LAYER_L1_CONFIRMATIONS[n];
}

/**
 * Waiting for confirmations is time taken out of the second claimant's margin, so the policy is
 * only sound if it is a small part of that margin. Throws when it is not.
 */
export function assertConfirmationPolicyFitsMargin(network: 'esmeralda' | 'mainnet'): { readonly confirmationSeconds: number; readonly marginSeconds: number } {
  const timing = CHAIN_TIMING[network];
  const confirmationSeconds = CROSS_LAYER_L1_CONFIRMATIONS[network] * l1BlockSeconds(timing);
  const marginSeconds = l1RefundWindowSeconds(timing) * CLAIM_MARGIN_FRACTION;
  if (confirmationSeconds * 4 > marginSeconds) {
    throw new Error(
      `${network}: waiting ${confirmationSeconds}s for confirmations would consume more than a quarter of the ${marginSeconds}s claim margin`,
    );
  }
  return { confirmationSeconds, marginSeconds };
}

// ---------------------------------------------------------------------------------------------
// Stage ordering
// ---------------------------------------------------------------------------------------------

/** Progress order of the happy path. Terminal and exceptional stages are handled separately. */
const PROGRESS: Readonly<Partial<Record<SwapStage, number>>> = {
  QUOTED: 0,
  L1_FUNDING_SUBMITTED: 1,
  L1_FUNDED: 2,
  L2_FUNDING_SUBMITTED: 3,
  BOTH_FUNDED: 4,
  PREIMAGE_REVEALED: 5,
};

const FINISHED: readonly SwapStage[] = ['SETTLED', 'L1_REFUNDED', 'L2_REFUNDED'];

function progressOf(record: CrossLayerSwapRecord): number | undefined {
  return PROGRESS[record.stage];
}

/** True once an L1 output for this trade has been seen on chain at any depth. */
function l1Seen(record: CrossLayerSwapRecord): boolean {
  return record.l1OutputHashHex !== undefined;
}

function withWarning(record: CrossLayerSwapRecord, warning: string, now: number): CrossLayerSwapRecord {
  const existing = record.warnings ?? [];
  if (existing.includes(warning)) return record;
  return { ...record, warnings: [...existing, warning], updatedAtUnixMs: now };
}

// ---------------------------------------------------------------------------------------------
// Observation reducers
// ---------------------------------------------------------------------------------------------

export type ObservationOutcome =
  /** The observation agreed with the record; nothing changed (the same object is returned). */
  | 'UNCHANGED'
  /** The record moved forward, or recorded a fact (a chain reference, a warning). */
  | 'UPDATED'
  /** The chain moved backwards (a reorganisation) and the record followed it. */
  | 'REORGANISED'
  /** The observation was not about this trade, or contradicted it; the record was not changed. */
  | 'REJECTED';

export interface ObservationResult {
  readonly record: CrossLayerSwapRecord;
  readonly outcome: ObservationOutcome;
  /** Shown to the user. Empty for UNCHANGED. */
  readonly note: string;
}

const unchanged = (record: CrossLayerSwapRecord): ObservationResult => ({ record, outcome: 'UNCHANGED', note: '' });

/**
 * An L2 escrow read. `decodeCrossLayerEscrow` produces exactly this from chain; nothing a
 * counterparty writes can reach it.
 */
export async function applyL2EscrowObservation(
  record: CrossLayerSwapRecord,
  escrow: CrossLayerEscrowState,
  now = Date.now(),
): Promise<ObservationResult> {
  if (FINISHED.includes(record.stage) && record.stage !== 'L1_REFUNDED') return unchanged(record);

  if (record.l2EscrowComponent !== undefined && record.l2EscrowComponent !== escrow.component) {
    return {
      record,
      outcome: 'REJECTED',
      note: `That read is of escrow ${escrow.component}, not this trade's escrow ${record.l2EscrowComponent}. It was ignored.`,
    };
  }

  const before = progressOf(record);
  const ownLegCommitted = before !== undefined && before >= PROGRESS.BOTH_FUNDED!;
  const mismatches: string[] = [];
  if (escrow.hashLockHex.toLowerCase() !== record.hashLockHex.toLowerCase()) {
    mismatches.push(`The L2 escrow is locked to hash ${escrow.hashLockHex}, not the ${record.hashLockHex} this trade agreed, so the preimage for this trade cannot open it.`);
  }
  if (BigInt(escrow.amountRaw) < BigInt(record.l2RawAmount)) {
    mismatches.push(`The L2 escrow records ${escrow.amountRaw}, below the ${record.l2RawAmount} agreed.`);
  }
  if (mismatches.length > 0) {
    // Before both legs are committed, a bad L2 leg simply stops the trade. Afterwards the record
    // keeps its stage, so the refund paths stay reachable, and carries the contradiction.
    if (!ownLegCommitted && record.stage !== 'UNKNOWN') {
      return { record: { ...record, stage: 'BLOCKED', blockers: mismatches, updatedAtUnixMs: now }, outcome: 'UPDATED', note: mismatches.join(' ') };
    }
    return { record, outcome: 'REJECTED', note: mismatches.join(' ') };
  }

  const bound = record.l2EscrowComponent === undefined ? { ...record, l2EscrowComponent: escrow.component } : record;

  switch (escrow.status) {
    case 'Funded': {
      if (before !== undefined && before >= PROGRESS.BOTH_FUNDED!) return unchanged(record);
      const l1Confirmed = record.stage === 'L1_FUNDED' || record.stage === 'L2_FUNDING_SUBMITTED' || (record.stage === 'UNKNOWN' && l1Seen(record));
      if (!l1Confirmed) {
        if (bound === record) return unchanged(record);
        return { record: { ...bound, updatedAtUnixMs: now }, outcome: 'UPDATED', note: 'The L2 escrow is funded. The L1 leg is not yet confirmed, so the trade has not advanced.' };
      }
      return {
        record: { ...bound, stage: 'BOTH_FUNDED', updatedAtUnixMs: now },
        outcome: 'UPDATED',
        note: `Both escrows are on chain. The L2 escrow expires at epoch ${escrow.expiresAtEpoch}.`,
      };
    }
    case 'Claimed': {
      if (before !== undefined && before >= PROGRESS.PREIMAGE_REVEALED!) return unchanged(record);
      if (record.stage === 'L1_REFUNDED') return unchanged(record);
      const preimage = escrow.revealedPreimageHex;
      if (preimage === undefined || !/^[0-9a-fA-F]{2,}$/.test(preimage) || preimage.length % 2 !== 0) {
        return { record, outcome: 'REJECTED', note: 'The L2 escrow reads as claimed, but no well-formed preimage could be read from it. Read it again before acting.' };
      }
      const digest = bytesToHex(await sha256(hexToBytes(preimage)));
      if (digest.toLowerCase() !== record.hashLockHex.toLowerCase()) {
        return {
          record,
          outcome: 'REJECTED',
          note: `The preimage read from the L2 escrow hashes to ${digest}, not to this trade's hash lock. It cannot open the L1 output and was not accepted.`,
        };
      }
      // Deliberately NOT stored: the preimage is public on L2 and is re-read when the L1 claim is built.
      return {
        record: { ...bound, stage: 'PREIMAGE_REVEALED', updatedAtUnixMs: now },
        outcome: 'UPDATED',
        note: 'The L2 escrow has been claimed and its preimage verified against the hash lock. The L1 output can now be claimed with it.',
      };
    }
    case 'Refunded': {
      if (record.stage === 'L2_REFUNDED') return unchanged(record);
      return {
        record: { ...bound, stage: 'L2_REFUNDED', updatedAtUnixMs: now },
        outcome: 'UPDATED',
        note: 'The L2 escrow was refunded to its funder.',
      };
    }
    default:
      return { record, outcome: 'REJECTED', note: `Unrecognised escrow status.` };
  }
}

/** What a read of the L1 HTLC output can show. Produced by the local L1 companion, never typed by a user. */
export type L1Observation =
  | {
      readonly kind: 'OUTPUT';
      readonly outputHashHex: string;
      readonly microAmount: string;
      readonly hashLockHex: string;
      readonly confirmations: number;
    }
  /** The output is not in the chain the node now follows: never mined, or removed by a reorganisation. */
  | { readonly kind: 'ABSENT' }
  /** The output has been spent; `by` is which script branch the spending input used. */
  | { readonly kind: 'SPENT'; readonly outputHashHex: string; readonly by: 'CLAIM' | 'REFUND' };

export function applyL1Observation(
  record: CrossLayerSwapRecord,
  observation: L1Observation,
  now = Date.now(),
): ObservationResult {
  if (FINISHED.includes(record.stage) && record.stage !== 'L2_REFUNDED') return unchanged(record);
  const required = requiredL1Confirmations(record.network);
  if (required === undefined) {
    return { record, outcome: 'REJECTED', note: `No confirmation policy exists for network ${record.network}, so no L1 read can advance this trade.` };
  }
  const progress = progressOf(record);

  if (observation.kind === 'SPENT') {
    if (record.l1OutputHashHex !== undefined && observation.outputHashHex.toLowerCase() !== record.l1OutputHashHex.toLowerCase()) {
      return { record, outcome: 'REJECTED', note: 'That spend is of a different L1 output. It was ignored.' };
    }
    if (observation.by === 'REFUND') {
      if (record.stage === 'L1_REFUNDED') return unchanged(record);
      return { record: { ...record, stage: 'L1_REFUNDED', updatedAtUnixMs: now }, outcome: 'UPDATED', note: 'The L1 output was refunded to its funder.' };
    }
    // A claim spend is evidence the counterparty used the preimage; settlement itself is still
    // recorded only from a balance delta (`reconcileSettlement`).
    return unchanged(record);
  }

  if (observation.kind === 'ABSENT') {
    if (!l1Seen(record) || progress === undefined) return unchanged(record);
    if (progress < PROGRESS.L2_FUNDING_SUBMITTED!) {
      if (record.stage === 'L1_FUNDING_SUBMITTED') return unchanged(record);
      // L1_FUNDED -> back to submitted: no one may fund L2 against an output that is not there.
      return {
        record: { ...record, stage: 'L1_FUNDING_SUBMITTED', updatedAtUnixMs: now },
        outcome: 'REORGANISED',
        note: 'The L1 escrow output is no longer in the chain (a reorganisation, or it was never final). The trade is back to waiting for it: do not fund the L2 leg.',
      };
    }
    const warning = 'The L1 escrow output was not found after the L2 leg was funded. If a reorganisation removed it, the L2 escrow can be refunded only after its deadline. Keep both chains under observation.';
    const next = withWarning(record, warning, now);
    return next === record ? unchanged(record) : { record: next, outcome: 'REORGANISED', note: warning };
  }

  // OUTPUT
  if (record.stage === 'QUOTED' || record.stage === 'L1_FUNDING_SUBMITTED' || record.stage === 'UNKNOWN') {
    const next = confirmL1Funding(record, observation, required, now);
    if (next.stage === record.stage && next.l1OutputHashHex === record.l1OutputHashHex) return unchanged(record);
    return {
      record: next,
      outcome: 'UPDATED',
      note:
        next.stage === 'L1_FUNDED'
          ? `The L1 escrow is confirmed (${observation.confirmations}/${required} confirmations) with the agreed hash lock and amount.`
          : next.stage === 'BLOCKED'
            ? (next.blockers ?? []).join(' ')
            : `The L1 escrow is on chain with ${observation.confirmations} of ${required} required confirmations.`,
    };
  }
  if (record.stage === 'L1_FUNDED' && observation.confirmations < required) {
    return {
      record: { ...record, stage: 'L1_FUNDING_SUBMITTED', updatedAtUnixMs: now },
      outcome: 'REORGANISED',
      note: `The L1 escrow's confirmations fell to ${observation.confirmations} (a reorganisation). The trade is back to waiting for ${required} confirmations: do not fund the L2 leg yet.`,
    };
  }
  return unchanged(record);
}

// ---------------------------------------------------------------------------------------------
// Deciding under a partial chain position
// ---------------------------------------------------------------------------------------------

export interface ObservedChainPosition {
  /** From a verified indexer or the wallet. Omit when not read — never substitute zero. */
  readonly l2CurrentEpoch?: number;
  /** From the local L1 companion. A browser alone cannot read it. */
  readonly l1TipHeight?: number;
}

export type MissingRead = 'L2_EPOCH' | 'L1_TIP';

export interface RecoveryWindow {
  /** The leg this client funded and could recover. */
  readonly leg: 'L1' | 'L2';
  /** When the refund branch opens, in that chain's own units. */
  readonly opensAt: { readonly unit: 'L1_HEIGHT'; readonly value: number } | { readonly unit: 'L2_EPOCH'; readonly value: number };
  /** `undefined` when the position needed to say is unknown. */
  readonly openNow: boolean | undefined;
}

export interface SwapAssessment {
  /** `NEEDS_CHAIN_READ` when the safe answer depends on a value that has not been read. */
  readonly action: SwapAction | 'NEEDS_CHAIN_READ';
  readonly reason: string;
  readonly missing: readonly MissingRead[];
  /** What this client has at stake and when it can get it back. Absent when nothing is committed. */
  readonly recovery?: RecoveryWindow;
  /** Durable warnings recorded on the swap (for example a reorganisation). */
  readonly warnings: readonly string[];
}

const FAR = Number.MAX_SAFE_INTEGER;

function isL1Funder(record: CrossLayerSwapRecord): boolean {
  return record.role === (record.direction === 'L2_TO_L1' ? 'MAKER' : 'USER');
}

/** The leg this client funded, if the record shows it has committed one. */
export function recoveryWindow(record: CrossLayerSwapRecord, position: ObservedChainPosition): RecoveryWindow | undefined {
  if (record.stage === 'SETTLED' || record.stage === 'QUOTED') return undefined;
  if (isL1Funder(record)) {
    if (record.stage === 'L1_REFUNDED') return undefined;
    if (record.l1OutputHashHex === undefined && record.l1FundingTxId === undefined && record.stage !== 'L1_FUNDING_SUBMITTED') return undefined;
    return {
      leg: 'L1',
      opensAt: { unit: 'L1_HEIGHT', value: record.l1RefundHeight },
      openNow: position.l1TipHeight === undefined ? undefined : position.l1TipHeight >= record.l1RefundHeight,
    };
  }
  if (record.stage === 'L2_REFUNDED') return undefined;
  const committed = record.l2FundingTxId !== undefined || record.stage === 'L2_FUNDING_SUBMITTED' || record.stage === 'BOTH_FUNDED' || record.stage === 'PREIMAGE_REVEALED';
  if (!committed) return undefined;
  return {
    leg: 'L2',
    opensAt: { unit: 'L2_EPOCH', value: record.l2ExpiresAtEpoch },
    openNow: position.l2CurrentEpoch === undefined ? undefined : position.l2CurrentEpoch >= record.l2ExpiresAtEpoch,
  };
}

/**
 * `nextAction`, made safe for a partial chain position. Each unknown value is tried at both of
 * its extremes; an action is returned only if every combination agrees.
 */
export function assessSwap(record: CrossLayerSwapRecord, position: ObservedChainPosition): SwapAssessment {
  const epochs = position.l2CurrentEpoch === undefined ? [0, FAR] : [position.l2CurrentEpoch];
  const tips = position.l1TipHeight === undefined ? [0, FAR] : [position.l1TipHeight];
  const verdicts: ActionVerdict[] = [];
  for (const l2CurrentEpoch of epochs) for (const l1TipHeight of tips) verdicts.push(nextAction(record, { l2CurrentEpoch, l1TipHeight }));

  const recovery = recoveryWindow(record, position);
  const warnings = record.warnings ?? [];
  const first = verdicts[0]!;
  if (verdicts.every((v) => v.action === first.action)) {
    // Reasons quote record values (deadlines), not the position, so any agreeing verdict's reason is accurate.
    return {
      action: first.action,
      reason: first.reason,
      missing: [],
      ...(recovery === undefined ? {} : { recovery }),
      warnings,
    };
  }

  // Which unknown actually changes the answer? Name only those.
  const missing: MissingRead[] = [];
  if (position.l2CurrentEpoch === undefined) {
    const t = tips[0]!;
    if (nextAction(record, { l2CurrentEpoch: 0, l1TipHeight: t }).action !== nextAction(record, { l2CurrentEpoch: FAR, l1TipHeight: t }).action) missing.push('L2_EPOCH');
  }
  if (position.l1TipHeight === undefined) {
    const e = epochs[0]!;
    if (nextAction(record, { l2CurrentEpoch: e, l1TipHeight: 0 }).action !== nextAction(record, { l2CurrentEpoch: e, l1TipHeight: FAR }).action) missing.push('L1_TIP');
  }
  if (missing.length === 0) missing.push(...(position.l2CurrentEpoch === undefined ? (['L2_EPOCH'] as const) : []), ...(position.l1TipHeight === undefined ? (['L1_TIP'] as const) : []));

  const words = missing.map((m) => (m === 'L2_EPOCH' ? 'the current L2 epoch (from a verified indexer)' : 'the current Minotari L1 tip height (from your local L1 wallet companion)'));
  return {
    action: 'NEEDS_CHAIN_READ',
    reason: `The safe next step depends on ${words.join(' and ')}, which has not been read. Nothing is offered until it is: acting on a guessed chain position could fund an escrow that is already past its deadline, or miss a refund that is already open.`,
    missing,
    ...(recovery === undefined ? {} : { recovery }),
    warnings,
  };
}

/**
 * Re-checks a counterparty's deadlines against the live position immediately before this client
 * commits its own leg. Exposed separately so a UI can show the failing arithmetic.
 */
export function fundingWindowCheck(
  record: CrossLayerSwapRecord,
  position: { readonly l2CurrentEpoch: number; readonly l1TipHeight: number },
): { readonly safe: true } | { readonly safe: false; readonly reason: string } {
  const network = timingNetworkFor(record.network);
  if (network === undefined) return { safe: false, reason: `No chain timing is recorded for ${record.network}, so the deadlines cannot be checked. Do not fund.` };
  return checkProposedTimeouts(
    { l1RefundHeight: record.l1RefundHeight, l2ExpiresAtEpoch: record.l2ExpiresAtEpoch },
    { network, l1TipHeight: position.l1TipHeight, l2CurrentEpoch: position.l2CurrentEpoch },
  );
}

// ---------------------------------------------------------------------------------------------
// Re-quotes: fees and price may move between review and signing
// ---------------------------------------------------------------------------------------------

export class SlippageError extends Error {}

/** The minimum a taker accepts, from a reviewed quote and a slippage tolerance. Floors, so it never overstates. */
export function minimumReceivedRaw(netOutRaw: string, slippageBps: number): string {
  if (!/^\d+$/.test(netOutRaw)) throw new SlippageError('netOutRaw must be a raw non-negative integer string');
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 5_000) {
    throw new SlippageError('slippage must be an integer number of basis points between 0 and 5000');
  }
  return ((BigInt(netOutRaw) * BigInt(10_000 - slippageBps)) / 10_000n).toString();
}

export type RequoteVerdict =
  | { readonly proceed: true; readonly netOutRaw: string; readonly worseByRaw: string }
  | { readonly proceed: false; readonly reason: string };

/**
 * Compares a fresh quote, taken immediately before signing, with the one the user reviewed. A
 * fee or price change that leaves the output at or above the reviewed minimum proceeds (and says
 * by how much it is worse); anything below it requires a new review. A refused fresh quote is
 * never replaced by the stale one.
 */
export function checkRequote(reviewed: { readonly netOutRaw: string; readonly minimumReceivedRaw: string }, fresh: QuoteResult): RequoteVerdict {
  if (!fresh.ok) return { proceed: false, reason: `The maker no longer quotes this trade: ${fresh.refusal}` };
  const now = BigInt(fresh.breakdown.netOutRaw);
  const min = BigInt(reviewed.minimumReceivedRaw);
  if (now < min) {
    return {
      proceed: false,
      reason: `Fees or price moved since you reviewed this trade: you would now receive ${fresh.breakdown.netOutRaw}, below your minimum of ${reviewed.minimumReceivedRaw}. Review the new quote before anything is signed.`,
    };
  }
  const was = BigInt(reviewed.netOutRaw);
  return { proceed: true, netOutRaw: fresh.breakdown.netOutRaw, worseByRaw: (was > now ? was - now : 0n).toString() };
}
