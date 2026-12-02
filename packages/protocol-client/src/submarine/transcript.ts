/**
 * The swap transcript: every term both parties agree on, encoded canonically and hashed under a domain tag.
 *
 * The hash is what makes a swap's artefacts unusable anywhere else:
 *   - the escrow's unspendable key path is derived from it (`unspendableKeyInput`), so the escrow of one swap is never
 *     the escrow of another;
 *   - the escrow's condition tree commits the transcript's keys, lock and deadlines;
 *   - the claim pre-signature signs a transaction that spends this escrow's output on this network;
 *   - every off-chain message carries it and is refused under any other.
 * A transcript names both networks and both parties' wallet identities, so the same terms cannot be replayed on another
 * network or against another wallet.
 */

import { bytesToHex, sha256 } from '../crosschain/secret.js';
import type { SettlementProfile } from './protocol.js';

export const SUBMARINE_TRANSCRIPT_DOMAIN = 'shadow-swap/submarine/transcript/v1';
export const SUBMARINE_UNSPENDABLE_KEY_DOMAIN = 'shadow-swap/submarine/unspendable-key/v1';

export interface SubmarineParty {
  /** The party's L1 wallet identity (its Tari address, hex). */
  readonly l1WalletId: string;
  /** The party's L2 account identity (its Ootle account address or public key, hex). */
  readonly l2AccountId: string;
  /** xtmSeller: K_Sa (L1 refund script key). tariSeller: K_Sb / the stock HTLC claim key. */
  readonly l1ScriptKey: string;
  /** xtmSeller: P_a (escrow claim key). tariSeller: P_b (escrow refund key; in the adaptor profile also the claim co-signer). */
  readonly l2Key: string;
}

export type SubmarineLock =
  | { readonly kind: 'sha256'; readonly hash: string }
  | { readonly kind: 'adaptor-point'; readonly point: string; readonly preimageHash: string };

export type SubmarineL1Terms =
  | { readonly kind: 'stock-htlc'; readonly refundWindowBlocks: number }
  | { readonly kind: 'ptlc'; readonly closeHeight: number };

export interface SubmarineTerms {
  readonly version: 1;
  readonly profile: SettlementProfile;
  /** The L1 network name and the L2 network's chain identity, exactly as each party's wallet reports them. */
  readonly networks: { readonly l1: string; readonly l2: string };
  /** 32 bytes jointly chosen: SHA-256 of both parties' nonces. Distinguishes otherwise identical swaps. */
  readonly swapNonce: string;
  readonly xtmSeller: SubmarineParty;
  readonly tariSeller: SubmarineParty;
  readonly xtmAmountMicro: string;
  readonly tariAmountMicro: string;
  readonly lock: SubmarineLock;
  readonly l1: SubmarineL1Terms;
  /** The xtmSeller must fund L1 by this height (the quote's validity). */
  readonly fundL1By: number;
  /** The fee the xtmSeller's Ootle claim pays out of the escrowed funds, fixed in advance. */
  readonly l2ClaimFeeMicro: string;
}

export class SubmarineTermsError extends Error {}

const HEX32 = /^[0-9a-f]{64}$/;

/** Refuses terms that are malformed or self-defeating before anything is hashed or signed. */
export function validateTerms(terms: SubmarineTerms): void {
  const fail = (m: string) => {
    throw new SubmarineTermsError(m);
  };
  if (terms.version !== 1) fail('unsupported transcript version');
  if (terms.profile !== 'sha256-stock-htlc' && terms.profile !== 'rfc0310-ptlc') fail('unknown settlement profile');
  if (!terms.networks.l1 || !terms.networks.l2) fail('both networks must be named');
  if (!HEX32.test(terms.swapNonce)) fail('swapNonce must be 32 bytes of lower-case hex');
  for (const [role, party] of [
    ['xtmSeller', terms.xtmSeller],
    ['tariSeller', terms.tariSeller],
  ] as const) {
    for (const [field, value] of Object.entries(party)) {
      if (!/^[0-9a-f]+$/.test(value) || value.length < 64) fail(`${role}.${field} must be lower-case hex of at least 32 bytes`);
    }
  }
  // Distinct keys: a 2-of-2 with one key twice is a 1-of-1, and a shared script key lets one party take both branches.
  if (terms.xtmSeller.l2Key === terms.tariSeller.l2Key) fail('the two Ootle keys must differ');
  if (terms.xtmSeller.l1ScriptKey === terms.tariSeller.l1ScriptKey) fail('the two L1 script keys must differ');
  for (const [field, value] of [
    ['xtmAmountMicro', terms.xtmAmountMicro],
    ['tariAmountMicro', terms.tariAmountMicro],
    ['l2ClaimFeeMicro', terms.l2ClaimFeeMicro],
  ] as const) {
    if (!/^(0|[1-9][0-9]*)$/.test(value)) fail(`${field} must be a non-negative integer string`);
  }
  if (BigInt(terms.xtmAmountMicro) === 0n || BigInt(terms.tariAmountMicro) === 0n) fail('amounts must be positive');
  if (BigInt(terms.l2ClaimFeeMicro) >= BigInt(terms.tariAmountMicro)) fail('the claim fee must be less than the escrowed amount');
  if (terms.profile === 'sha256-stock-htlc') {
    if (terms.lock.kind !== 'sha256' || !HEX32.test(terms.lock.hash)) fail('the sha256 profile locks on a SHA-256 digest');
    if (terms.l1.kind !== 'stock-htlc' || terms.l1.refundWindowBlocks <= 0) fail('the sha256 profile uses the stock HTLC');
  } else {
    if (terms.lock.kind !== 'adaptor-point' || !HEX32.test(terms.lock.point) || !HEX32.test(terms.lock.preimageHash)) {
      fail('the rfc0310 profile locks on an adaptor point and a pre-image digest');
    }
    if (terms.l1.kind !== 'ptlc' || !Number.isSafeInteger(terms.l1.closeHeight) || terms.l1.closeHeight <= terms.fundL1By) {
      fail('the rfc0310 profile needs a PTLC close height after the funding deadline');
    }
  }
  if (!Number.isSafeInteger(terms.fundL1By) || terms.fundL1By < 0) fail('fundL1By must be a height');
}

/** Sorted-key JSON with no whitespace. Only strings, safe integers and plain objects are allowed. */
export function canonicalEncode(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new SubmarineTermsError('only safe integers may appear in a transcript');
    return String(value);
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalEncode(v)}`).join(',')}}`;
  }
  throw new SubmarineTermsError(`a transcript may not contain ${Array.isArray(value) ? 'arrays' : typeof value}`);
}

function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** SHA-256 over the domain tag, a newline and the canonical terms. */
export async function transcriptHash(terms: SubmarineTerms): Promise<string> {
  validateTerms(terms);
  return bytesToHex(await sha256(concat(utf8(`${SUBMARINE_TRANSCRIPT_DOMAIN}\n`), utf8(canonicalEncode(terms)))));
}

/** The jointly chosen swap nonce: neither party alone picks it, so neither can steer a transcript onto an old one. */
export async function jointSwapNonce(xtmSellerNonce: string, tariSellerNonce: string): Promise<string> {
  if (!HEX32.test(xtmSellerNonce) || !HEX32.test(tariSellerNonce)) throw new SubmarineTermsError('nonces must be 32 bytes of hex');
  const bytes = (h: string) => Uint8Array.from(h.match(/../g)!.map((b) => parseInt(b, 16)));
  return bytesToHex(await sha256(concat(bytes(xtmSellerNonce), bytes(tariSellerNonce))));
}

/**
 * The 64 uniform bytes the escrow codec maps to a Ristretto point with no known discrete log (tari_crypto's
 * `RistrettoPoint::from_uniform_bytes`, the Elligator map used for its own NUMS generators). Two SHA-256 blocks over the
 * domain-separated transcript hash. The escrow's key path is that point: no one can sign for it, so the escrow can only
 * be spent through its revealed leaves — and, under lock admission, only locked by a transaction that can spend it.
 */
export async function unspendableKeyInput(transcriptHashHex: string): Promise<Uint8Array> {
  if (!HEX32.test(transcriptHashHex)) throw new SubmarineTermsError('transcript hash must be 32 bytes of hex');
  const seed = concat(utf8(`${SUBMARINE_UNSPENDABLE_KEY_DOMAIN}\n`), utf8(transcriptHashHex));
  const a = await sha256(concat(seed, Uint8Array.of(0)));
  const b = await sha256(concat(seed, Uint8Array.of(1)));
  return concat(a, b);
}

/** An off-chain protocol message. Its content is always verified on its own merits; the hash stops cross-swap replay. */
export interface SubmarineMessage {
  readonly transcriptHash: string;
  readonly kind: 'escrow-funded' | 'claim-presignature' | 'pre-image' | 'abort';
  readonly payload: Readonly<Record<string, string>>;
}

export function acceptSubmarineMessage(expectedTranscriptHash: string, message: SubmarineMessage): void {
  if (message.transcriptHash !== expectedTranscriptHash) {
    throw new SubmarineTermsError('message belongs to another swap (transcript hash differs)');
  }
}
