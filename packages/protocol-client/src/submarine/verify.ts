/**
 * What each party checks about the counterparty's funded leg before acting on it. A leg that fails any check is
 * treated as absent: the party never funds against it, never reveals or releases a secret because of it, and falls
 * back to its own refund.
 *
 * Chain decoding (reading a stealth output's authorization and value, parsing an L1 script) happens in the adapters;
 * these functions compare what was observed with what was agreed, so the same rules serve the browser, the companion
 * and the executable model.
 */

import type { SettlementProfile } from './protocol.js';

export type VerifyResult = { readonly ok: true } | { readonly ok: false; readonly reasons: readonly string[] };

function result(reasons: string[]): VerifyResult {
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

/** The Ootle escrow as agreed in the swap transcript. */
export interface AgreedEscrow {
  readonly profile: SettlementProfile;
  /** The resource must be stealth TARI: lock admission protects only outputs whose only change is a spend. */
  readonly resource: 'stealth-tari';
  readonly minimumValue: bigint;
  /** The escrow's key path: a point with no known discrete log, derived from the transcript. */
  readonly unspendableSpendKeyHex: string;
  /** The condition root of the agreed leaves, computed by the escrow codec from the agreed keys, lock and epochs. */
  readonly conditionRootHex: string;
  /** The epoch the escrow's deadline leaves are built around (sha: E; ptlc: Er). Bound into the condition root. */
  readonly escrowEpoch: number;
}

/** The Ootle escrow as read from chain. */
export interface ObservedEscrow {
  readonly resource: 'stealth-tari' | 'other';
  readonly auth:
    | { readonly kind: 'Key'; readonly spendKeyHex: string }
    | { readonly kind: 'Script'; readonly conditionRootHex: string }
    | { readonly kind: 'KeyAndScript'; readonly spendKeyHex: string; readonly conditionRootHex: string };
  /** The value proven by decrypting the output's opening, or else its range-proven minimum value promise. */
  readonly provenMinimumValue: bigint;
  /** The epoch the escrow was committed in; the claimant needs it strictly before the deadline epoch. */
  readonly committedEpoch: number;
}

export function verifyObservedEscrow(agreed: AgreedEscrow, observed: ObservedEscrow): VerifyResult {
  const reasons: string[] = [];
  if (observed.resource !== agreed.resource) reasons.push('the escrow is not stealth TARI, so lock admission does not protect it');
  switch (observed.auth.kind) {
    case 'Script':
      // A script-only output can be locked by a transaction that names it and spends it from a template, so a
      // counterparty could hold it locked against the claim. Never accept one.
      reasons.push('the escrow has no key path, so lock admission cannot protect it from a counterparty holding it');
      break;
    case 'Key':
      reasons.push('the escrow is key-only: its key holder could take it outright');
      break;
    case 'KeyAndScript':
      if (observed.auth.spendKeyHex.toLowerCase() !== agreed.unspendableSpendKeyHex.toLowerCase()) {
        reasons.push('the escrow key path is not the agreed unspendable key: its holder could take the escrow outright');
      }
      if (observed.auth.conditionRootHex.toLowerCase() !== agreed.conditionRootHex.toLowerCase()) {
        reasons.push('the escrow condition tree is not the agreed one (keys, lock or deadlines differ)');
      }
      break;
  }
  if (observed.provenMinimumValue < agreed.minimumValue) {
    reasons.push(`the escrow proves ${observed.provenMinimumValue}, less than the agreed ${agreed.minimumValue}`);
  }
  if (observed.committedEpoch >= agreed.escrowEpoch) reasons.push('the escrow was committed at or after its own deadline epoch');
  return result(reasons);
}

/** The XTM leg as agreed. */
export interface AgreedL1Output {
  readonly profile: SettlementProfile;
  readonly minimumValue: bigint;
  /**
   * sha: the hex SHA-256 digest of the preimage and the tariSeller's L1 claim key; the refund height is read from
   * the script (the stock wallet sets it). ptlc: the exact script bytes built from the agreed T, pre-image digest,
   * keys and h1 (l1Script.ts).
   */
  readonly lockHex: string;
  readonly claimKeyHex: string;
  readonly scriptHex?: string;
  /** ptlc: the agreed h1. sha: the least refund height the tariSeller will fund against. */
  readonly minimumCloseHeight: number;
}

export interface ObservedL1Output {
  readonly scriptHex: string;
  /** Parsed from the script by the L1 adapter. */
  readonly lockHex: string;
  readonly claimKeyHex: string;
  readonly closeHeight: number;
  /** Verified from the output's opening (the shared blinding factor) or its minimum value promise. */
  readonly provenMinimumValue: bigint;
}

export function verifyObservedL1Output(agreed: AgreedL1Output, observed: ObservedL1Output): VerifyResult {
  const reasons: string[] = [];
  if (observed.lockHex.toLowerCase() !== agreed.lockHex.toLowerCase()) reasons.push('the L1 lock is not the agreed one');
  if (observed.claimKeyHex.toLowerCase() !== agreed.claimKeyHex.toLowerCase()) {
    reasons.push('the L1 output does not pay the agreed claim key');
  }
  if (agreed.scriptHex !== undefined && observed.scriptHex.toLowerCase() !== agreed.scriptHex.toLowerCase()) {
    reasons.push('the L1 script is not the agreed script');
  }
  if (observed.closeHeight < agreed.minimumCloseHeight) {
    reasons.push(`the L1 refund opens at ${observed.closeHeight}, before the agreed ${agreed.minimumCloseHeight}`);
  }
  if (observed.provenMinimumValue < agreed.minimumValue) {
    reasons.push(`the L1 output proves ${observed.provenMinimumValue}, less than the agreed ${agreed.minimumValue}`);
  }
  return result(reasons);
}
