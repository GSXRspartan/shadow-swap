/**
 * Counterparty guard: refuse new swaps involving counterparties with unresolved or suspicious
 * transaction history.
 *
 * WHAT THIS DOES AND DOES NOT PROVE
 *
 * Recording that a past swap with a given L2 public key or L1 address ended in a suspicious way
 * (repeated claim aborts, escrow funding without settling, unexplained stage regressions) is
 * application-level evidence, not a chain-level proof. The same counterparty might share a key
 * with an innocent user (key reuse), or the past failure might have been a network outage.
 *
 * So this guard is a risk signal, not a security guarantee. Its job is:
 *   1. Surface the signal clearly so the user can decide.
 *   2. Never silently bypass it.
 *   3. Never claim it makes a swap safe or atomic.
 *
 * RULE: a swap that has a warning or is not in a terminal stage is "unresolved" for its maker.
 * A counterparty (identified by L2 public key AND L1 address together) has an unresolved trade
 * if any such record exists in storage. The user is informed and must explicitly override.
 *
 * We identify counterparties by both keys together because L2 public keys are more reliably
 * unique (account components are single-key on Ootle), but an L1 address reuse is also suspicious.
 */

import type { CrossLayerSwapRecord, SwapStage } from './swapLifecycle.js';

/** Stages that require no further action from either side — truly done. */
const TERMINAL: readonly SwapStage[] = ['SETTLED', 'L1_REFUNDED', 'L2_REFUNDED'];

/** Stages that indicate the counterparty may have behaved dishonestly or the swap is broken. */
const SUSPICIOUS: readonly SwapStage[] = ['BLOCKED', 'UNKNOWN'];

export type CounterpartyRiskLevel =
  /** No prior record with this counterparty. */
  | 'UNKNOWN_COUNTERPARTY'
  /** Prior trades with this counterparty all ended cleanly. */
  | 'CLEAN'
  /** A prior trade with this counterparty is still open (not terminal). */
  | 'UNRESOLVED_TRADE'
  /** A prior trade with this counterparty is in a suspicious stage (BLOCKED/UNKNOWN). */
  | 'SUSPICIOUS_TRADE';

export interface CounterpartyAssessment {
  readonly level: CounterpartyRiskLevel;
  /** Shown verbatim to the user. Empty when level is UNKNOWN_COUNTERPARTY or CLEAN. */
  readonly message: string;
  /** True when the guard recommends blocking the trade. The user may still override. */
  readonly block: boolean;
  /** The swapIds of unresolved or suspicious prior trades with this counterparty. */
  readonly priorSwapIds: readonly string[];
}

/** Identifies the counterparty side from a completed swap record. */
function counterpartyKeys(record: CrossLayerSwapRecord): { l2: string; l1: string } {
  return { l2: record.counterpartyL2PublicKey.toLowerCase(), l1: record.counterpartyL1Address.toLowerCase() };
}

/**
 * Assess the risk of trading with a proposed counterparty, given all prior swap records.
 *
 * @param proposedL2PublicKey The counterparty's L2 public key from the new invitation.
 * @param proposedL1Address The counterparty's L1 address from the new invitation.
 * @param priorRecords All swap records this client has, completed or not.
 */
export function assessCounterparty(
  proposedL2PublicKey: string,
  proposedL1Address: string,
  priorRecords: readonly CrossLayerSwapRecord[],
): CounterpartyAssessment {
  const l2 = proposedL2PublicKey.toLowerCase();
  const l1 = proposedL1Address.toLowerCase();

  const withCounterparty = priorRecords.filter((r) => {
    const keys = counterpartyKeys(r);
    return keys.l2 === l2 || keys.l1 === l1;
  });

  if (withCounterparty.length === 0) {
    return { level: 'UNKNOWN_COUNTERPARTY', message: '', block: false, priorSwapIds: [] };
  }

  const suspicious = withCounterparty.filter((r) => SUSPICIOUS.includes(r.stage));
  if (suspicious.length > 0) {
    return {
      level: 'SUSPICIOUS_TRADE',
      message:
        `This counterparty has ${suspicious.length} prior trade(s) with you in a suspicious stage (${suspicious.map((r) => r.stage).join(', ')}). ` +
        `This may mean they behaved dishonestly, or there was an application/network failure. Resolve those trades before proceeding, or override at your own risk. ` +
        `Prior swap IDs: ${suspicious.map((r) => r.swapId).join(', ')}.`,
      block: true,
      priorSwapIds: suspicious.map((r) => r.swapId),
    };
  }

  const unresolved = withCounterparty.filter((r) => !TERMINAL.includes(r.stage));
  if (unresolved.length > 0) {
    return {
      level: 'UNRESOLVED_TRADE',
      message:
        `This counterparty has ${unresolved.length} prior trade(s) with you that have not completed (stages: ${unresolved.map((r) => r.stage).join(', ')}). ` +
        `Make sure those trades are resolved before starting a new one. ` +
        `Prior swap IDs: ${unresolved.map((r) => r.swapId).join(', ')}.`,
      block: true,
      priorSwapIds: unresolved.map((r) => r.swapId),
    };
  }

  return { level: 'CLEAN', message: '', block: false, priorSwapIds: [] };
}

/**
 * A simple in-memory counterparty reputation ledger. Callers may add extra context (a contention
 * event from the monitor) without having to know the full swap lifecycle.
 *
 * This supplements `assessCounterparty` with runtime signals that do not persist across reloads;
 * the persistent risk assessment must come from `assessCounterparty` with stored records.
 */
export class CounterpartyLedger {
  private readonly observations: Map<string, { readonly count: number; readonly lastMs: number }> = new Map();

  private static key(l2: string, l1: string): string {
    return `${l2.toLowerCase()}:${l1.toLowerCase()}`;
  }

  /** Record one contention observation for a counterparty. */
  recordContention(l2PublicKey: string, l1Address: string): void {
    const k = CounterpartyLedger.key(l2PublicKey, l1Address);
    const prev = this.observations.get(k);
    this.observations.set(k, { count: (prev?.count ?? 0) + 1, lastMs: Date.now() });
  }

  /** How many contention events this runtime session has seen for this counterparty. */
  contentionCount(l2PublicKey: string, l1Address: string): number {
    return this.observations.get(CounterpartyLedger.key(l2PublicKey, l1Address))?.count ?? 0;
  }

  /**
   * Merge runtime contention into a persistent assessment. If the persistent level is already
   * SUSPICIOUS or UNRESOLVED, it stays that way. Otherwise, a session with 2+ contention events
   * upgrades to SUSPICIOUS_TRADE (session-only, not persisted).
   */
  augment(assessment: CounterpartyAssessment, l2PublicKey: string, l1Address: string): CounterpartyAssessment {
    if (assessment.level === 'SUSPICIOUS_TRADE' || assessment.level === 'UNRESOLVED_TRADE') {
      return assessment;
    }
    const count = this.contentionCount(l2PublicKey, l1Address);
    if (count >= 2) {
      return {
        level: 'SUSPICIOUS_TRADE',
        message:
          `This counterparty triggered ${count} contention event(s) in this session. ` +
          `This is a runtime signal only — it does not persist and may reflect a network event rather than hostile action. ` +
          `The secret from any in-flight claim is already public. Do not start a new trade without resolving the current one.`,
        block: true,
        priorSwapIds: assessment.priorSwapIds,
      };
    }
    return assessment;
  }
}
