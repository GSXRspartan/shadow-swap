/**
 * Deadline calculus for a Minotari ↔ Ootle submarine swap.
 *
 * Everything is measured in Minotari (L1) blocks. Ootle derives its epoch from L1: epoch `e` begins once the L1 block
 * at `e · l1BlocksPerEpoch` has `epochLagBlocks` confirmations and the epoch change has gathered its quorum, so an
 * Ootle epoch deadline is an L1 height in disguise — known exactly up to the quorum delay, bounded here by
 * `epochStartSlackBlocks`. Both parties therefore reason on one clock.
 *
 * The bounds are LIVENESS ASSUMPTIONS, not facts about the chains. A swap is only as safe as these are honest:
 *   - a valid, adequately-feed L1 transaction broadcast at height b is mined by b + l1MineDelayBlocks;
 *   - a valid L2 transaction that no other entitled party contends commits by b + l2CommitDelayBlocks
 *     (this needs stealth input lock admission upstream — without it a counterparty can hold the escrow locked);
 *   - an online party notices an event and broadcasts within reactionBlocks;
 *   - L1 reorgs are shallower than l1FinalityConfirmations.
 */

export interface SubmarineTiming {
  /** L1 `vn_epoch_length`: L1 blocks per Ootle epoch. */
  readonly l1BlocksPerEpoch: number;
  /** Ootle `base_layer_confirmations`: how far behind the L1 tip the epoch oracle reads. */
  readonly epochLagBlocks: number;
  /** How many L1 blocks an epoch may begin after its nominal start (epoch-change quorum delay). */
  readonly epochStartSlackBlocks: number;
  /** A valid L1 transaction broadcast at b is mined at a height in [b + 1, b + l1MineDelayBlocks]. */
  readonly l1MineDelayBlocks: number;
  /** A valid, uncontended L2 transaction broadcast at b commits at an L1 height in [b, b + l2CommitDelayBlocks]. */
  readonly l2CommitDelayBlocks: number;
  /** An online party acts within this many L1 blocks of an event becoming observable. */
  readonly reactionBlocks: number;
  /** Confirmations before an L1 funding output is treated as final. */
  readonly l1FinalityConfirmations: number;
  /** Extra blocks kept in hand at every deadline. */
  readonly safetyMarginBlocks: number;
}

/** The first L1 height at which epoch `e` can be in force (no quorum delay). */
export function earliestEpochStart(t: SubmarineTiming, epoch: number): number {
  return epoch * t.l1BlocksPerEpoch + t.epochLagBlocks;
}

/** The last L1 height at which epoch `e` can begin (the full quorum delay). */
export function latestEpochStart(t: SubmarineTiming, epoch: number): number {
  return earliestEpochStart(t, epoch) + t.epochStartSlackBlocks;
}

/** The epoch in force at L1 height `h` when epochs begin `slack` blocks after their nominal start. */
export function epochAtHeight(t: SubmarineTiming, h: number, slack: number): number {
  return Math.max(0, Math.floor((h - t.epochLagBlocks - slack) / t.l1BlocksPerEpoch));
}

/** The highest epoch that may be in force at L1 height `h` (no quorum delay). */
export function latestPossibleEpochAt(t: SubmarineTiming, h: number): number {
  return epochAtHeight(t, h, 0);
}

export function assertTiming(t: SubmarineTiming): void {
  for (const [name, value] of Object.entries(t)) {
    if (!Number.isInteger(value) || value < 0) throw new RangeError(`timing.${name} must be a non-negative integer, got ${value}`);
  }
  if (t.l1BlocksPerEpoch < 1) throw new RangeError('timing.l1BlocksPerEpoch must be at least 1');
  if (t.l1MineDelayBlocks < 1) throw new RangeError('timing.l1MineDelayBlocks must be at least 1');
}

// ---------------------------------------------------------------------------------------------------------------------
// SHA-256 profile — the stock Minotari wallet's HTLC on L1, a lock-admission-protected stealth escrow on Ootle.
//
// The XTM seller's wallet generates the preimage s and funds an HTLC whose refund opens at h1 = tip + 720 (fixed by
// the wallet). The claim branch has NO height bound, so from h1 the seller's refund and the buyer's claim race. The
// TARI seller funds an escrow whose claim leaf is `HashLock(H) ∧ key(xtmSeller) ∧ BeforeEpoch(E)` and refund leaf
// `AfterEpoch(E) ∧ key(tariSeller)`. The XTM seller reveals s by claiming on Ootle; the TARI seller claims L1 with it.
//
// The TARI seller must have its L1 claim MINED strictly before h1. The latest a successful Ootle claim can commit is
// the last height before epoch E begins, at most latestEpochStart(E) − 1, so:
//   latestEpochStart(E) − 1 + reaction + l1MineDelay ≤ h1 − 1 − margin
// The BeforeEpoch bound is what makes the reveal deadline exist at all: without it the XTM seller could reveal at any
// time the escrow is still unspent, including after h1 (counterexample in the model).
// ---------------------------------------------------------------------------------------------------------------------

/** The epoch E at which the SHA escrow's claim closes and its refund opens, from the L1 HTLC's refund height. */
export function shaEscrowEpoch(t: SubmarineTiming, l1RefundHeight: number): number {
  const latestRevealStart =
    l1RefundHeight - t.safetyMarginBlocks - t.reactionBlocks - t.l1MineDelayBlocks - t.epochStartSlackBlocks - t.epochLagBlocks;
  return Math.floor(latestRevealStart / t.l1BlocksPerEpoch);
}

/** Whether the XTM seller can still reveal at `now` and have the claim commit before epoch E can begin. */
export function shaRevealStillSafe(t: SubmarineTiming, now: number, escrowEpoch: number): boolean {
  return now + t.l2CommitDelayBlocks < earliestEpochStart(t, escrowEpoch) - t.safetyMarginBlocks;
}

/**
 * Whether the TARI seller should fund the SHA escrow at `now`: epoch E must lie ahead of every epoch that can be in
 * force once the funding commits, and leave the XTM seller at least one block to reveal in.
 */
export function shaFundingStillUseful(t: SubmarineTiming, now: number, escrowEpoch: number): boolean {
  const escrowCommittedBy = now + t.l2CommitDelayBlocks;
  if (latestPossibleEpochAt(t, escrowCommittedBy) >= escrowEpoch) return false;
  return shaRevealStillSafe(t, escrowCommittedBy + t.reactionBlocks, escrowEpoch);
}

// ---------------------------------------------------------------------------------------------------------------------
// RFC-0310 point-time-lock profile, without the lapse path.
//
// L1 output: before h1 the TARI seller spends with t (and the XTM seller's pre-image), from h1 the XTM seller
// refunds — forever. The Ootle escrow: claim = AllOf[key(xtmSeller), key(tariSeller)], the TARI seller's half an
// adaptor pre-signature under T = t·G; refund = AfterEpoch(Er) ∧ key(tariSeller). The TARI seller reveals t on L1.
//
// The latest t can be revealed by a swap that is mined is h1 − 1. The XTM seller must then commit the Ootle claim
// before the refund can be in force at the EARLIEST possible epoch start:
//   (h1 − 1) + reaction + l2CommitDelay < earliestEpochStart(Er) − margin
// ---------------------------------------------------------------------------------------------------------------------

/** The refund epoch the PTLC escrow must carry for an L1 output whose swap branch closes at h1. */
export function ptlcRefundEpoch(t: SubmarineTiming, l1SwapCloseHeight: number): number {
  const mustBeAfter = l1SwapCloseHeight - 1 + t.reactionBlocks + t.l2CommitDelayBlocks + t.safetyMarginBlocks;
  return Math.floor((mustBeAfter - t.epochLagBlocks) / t.l1BlocksPerEpoch) + 1;
}

/** Whether the TARI seller may still broadcast the L1 swap (reveal t) at `now` and have it mined before h1. */
export function ptlcSwapStillSafe(t: SubmarineTiming, now: number, l1SwapCloseHeight: number): boolean {
  return now + t.l1MineDelayBlocks <= l1SwapCloseHeight - 1 - t.safetyMarginBlocks;
}

/** As written in RFC-0310 (with a lapse path from h2): the refund epoch must not open before h2 (open question 1). */
export function rfcAsWrittenRefundEpoch(t: SubmarineTiming, l1LapseHeight: number): number {
  return Math.floor((l1LapseHeight - t.epochLagBlocks) / t.l1BlocksPerEpoch) + 1;
}

/** Network timings for real chains. Esmeralda's L1 constants are read from its consensus constants (30 s blocks). */
export const SUBMARINE_TIMING: Readonly<Record<'esmeralda' | 'mainnet', SubmarineTiming>> = {
  esmeralda: {
    l1BlocksPerEpoch: 80,
    epochLagBlocks: 100,
    // One epoch of slack for the epoch-change quorum.
    epochStartSlackBlocks: 80,
    // 30 s blocks: 20 blocks is 10 minutes for an adequately-feed transaction.
    l1MineDelayBlocks: 20,
    // Ootle blocks are ~10 s; 4 L1 blocks is 2 minutes for an uncontended transaction to commit.
    l2CommitDelayBlocks: 4,
    reactionBlocks: 10,
    l1FinalityConfirmations: 10,
    safetyMarginBlocks: 20,
  },
  mainnet: {
    l1BlocksPerEpoch: 60,
    epochLagBlocks: 780,
    epochStartSlackBlocks: 60,
    l1MineDelayBlocks: 10,
    l2CommitDelayBlocks: 2,
    reactionBlocks: 5,
    l1FinalityConfirmations: 30,
    safetyMarginBlocks: 10,
  },
};

/** The stock Minotari wallet sets an HTLC's refund height to its tip plus this (base_layer/wallet …/service.rs). */
export const STOCK_WALLET_HTLC_REFUND_BLOCKS = 720;
