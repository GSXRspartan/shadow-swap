/**
 * The Ootle escrow, as data. Both parties derive the same leaves from the transcript; the escrow codec — upstream's own
 * `MerkleTree`/`condition_leaf_hash` and `RistrettoPoint::from_uniform_bytes`, reached through the wallet or its WASM
 * build — turns them into the condition root and the unspendable key. Nothing here hashes a leaf by hand: the leaf
 * encoding is consensus-critical and must come from the engine's own code.
 *
 * Escrow output: `KeyAndScript { spend_key: unspendable(transcript), condition_root: root(leaves) }`, resource stealth
 * TARI. The unspendable key path is what makes the escrow "owned": under stealth input lock admission, only a
 * transaction that reveals an admissible leaf at top level may lock it.
 */

import type { SettlementProfile } from './protocol.js';
import { type SubmarineTerms, unspendableKeyInput } from './transcript.js';
import type { AgreedEscrow } from './verify.js';

export type EscrowLeaf =
  /** `All[HashLock{Sha256, hash}, AccessRule(key(xtmSeller)), BeforeEpoch(E)]` — revealing the preimage. */
  | { readonly kind: 'sha-claim'; readonly hashHex: string; readonly claimKeyHex: string; readonly beforeEpoch: number }
  /** `AccessRule(AllOf[key(xtmSeller), key(tariSeller)])` — the tariSeller's half an adaptor pre-signature under T. */
  | { readonly kind: 'adaptor-claim'; readonly claimKeyHex: string; readonly coSignerKeyHex: string }
  /** `All[AfterEpoch(E), AccessRule(key(tariSeller))]` — the funder's timelocked refund. */
  | { readonly kind: 'refund'; readonly afterEpoch: number; readonly refundKeyHex: string };

export interface EscrowSpec {
  readonly profile: SettlementProfile;
  readonly transcriptHash: string;
  readonly leaves: readonly EscrowLeaf[];
  readonly escrowEpoch: number;
  readonly minimumValue: bigint;
}

/** The escrow both parties expect, from the transcript and the escrow epoch derived from the L1 leg. */
export function escrowSpec(terms: SubmarineTerms, transcriptHash: string, escrowEpoch: number): EscrowSpec {
  const refund: EscrowLeaf = { kind: 'refund', afterEpoch: escrowEpoch, refundKeyHex: terms.tariSeller.l2Key };
  let claim: EscrowLeaf;
  if (terms.profile === 'sha256-stock-htlc') {
    if (terms.lock.kind !== 'sha256') throw new Error('sha256 profile requires a sha256 lock');
    if (terms.lock.hash === '0'.repeat(64)) throw new Error('the hash lock is not bound to a funded HTLC yet');
    claim = { kind: 'sha-claim', hashHex: terms.lock.hash, claimKeyHex: terms.xtmSeller.l2Key, beforeEpoch: escrowEpoch };
  } else {
    // No deadline on the adaptor claim: t is only public once the tariSeller has taken the XTM, so a late claim is a
    // correct settlement, and the refund leaf is what the xtmSeller must beat.
    claim = { kind: 'adaptor-claim', claimKeyHex: terms.xtmSeller.l2Key, coSignerKeyHex: terms.tariSeller.l2Key };
  }
  return { profile: terms.profile, transcriptHash, leaves: [claim, refund], escrowEpoch, minimumValue: BigInt(terms.tariAmountMicro) };
}

/** Implemented with upstream's engine code (Rust / its WASM build). */
export interface EscrowCodec {
  conditionRoot(leaves: readonly EscrowLeaf[]): Promise<string>;
  /** Maps 64 uniform bytes to a Ristretto point (tari_crypto `from_uniform_bytes`) and returns its compressed hex. */
  unspendableKey(uniformBytes: Uint8Array): Promise<string>;
}

/** What `verifyObservedEscrow` compares the on-chain escrow against. */
export async function agreedEscrow(spec: EscrowSpec, codec: EscrowCodec): Promise<AgreedEscrow> {
  return {
    profile: spec.profile,
    resource: 'stealth-tari',
    minimumValue: spec.minimumValue,
    unspendableSpendKeyHex: await codec.unspendableKey(await unspendableKeyInput(spec.transcriptHash)),
    conditionRootHex: await codec.conditionRoot(spec.leaves),
    escrowEpoch: spec.escrowEpoch,
  };
}
