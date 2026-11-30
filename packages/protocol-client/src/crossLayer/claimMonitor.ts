/**
 * Claim monitor: periodic background tracking of pending cross-layer claim transactions.
 *
 * A claim transaction carries a secret in its body. Once broadcast, the secret is public
 * regardless of whether the claim commits. So once a claim has been attempted, the ONLY safe
 * responses are "try again while consensus still can accept it" and "refund L1 afterwards".
 * Silently abandoning a pending claim — because the user closed the tab, the wallet timed out,
 * or the page was reloaded — is a loss scenario.
 *
 * This module provides a background poller that:
 *   1. Reads every pending swap record from storage.
 *   2. Calls `refreshSwap` on those with open `pending` or `revealAttempt` markers.
 *   3. If the refresh shows contention (the escrow is live but the last claim was rejected),
 *      records a contention event and decides whether to retry.
 *   4. Calls the `onUpdate` callback with every change, so the UI re-renders immediately.
 *
 * WHAT THIS CANNOT DO. This runs in the browser, so it has no independent process. If the tab
 * is closed or the user locks their device, polling stops. The companion handles the L1 side;
 * this module only tracks L2 claims. It cannot retry on behalf of the user (the user must approve
 * in the wallet); it only recognises the states that require immediate action and surfaces them.
 *
 * CONTENTION DETECTION. The monitor counts consecutive rejected claim transactions against the
 * same escrow. When the count exceeds `CONTENTION_THRESHOLD`, it records `contentionDetected: true`
 * in the record and surfaces a warning. This is application-level observation; it does not prove
 * consensus-layer attack, but it is evidence the user should see.
 */

import { type CrossLayerSwapRecord } from './swapLifecycle.js';
import type { ExecutorPorts } from './settlementExecutor.js';
import { refreshSwap } from './settlementExecutor.js';

export interface MonitorEvent {
  readonly swapId: string;
  readonly kind:
    | 'REFRESHED'
    | 'CLAIM_REJECTED'
    | 'CLAIM_CONFIRMED'
    | 'EXPIRED'
    | 'CONTENTION_DETECTED'
    | 'RECOVERY_NEEDED';
  readonly message: string;
  readonly record: CrossLayerSwapRecord;
}

export interface ContentionStats {
  /** How many consecutive times a claim transaction was rejected (not a chain error, an actual rejection). */
  readonly consecutiveRejections: number;
  /** Whether enough rejections have accumulated to flag possible contention. */
  readonly contentionDetected: boolean;
  /** The last rejection's transaction id, if any. */
  readonly lastRejectedTxId?: string;
  /** First rejection time (unix ms), to surface how long contention has been ongoing. */
  readonly firstRejectionMs: number;
  readonly lastRejectionMs: number;
}

/** Reject this many times in a row before flagging contention. */
export const CONTENTION_THRESHOLD = 2;

/** Maximum polling interval in ms (slow when nothing urgent). */
export const MONITOR_INTERVAL_SLOW_MS = 60_000;
/** Polling interval when a claim is pending (sub-epoch granularity). */
export const MONITOR_INTERVAL_FAST_MS = 8_000;

export interface MonitorStore {
  /** Load all currently-tracked swap records. */
  loadAll(): CrossLayerSwapRecord[];
  /** Save an updated record. */
  save(record: CrossLayerSwapRecord): void;
  /** Load contention stats for a swap, if any. */
  loadContention(swapId: string): ContentionStats | undefined;
  /** Save contention stats. */
  saveContention(swapId: string, stats: ContentionStats): void;
}

export interface MonitorPorts {
  readonly store: MonitorStore;
  /**
   * Build the executor ports for a given record. Returns undefined if the wallet is not
   * connected or the record does not need chain reads right now.
   */
  buildPorts(record: CrossLayerSwapRecord): Promise<ExecutorPorts | undefined>;
  /** Callback whenever a record changes. Called synchronously within the poll. */
  onUpdate(event: MonitorEvent): void;
}

/** True when the record has an open pending action or a revealAttempt that has not settled. */
export function needsMonitoring(record: CrossLayerSwapRecord): boolean {
  if (record.pending !== undefined) return true;
  if (record.revealAttempt !== undefined && record.stage !== 'SETTLED' && record.stage !== 'L1_REFUNDED' && record.stage !== 'L2_REFUNDED') return true;
  if (record.stage === 'L2_FUNDING_SUBMITTED' || record.stage === 'L1_FUNDING_SUBMITTED') return true;
  return false;
}

/** True when this record has an in-flight claim specifically (the secret has been handed out). */
export function hasInFlightClaim(record: CrossLayerSwapRecord): boolean {
  return record.revealAttempt !== undefined &&
    record.stage !== 'SETTLED' &&
    record.stage !== 'L2_REFUNDED' &&
    record.stage !== 'L1_REFUNDED';
}

/**
 * Update contention stats after a poll result.
 *
 * A claim status of 'REJECTED' (the escrow still exists, claim tx rejected) increments.
 * A claim status of 'COMMITTED' resets. Everything else leaves the count unchanged.
 */
function updateContentionStats(
  existing: ContentionStats | undefined,
  claimStatus: 'REJECTED' | 'COMMITTED' | 'UNKNOWN',
  transactionId: string | undefined,
  now: number,
): ContentionStats {
  if (claimStatus === 'COMMITTED') {
    return { consecutiveRejections: 0, contentionDetected: false, firstRejectionMs: 0, lastRejectionMs: now };
  }
  if (claimStatus === 'REJECTED') {
    const prev = existing ?? { consecutiveRejections: 0, contentionDetected: false, firstRejectionMs: now, lastRejectionMs: now };
    const count = prev.consecutiveRejections + 1;
    return {
      consecutiveRejections: count,
      contentionDetected: count >= CONTENTION_THRESHOLD,
      lastRejectedTxId: transactionId,
      firstRejectionMs: prev.firstRejectionMs || now,
      lastRejectionMs: now,
    };
  }
  // UNKNOWN: preserve existing stats
  return existing ?? { consecutiveRejections: 0, contentionDetected: false, firstRejectionMs: 0, lastRejectionMs: now };
}

/**
 * Run one monitoring poll for a single swap record.
 *
 * Returns the events that occurred during this poll (may be empty if nothing changed).
 */
export async function pollSwap(
  record: CrossLayerSwapRecord,
  ports: MonitorPorts,
  now = Date.now(),
): Promise<readonly MonitorEvent[]> {
  if (!needsMonitoring(record)) return [];

  const executorPorts = await ports.buildPorts(record);
  if (executorPorts === undefined) return [];

  const events: MonitorEvent[] = [];
  let updated: CrossLayerSwapRecord = record;

  try {
    const result = await refreshSwap(record, executorPorts);
    updated = result.record;

    if (updated.updatedAtUnixMs !== record.updatedAtUnixMs) {
      ports.store.save(updated);

      // Determine what changed and what event kind to emit.
      const prevStage = record.stage;
      const nextStage = updated.stage;

      if (nextStage === 'SETTLED') {
        events.push({ swapId: record.swapId, kind: 'CLAIM_CONFIRMED', message: 'Exchange settled.', record: updated });
      } else if (nextStage === 'L2_REFUNDED' || nextStage === 'L1_REFUNDED') {
        events.push({ swapId: record.swapId, kind: 'EXPIRED', message: `Exchange ended with stage ${nextStage}.`, record: updated });
      } else if (prevStage !== nextStage) {
        events.push({ swapId: record.swapId, kind: 'REFRESHED', message: `Stage advanced: ${prevStage} → ${nextStage}. ${result.notes.join(' ')}`.trim(), record: updated });
      }
    }

    // Check for in-flight claim contention.
    if (hasInFlightClaim(updated)) {
      const claimTxId = updated.l2ClaimTxId ?? record.l2ClaimTxId;
      let claimStatus: 'REJECTED' | 'COMMITTED' | 'UNKNOWN' = 'UNKNOWN';

      // If the stage is now PREIMAGE_REVEALED or SETTLED, the claim committed.
      if (updated.stage === 'PREIMAGE_REVEALED' || updated.stage === 'SETTLED') {
        claimStatus = 'COMMITTED';
      } else if (updated.stage === 'BOTH_FUNDED' && claimTxId !== undefined) {
        // We had a claim tx but it did not advance us — it was rejected or unknown.
        const txStatus = await executorPorts.l2Chain.transactionStatus(claimTxId).catch(() => 'UNKNOWN' as const);
        if (txStatus === 'REJECTED') claimStatus = 'REJECTED';
      }

      const existing = ports.store.loadContention(record.swapId);
      const stats = updateContentionStats(existing, claimStatus, claimTxId, now);
      ports.store.saveContention(record.swapId, stats);

      if (stats.contentionDetected && !(existing?.contentionDetected)) {
        const warning = `Claim rejected ${stats.consecutiveRejections} consecutive times. This may indicate a third party is competing for the escrow substate (consensus contention). The secret was disclosed when the first claim was broadcast. Retry the claim while the escrow is still live; if it expires, your counterparty can claim the L1 side.`;
        const withWarning: CrossLayerSwapRecord = {
          ...updated,
          warnings: [...(updated.warnings ?? []), warning],
          updatedAtUnixMs: now,
        };
        ports.store.save(withWarning);
        events.push({ swapId: record.swapId, kind: 'CONTENTION_DETECTED', message: warning, record: withWarning });
      } else if (claimStatus === 'REJECTED') {
        events.push({ swapId: record.swapId, kind: 'CLAIM_REJECTED', message: `Claim transaction ${claimTxId ?? 'unknown'} was rejected. The secret is public. Retry the claim immediately.`, record: updated });
      }
    }

    // Surface records that need user action but have not been interacted with recently.
    if (updated.stage === 'BOTH_FUNDED' && updated.revealAttempt === undefined) {
      events.push({ swapId: record.swapId, kind: 'RECOVERY_NEEDED', message: 'Both escrows are funded. Your next action is to claim the L2 escrow.', record: updated });
    }

  } catch {
    // Polling errors are not surfaced as events; the UI degrades to stale data.
  }

  return events;
}

/**
 * A simple polling loop for use in browser contexts. Call `start()` to begin; call the returned
 * `stop()` to end. The interval adapts: fast when a claim is in flight, slow otherwise.
 *
 * This is NOT a service worker: it runs only while the tab is open. It is a best-effort aid
 * that reduces the window in which a failed claim goes unnoticed. The user must still act.
 */
export function createClaimMonitor(ports: MonitorPorts): { start(): void; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;

  const poll = async () => {
    if (!running) return;
    const records = ports.store.loadAll();
    const urgent = records.some(hasInFlightClaim);

    for (const record of records) {
      const events = await pollSwap(record, ports);
      for (const event of events) {
        ports.onUpdate(event);
      }
    }

    if (running) {
      timer = setTimeout(poll, urgent ? MONITOR_INTERVAL_FAST_MS : MONITOR_INTERVAL_SLOW_MS);
    }
  };

  return {
    start() {
      if (running) return;
      running = true;
      void poll();
    },
    stop() {
      running = false;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
