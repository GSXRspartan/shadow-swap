/**
 * An executable two-chain model of a Minotari ↔ Ootle submarine swap, explored exhaustively.
 *
 * One party runs the real protocol (`decideSubmarineActions`, `verifyObserved*`); the other is an adversary that may
 * do anything the chains allow: fund or not, fund with any malformed parameters, reveal early or late, withhold or
 * forge off-chain messages, race the honest party's transactions, and — where consensus lets it — hold the escrow
 * locked against the honest party's spend. The environment is adversarial within the liveness bounds of
 * `SubmarineTiming`: every mining and commit delay inside them, and every epoch-start delay up to the slack, is
 * explored. The honest party may also be offline for a window.
 *
 * What it is: a check of the protocol's ORDERING and DEADLINE logic, and of what consensus must guarantee for it, over
 * every interleaving at small, scaled parameters. What it is not: a model of the cryptography (signatures, adaptor
 * pre-signatures, hashes and scripts are taken to work as specified and are tested against upstream code separately)
 * or of the consensus protocol itself (the lock-admission guarantee is an input here; it is measured in upstream's
 * multi-validator harness).
 *
 * Properties checked, at the horizon, over every reachable run:
 *   P1/P2 — an honest party that funded ends with its own asset back or the counterparty's asset, never neither;
 *   P3    — no secret disclosure leaves the discloser exposed (a violation would show as P1);
 *   P4    — the deadline derivations order the escape paths (a violation would show as P1);
 *   P5    — transaction rejection, delay, interruption (offline windows) and restart (the decision function is a pure
 *           function of the durable journal) never produce unauthorized settlement;
 *   P6    — a counterparty cannot change the agreed recipient, amount, lock or deadlines (adversarial funding variants;
 *           receiving less than agreed counts as a violation);
 *   completion — with both parties honest and the bounds holding, the swap completes.
 * P7 (replay across swaps, networks or wallets) is a property of the transcript binding and is tested there.
 */

import {
  EMPTY_JOURNAL,
  type SettlementProfile,
  type SubmarineAction,
  type SubmarineJournalState,
  type SubmarineObservation,
  type SwapRole,
  decideSubmarineActions,
} from './protocol.js';
import {
  type SubmarineTiming,
  epochAtHeight,
  ptlcRefundEpoch,
  rfcAsWrittenRefundEpoch,
  shaEscrowEpoch,
} from './timing.js';
import { type AgreedEscrow, type ObservedEscrow, verifyObservedEscrow, verifyObservedL1Output } from './verify.js';

/** `rfc0310-as-written` is RFC-0310's script with its lapse path, modelled to show why it is dropped. */
export type ModelProfile = SettlementProfile | 'rfc0310-as-written';

export type EscrowVariant = 'agreed' | 'shortDeadline' | 'ownKeyPath' | 'scriptOnly' | 'wrongLock' | 'lowValue';
export type L1Variant = 'agreed' | 'wrongLock' | 'earlyClose' | 'lowValue';

export interface ModelConfig {
  readonly profile: ModelProfile;
  readonly timing: SubmarineTiming;
  /** Upstream stealth input lock admission is in force. Without it a counterparty can hold the escrow locked. */
  readonly lockAdmission: boolean;
  /** sha: the escrow's claim leaf carries `BeforeEpoch(E)`. */
  readonly claimLeafDeadline: boolean;
  readonly honest: SwapRole | 'both';
  /** sha: the stock wallet's refund window (720 on chain). ptlc: h1, the swap branch's close height. */
  readonly l1Window: number;
  /** rfc0310-as-written: h2 − h1. */
  readonly lapseWindow: number;
  readonly epochSlacks: readonly number[];
  /** The honest party is offline on [from, to). */
  readonly offline: { readonly from: number; readonly to: number } | null;
  /** False: the honest party accepts whatever the counterparty funds (shows what verification buys). */
  readonly honestVerifies: boolean;
  readonly horizon: number;
  /** Bound on explored states, so a mistake in parameters fails loudly rather than running forever. */
  readonly maxStates?: number;
}

type TxKind = 'fund' | 'claim' | 'refund' | 'lapse' | 'keypath';

interface Pending {
  readonly kind: TxKind;
  readonly by: SwapRole;
  readonly at: number;
}

type PendingL1 = Pending & { readonly variant?: L1Variant };
type PendingL2 = Pending & { readonly variant?: EscrowVariant };

interface Leg<V> {
  readonly variant: V;
  readonly minedAt: number;
  readonly spent: null | { readonly by: SwapRole; readonly how: TxKind; readonly at: number };
}

interface L1State extends Leg<L1Variant> {
  readonly closeHeight: number;
}

interface L2State extends Leg<EscrowVariant> {
  readonly escrowEpoch: number;
}

interface World {
  readonly h: number;
  readonly slack: number;
  readonly l1: L1State | null;
  readonly l2: L2State | null;
  readonly l1Pending: readonly PendingL1[];
  readonly l2Pending: readonly PendingL2[];
  /** The swap secret is visible to everyone (it was in a broadcast transaction). */
  readonly secretPublic: boolean;
  readonly preimage: 'none' | 'valid' | 'invalid';
  readonly presig: 'none' | 'valid' | 'invalid';
  readonly journal: Readonly<Record<SwapRole, SubmarineJournalState>>;
  /** L1 height the xtmSeller's funding was broadcast at (sha: fixes h1). */
  readonly l1FundedAtBroadcast: number | null;
}

export interface ModelOutcome {
  readonly safe: boolean;
  readonly statesExplored: number;
  /** A run that violates the checked property: every event, in order. */
  readonly counterexample: readonly string[] | null;
  readonly violation: string | null;
}

const AGREED_VALUE = 100n;
const FUND_L1_BY = 1;

function other(role: SwapRole): SwapRole {
  return role === 'xtmSeller' ? 'tariSeller' : 'xtmSeller';
}

function isPtlcLike(profile: ModelProfile): boolean {
  return profile !== 'sha256-stock-htlc';
}

function decisionProfile(profile: ModelProfile): SettlementProfile {
  return profile === 'rfc0310-as-written' ? 'rfc0310-ptlc' : profile;
}

/** The height the L1 refund opens (sha: from the funding broadcast; ptlc: agreed, absolute). */
function agreedCloseHeight(cfg: ModelConfig, fundedAtBroadcast: number): number {
  return cfg.profile === 'sha256-stock-htlc' ? fundedAtBroadcast + cfg.l1Window : cfg.l1Window;
}

function lapseHeight(cfg: ModelConfig): number {
  return cfg.l1Window + cfg.lapseWindow;
}

/** The escrow epoch an honest tariSeller derives from the L1 close height it observed. */
function derivedEscrowEpoch(cfg: ModelConfig, observedClose: number): number {
  switch (cfg.profile) {
    case 'sha256-stock-htlc':
      return shaEscrowEpoch(cfg.timing, observedClose);
    case 'rfc0310-ptlc':
      return ptlcRefundEpoch(cfg.timing, observedClose);
    case 'rfc0310-as-written':
      return rfcAsWrittenRefundEpoch(cfg.timing, lapseHeight(cfg));
  }
}

// ---- what the honest party sees ----------------------------------------------------------------------------------

function agreedEscrowFor(cfg: ModelConfig, w: World): AgreedEscrow | null {
  if (w.l1FundedAtBroadcast === null) return null;
  const epoch = derivedEscrowEpoch(cfg, agreedCloseHeight(cfg, w.l1FundedAtBroadcast));
  return {
    profile: decisionProfile(cfg.profile),
    resource: 'stealth-tari',
    minimumValue: AGREED_VALUE,
    unspendableSpendKeyHex: 'nums',
    conditionRootHex: `root:H:${epoch}`,
    escrowEpoch: epoch,
  };
}

function observedEscrow(cfg: ModelConfig, l2: L2State): ObservedEscrow {
  const root = (lock: string, epoch: number) => `root:${lock}:${epoch}`;
  const committedEpoch = epochAtHeight(cfg.timing, l2.minedAt, 0);
  const base = { resource: 'stealth-tari' as const, provenMinimumValue: AGREED_VALUE, committedEpoch };
  switch (l2.variant) {
    case 'agreed':
    case 'shortDeadline':
      return { ...base, auth: { kind: 'KeyAndScript', spendKeyHex: 'nums', conditionRootHex: root('H', l2.escrowEpoch) } };
    case 'ownKeyPath':
      return { ...base, auth: { kind: 'KeyAndScript', spendKeyHex: 'tariSeller', conditionRootHex: root('H', l2.escrowEpoch) } };
    case 'scriptOnly':
      return { ...base, auth: { kind: 'Script', conditionRootHex: root('H', l2.escrowEpoch) } };
    case 'wrongLock':
      return { ...base, auth: { kind: 'KeyAndScript', spendKeyHex: 'nums', conditionRootHex: root('other', l2.escrowEpoch) } };
    case 'lowValue':
      return {
        ...base,
        provenMinimumValue: AGREED_VALUE / 2n,
        auth: { kind: 'KeyAndScript', spendKeyHex: 'nums', conditionRootHex: root('H', l2.escrowEpoch) },
      };
  }
}

function l1Verified(cfg: ModelConfig, l1: L1State, w: World): boolean {
  if (!cfg.honestVerifies) return true;
  const agreedClose = agreedCloseHeight(cfg, w.l1FundedAtBroadcast ?? 0);
  return verifyObservedL1Output(
    {
      profile: decisionProfile(cfg.profile),
      minimumValue: AGREED_VALUE,
      lockHex: 'H',
      claimKeyHex: 'tariSeller',
      minimumCloseHeight: cfg.profile === 'sha256-stock-htlc' ? 0 : agreedClose,
    },
    {
      scriptHex: 'script',
      lockHex: l1.variant === 'wrongLock' ? 'other' : 'H',
      claimKeyHex: 'tariSeller',
      closeHeight: l1.closeHeight,
      provenMinimumValue: l1.variant === 'lowValue' ? AGREED_VALUE / 2n : AGREED_VALUE,
    },
  ).ok;
}

function escrowVerified(cfg: ModelConfig, l2: L2State, w: World): boolean {
  if (!cfg.honestVerifies) return true;
  const agreed = agreedEscrowFor(cfg, w);
  return agreed !== null && verifyObservedEscrow(agreed, observedEscrow(cfg, l2)).ok;
}

function observe(cfg: ModelConfig, w: World, role: SwapRole): SubmarineObservation {
  const has = (list: readonly Pending[], kind: TxKind) => list.some((p) => p.kind === kind && p.by === role);
  const l1 = w.l1;
  const l2 = w.l2;
  const ptlc = isPtlcLike(cfg.profile);
  return {
    now: w.h,
    epoch: epochAtHeight(cfg.timing, w.h, w.slack),
    l1:
      l1 === null
        ? null
        : {
            confirmations: w.h - l1.minedAt + 1,
            verified: l1Verified(cfg, l1, w),
            closeHeight: l1.closeHeight,
            spent: l1.spent !== null,
            myClaimPending: has(w.l1Pending, 'claim'),
            myRefundPending: has(w.l1Pending, 'refund'),
          },
    l2:
      l2 === null
        ? null
        : {
            confirmations: 1,
            verified: escrowVerified(cfg, l2, w),
            escrowEpoch: l2.escrowEpoch,
            spent: l2.spent !== null,
            myClaimPending: has(w.l2Pending, 'claim'),
            myRefundPending: has(w.l2Pending, 'refund'),
          },
    secretKnown: role === (ptlc ? 'tariSeller' : 'xtmSeller') || w.secretPublic,
    presigVerified: role === 'xtmSeller' && (w.presig === 'valid' || (!cfg.honestVerifies && w.presig !== 'none')),
    preimageVerified: role === 'tariSeller' && (w.preimage === 'valid' || (!cfg.honestVerifies && w.preimage !== 'none')),
    counterpartyLegClaimed:
      role === 'xtmSeller'
        ? l2?.spent?.by === 'xtmSeller'
        : l1?.spent?.by === 'tariSeller',
  };
}

// ---- chain rules ---------------------------------------------------------------------------------------------------

function l1Valid(cfg: ModelConfig, w: World, tx: Pending, at: number): boolean {
  if (tx.kind === 'fund') return w.l1 === null;
  const l1 = w.l1;
  if (l1 === null || l1.spent !== null) return false;
  switch (tx.kind) {
    case 'claim':
      if (l1.variant === 'wrongLock') return false;
      return cfg.profile === 'sha256-stock-htlc' ? true : at < l1.closeHeight;
    case 'lapse':
      return cfg.profile === 'rfc0310-as-written' && l1.variant !== 'wrongLock' && at >= lapseHeight(cfg);
    case 'refund':
      if (at < l1.closeHeight) return false;
      return cfg.profile === 'rfc0310-as-written' ? at < lapseHeight(cfg) : true;
    default:
      return false;
  }
}

function l2Valid(cfg: ModelConfig, w: World, tx: Pending, at: number): boolean {
  if (tx.kind === 'fund') return w.l2 === null;
  const l2 = w.l2;
  if (l2 === null || l2.spent !== null) return false;
  const epoch = epochAtHeight(cfg.timing, at, w.slack);
  switch (tx.kind) {
    case 'claim':
      if (l2.variant === 'wrongLock') return false;
      if (cfg.profile === 'sha256-stock-htlc' && cfg.claimLeafDeadline) return epoch < l2.escrowEpoch;
      return true;
    case 'refund':
      return epoch >= l2.escrowEpoch;
    case 'keypath':
      return l2.variant === 'ownKeyPath';
    default:
      return false;
  }
}

/** Whether the adversary can hold the escrow locked against an honest spend. */
function escrowGriefable(cfg: ModelConfig, w: World): boolean {
  return w.l2 !== null && (!cfg.lockAdmission || w.l2.variant === 'scriptOnly');
}

// ---- transitions ---------------------------------------------------------------------------------------------------

function applySpend(w: World, leg: 'l1' | 'l2', tx: Pending, at: number): World {
  if (leg === 'l1') {
    const l1 = w.l1!;
    return { ...w, l1: { ...l1, spent: { by: tx.by, how: tx.kind, at } } };
  }
  const l2 = w.l2!;
  return { ...w, l2: { ...l2, spent: { by: tx.by, how: tx.kind, at } } };
}

/**
 * Every way the pending transactions can resolve at height h, within the delay bounds. The adversary — standing in for
 * miners, fee races and the order a proposer puts transactions in — chooses which includable transactions go into this
 * block and in what order; only a transaction at its deadline must go in, unless a conflicting one went in first.
 */
function resolvePending(cfg: ModelConfig, w0: World, adversary: SwapRole | null, griefing: boolean): { world: World; log: string[] }[] {
  const out: { world: World; log: string[] }[] = [];
  const h = w0.h;
  const blocked = (w: World, tx: Pending) =>
    griefing && adversary !== null && tx.by !== adversary && tx.kind !== 'fund' && escrowGriefable(cfg, w);
  const l1Deadline = (tx: Pending) => tx.at + cfg.timing.l1MineDelayBlocks;
  const l2Deadline = (tx: Pending) => tx.at + cfg.timing.l2CommitDelayBlocks;

  const include = (w: World, leg: 'l1' | 'l2', index: number): { world: World; log: string } => {
    if (leg === 'l1') {
      const tx = w.l1Pending[index];
      const rest = w.l1Pending.filter((_, i) => i !== index);
      let next: World = { ...w, l1Pending: rest };
      if (tx.kind === 'fund') {
        const variant = tx.variant ?? 'agreed';
        const agreed = agreedCloseHeight(cfg, w.l1FundedAtBroadcast ?? tx.at);
        const closeHeight = variant === 'earlyClose' ? agreed - Math.floor(cfg.l1Window / 2) : agreed;
        next = { ...next, l1: { variant, minedAt: h, closeHeight, spent: null } };
      } else {
        next = applySpend(next, 'l1', tx, h);
      }
      return { world: next, log: `h${h} L1 mined ${tx.by} ${tx.kind}` };
    }
    const tx = w.l2Pending[index];
    const rest = w.l2Pending.filter((_, i) => i !== index);
    let next: World = { ...w, l2Pending: rest };
    if (tx.kind === 'fund') {
      const variant = tx.variant ?? 'agreed';
      const derived = derivedEscrowEpoch(cfg, w.l1?.closeHeight ?? agreedCloseHeight(cfg, w.l1FundedAtBroadcast ?? 0));
      const escrowEpoch = variant === 'shortDeadline' ? Math.max(0, derived - 2) : derived;
      next = { ...next, l2: { variant, minedAt: h, escrowEpoch, spent: null } };
    } else {
      next = applySpend(next, 'l2', tx, h);
    }
    return { world: next, log: `h${h} L2 committed ${tx.by} ${tx.kind}` };
  };

  const rec = (w: World, log: string[]) => {
    const candidates: { leg: 'l1' | 'l2'; index: number; forced: boolean }[] = [];
    w.l1Pending.forEach((tx, index) => {
      if (h >= tx.at + 1 && l1Valid(cfg, w, tx, h)) candidates.push({ leg: 'l1', index, forced: h >= l1Deadline(tx) });
    });
    w.l2Pending.forEach((tx, index) => {
      if (h >= tx.at && l2Valid(cfg, w, tx, h) && !blocked(w, tx)) {
        candidates.push({ leg: 'l2', index, forced: h >= l2Deadline(tx) });
      }
    });
    for (const c of candidates) {
      const step = include(w, c.leg, c.index);
      rec(step.world, [...log, step.log]);
    }
    if (candidates.some((c) => c.forced)) return;
    // Stop here: anything past its deadline that can no longer go in is dropped (with lock admission an unentitled
    // spend is refused before locking, so it never holds the escrow); anything held off by a lock stays pending.
    const dropLog: string[] = [];
    const l1Pending = w.l1Pending.filter((tx) => {
      const keep = h < l1Deadline(tx);
      if (!keep) dropLog.push(`h${h} L1 dropped ${tx.by} ${tx.kind}`);
      return keep;
    });
    const l2Pending = w.l2Pending.filter((tx) => {
      if (blocked(w, tx)) {
        dropLog.push(`h${h} L2 ${tx.by} ${tx.kind} held off by a lock`);
        return true;
      }
      const keep = h < l2Deadline(tx);
      if (!keep) dropLog.push(`h${h} L2 refused ${tx.by} ${tx.kind}`);
      return keep;
    });
    out.push({ world: { ...w, l1Pending, l2Pending }, log: [...log, ...dropLog] });
  };

  rec(w0, []);
  return out;
}

function withJournal(w: World, role: SwapRole, patch: Partial<SubmarineJournalState>): World {
  return { ...w, journal: { ...w.journal, [role]: { ...w.journal[role], ...patch } } };
}

function addPending(w: World, leg: 'l1' | 'l2', tx: Pending & { variant?: string }): World {
  const list = leg === 'l1' ? w.l1Pending : w.l2Pending;
  if (list.some((p) => p.kind === tx.kind && p.by === tx.by)) return w;
  return leg === 'l1'
    ? { ...w, l1Pending: [...w.l1Pending, tx as PendingL1] }
    : { ...w, l2Pending: [...w.l2Pending, tx as PendingL2] };
}

function applyHonest(cfg: ModelConfig, w: World, role: SwapRole, action: SubmarineAction | 'LAPSE'): World {
  const ptlc = isPtlcLike(cfg.profile);
  switch (action) {
    case 'FUND_L1':
      return addPending(withJournal({ ...w, l1FundedAtBroadcast: w.h }, role, { l1FundingBroadcast: true }), 'l1', {
        kind: 'fund',
        by: role,
        at: w.h,
        variant: 'agreed',
      });
    case 'FUND_L2':
      return addPending(withJournal(w, role, { l2FundingBroadcast: true }), 'l2', { kind: 'fund', by: role, at: w.h, variant: 'agreed' });
    case 'SEND_PRESIG':
      return withJournal({ ...w, presig: 'valid' }, role, { presigSent: true });
    case 'RELEASE_PREIMAGE':
      return withJournal({ ...w, preimage: 'valid' }, role, { preimageReleased: true });
    case 'BROADCAST_L1_CLAIM': {
      const revealed = ptlc ? { ...w, secretPublic: true } : w;
      return addPending(withJournal(revealed, role, { revealed: ptlc || w.journal[role].revealed }), 'l1', { kind: 'claim', by: role, at: w.h });
    }
    case 'LAPSE':
      return addPending(withJournal({ ...w, secretPublic: true }, role, { revealed: true }), 'l1', { kind: 'lapse', by: role, at: w.h });
    case 'BROADCAST_L2_CLAIM': {
      const revealed = ptlc ? w : { ...w, secretPublic: true };
      return addPending(withJournal(revealed, role, { revealed: !ptlc || w.journal[role].revealed }), 'l2', { kind: 'claim', by: role, at: w.h });
    }
    case 'BROADCAST_L1_REFUND':
      return addPending(w, 'l1', { kind: 'refund', by: role, at: w.h });
    case 'BROADCAST_L2_REFUND':
      return addPending(w, 'l2', { kind: 'refund', by: role, at: w.h });
  }
}

function honestStep(cfg: ModelConfig, w: World, role: SwapRole): { world: World; log: string[] } {
  if (cfg.offline !== null && w.h >= cfg.offline.from && w.h < cfg.offline.to && cfg.honest !== 'both') {
    return { world: w, log: [] };
  }
  const observation = observe(cfg, w, role);
  const actions: (SubmarineAction | 'LAPSE')[] = decideSubmarineActions({
    profile: decisionProfile(cfg.profile),
    role,
    timing: cfg.timing,
    journal: w.journal[role],
    observation,
    fundL1By: FUND_L1_BY,
  });
  // RFC-0310 as written: Bob lapse-claims the XTM from h2 when the pre-image never came.
  if (
    cfg.profile === 'rfc0310-as-written' &&
    role === 'tariSeller' &&
    w.l1 !== null &&
    w.l1.spent === null &&
    w.preimage !== 'valid' &&
    w.h >= lapseHeight(cfg) &&
    !w.l1Pending.some((p) => p.by === role && p.kind === 'lapse')
  ) {
    actions.push('LAPSE');
  }
  let world = w;
  const log: string[] = [];
  for (const action of actions) {
    world = applyHonest(cfg, world, role, action);
    log.push(`h${w.h} ${role} (honest) ${action}`);
  }
  return { world, log };
}

/** Every single move the adversary may make at this height (including none). */
function adversaryMoves(cfg: ModelConfig, w: World, role: SwapRole): { world: World; log: string; griefing: boolean }[] {
  const moves: { world: World; log: string; griefing: boolean }[] = [];
  const ptlc = isPtlcLike(cfg.profile);
  const tag = (s: string) => `h${w.h} ${role} (adversary) ${s}`;
  const add = (world: World, log: string) => moves.push({ world, log: tag(log), griefing: false });
  add(w, 'waits');

  if (role === 'tariSeller') {
    if (w.l2 === null && !w.l2Pending.some((p) => p.kind === 'fund')) {
      for (const variant of ['agreed', 'shortDeadline', 'ownKeyPath', 'scriptOnly', 'wrongLock', 'lowValue'] as EscrowVariant[]) {
        add(addPending(w, 'l2', { kind: 'fund', by: role, at: w.h, variant }), `funds the escrow (${variant})`);
      }
    }
    if (ptlc && w.l2 !== null && w.presig === 'none') {
      add({ ...w, presig: 'valid' }, 'sends a valid pre-signature');
      add({ ...w, presig: 'invalid' }, 'sends an invalid pre-signature');
    }
    if (w.l1 !== null && w.l1.spent === null) {
      if (!ptlc && w.secretPublic) add(addPending(w, 'l1', { kind: 'claim', by: role, at: w.h }), 'claims L1 with the preimage');
      if (ptlc && w.preimage === 'valid') {
        add(addPending({ ...w, secretPublic: true }, 'l1', { kind: 'claim', by: role, at: w.h }), 'broadcasts the L1 swap (reveals t)');
      }
      if (cfg.profile === 'rfc0310-as-written') {
        add(addPending({ ...w, secretPublic: true }, 'l1', { kind: 'lapse', by: role, at: w.h }), 'broadcasts the lapse (reveals t)');
      }
    }
    if (w.l2 !== null && w.l2.spent === null) {
      add(addPending(w, 'l2', { kind: 'refund', by: role, at: w.h }), 'broadcasts the escrow refund');
      if (w.l2.variant === 'ownKeyPath') add(addPending(w, 'l2', { kind: 'keypath', by: role, at: w.h }), 'spends the escrow by its key path');
    }
  } else {
    if (w.l1 === null && !w.l1Pending.some((p) => p.kind === 'fund')) {
      const variants: L1Variant[] = ptlc ? ['agreed', 'wrongLock', 'earlyClose', 'lowValue'] : ['agreed', 'wrongLock', 'lowValue'];
      for (const variant of variants) {
        add(
          addPending({ ...w, l1FundedAtBroadcast: w.l1FundedAtBroadcast ?? w.h }, 'l1', { kind: 'fund', by: role, at: w.h, variant }),
          `funds L1 (${variant})`,
        );
      }
    }
    if (ptlc && w.preimage === 'none' && w.l1 !== null) {
      add({ ...w, preimage: 'valid' }, 'releases the pre-image');
      add({ ...w, preimage: 'invalid' }, 'sends a wrong pre-image');
    }
    if (w.l2 !== null && w.l2.spent === null && (!ptlc || (w.secretPublic && w.presig === 'valid'))) {
      add(addPending(!ptlc ? { ...w, secretPublic: true } : w, 'l2', { kind: 'claim', by: role, at: w.h }), 'broadcasts the escrow claim');
    }
    if (w.l1 !== null && w.l1.spent === null) add(addPending(w, 'l1', { kind: 'refund', by: role, at: w.h }), 'broadcasts the L1 refund');
  }

  return moves;
}

// ---- outcome --------------------------------------------------------------------------------------------------------

type Owner = SwapRole | 'locked' | 'unfunded';

function terminalOwner(cfg: ModelConfig, w: World, leg: 'l1' | 'l2', adversary: SwapRole | null, honestCanAct: boolean): Owner {
  const at = w.h + 1;
  if (leg === 'l1') {
    const l1 = w.l1;
    if (l1 === null) return 'unfunded';
    if (l1.spent !== null) return l1.spent.how === 'refund' ? 'xtmSeller' : 'tariSeller';
    const sellerCan = l1Valid(cfg, w, { kind: 'refund', by: 'xtmSeller', at }, at);
    const buyerCan =
      (isPtlcLike(cfg.profile) ? w.preimage === 'valid' : w.secretPublic) && l1Valid(cfg, w, { kind: 'claim', by: 'tariSeller', at }, at)
        ? true
        : l1Valid(cfg, w, { kind: 'lapse', by: 'tariSeller', at }, at);
    return arbitrate({ xtmSeller: sellerCan, tariSeller: buyerCan }, adversary, honestCanAct);
  }
  const l2 = w.l2;
  if (l2 === null) return 'unfunded';
  if (l2.spent !== null) return l2.spent.how === 'claim' ? 'xtmSeller' : 'tariSeller';
  const claimable =
    (isPtlcLike(cfg.profile) ? w.secretPublic && w.presig === 'valid' : true) &&
    l2Valid(cfg, w, { kind: 'claim', by: 'xtmSeller', at }, at) &&
    // A claim the adversary can hold off forever cannot be counted on.
    !(adversary === 'tariSeller' && escrowGriefable(cfg, w));
  const refundable =
    l2Valid(cfg, w, { kind: 'refund', by: 'tariSeller', at }, at) || l2Valid(cfg, w, { kind: 'keypath', by: 'tariSeller', at }, at);
  return arbitrate({ xtmSeller: claimable, tariSeller: refundable }, adversary, honestCanAct);
}

/** With both able to spend, the adversary wins the race; a party that cannot act cannot spend. */
function arbitrate(can: Record<SwapRole, boolean>, adversary: SwapRole | null, honestCanAct: boolean): Owner {
  const honest = adversary === null ? null : other(adversary);
  if (adversary !== null && can[adversary]) return adversary;
  if (honest !== null && can[honest] && honestCanAct) return honest;
  if (adversary === null) {
    if (can.xtmSeller && can.tariSeller) return 'locked';
    if (can.xtmSeller) return 'xtmSeller';
    if (can.tariSeller) return 'tariSeller';
  }
  return 'locked';
}

function judge(cfg: ModelConfig, w: World): string | null {
  const adversary = cfg.honest === 'both' ? null : other(cfg.honest);
  const honestCanAct = cfg.offline === null || cfg.offline.to <= cfg.horizon;
  const xtm = terminalOwner(cfg, w, 'l1', adversary, honestCanAct);
  const tari = terminalOwner(cfg, w, 'l2', adversary, honestCanAct);

  if (cfg.honest === 'both') {
    if (xtm === 'tariSeller' && tari === 'xtmSeller') return null;
    return `completion: XTM ended with ${xtm}, TARI with ${tari}`;
  }
  if (cfg.honest === 'xtmSeller' && w.journal.xtmSeller.l1FundingBroadcast) {
    const fair = xtm === 'xtmSeller' || (tari === 'xtmSeller' && w.l2?.variant !== 'lowValue');
    if (!fair) return `xtmSeller funded and lost: XTM went to ${xtm}, TARI to ${tari} (escrow ${w.l2?.variant ?? 'never funded'})`;
  }
  if (cfg.honest === 'tariSeller' && w.journal.tariSeller.l2FundingBroadcast) {
    const fair = tari === 'tariSeller' || (xtm === 'tariSeller' && w.l1?.variant !== 'lowValue');
    if (!fair) return `tariSeller funded and lost: TARI went to ${tari}, XTM to ${xtm} (L1 output ${w.l1?.variant ?? 'never funded'})`;
  }
  return null;
}

// ---- exploration ----------------------------------------------------------------------------------------------------

export function exploreSubmarineSwap(cfg: ModelConfig): ModelOutcome {
  const maxStates = cfg.maxStates ?? 2_000_000;
  const adversary = cfg.honest === 'both' ? null : other(cfg.honest);
  const explored = new Set<string>();
  let counterexample: string[] | null = null;
  let violation: string | null = null;

  const visit = (w: World, trace: string[]): boolean => {
    if (counterexample !== null) return false;
    const key = JSON.stringify(w);
    if (explored.has(key)) return true;
    if (explored.size >= maxStates) throw new Error(`model exceeded ${maxStates} states — reduce the horizon or windows`);
    explored.add(key);

    if (w.h > cfg.horizon) {
      const v = judge(cfg, w);
      if (v !== null) {
        counterexample = trace;
        violation = v;
        return false;
      }
      return true;
    }

    const griefChoices = adversary !== null && escrowGriefable(cfg, w) ? [false, true] : [false];
    for (const griefing of griefChoices) {
      for (const resolved of resolvePending(cfg, w, adversary, griefing)) {
        let world = resolved.world;
        const log = [...resolved.log];
        const honestRoles: SwapRole[] = cfg.honest === 'both' ? ['xtmSeller', 'tariSeller'] : [cfg.honest];
        for (const role of honestRoles) {
          const step = honestStep(cfg, world, role);
          world = step.world;
          log.push(...step.log);
        }
        const moves = adversary === null ? [{ world, log: '', griefing: false }] : adversaryMoves(cfg, world, adversary);
        for (const move of moves) {
          // A move's grief applies to the next resolution; the explored grief choice above already covers it.
          const next = { ...move.world, h: move.world.h + 1 };
          const entry = [...log, ...(move.log && !move.log.endsWith('waits') ? [move.log] : [])];
          if (!visit(next, entry.length ? [...trace, ...entry] : trace)) return false;
        }
      }
    }
    return true;
  };

  for (const slack of cfg.epochSlacks) {
    const start: World = {
      h: 0,
      slack,
      l1: null,
      l2: null,
      l1Pending: [],
      l2Pending: [],
      secretPublic: false,
      preimage: 'none',
      presig: 'none',
      journal: { xtmSeller: EMPTY_JOURNAL, tariSeller: EMPTY_JOURNAL },
      l1FundedAtBroadcast: null,
    };
    if (!visit(start, [`epoch slack ${slack}`])) break;
  }

  return { safe: counterexample === null, statesExplored: explored.size, counterexample, violation };
}

/** Scaled timing for the model: small enough to explore exhaustively, with every bound at least one block. */
export const MODEL_TIMING: SubmarineTiming = {
  l1BlocksPerEpoch: 4,
  epochLagBlocks: 2,
  epochStartSlackBlocks: 2,
  l1MineDelayBlocks: 2,
  l2CommitDelayBlocks: 1,
  reactionBlocks: 1,
  l1FinalityConfirmations: 1,
  safetyMarginBlocks: 0,
};
