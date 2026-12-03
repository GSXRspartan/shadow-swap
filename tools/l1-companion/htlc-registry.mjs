/**
 * HTLC registry — prevents one HTLC backing two swaps (R9).
 *
 * Each swap run has its own registry directory. The registry maps
 * outputHashHex → swapNonce (atomic file create). The first swap to claim an
 * output hash holds it; a different swap calling reserveHtlc with the same
 * hash but a different nonce is refused (returns false). Re-trying the same
 * swap (same nonce) for the same output returns true so the check is
 * idempotent.
 *
 * Usage:
 *   const registry = createHtlcRegistry('/path/to/run-dir');
 *   if (!registry.reserve(outputHashHex, swapNonce)) {
 *     throw new Error('HTLC already reserved by another swap');
 *   }
 */

import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';

export function createHtlcRegistry(registryDir) {
  mkdirSync(registryDir, { recursive: true });

  return {
    /**
     * Reserve outputHashHex for swapNonce.
     * Returns true if reserved successfully or already reserved by this swap.
     * Returns false if already reserved by a different swap.
     */
    reserve(outputHashHex, swapNonce) {
      const file = path.join(registryDir, outputHashHex.toLowerCase());
      try {
        writeFileSync(file, swapNonce, { flag: 'wx', mode: 0o600 });
        return true;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        return readFileSync(file, 'utf8') === swapNonce;
      }
    },
  };
}
