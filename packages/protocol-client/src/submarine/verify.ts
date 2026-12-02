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
import type { SubmarineTerms } from './transcript.js';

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
  /**
   * sha: the stock wallet's refund window (720). The script's refund height must not exceed the height the output was
   * mined at plus this, less one (the wallet's tip at creation was at most one below): a custom wallet that set it
   * further out would hold the TARI seller's funds, and an option on them, for as long as it liked.
   */
  readonly refundWindowBlocks?: number;
}

export interface ObservedL1Output {
  readonly scriptHex: string;
  /** Parsed from the script by the L1 adapter. */
  readonly lockHex: string;
  readonly claimKeyHex: string;
  readonly closeHeight: number;
  /** Verified from the output's opening (the shared blinding factor) or its minimum value promise. */
  readonly provenMinimumValue: bigint;
  /** The L1 height the output was mined at. */
  readonly minedHeight: number;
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
  if (agreed.refundWindowBlocks !== undefined) {
    const latest = observed.minedHeight + agreed.refundWindowBlocks - 1;
    if (observed.closeHeight > latest) {
      reasons.push(`the L1 refund opens at ${observed.closeHeight}, later than a stock wallet could set it (${latest})`);
    }
  }
  if (observed.provenMinimumValue < agreed.minimumValue) {
    reasons.push(`the L1 output proves ${observed.provenMinimumValue}, less than the agreed ${agreed.minimumValue}`);
  }
  return result(reasons);
}

// ---- the L1 tip -----------------------------------------------------------------------------------------------------

export interface L1TipSource {
  readonly height: number;
  /** The tip header's timestamp, in seconds. */
  readonly headerTimestampSec: number;
}

export interface L1TipPolicy {
  /** Independent sources (base nodes, a block explorer) that must answer. */
  readonly minSources: number;
  /** The highest tip's header must be at most this old (a few block intervals). */
  readonly maxHeaderAgeSec: number;
  /** Sources this far apart are not one view of one chain: something is lagging or eclipsed. */
  readonly maxSpreadBlocks: number;
}

/**
 * The tip a party acts on, and whether it may act on it. Deadlines are only ever approached from below, so the
 * HIGHEST tip reported is the one that matters: a lagging source can only make a party think it has more time. The
 * view is fresh only if enough sources answer, they agree to within `maxSpreadBlocks`, and the highest tip is recent.
 */
export function assessL1Tip(
  sources: readonly L1TipSource[],
  nowSec: number,
  policy: L1TipPolicy,
): { readonly tip: number; readonly fresh: boolean; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  if (sources.length === 0) return { tip: 0, fresh: false, reasons: ['no L1 tip source answered'] };
  const highest = sources.reduce((a, b) => (b.height > a.height ? b : a));
  const lowest = sources.reduce((a, b) => (b.height < a.height ? b : a));
  if (sources.length < policy.minSources) reasons.push(`${sources.length} L1 tip source(s) answered, ${policy.minSources} required`);
  if (highest.height - lowest.height > policy.maxSpreadBlocks) {
    reasons.push(`L1 tip sources disagree by ${highest.height - lowest.height} blocks`);
  }
  const age = nowSec - highest.headerTimestampSec;
  if (age > policy.maxHeaderAgeSec) reasons.push(`the L1 tip header is ${age}s old`);
  return { tip: highest.height, fresh: reasons.length === 0, reasons };
}

// ---- the rfc0310-ptlc claim, before pre-signing it -----------------------------------------------------------------

/** One instruction of an Ootle transaction, as the L2 adapter decodes it. */
export type ClaimInstruction =
  | {
      readonly kind: 'StealthTransfer';
      readonly resourceHex: string;
      readonly inputs: readonly {
        readonly commitmentHex: string;
        readonly witness:
          | { readonly kind: 'KeyPath' }
          | { readonly kind: 'ScriptPath'; readonly leafHashHex: string; readonly dataHex: string };
      }[];
      readonly revealedInputMicro: bigint;
      readonly revealedOutputMicro: bigint;
      readonly stealthOutputCount: number;
      /** A transfer that draws its input from a workspace bucket. */
      readonly inputBucket: string | null;
    }
  | { readonly kind: 'PutLastInstructionOutputOnWorkspace'; readonly key: string }
  | { readonly kind: 'PayFeeFromBucket'; readonly bucket: string }
  | { readonly kind: 'Other'; readonly name: string };

/** An Ootle claim transaction, decoded by the L2 adapter from the exact bytes it would pre-sign. */
export interface ClaimTransactionSummary {
  readonly network: number;
  /** The transaction format version; the pre-signer refuses any but the current one. */
  readonly formatVersion: number;
  readonly sealSignerHex: string;
  /** The authorizer set every authorization commits to. */
  readonly authorizerKeysHex: readonly string[];
  readonly minEpoch: number | null;
  readonly maxEpoch: number;
  /** Every declared input, as substate ids. */
  readonly declaredInputs: readonly string[];
  readonly feeInstructions: readonly ClaimInstruction[];
  readonly instructions: readonly ClaimInstruction[];
}

export interface AgreedPtlcClaim {
  readonly network: number;
  readonly currentFormatVersion: number;
  readonly tariResourceHex: string;
  /** The escrow output's commitment and its UTXO substate id. */
  readonly escrowCommitmentHex: string;
  readonly escrowSubstateId: string;
  readonly tariResourceSubstateId: string;
  /** The hash of the 2-of-2 adaptor claim leaf, as committed in the escrow's condition root. */
  readonly adaptorLeafHashHex: string;
  /** The claimant (xtmSeller), who seals the claim, and the two claim-leaf keys. */
  readonly claimantSealKeyHex: string;
  readonly claimKeysHex: readonly [string, string];
  /** The fee fixed in the transcript, paid from the escrow through the transfer's revealed output. */
  readonly feeMicro: bigint;
  /** The latest expiry the pre-signer accepts (the claim need not outlive the swap). */
  readonly maxEpochAtMost: number;
}

/**
 * Whether the transaction the xtmSeller asks the tariSeller to pre-sign is exactly the agreed claim. The completed
 * pre-signature puts key(tariSeller)'s badge in the scope of EVERY instruction, so anything beyond the one escrow spend
 * — another input, another instruction, another fee, an old format whose signer must check its own version — would let
 * the claimant spend with that badge. The claimant's own output is opaque here, which is harmless: it is the claimant's
 * money, and the balance proof makes the transfer conserve value.
 */
export function verifyPtlcClaimForPresign(agreed: AgreedPtlcClaim, tx: ClaimTransactionSummary): VerifyResult {
  const reasons: string[] = [];
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (tx.network !== agreed.network) reasons.push('the claim is for another network');
  if (tx.formatVersion !== agreed.currentFormatVersion) reasons.push(`the claim uses transaction format ${tx.formatVersion}`);
  if (!eq(tx.sealSignerHex, agreed.claimantSealKeyHex)) reasons.push('the claim is not sealed by the claimant');
  const authorizers = [...tx.authorizerKeysHex].map((k) => k.toLowerCase()).sort();
  const expected = [...agreed.claimKeysHex].map((k) => k.toLowerCase()).sort();
  if (authorizers.length !== 2 || authorizers[0] !== expected[0] || authorizers[1] !== expected[1]) {
    reasons.push('the claim is not authorized by exactly the two claim-leaf keys');
  }
  if (tx.minEpoch !== null && tx.minEpoch > tx.maxEpoch) reasons.push('the claim can never execute');
  if (tx.maxEpoch > agreed.maxEpochAtMost) reasons.push(`the claim stays valid until epoch ${tx.maxEpoch}`);
  const inputs = [...tx.declaredInputs].map((s) => s.toLowerCase()).sort();
  const expectedInputs = [agreed.escrowSubstateId, agreed.tariResourceSubstateId].map((s) => s.toLowerCase()).sort();
  if (inputs.length !== 2 || inputs[0] !== expectedInputs[0] || inputs[1] !== expectedInputs[1]) {
    reasons.push('the claim declares inputs other than the escrow and the TARI resource');
  }
  if (tx.instructions.length !== 0) reasons.push('the claim carries instructions beyond paying its fee from the escrow');

  const [transfer, put, pay, ...rest] = tx.feeInstructions;
  if (rest.length !== 0 || transfer === undefined || put === undefined || pay === undefined) {
    reasons.push('the claim fee instructions are not [escrow transfer, take the revealed fee, pay it]');
  } else {
    if (transfer.kind !== 'StealthTransfer') {
      reasons.push('the claim does not start with the escrow transfer');
    } else {
      if (!eq(transfer.resourceHex, agreed.tariResourceHex)) reasons.push('the claim transfers another resource');
      if (transfer.inputBucket !== null) reasons.push('the claim transfer draws on a workspace bucket');
      if (transfer.revealedInputMicro !== 0n) reasons.push('the claim transfer takes revealed funds');
      if (transfer.revealedOutputMicro !== agreed.feeMicro) {
        reasons.push(`the claim reveals ${transfer.revealedOutputMicro} for its fee, not the agreed ${agreed.feeMicro}`);
      }
      if (transfer.stealthOutputCount !== 1) reasons.push('the claim pays to more than one output');
      const [input, ...more] = transfer.inputs;
      if (input === undefined || more.length !== 0) {
        reasons.push('the claim transfer does not spend exactly the escrow');
      } else {
        if (!eq(input.commitmentHex, agreed.escrowCommitmentHex)) reasons.push('the claim spends another output');
        if (input.witness.kind !== 'ScriptPath' || !eq(input.witness.leafHashHex, agreed.adaptorLeafHashHex)) {
          reasons.push('the claim does not spend the escrow by its adaptor leaf');
        } else if (input.witness.dataHex !== '') {
          reasons.push('the claim carries witness data the adaptor leaf does not take');
        }
      }
    }
    if (put.kind !== 'PutLastInstructionOutputOnWorkspace') reasons.push('the claim does not take the revealed fee');
    if (pay.kind !== 'PayFeeFromBucket') {
      reasons.push('the claim does not pay its fee from the revealed bucket');
    } else if (put.kind === 'PutLastInstructionOutputOnWorkspace' && pay.bucket !== put.key) {
      reasons.push('the claim pays its fee from another bucket');
    }
  }
  return result(reasons);
}

// ---- what each network says, and how much of it to believe ---------------------------------------------------------

/**
 * The Ootle epoch a party decides on, from several sources (validator nodes, indexers). Measured on a local network: an
 * indexer's epoch can lead the validators' (a claim sent when the indexer reported E was pinned at E − 1 and committed).
 * Deadlines are judged at the consensus pin, so a party takes the HIGHEST epoch reported: a claim gated on `epoch < E`
 * then stops early rather than late, and a refund gated on `epoch >= E` that goes out early is only refused and retried.
 */
export function assessEpoch(sources: readonly number[]): { readonly epoch: number; readonly spread: number } {
  if (sources.length === 0) throw new RangeError('no epoch source');
  const max = Math.max(...sources);
  return { epoch: max, spread: max - Math.min(...sources) };
}

/** One network's answer about whether an output still exists. */
export type OutputStateAnswer =
  /** A validator of the output's shard group, from its committed state. */
  | { readonly source: 'validator'; readonly state: 'Up' | 'Down' | 'DoesNotExist' }
  /** An indexer; `verified` only when it checked a proof against the committee. */
  | { readonly source: 'indexer'; readonly state: 'Up' | 'Down' | 'Unknown'; readonly verified: boolean };

/**
 * Settlement state from the answers that can be trusted for it. An indexer may serve a cached substate after it changed
 * (measured: an escrow already refunded was still served as unspent), so an unverified indexer answer never decides
 * that an escrow is spent or unspent; a validator's committed state or a proof-verified indexer answer does. Answers that
 * disagree are `conflict`, which a party treats like `unknown`: it waits and asks again.
 */
export function settlementState(answers: readonly OutputStateAnswer[]): 'unspent' | 'spent' | 'absent' | 'unknown' | 'conflict' {
  const trusted = answers.filter((a) => a.source === 'validator' || a.verified);
  const states = new Set(
    trusted.map((a) => (a.state === 'Up' ? 'unspent' : a.state === 'Down' ? 'spent' : a.state === 'DoesNotExist' ? 'absent' : 'unknown')),
  );
  states.delete('unknown');
  if (states.size === 0) return 'unknown';
  if (states.size > 1) return 'conflict';
  return [...states][0] as 'unspent' | 'spent' | 'absent';
}

// ---- what each party must compare the L1 leg against, from the terms alone ------------------------------------------

/**
 * The L1 HTLC as the TERMS require it, for `verifyObservedL1Output` in the sha256-stock-htlc profile. Every field comes
 * from the bound transcript — never from the observed output or a counterparty message. (Measured: an integration that
 * took the hash lock from the observed HTLC compared the HTLC with itself, and one that bound the tariSeller's lock from
 * the xtmSeller's message would let a dishonest xtmSeller put a different lock on the escrow than on the HTLC, claim the
 * TARI with a preimage the tariSeller cannot use on L1.) The tariSeller binds its lock from the HTLC script it read from
 * chain; the xtmSeller from its own wallet's preimage. Throws while the lock is unbound.
 */
export function agreedShaL1Output(terms: SubmarineTerms): AgreedL1Output {
  if (terms.profile !== 'sha256-stock-htlc' || terms.lock.kind !== 'sha256' || terms.l1.kind !== 'stock-htlc') {
    throw new Error('not a sha256-stock-htlc swap');
  }
  if (terms.lock.hash === '0'.repeat(64)) throw new Error('the hash lock is not bound to the funded HTLC yet');
  return {
    profile: 'sha256-stock-htlc',
    minimumValue: BigInt(terms.xtmAmountMicro),
    lockHex: terms.lock.hash,
    claimKeyHex: terms.tariSeller.l1ScriptKey,
    minimumCloseHeight: 0,
    refundWindowBlocks: terms.l1.refundWindowBlocks,
  };
}
