/**
 * Persistent multi-swap history: track all swap records this browser has ever seen, not just
 * the most recent one.
 *
 * The single-record storage model (one localStorage key) means a user who starts a new trade
 * silently overwrites the old one. For a user who lost funds in an incomplete swap this is
 * dangerous — there is no way to recover what state the swap was in. This module layers a
 * history store on top.
 *
 * STORAGE LAYOUT
 * Key "shadowswap.xlayer.history.v1": JSON array of CrossLayerSwapRecord objects, newest first.
 * We cap the array at HISTORY_MAX items to prevent localStorage growth. Terminal swaps older
 * than HISTORY_EXPIRY_MS are pruned.
 *
 * SECRET SAFETY. We inherit `serializeSwap`'s guarantee: `assertRecordIsSafe` refuses to
 * persist anything secret-shaped. We re-invoke it on every write.
 *
 * QUOTA. localStorage per origin is typically 5 MB. A CrossLayerSwapRecord is roughly 1 KB
 * JSON; 100 records is 100 KB, which fits comfortably. We still catch QuotaExceededError and
 * degrade gracefully.
 */

import { type CrossLayerSwapRecord, serializeSwap, restoreSwap, TERMINAL_STAGES } from '@tari-ootle/protocol-client';

const HISTORY_KEY = 'shadowswap.xlayer.history.v1';
const HISTORY_MAX = 100;
/** Milliseconds: terminal swaps older than this are dropped from history on a prune. */
const HISTORY_EXPIRY_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

function loadRaw(): readonly string[] {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    if (raw === null) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    return [];
  }
}

function saveRaw(entries: readonly string[]): void {
  try {
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(entries));
  } catch {
    // QuotaExceededError or private window; degrade silently
  }
}

/** Load all history records, discarding corrupted entries. */
export function loadHistory(options: { readonly network: string; readonly l2Account: string }): CrossLayerSwapRecord[] {
  const raws = loadRaw();
  const records: CrossLayerSwapRecord[] = [];
  for (const raw of raws) {
    const r = restoreSwap(raw, options);
    if (r !== undefined) records.push(r);
  }
  return records;
}

/** Load a specific swap by id, or undefined. */
export function loadSwapById(swapId: string, options: { readonly network: string; readonly l2Account: string }): CrossLayerSwapRecord | undefined {
  const raws = loadRaw();
  for (const raw of raws) {
    const r = restoreSwap(raw, options);
    if (r !== undefined && r.swapId === swapId) return r;
  }
  return undefined;
}

/** Upsert a record into history (replaces any existing record with the same swapId). */
export function saveToHistory(record: CrossLayerSwapRecord): void {
  let serialized: string;
  try {
    serialized = serializeSwap(record);
  } catch {
    // assertRecordIsSafe refused — do not persist
    return;
  }
  const raws = loadRaw().filter((raw) => {
    try {
      const parsed = JSON.parse(raw) as { swapId?: unknown };
      return parsed?.swapId !== record.swapId;
    } catch {
      return false;
    }
  });
  // Newest first
  const updated = [serialized, ...raws].slice(0, HISTORY_MAX);
  saveRaw(updated);
}

/** Prune terminal swaps older than HISTORY_EXPIRY_MS. Call periodically (e.g., on mount). */
export function pruneHistory(options: { readonly network: string; readonly l2Account: string }): void {
  const now = Date.now();
  const raws = loadRaw();
  const kept = raws.filter((raw) => {
    const r = restoreSwap(raw, options);
    if (r === undefined) return false; // malformed — drop
    if (!TERMINAL_STAGES.includes(r.stage)) return true; // non-terminal — keep
    return now - r.updatedAtUnixMs < HISTORY_EXPIRY_MS;
  });
  if (kept.length !== raws.length) saveRaw(kept);
}

/** All swap IDs currently in history (newest first), without deserialising the full records. */
export function historyIds(): string[] {
  return loadRaw().flatMap((raw) => {
    try {
      const p = JSON.parse(raw) as { swapId?: unknown };
      return typeof p?.swapId === 'string' ? [p.swapId] : [];
    } catch {
      return [];
    }
  });
}

/** Remove a specific swap from history (e.g., user explicitly clears it). */
export function removeFromHistory(swapId: string): void {
  const raws = loadRaw().filter((raw) => {
    try {
      const p = JSON.parse(raw) as { swapId?: unknown };
      return p?.swapId !== swapId;
    } catch {
      return false;
    }
  });
  saveRaw(raws);
}

/** True when the browser's localStorage is usable (not a private window with blocked site data). */
export function historyStorageAvailable(): boolean {
  try {
    const k = '__ss_probe__';
    window.localStorage.setItem(k, '1');
    window.localStorage.removeItem(k);
    return true;
  } catch {
    return false;
  }
}
