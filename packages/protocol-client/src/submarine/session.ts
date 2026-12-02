/**
 * What a user is shown about a hash-lock (sha256-stock-htlc) submarine swap: where it stands, what happens next, what
 * they are asked to approve, by when, at what cost, and whether their money can come back.
 *
 * Derived, never decided here: the next step is whatever `decideSubmarineActions` returns for the same journal and
 * observation, so the screen and the engine cannot disagree. Everything is computed from the party's OWN record and
 * its own reads of the two chains; nothing a counterparty says appears as a fact.
 */
import { type SubmarineAction, type SubmarineObservation, decideSubmarineActions } from './protocol.js';
import type { SubmarineSwapRecord } from './journal.js';
import { shaLockIsBound } from './journal.js';
import { type SubmarineTiming, earliestEpochStart, latestEpochStart, shaClaimMaxEpoch, shaEscrowEpoch } from './timing.js';

export type SessionStage =
  | 'READY_TO_FUND_L1'
  | 'WAITING_FOR_L1_FUNDING'
  | 'WAITING_FOR_L1_CONFIRMATIONS'
  | 'L1_REFUSED'
  | 'READY_TO_FUND_L2'
  | 'WAITING_FOR_ESCROW'
  | 'READY_TO_CLAIM_L2'
  | 'WAITING_FOR_CLAIM'
  | 'READY_TO_CLAIM_L1'
  | 'CONFIRMING_SETTLEMENT'
  | 'SETTLED'
  | 'REFUND_WAITING'
  | 'REFUND_AVAILABLE'
  | 'REFUNDING'
  | 'REFUNDED'
  | 'CHAINS_UNREADABLE'
  | 'EXPIRED_UNFUNDED';

export interface SessionStep {
  readonly id: string;
  readonly label: string;
  readonly state: 'done' | 'active' | 'pending' | 'skipped';
}

export interface SessionNextAction {
  readonly action: SubmarineAction;
  readonly label: string;
  /** Every action that moves funds or reveals a secret is approved by the user, one at a time. */
  readonly approval: 'required';
  /** Cannot be taken back once broadcast (funding) — as opposed to a claim or refund of one's own funds. */
  readonly irreversible: boolean;
  readonly explanation: string;
  /** What becomes public or committed when this is approved. */
  readonly disclosures: readonly string[];
}

export interface SessionDeadline {
  readonly label: string;
  readonly l1Height?: number;
  readonly l2Epoch?: number;
  readonly blocksLeft?: number;
  /** Rough, from the configured block interval; heights and epochs are the facts. */
  readonly etaSeconds?: number;
}

export interface SessionView {
  readonly role: SubmarineSwapRecord['role'];
  readonly stage: SessionStage;
  readonly headline: string;
  readonly steps: readonly SessionStep[];
  readonly next: SessionNextAction | null;
  readonly waitingFor: string | null;
  readonly deadlines: readonly SessionDeadline[];
  readonly fees: readonly { readonly label: string; readonly value: string }[];
  readonly refund: {
    readonly status: 'not-applicable' | 'not-yet' | 'available' | 'in-flight' | 'done' | 'not-needed';
    readonly explanation: string;
    readonly availableAtL1Height?: number;
    readonly availableAtL2Epoch?: number;
  };
  readonly warnings: readonly string[];
}

export interface SessionInput {
  readonly record: SubmarineSwapRecord;
  /** The party's own observation of both chains; null when they cannot be read right now. */
  readonly observation: SubmarineObservation | null;
  readonly timing: SubmarineTiming;
  /** Seconds per L1 block, for estimates only. */
  readonly l1BlockSeconds: number;
  /** The L1 fee rate the wallet will use (µT per gram) and the L2 fees (µTARI) from the terms. */
  readonly l1FeePerGram: string;
  readonly l2FundFeeMicro?: string;
  /** True when the HTLC proves its amount with a public minimum value promise (the wallet change in use today). */
  readonly l1AmountPublic: boolean;
}

const LABEL: Record<SubmarineAction, string> = {
  FUND_L1: 'Lock your XTM in the Minotari HTLC',
  FUND_L2: 'Lock your TARI in the Ootle escrow',
  BROADCAST_L2_CLAIM: 'Claim the TARI (reveals the secret)',
  BROADCAST_L1_CLAIM: 'Claim the XTM with the revealed secret',
  BROADCAST_L2_REFUND: 'Refund your TARI',
  BROADCAST_L1_REFUND: 'Refund your XTM',
  REQUEST_PRESIG: 'Request the pre-signature',
  SEND_PRESIG: 'Send the pre-signature',
  RELEASE_PREIMAGE: 'Release the preimage',
};

const fmtMicro = (micro: string, unit: string) => {
  const v = BigInt(micro);
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${whole}${frac ? `.${frac}` : ''} ${unit}`;
};

export function describeSubmarineSession(input: SessionInput): SessionView {
  const { record, observation: o, timing: t } = input;
  const terms = record.terms;
  if (terms.profile !== 'sha256-stock-htlc') throw new Error('only the sha256-stock-htlc profile is offered');
  const role = record.role;
  const j = record.journal;
  const warnings: string[] = [];
  if (input.l1AmountPublic) {
    warnings.push(
      'The XTM amount of this swap becomes public on the Minotari chain: the HTLC proves it with a public minimum value promise, which is how the other party can check it.',
    );
  }
  warnings.push('Each step that moves funds asks for your approval. If you go offline, the swap waits; your refund never needs the other party.');

  const h1 = o?.l1?.closeHeight ?? null;
  const E = o?.l2?.escrowEpoch ?? (h1 !== null ? shaEscrowEpoch(t, h1) : null);
  const now = o?.now ?? null;
  const eta = (target: number) => (now === null ? {} : { blocksLeft: Math.max(0, target - now), etaSeconds: Math.max(0, target - now) * input.l1BlockSeconds });
  const deadlines: SessionDeadline[] = [];
  if (!j.l1FundingBroadcast) deadlines.push({ label: 'The XTM must be locked by', l1Height: terms.fundL1By, ...eta(terms.fundL1By) });
  if (E !== null) {
    deadlines.push({
      label: 'The TARI claim (and the secret) must be on Ootle before epoch',
      l2Epoch: E,
      l1Height: earliestEpochStart(t, E),
      ...eta(earliestEpochStart(t, E)),
    });
    deadlines.push({ label: 'The TARI refund opens at epoch', l2Epoch: E, l1Height: latestEpochStart(t, E), ...eta(latestEpochStart(t, E)) });
  }
  if (h1 !== null) deadlines.push({ label: 'The XTM refund opens at height', l1Height: h1, ...eta(h1) });

  const fees = [
    { label: 'XTM you send', value: fmtMicro(terms.xtmAmountMicro, 'XTM') },
    { label: 'TARI you receive / send', value: fmtMicro(terms.tariAmountMicro, 'TARI') },
    { label: 'Minotari fee rate', value: `${input.l1FeePerGram} µT/gram (HTLC funding, claim and refund each pay it)` },
    { label: 'Ootle claim / refund fee', value: fmtMicro(terms.l2ClaimFeeMicro, 'TARI') },
    ...(input.l2FundFeeMicro === undefined ? [] : [{ label: 'Ootle escrow funding fee', value: fmtMicro(input.l2FundFeeMicro, 'TARI') }]),
  ];

  if (o === null) {
    return {
      role, stage: 'CHAINS_UNREADABLE', headline: 'The chains cannot be read right now; nothing is decided until they can.',
      steps: steps(role, j, null), next: null, waitingFor: 'a base node and an Ootle validator or proof-verifying indexer',
      deadlines, fees, refund: refundView(role, null, h1, E, t), warnings,
    };
  }

  // A tariSeller whose lock is not yet bound to the HTLC on chain is never offered the escrow (the journal refuses it).
  const actions = decideSubmarineActions({ profile: record.profile, role, timing: t, journal: j, observation: o, fundL1By: terms.fundL1By }).filter(
    (a) => a !== 'FUND_L2' || shaLockIsBound(terms),
  );
  const action = actions[0];
  const next = action === undefined ? null : nextAction(action, role, input, E);
  const refund = refundView(role, o, h1, E, t);
  const { stage, headline, waitingFor } = stageOf(role, o, j, action, terms.fundL1By);
  return { role, stage, headline, steps: steps(role, j, o), next, waitingFor, deadlines, fees, refund, warnings };
}

function nextAction(action: SubmarineAction, role: SubmarineSwapRecord['role'], input: SessionInput, E: number | null): SessionNextAction {
  const terms = input.record.terms;
  switch (action) {
    case 'FUND_L1':
      return {
        action, label: LABEL[action], approval: 'required', irreversible: true,
        explanation: `Locks ${fmtMicro(terms.xtmAmountMicro, 'XTM')} in a hash-time-locked output only the other party can claim, with the secret your wallet creates. If the swap does not complete, you can take it back from the refund height (${terms.l1.kind === 'stock-htlc' ? terms.l1.refundWindowBlocks : '—'} blocks after funding).`,
        disclosures: input.l1AmountPublic ? ['the XTM amount (public minimum value promise)', 'the hash of your secret'] : ['the hash of your secret'],
      };
    case 'FUND_L2':
      return {
        action, label: LABEL[action], approval: 'required', irreversible: true,
        explanation: `Locks ${fmtMicro(terms.tariAmountMicro, 'TARI')} in an escrow the other party can claim only by revealing the secret that also unlocks your XTM, and only before epoch ${E ?? '—'}. From that epoch you can refund it.`,
        disclosures: ['a new escrow output on Ootle (its amount stays hidden)'],
      };
    case 'BROADCAST_L2_CLAIM':
      return {
        action, label: LABEL[action], approval: 'required', irreversible: false,
        explanation: `Claims the TARI. The claim reveals your secret on Ootle, which lets the other party claim your XTM — that is the swap. It must commit before epoch ${E ?? '—'} (claims are pinned to epoch ${E === null ? '—' : shaClaimMaxEpoch(E)}).`,
        disclosures: ['the secret (preimage)'],
      };
    case 'BROADCAST_L1_CLAIM':
      return {
        action, label: LABEL[action], approval: 'required', irreversible: false,
        explanation: 'Claims the XTM with the secret the other party revealed when it claimed your TARI. Do this before the XTM refund height.',
        disclosures: [],
      };
    case 'BROADCAST_L2_REFUND':
      return { action, label: LABEL[action], approval: 'required', irreversible: false, explanation: 'The claim window has closed without a claim: takes your TARI back. Needs nothing from the other party.', disclosures: [] };
    case 'BROADCAST_L1_REFUND':
      return { action, label: LABEL[action], approval: 'required', irreversible: false, explanation: 'The refund height has passed and the XTM was not claimed: takes it back. Needs nothing from the other party.', disclosures: [] };
    default:
      return { action, label: LABEL[action], approval: 'required', irreversible: false, explanation: `${role}: ${action}`, disclosures: [] };
  }
}

function stageOf(
  role: SubmarineSwapRecord['role'],
  o: SubmarineObservation,
  j: SubmarineSwapRecord['journal'],
  action: SubmarineAction | undefined,
  fundL1By: number,
): { stage: SessionStage; headline: string; waitingFor: string | null } {
  const l1 = o.l1;
  const l2 = o.l2;
  if (action === 'BROADCAST_L1_REFUND') return { stage: 'REFUND_AVAILABLE', headline: 'Your XTM can be refunded now.', waitingFor: null };
  if (action === 'BROADCAST_L2_REFUND') return { stage: 'REFUND_AVAILABLE', headline: 'Your TARI can be refunded now.', waitingFor: null };
  if (l1?.myRefundPending || l2?.myRefundPending) return { stage: 'REFUNDING', headline: 'Your refund is on its way to the chain.', waitingFor: 'the refund to be mined' };
  if (role === 'xtmSeller') {
    if (action === 'FUND_L1') return { stage: 'READY_TO_FUND_L1', headline: 'Ready to lock your XTM.', waitingFor: null };
    if (!j.l1FundingBroadcast) {
      return o.now > fundL1By
        ? { stage: 'EXPIRED_UNFUNDED', headline: 'The quote expired before the XTM was locked. Nothing was spent.', waitingFor: null }
        : { stage: 'READY_TO_FUND_L1', headline: 'Ready to lock your XTM.', waitingFor: 'a fresh view of the Minotari tip' };
    }
    if (l1?.spent && o.counterpartyLegClaimed) return { stage: 'SETTLED', headline: 'Swap complete: you claimed the TARI and the other party claimed the XTM.', waitingFor: null };
    if (l1?.spent) return { stage: 'REFUNDED', headline: 'Your XTM was refunded.', waitingFor: null };
    if (action === 'BROADCAST_L2_CLAIM') return { stage: 'READY_TO_CLAIM_L2', headline: 'The escrow checks out. Ready to claim the TARI.', waitingFor: null };
    if (l2?.spent && o.counterpartyLegClaimed) return { stage: 'CONFIRMING_SETTLEMENT', headline: 'You have the TARI. The other party is claiming the XTM.', waitingFor: 'the other party\'s XTM claim (nothing more is needed from you)' };
    if (l2?.myClaimPending) return { stage: 'WAITING_FOR_CLAIM', headline: 'Your TARI claim is on its way to Ootle.', waitingFor: 'the claim to commit' };
    if (l1 !== null && o.now < l1.closeHeight && (l2 === null || !l2.verified)) {
      return { stage: 'WAITING_FOR_ESCROW', headline: 'Your XTM is locked. Waiting for the other party to lock the TARI.', waitingFor: 'the TARI escrow, checked against the agreed terms' };
    }
    return { stage: 'REFUND_WAITING', headline: 'The swap did not complete. Your XTM refund opens at its refund height.', waitingFor: 'the XTM refund height' };
  }
  // tariSeller
  if (l1 === null) return { stage: 'WAITING_FOR_L1_FUNDING', headline: 'Waiting for the other party to lock the XTM.', waitingFor: 'the XTM HTLC' };
  if (!l1.verified && !l1.spent) return { stage: 'L1_REFUSED', headline: 'The XTM HTLC does not match the agreed terms. Do not lock any TARI.', waitingFor: null };
  if (action === 'FUND_L2') return { stage: 'READY_TO_FUND_L2', headline: 'The XTM is locked as agreed. Ready to lock your TARI.', waitingFor: null };
  if (!j.l2FundingBroadcast) {
    return l1.confirmations < 1 || !l1.verified
      ? { stage: 'WAITING_FOR_L1_CONFIRMATIONS', headline: 'The XTM HTLC is being confirmed.', waitingFor: 'confirmations' }
      : { stage: 'WAITING_FOR_L1_CONFIRMATIONS', headline: 'Waiting for the XTM HTLC to be final before locking any TARI.', waitingFor: 'final confirmations, inside the funding window' };
  }
  if (action === 'BROADCAST_L1_CLAIM') return { stage: 'READY_TO_CLAIM_L1', headline: 'The other party claimed your TARI and revealed the secret. Ready to claim the XTM.', waitingFor: null };
  if (l1.spent && o.counterpartyLegClaimed) return { stage: 'SETTLED', headline: 'Swap complete: you claimed the XTM.', waitingFor: null };
  if (l1.myClaimPending) return { stage: 'CONFIRMING_SETTLEMENT', headline: 'Your XTM claim is on its way to the chain.', waitingFor: 'the claim to be mined' };
  if (l2?.spent && !o.secretKnown) return { stage: 'REFUNDED', headline: 'Your TARI escrow was spent.', waitingFor: null };
  return { stage: 'WAITING_FOR_CLAIM', headline: 'Your TARI is locked. Waiting for the other party to claim it (which reveals the secret).', waitingFor: 'the escrow claim, or the refund epoch' };
}

function refundView(
  role: SubmarineSwapRecord['role'],
  o: SubmarineObservation | null,
  h1: number | null,
  E: number | null,
  t: SubmarineTiming,
): SessionView['refund'] {
  if (role === 'xtmSeller') {
    if (o?.l1 === null || o?.l1 === undefined) {
      return { status: 'not-applicable', explanation: 'Nothing is locked yet, so there is nothing to refund.' };
    }
    if (o.l1.spent) return { status: o.counterpartyLegClaimed ? 'not-needed' : 'done', explanation: o.counterpartyLegClaimed ? 'The swap completed.' : 'The XTM was refunded.' };
    if (o.l1.myRefundPending) return { status: 'in-flight', explanation: 'The refund is being mined.', ...(h1 === null ? {} : { availableAtL1Height: h1 }) };
    return o.now >= o.l1.closeHeight
      ? { status: 'available', explanation: 'The refund height has passed: you can take the XTM back now, without the other party.', availableAtL1Height: o.l1.closeHeight }
      : { status: 'not-yet', explanation: `The XTM can be refunded from height ${o.l1.closeHeight} if it has not been claimed by then.`, availableAtL1Height: o.l1.closeHeight };
  }
  if (o?.l2 === null || o?.l2 === undefined) return { status: 'not-applicable', explanation: 'No TARI is locked yet, so there is nothing to refund.' };
  if (o.l2.spent) return { status: o.secretKnown ? 'not-needed' : 'done', explanation: o.secretKnown ? 'The other party claimed the TARI; claim the XTM with the secret it revealed.' : 'The TARI escrow was spent.' };
  if (o.l2.myRefundPending) return { status: 'in-flight', explanation: 'The refund is being committed.', ...(E === null ? {} : { availableAtL2Epoch: E }) };
  return o.epoch >= o.l2.escrowEpoch
    ? { status: 'available', explanation: 'The claim window has closed: you can take the TARI back now, without the other party.', availableAtL2Epoch: o.l2.escrowEpoch }
    : {
        status: 'not-yet',
        explanation: `The TARI can be refunded from Ootle epoch ${o.l2.escrowEpoch} (around Minotari height ${latestEpochStart(t, o.l2.escrowEpoch)}) if it has not been claimed by then.`,
        availableAtL2Epoch: o.l2.escrowEpoch,
      };
}

function steps(role: SubmarineSwapRecord['role'], j: SubmarineSwapRecord['journal'], o: SubmarineObservation | null): SessionStep[] {
  const done = (b: boolean) => (b ? 'done' : 'pending') as SessionStep['state'];
  const l1Funded = o?.l1 !== null && o?.l1 !== undefined;
  const l2Funded = o?.l2 !== null && o?.l2 !== undefined;
  const list: SessionStep[] =
    role === 'xtmSeller'
      ? [
          { id: 'fund-l1', label: 'Lock XTM (Minotari HTLC)', state: done(j.l1FundingBroadcast) },
          { id: 'escrow', label: 'Other party locks TARI (Ootle escrow), checked', state: done(l2Funded && Boolean(o?.l2?.verified || o?.l2?.spent)) },
          { id: 'claim-l2', label: 'Claim TARI (reveals the secret)', state: done(Boolean(o?.l2?.spent && o.counterpartyLegClaimed)) },
          { id: 'settle', label: 'Other party claims XTM', state: done(Boolean(o?.l1?.spent && o.counterpartyLegClaimed)) },
        ]
      : [
          { id: 'htlc', label: 'Other party locks XTM (Minotari HTLC), checked', state: done(l1Funded && Boolean(o?.l1?.verified || o?.l1?.spent)) },
          { id: 'fund-l2', label: 'Lock TARI (Ootle escrow)', state: done(j.l2FundingBroadcast) },
          { id: 'reveal', label: 'Other party claims TARI (reveals the secret)', state: done(Boolean(o?.secretKnown)) },
          { id: 'claim-l1', label: 'Claim XTM with the secret', state: done(Boolean(o?.l1?.spent && o.counterpartyLegClaimed)) },
        ];
  const first = list.findIndex((s) => s.state === 'pending');
  return list.map((s, i) => (i === first ? { ...s, state: 'active' } : s));
}

/** Why a route cannot be offered, in the order a user can act on (network first, then their wallet, then services). */
export function explainSubmarineRoute(input: {
  readonly availability: { readonly available: true } | { readonly available: false; readonly reason: string; readonly kind: string };
  readonly l1Wallet?: { readonly ok: boolean; readonly reasons: readonly string[] };
  readonly watcherIndexer?: { readonly ok: boolean; readonly reasons: readonly string[] };
}): { readonly offered: boolean; readonly reasons: readonly { readonly source: string; readonly text: string }[] } {
  const reasons: { source: string; text: string }[] = [];
  if (!input.availability.available) reasons.push({ source: `network (${input.availability.kind})`, text: input.availability.reason });
  for (const r of input.l1Wallet?.reasons ?? []) reasons.push({ source: 'your Minotari wallet', text: r });
  for (const r of input.watcherIndexer?.reasons ?? []) reasons.push({ source: 'the Ootle indexer', text: r });
  if (input.l1Wallet === undefined) reasons.push({ source: 'your Minotari wallet', text: 'not checked yet: connect the local L1 bridge so its capabilities can be read' });
  return { offered: reasons.length === 0, reasons };
}
