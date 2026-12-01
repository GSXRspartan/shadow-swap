/**
 * The honest side of a Minotari ↔ Ootle submarine swap, as one pure decision function.
 *
 * `decideSubmarineActions` maps what a party has durably recorded (its journal) and what it can observe of both
 * chains to the actions it must take now. It keeps no other state, so a party that crashes and restarts resumes
 * correctly from its journal; every action is idempotent (re-broadcasting the same transaction), so issuing one twice
 * is harmless. The executable model (`model.ts`) drives this same function against an adversary.
 *
 * Roles are named by what a party sells, so both commercial directions use one protocol:
 *   XTM → TARI: the user is the xtmSeller, the liquidity provider the tariSeller;
 *   TARI → XTM: the user is the tariSeller, the liquidity provider the xtmSeller.
 */

import {
  type SubmarineTiming,
  ptlcSwapStillSafe,
  shaEscrowEpoch,
  shaFundingStillUseful,
  shaRevealStillSafe,
} from './timing.js';

/**
 * `sha256-stock-htlc`: the L1 leg is the stock Minotari wallet's SHA-256 HTLC (funder generates the preimage, refund
 * at tip + 720); the Ootle escrow's claim leaf is `HashLock ∧ key(xtmSeller) ∧ BeforeEpoch(E)`. The xtmSeller reveals
 * the preimage by claiming on Ootle. Works with today's Minotari wallet.
 *
 * `rfc0310-ptlc`: RFC-0310's point-time-lock, without its lapse path. The L1 output pays the tariSeller against the
 * scalar t (and the xtmSeller's pre-image) before h1, and refunds to the xtmSeller from h1 on. The Ootle escrow's claim
 * leaf is the 2-of-2 `AllOf[key(xtmSeller), key(tariSeller)]`, the tariSeller's half an adaptor pre-signature under
 * T = t·G. The tariSeller reveals t by claiming on L1. Needs a Minotari wallet that can create and spend the PTLC
 * output.
 */
export type SettlementProfile = 'sha256-stock-htlc' | 'rfc0310-ptlc';

export type SwapRole = 'xtmSeller' | 'tariSeller';

/** What a party has durably recorded about its own irreversible steps. Written BEFORE the step is taken. */
export interface SubmarineJournalState {
  readonly l1FundingBroadcast: boolean;
  readonly l2FundingBroadcast: boolean;
  /** rfc0310-ptlc, tariSeller: the adaptor pre-signature has been handed over. */
  readonly presigSent: boolean;
  /** rfc0310-ptlc, xtmSeller: the L1 pre-image has been handed over. */
  readonly preimageReleased: boolean;
  /** The secret-revealing transaction has been broadcast (sha: the xtmSeller's Ootle claim; ptlc: the tariSeller's L1 swap). */
  readonly revealed: boolean;
}

export const EMPTY_JOURNAL: SubmarineJournalState = {
  l1FundingBroadcast: false,
  l2FundingBroadcast: false,
  presigSent: false,
  preimageReleased: false,
  revealed: false,
};

export interface ObservedLeg {
  /** sha: L1 confirmations of the funding output; l2: always 1 once committed (BFT finality). */
  readonly confirmations: number;
  /** The output matches the agreed terms exactly (see verify.ts). An unverified leg is never acted on. */
  readonly verified: boolean;
  readonly spent: boolean;
  /** This party has a transaction spending it in a mempool right now. */
  readonly myClaimPending: boolean;
  readonly myRefundPending: boolean;
}

export interface ObservedL1Leg extends ObservedLeg {
  /** sha: the refund height the HTLC script carries; ptlc: the height its swap branch closes and refund opens. */
  readonly closeHeight: number;
}

export interface ObservedL2Leg extends ObservedLeg {
  /** sha: the epoch E the claim closes and the refund opens; ptlc: the refund epoch Er. */
  readonly escrowEpoch: number;
}

export interface SubmarineObservation {
  /** The L1 tip height. */
  readonly now: number;
  /** The Ootle epoch in force. */
  readonly epoch: number;
  readonly l1: ObservedL1Leg | null;
  readonly l2: ObservedL2Leg | null;
  /** The swap secret is known to this party (always true for the party that generated it). */
  readonly secretKnown: boolean;
  /** rfc0310-ptlc, xtmSeller: holds a pre-signature that verified against key(tariSeller), T and the claim message. */
  readonly presigVerified: boolean;
  /** rfc0310-ptlc, tariSeller: holds the xtmSeller's pre-image and it hashes to the agreed digest. */
  readonly preimageVerified: boolean;
  /** This party's claim of the counterparty's leg has committed / been mined. */
  readonly counterpartyLegClaimed: boolean;
}

export type SubmarineAction =
  | 'FUND_L1'
  | 'FUND_L2'
  | 'SEND_PRESIG'
  | 'RELEASE_PREIMAGE'
  | 'BROADCAST_L1_CLAIM'
  | 'BROADCAST_L2_CLAIM'
  | 'BROADCAST_L1_REFUND'
  | 'BROADCAST_L2_REFUND';

export interface SubmarineDecisionInput {
  readonly profile: SettlementProfile;
  readonly role: SwapRole;
  readonly timing: SubmarineTiming;
  readonly journal: SubmarineJournalState;
  readonly observation: SubmarineObservation;
  /** The xtmSeller funds only up to this L1 height (the quote's validity). */
  readonly fundL1By: number;
}

/** The actions an honest party takes now. Pure: the same input always gives the same output. */
export function decideSubmarineActions(input: SubmarineDecisionInput): SubmarineAction[] {
  return input.role === 'xtmSeller' ? decideXtmSeller(input) : decideTariSeller(input);
}

function decideXtmSeller({ profile, timing, journal, observation: o, fundL1By }: SubmarineDecisionInput): SubmarineAction[] {
  const actions: SubmarineAction[] = [];
  if (!journal.l1FundingBroadcast && o.now <= fundL1By) actions.push('FUND_L1');

  const l2 = o.l2;
  const escrowUsable = l2 !== null && l2.verified && !l2.spent;
  if (profile === 'sha256-stock-htlc') {
    // Reveal only while the claim can still commit before epoch E can begin. Once revealed, keep the claim in
    // flight while the claim leaf is still open: the preimage is public whatever happens.
    if (escrowUsable && !l2.myClaimPending) {
      const mayReveal = journal.revealed ? o.epoch < l2.escrowEpoch : shaRevealStillSafe(timing, o.now, l2.escrowEpoch);
      if (mayReveal) actions.push('BROADCAST_L2_CLAIM');
    }
  } else {
    if (escrowUsable && o.presigVerified && !journal.preimageReleased && o.l1 !== null && o.l1.verified) {
      actions.push('RELEASE_PREIMAGE');
    }
    // t is public: complete the pre-signature and claim, for as long as the escrow is unspent.
    if (escrowUsable && o.secretKnown && o.presigVerified && !l2.myClaimPending) actions.push('BROADCAST_L2_CLAIM');
  }

  // The refund needs no counterparty cooperation and, without a lapse path, has no deadline.
  const l1 = o.l1;
  if (l1 !== null && !l1.spent && !l1.myRefundPending && !o.counterpartyLegClaimed && o.now >= l1.closeHeight) {
    actions.push('BROADCAST_L1_REFUND');
  }
  return actions;
}

function decideTariSeller({ profile, timing, journal, observation: o, fundL1By }: SubmarineDecisionInput): SubmarineAction[] {
  const actions: SubmarineAction[] = [];
  const l1 = o.l1;
  const l1Final = l1 !== null && l1.verified && l1.confirmations >= timing.l1FinalityConfirmations && !l1.spent;
  // The quote binds the xtmSeller to fund within its window; an L1 leg mined later is a stale quote, never funded against.
  const l1WithinQuote = l1 !== null && o.now - l1.confirmations + 1 <= fundL1By + timing.l1MineDelayBlocks;

  if (!journal.l2FundingBroadcast && l1Final && l1WithinQuote) {
    const useful =
      profile === 'sha256-stock-htlc'
        ? shaFundingStillUseful(timing, o.now, shaEscrowEpoch(timing, l1.closeHeight))
        : // The escrow must commit and the pre-signature reach the xtmSeller with time for the swap to be mined.
          ptlcSwapStillSafe(timing, o.now + timing.l2CommitDelayBlocks + 2 * timing.reactionBlocks, l1.closeHeight);
    if (useful) actions.push('FUND_L2');
  }

  const l2 = o.l2;
  if (profile === 'rfc0310-ptlc' && l2 !== null && !l2.spent && journal.l2FundingBroadcast && !journal.presigSent) {
    actions.push('SEND_PRESIG');
  }

  if (l1 !== null && !l1.spent && !l1.myClaimPending) {
    if (profile === 'sha256-stock-htlc') {
      // The preimage is public: claim, however late. Claiming late is never worse than not claiming.
      if (o.secretKnown) actions.push('BROADCAST_L1_CLAIM');
    } else if (
      o.preimageVerified &&
      l1Final &&
      // Revealing t is only safe while the swap is certain to be mined before the refund opens.
      ptlcSwapStillSafe(timing, o.now, l1.closeHeight)
    ) {
      actions.push('BROADCAST_L1_CLAIM');
    }
  }

  if (l2 !== null && !l2.spent && !l2.myRefundPending && o.epoch >= l2.escrowEpoch) actions.push('BROADCAST_L2_REFUND');
  return actions;
}
