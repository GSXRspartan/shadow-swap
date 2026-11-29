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

import { CHAIN_TIMING, checkProposedTimeouts, deriveTimeouts, l1BlockSeconds, l1HeightAtEpochStart, l1RefundWindowSeconds, l2EpochSeconds, CLAIM_MARGIN_FRACTION } from './atomicSwap.js';
import { MAX_SYNC_GAP_BLOCKS } from './l1Companion.js';
import type { CrossLayerEscrowState } from './escrowSubstate.js';
import { verifyL1FundedAmount, type L1AmountEvidence, type OpeningVerifier } from './l1AmountVerification.js';
import type { QuoteResult } from './quoteEngine.js';
import {
  confirmL1Funding,
  nextAction,
  type ActionVerdict,
  type CrossLayerSwapRecord,
  type SwapAction,
  type SwapStage,
  CLAIM_L2_SAFETY_EPOCHS,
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

/** Drops a stale amount proof: a proof is about one observation, not a permanent property. */
function stripAmountProof(record: CrossLayerSwapRecord): CrossLayerSwapRecord {
  if (record.l1AmountProof === undefined) return record;
  const { l1AmountProof: _drop, ...rest } = record;
  void _drop;
  return rest as CrossLayerSwapRecord;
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
      // Both legs refunded: the L1 funder's own outcome (its L1 back) is the one it keeps.
      if (record.stage === 'L1_REFUNDED' && isL1Funder(record)) return unchanged(record);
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
      /**
       * `TransactionOutput.commitment`, as the base node served it. An L1 amount is a
       * commitment, so this — not any stated figure — is what an opening is checked against.
       */
      readonly commitmentHex?: string;
      /** `TransactionOutput.minimum_value_promise`, as the base node served it. */
      readonly minimumValuePromiseMicro?: string;
      /** An opening offered for the commitment. Checked, never believed. */
      readonly amountEvidence?: L1AmountEvidence;
      /**
       * The refund height the output's script ACTUALLY carries. The wallet locks it at its own
       * last scanned height + 720, so a wallet behind the tip produces an earlier refund than
       * intended. When present, it replaces the record's estimate.
       */
      readonly scriptRefundHeight?: number;
    }
  /** The output is not in the chain the node now follows: never mined, or removed by a reorganisation. */
  | { readonly kind: 'ABSENT' }
  /** The output has been spent; `by` is which script branch the spending input used. */
  | {
      readonly kind: 'SPENT';
      readonly outputHashHex: string;
      readonly by: 'CLAIM' | 'REFUND';
      /** The spending transaction, when the reader can identify it. */
      readonly spendingTxId?: string;
      /** Depth of the spending transaction. */
      readonly confirmations?: number;
    };

export function applyL1Observation(
  record: CrossLayerSwapRecord,
  observation: L1Observation,
  now = Date.now(),
  /** Tari's own Pedersen check, where the caller has it (the L1 companion). */
  verifyOpening?: OpeningVerifier,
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
      // Both legs refunded: the L2 funder's own outcome (its L2 back) is the one it keeps.
      if (record.stage === 'L2_REFUNDED' && !isL1Funder(record)) return unchanged(record);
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
  if (observation.scriptRefundHeight !== undefined && observation.scriptRefundHeight !== record.l1RefundHeight) {
    // The refund height consensus will enforce is the one in the script, so it replaces the
    // record's estimate before anything else is decided.
    const h = observation.scriptRefundHeight;
    if (!Number.isSafeInteger(h) || h <= 0) return { record, outcome: 'REJECTED', note: 'The observed refund height is not a valid block height.' };
    const next: CrossLayerSwapRecord = { ...record, l1RefundHeight: h, updatedAtUnixMs: now };
    const corrected =
      h < record.l1RefundHeight
        ? withWarning(next, `The L1 output refunds from height ${h}, earlier than the ${record.l1RefundHeight} this trade assumed (the funding wallet was behind the tip). Every deadline check now uses ${h}.`, now)
        : next;
    const { scriptRefundHeight: _h, ...rest } = observation;
    void _h;
    const after = applyL1Observation(corrected, rest, now, verifyOpening);
    const note = `The L1 output's own refund height is ${h}.`;
    return after.outcome === 'UNCHANGED' ? { record: corrected, outcome: 'UPDATED', note } : { ...after, note: `${note} ${after.note}` };
  }
  // The taker's side must PROVE the amount before its own leg is committed. The funder knows
  // its own amount from its own transaction and is not asked to prove it to itself.
  if (!isL1Funder(record)) {
    const verdict = verifyL1FundedAmount({
      agreedMicro: record.l1MicroAmount,
      observed: {
        ...(observation.commitmentHex === undefined ? {} : { commitmentHex: observation.commitmentHex }),
        ...(observation.minimumValuePromiseMicro === undefined ? {} : { minimumValuePromiseMicro: observation.minimumValuePromiseMicro }),
      },
      evidence: observation.amountEvidence,
      verifyOpening,
    });
    if (!verdict.verified) {
      const held: CrossLayerSwapRecord =
        record.stage === 'L1_FUNDING_SUBMITTED' && record.l1OutputHashHex === observation.outputHashHex && record.l1AmountProof === undefined
          ? record
          : { ...stripAmountProof(record), stage: 'L1_FUNDING_SUBMITTED', l1OutputHashHex: observation.outputHashHex, updatedAtUnixMs: now };
      return {
        record: held,
        outcome: held === record ? 'UNCHANGED' : 'UPDATED',
        note: `The L1 output exists, but its amount is not proven. ${verdict.reason} ${verdict.remedy}`,
      };
    }
    const proof = {
      basis: verdict.basis,
      atLeastMicro: verdict.atLeastMicro,
      agreedMicro: record.l1MicroAmount,
      outputHashHex: observation.outputHashHex.toLowerCase(),
      observedAtUnixMs: now,
    } as const;
    record = { ...record, l1AmountProof: proof, updatedAtUnixMs: now };
  }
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
  /** The indexer's unraised epoch, when `l2CurrentEpoch` was raised by `reconcileClocks`. */
  readonly l2IndexerEpoch?: number;
  /** The L1 node's own tip reading, unraised; absent for an estimate. The wallet builds the refund height from this. */
  readonly l1TipReading?: number;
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
  const indexer = position.l2IndexerEpoch === undefined ? {} : { l2IndexerEpoch: position.l2IndexerEpoch };
  for (const l2CurrentEpoch of epochs) for (const l1TipHeight of tips) verdicts.push(nextAction(record, { l2CurrentEpoch, l1TipHeight, ...indexer }));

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

// ---------------------------------------------------------------------------------------------
// Settlement: tied to this trade's own claim, never to a balance alone
// ---------------------------------------------------------------------------------------------

export type ClaimEvidence =
  | {
      /** A fresh read of this trade's escrow, plus the status of this client's claim transaction. */
      readonly kind: 'L2_ESCROW_CLAIMED';
      readonly escrowComponent: string;
      readonly escrowStatus: 'Funded' | 'Claimed' | 'Refunded';
      readonly escrowClaimantPublicKeyHex: string;
      readonly claimTxId: string;
      readonly claimTxStatus: 'COMMITTED' | 'REJECTED' | 'NOT_FOUND' | 'UNKNOWN';
    }
  | {
      /** A base-node read of this trade's L1 output and the transaction that spent it. */
      readonly kind: 'L1_OUTPUT_CLAIMED';
      readonly outputHashHex: string;
      readonly spentBy: 'CLAIM' | 'REFUND' | 'UNSPENT';
      readonly spendingTxId?: string;
      readonly confirmations: number;
    };

/** True when this client receives the L2 leg (it funded L1 and claims L2). */
export function receivesL2(record: CrossLayerSwapRecord): boolean {
  return isL1Funder(record);
}

/**
 * Settles a trade only on evidence tied to THIS trade: this client's own recorded claim
 * transaction, against this trade's escrow or output, final (L2) or past the reorg depth (L1).
 *
 * Rejected, and reported, are: a different transaction id, a different escrow or output, a claim
 * by another key, a rejected or unknown transaction, and a refund spend. An unrelated deposit is
 * not evidence of anything here and has no way in. An L1 settlement that a reorganisation takes
 * back below the confirmation depth is reverted.
 */
export function confirmSettlement(record: CrossLayerSwapRecord, evidence: ClaimEvidence, now = Date.now()): ObservationResult {
  const wantsL2 = receivesL2(record);
  if (evidence.kind === 'L2_ESCROW_CLAIMED') {
    if (!wantsL2) return { record, outcome: 'REJECTED', note: 'This client receives L1 XTM in this trade; an L2 claim is not its settlement.' };
    if (record.stage === 'SETTLED') {
      return record.settlementEvidence?.transactionId === evidence.claimTxId ? unchanged(record) : { record, outcome: 'REJECTED', note: 'Already settled by a different transaction.' };
    }
    const problems: string[] = [];
    if (record.l2ClaimTxId === undefined) problems.push('No claim of yours is recorded for this trade.');
    else if (evidence.claimTxId !== record.l2ClaimTxId) problems.push(`Transaction ${evidence.claimTxId} is not your recorded claim ${record.l2ClaimTxId}.`);
    if (record.l2EscrowComponent === undefined || evidence.escrowComponent !== record.l2EscrowComponent) problems.push('That escrow is not this trade\'s escrow.');
    if (evidence.escrowStatus !== 'Claimed') problems.push(`The escrow reads ${evidence.escrowStatus}, not Claimed.`);
    if (record.ownL2PublicKey !== undefined && evidence.escrowClaimantPublicKeyHex.toLowerCase() !== record.ownL2PublicKey.toLowerCase()) problems.push('The escrow names a different claimant.');
    if (evidence.claimTxStatus !== 'COMMITTED') problems.push(`Your claim transaction is ${evidence.claimTxStatus}, not committed.`);
    if (problems.length > 0) return { record, outcome: 'REJECTED', note: problems.join(' ') };
    return {
      record: { ...record, stage: 'SETTLED', settlementEvidence: { kind: 'L2_ESCROW_CLAIMED', transactionId: evidence.claimTxId }, updatedAtUnixMs: now },
      outcome: 'UPDATED',
      note: `Settled: your claim ${evidence.claimTxId} of escrow ${evidence.escrowComponent} is committed.`,
    };
  }

  // L1
  if (wantsL2) return { record, outcome: 'REJECTED', note: 'This client receives L2 TARI in this trade; an L1 claim is not its settlement.' };
  const required = requiredL1Confirmations(record.network);
  if (required === undefined) return { record, outcome: 'REJECTED', note: `No confirmation policy for ${record.network}.` };
  const sameOutput = record.l1OutputHashHex !== undefined && evidence.outputHashHex.toLowerCase() === record.l1OutputHashHex.toLowerCase();
  const ours = record.l1ClaimTxId !== undefined && evidence.spendingTxId === record.l1ClaimTxId;
  if (record.stage === 'SETTLED' && record.settlementEvidence?.kind === 'L1_OUTPUT_CLAIMED') {
    if (!sameOutput) return { record, outcome: 'REJECTED', note: 'That read is of a different L1 output.' };
    const stillOurs = evidence.spentBy === 'CLAIM' && ours;
    if (stillOurs && evidence.confirmations >= required) {
      return evidence.confirmations === record.settlementEvidence.confirmations
        ? unchanged(record)
        : { record: { ...record, settlementEvidence: { ...record.settlementEvidence, confirmations: evidence.confirmations }, updatedAtUnixMs: now }, outcome: 'UPDATED', note: `${evidence.confirmations} confirmations.` };
    }
    // The claim was reorganised away (or fell below the depth): settlement is withdrawn.
    const { settlementEvidence: _drop, ...rest } = record;
    void _drop;
    const reverted = withWarning({ ...rest, stage: 'PREIMAGE_REVEALED', updatedAtUnixMs: now }, 'Your L1 claim was taken back by a chain reorganisation. The trade is no longer settled: claim the L1 output again while it is unspent.', now);
    return { record: reverted, outcome: 'REORGANISED', note: 'The L1 claim is no longer at the required depth; settlement withdrawn.' };
  }
  const problems: string[] = [];
  if (!sameOutput) problems.push('That is not this trade\'s L1 output.');
  if (record.l1ClaimTxId === undefined) problems.push('No L1 claim of yours is recorded for this trade.');
  else if (!ours) problems.push(`The output was spent by ${evidence.spendingTxId ?? 'an unidentified transaction'}, not your claim ${record.l1ClaimTxId}.`);
  if (evidence.spentBy !== 'CLAIM') problems.push(evidence.spentBy === 'REFUND' ? 'The output was refunded to its funder, not claimed.' : 'The output is not spent yet.');
  if (problems.length > 0) return { record, outcome: 'REJECTED', note: problems.join(' ') };
  if (evidence.confirmations < required) {
    return { record, outcome: 'UNCHANGED', note: `Your L1 claim has ${evidence.confirmations} of ${required} confirmations; not settled until it is past the reorganisation depth.` };
  }
  return {
    record: { ...record, stage: 'SETTLED', settlementEvidence: { kind: 'L1_OUTPUT_CLAIMED', transactionId: evidence.spendingTxId!, confirmations: evidence.confirmations }, updatedAtUnixMs: now },
    outcome: 'UPDATED',
    note: `Settled: your L1 claim ${evidence.spendingTxId} has ${evidence.confirmations} confirmations.`,
  };
}

// ---------------------------------------------------------------------------------------------
// Deadline budget: does the confirmation policy fit inside every window?
// ---------------------------------------------------------------------------------------------

export interface DeadlineBudget {
  readonly network: 'esmeralda' | 'mainnet';
  readonly l1BlockSeconds: number;
  readonly l2EpochSeconds: number;
  /** L1 refund window after the worst allowed funding-wallet sync gap. */
  readonly l1WindowSeconds: number;
  /** From L1 funding to the L2 deadline. */
  readonly l2WindowSeconds: number;
  readonly confirmationSeconds: number;
  /** What the L2 window must hold before the secret holder's last safe claim epoch. */
  readonly l2Spend: { readonly awaitConfirmations: number; readonly fundL2AndFinalise: number; readonly claimSafety: number; readonly remainingToClaim: number };
  /** What the claim margin (L2 deadline to L1 refund height) must hold for the second claimant. */
  readonly marginSpend: { readonly margin: number; readonly observeReveal: number; readonly l1ClaimToDepth: number; readonly slack: number };
  readonly ok: boolean;
  readonly problems: readonly string[];
}

/**
 * Lays every deadline of one trade out on a single time line and checks that the L1
 * confirmation policy fits in each, in seconds, from consensus timing constants:
 *
 *   L2 window  = wait for 10 L1 confirmations + fund L2 and see it final (1 epoch)
 *                + the claim-safety epoch + at least one epoch left to actually claim in.
 *   margin     = observe the reveal on L2 (1 epoch) + the L1 claim reaching 10 confirmations,
 *                with what remains as slack. The funding wallet may be up to MAX_SYNC_GAP_BLOCKS
 *                behind, which shortens the L1 refund window, so that is subtracted first.
 */
export function deadlineBudget(network: 'esmeralda' | 'mainnet'): DeadlineBudget {
  const timing = CHAIN_TIMING[network];
  const block = l1BlockSeconds(timing);
  const epoch = l2EpochSeconds(timing);
  const confirmationSeconds = CROSS_LAYER_L1_CONFIRMATIONS[network] * block;
  // A COHERENT reading, at the worst point in the epoch: the tip on the block that opened it,
  // which leaves the least L1 time after the (epoch-aligned) L2 deadline. Readings that disagree
  // with each other are refused by `deriveTimeouts` itself.
  const startEpoch = 1000;
  const derived = deriveTimeouts({ network, l1TipHeight: l1HeightAtEpochStart(timing, startEpoch), l2CurrentEpoch: startEpoch });
  const l2WindowSeconds = (derived.l2ExpiresAtEpoch - startEpoch) * epoch;
  const l1WindowSeconds = l1RefundWindowSeconds(timing) - MAX_SYNC_GAP_BLOCKS * block;
  const margin = l1WindowSeconds - l2WindowSeconds;
  const fundL2AndFinalise = epoch;
  const claimSafety = CLAIM_L2_SAFETY_EPOCHS * epoch;
  const remainingToClaim = l2WindowSeconds - confirmationSeconds - fundL2AndFinalise - claimSafety;
  const observeReveal = epoch;
  const slack = margin - observeReveal - confirmationSeconds;
  const problems: string[] = [];
  if (remainingToClaim < epoch) problems.push(`${network}: after confirmations, funding and the safety epoch, ${remainingToClaim}s remain to claim L2 — less than one epoch (${epoch}s).`);
  if (slack <= 0) problems.push(`${network}: the claim margin (${margin}s, after a ${MAX_SYNC_GAP_BLOCKS}-block sync gap) cannot hold observing the reveal and an L1 claim reaching ${CROSS_LAYER_L1_CONFIRMATIONS[network]} confirmations.`);
  return {
    network,
    l1BlockSeconds: block,
    l2EpochSeconds: epoch,
    l1WindowSeconds,
    l2WindowSeconds,
    confirmationSeconds,
    l2Spend: { awaitConfirmations: confirmationSeconds, fundL2AndFinalise, claimSafety, remainingToClaim },
    marginSpend: { margin, observeReveal, l1ClaimToDepth: confirmationSeconds, slack },
    ok: problems.length === 0,
    problems,
  };
}
