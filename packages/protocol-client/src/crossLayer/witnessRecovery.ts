/**
 * Witness recovery: making sure the secret that settles the second leg can still be found after
 * a browser restart, a wallet restart, a maker disappearing, an indexer outage, history pruning,
 * a reorganisation or a dropped connection.
 *
 * TWO DIFFERENT SECRETS, TWO DIFFERENT PROBLEMS.
 *
 * 1. The REVEALED preimage — what the L2 funder needs to claim the L1 output after the secret
 *    holder has claimed the L2 escrow. It is public from that moment. Losing access to it is the
 *    dangerous failure: the counterparty already has your L2 funds, and the L1 output becomes
 *    refundable to them at its height. So it must be recoverable from more than one place, and
 *    from at least one that does not depend on transaction-history retention:
 *
 *      ESCROW_STATE          the CrossLayerHtlc component's `revealed_preimage` field. CURRENT
 *                            state, replicated by every validator of the shard; engine-tested to
 *                            survive later epochs and unrelated activity (h12). Primary.
 *      LOCAL_REVEALED_CACHE  a copy taken the first time it was observed, verified against the
 *                            hash lock on write AND on read. Survives an indexer outage.
 *      TRANSACTION_BODY      the claim transaction's argument. Accepted only as a candidate:
 *                            history retention is unverified, so it is never the only source.
 *
 *    Every candidate, from every source, is checked as SHA-256(candidate) == hash lock before it
 *    is returned. A wrong candidate is reported and skipped, never used.
 *
 * 2. The UNREVEALED secret — what the L1 funder needs to claim the L2 escrow. Losing it costs a
 *    trade, not funds: with the CrossLayerHtlc escrow both refund paths remain (the counterparty
 *    refunds L2 at its deadline, the funder refunds L1 at its height). That is the property that
 *    keeps this from being a trap, and `cross_layer_witness.test.cjs` exercises it. It must never
 *    be disclosed early, and its durable home is beside the L1 wallet that generated it. Where it
 *    has to be kept somewhere else, `sealSecret` encrypts it under a passphrase with AES-GCM,
 *    bound by authenticated data to (network, account, swap, hash lock) so a sealed blob cannot
 *    be replayed into another trade, and verified against the hash lock when opened.
 *
 *    Why passphrase-bound rather than wallet-bound: no Tari wallet API exposes a DETERMINISTIC
 *    key-derivation or signing primitive to a dApp. Ownership signatures are Schnorr with a fresh
 *    nonce, so they cannot re-derive the same key twice. A wallet-bound key would need an
 *    upstream method; until one exists, the passphrase is the only key the user can reproduce.
 */

import type { CrossLayerEscrowState } from './escrowSubstate.js';
import { bytesToHex, hexToBytes, sha256 } from '../crosschain/secret.js';

export type WitnessSource = 'ESCROW_STATE' | 'LOCAL_REVEALED_CACHE' | 'TRANSACTION_BODY';

/** A provider returns a candidate, `undefined` when it has none, or throws when it cannot answer. */
export interface WitnessProvider {
  readonly source: WitnessSource;
  readonly candidate: () => Promise<string | undefined>;
}

export interface WitnessAttempt {
  readonly source: WitnessSource;
  readonly outcome: 'NONE' | 'UNREACHABLE' | 'MISMATCH' | 'MALFORMED' | 'VERIFIED';
  readonly detail?: string;
}

export type WitnessRecovery =
  | { readonly ok: true; readonly preimageHex: string; readonly source: WitnessSource; readonly attempts: readonly WitnessAttempt[] }
  | { readonly ok: false; readonly attempts: readonly WitnessAttempt[]; readonly reason: string };

/** Sources in durability order; the caller may supply fewer, never more trusted ones. */
export const WITNESS_SOURCE_ORDER: readonly WitnessSource[] = ['ESCROW_STATE', 'LOCAL_REVEALED_CACHE', 'TRANSACTION_BODY'];

const PREIMAGE_HEX = /^(?:[0-9a-f]{2}){1,64}$/;

export async function preimageOpens(preimageHex: string, hashLockHex: string): Promise<boolean> {
  const p = preimageHex.toLowerCase();
  if (!PREIMAGE_HEX.test(p)) return false;
  return bytesToHex(await sha256(hexToBytes(p))) === hashLockHex.toLowerCase();
}

/**
 * Tries each source in durability order and returns the first candidate that opens the hash lock.
 * A source that cannot be reached (an indexer outage, a pruned transaction) is recorded and the
 * next is tried; nothing unverified is ever returned.
 */
export async function recoverRevealedWitness(hashLockHex: string, providers: readonly WitnessProvider[]): Promise<WitnessRecovery> {
  if (!/^[0-9a-f]{64}$/i.test(hashLockHex)) throw new Error('hashLockHex must be 64 hex characters');
  const ordered = [...providers].sort((a, b) => WITNESS_SOURCE_ORDER.indexOf(a.source) - WITNESS_SOURCE_ORDER.indexOf(b.source));
  const attempts: WitnessAttempt[] = [];
  for (const provider of ordered) {
    let candidate: string | undefined;
    try {
      candidate = await provider.candidate();
    } catch (e) {
      attempts.push({ source: provider.source, outcome: 'UNREACHABLE', detail: (e as Error).message });
      continue;
    }
    if (candidate === undefined || candidate === '') {
      attempts.push({ source: provider.source, outcome: 'NONE' });
      continue;
    }
    const lower = candidate.toLowerCase();
    if (!PREIMAGE_HEX.test(lower)) {
      attempts.push({ source: provider.source, outcome: 'MALFORMED' });
      continue;
    }
    if (!(await preimageOpens(lower, hashLockHex))) {
      attempts.push({ source: provider.source, outcome: 'MISMATCH' });
      continue;
    }
    attempts.push({ source: provider.source, outcome: 'VERIFIED' });
    return { ok: true, preimageHex: lower, source: provider.source, attempts };
  }
  return {
    ok: false,
    attempts,
    reason:
      'No source produced the secret. If the escrow reads as claimed, its current state holds it — retry the escrow read when the indexer is reachable. If the escrow is still funded, the secret has not been revealed and there is nothing to claim yet.',
  };
}

/** Minimal synchronous key-value storage (window.localStorage, or a file-backed store in Node). */
export interface WitnessStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const CACHE_PREFIX = 'shadowswap.xlayer.revealed.v1:';

/**
 * Durable copy of REVEALED witnesses only. `remember` accepts a preimage solely from an escrow
 * read that shows the escrow already CLAIMED — i.e. the secret is public on chain — and that
 * hashes to the escrow's lock. It therefore cannot be used to store an unrevealed secret.
 */
export class RevealedWitnessCache {
  constructor(
    private readonly storage: WitnessStorage | undefined,
    private readonly network: string,
  ) {}

  private key(hashLockHex: string): string {
    return `${CACHE_PREFIX}${this.network}:${hashLockHex.toLowerCase()}`;
  }

  async remember(escrow: CrossLayerEscrowState): Promise<boolean> {
    if (this.storage === undefined) return false;
    if (escrow.status !== 'Claimed' || escrow.revealedPreimageHex === undefined) return false;
    if (!(await preimageOpens(escrow.revealedPreimageHex, escrow.hashLockHex))) return false;
    try {
      this.storage.setItem(
        this.key(escrow.hashLockHex),
        JSON.stringify({ v: 1, hashLockHex: escrow.hashLockHex.toLowerCase(), revealedPreimageHex: escrow.revealedPreimageHex.toLowerCase(), escrowComponent: escrow.component }),
      );
      return true;
    } catch {
      return false;
    }
  }

  /** Re-verified on read: storage is attacker-writable, and a tampered entry is simply absent. */
  async recall(hashLockHex: string): Promise<string | undefined> {
    if (this.storage === undefined) return undefined;
    let raw: string | null;
    try {
      raw = this.storage.getItem(this.key(hashLockHex));
    } catch {
      return undefined;
    }
    if (raw === null) return undefined;
    try {
      const parsed = JSON.parse(raw) as { v?: unknown; hashLockHex?: unknown; revealedPreimageHex?: unknown };
      if (parsed.v !== 1 || typeof parsed.revealedPreimageHex !== 'string') return undefined;
      if (String(parsed.hashLockHex).toLowerCase() !== hashLockHex.toLowerCase()) return undefined;
      return (await preimageOpens(parsed.revealedPreimageHex, hashLockHex)) ? parsed.revealedPreimageHex.toLowerCase() : undefined;
    } catch {
      return undefined;
    }
  }

  provider(hashLockHex: string): WitnessProvider {
    return { source: 'LOCAL_REVEALED_CACHE', candidate: () => this.recall(hashLockHex) };
  }
}

/** The escrow-state source, from a fresh read function (which may throw on an outage). */
export function escrowStateWitness(readEscrow: () => Promise<CrossLayerEscrowState>): WitnessProvider {
  return {
    source: 'ESCROW_STATE',
    candidate: async () => {
      const escrow = await readEscrow();
      return escrow.status === 'Claimed' ? escrow.revealedPreimageHex : undefined;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Sealed custody for an UNREVEALED secret
// ---------------------------------------------------------------------------------------------

export class SealedSecretError extends Error {}

export interface SecretBinding {
  readonly network: string;
  readonly swapId: string;
  /** The account (L2 component) or L1 address the trade belongs to. */
  readonly account: string;
}

export interface SealedSecret {
  readonly v: 1;
  readonly kdf: 'PBKDF2-SHA256';
  readonly iterations: number;
  readonly cipher: 'AES-256-GCM';
  readonly saltB64: string;
  readonly ivB64: string;
  readonly hashLockHex: string;
  readonly binding: SecretBinding;
  readonly ciphertextB64: string;
}

/** OWASP 2023 guidance for PBKDF2-HMAC-SHA256. Not lowered to make tests faster. */
export const SEAL_ITERATIONS = 600_000;
const MIN_PASSPHRASE = 12;

function subtle(): SubtleCrypto {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.subtle === undefined) throw new SealedSecretError('WebCrypto is not available in this environment');
  return c.subtle;
}

function b64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function unb64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function aad(hashLockHex: string, binding: SecretBinding): Uint8Array {
  return new TextEncoder().encode(`shadowswap-sealed-secret/v1|${binding.network}|${binding.account}|${binding.swapId}|${hashLockHex.toLowerCase()}`);
}

async function deriveKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const s = subtle();
  const base = await s.importKey('raw', new TextEncoder().encode(passphrase) as unknown as BufferSource, 'PBKDF2', false, ['deriveKey']);
  return s.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: salt as unknown as BufferSource, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Encrypts an unrevealed secret for durable storage. Refuses a secret that does not open the lock. */
export async function sealSecret(input: {
  readonly preimageHex: string;
  readonly hashLockHex: string;
  readonly binding: SecretBinding;
  readonly passphrase: string;
  readonly iterations?: number;
}): Promise<SealedSecret> {
  if (input.passphrase.length < MIN_PASSPHRASE) throw new SealedSecretError(`The passphrase must be at least ${MIN_PASSPHRASE} characters.`);
  if (!(await preimageOpens(input.preimageHex, input.hashLockHex))) throw new SealedSecretError('Refusing to seal a secret that does not open the hash lock.');
  const iterations = input.iterations ?? SEAL_ITERATIONS;
  if (!Number.isSafeInteger(iterations) || iterations < SEAL_ITERATIONS) throw new SealedSecretError(`iterations must be at least ${SEAL_ITERATIONS}`);
  const c = (globalThis as { crypto: Crypto }).crypto;
  const salt = c.getRandomValues(new Uint8Array(16));
  const iv = c.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(input.passphrase, salt, iterations);
  const ct = new Uint8Array(
    await subtle().encrypt(
      { name: 'AES-GCM', iv: iv as unknown as BufferSource, additionalData: aad(input.hashLockHex, input.binding) as unknown as BufferSource },
      key,
      hexToBytes(input.preimageHex.toLowerCase()) as unknown as BufferSource,
    ),
  );
  return {
    v: 1,
    kdf: 'PBKDF2-SHA256',
    iterations,
    cipher: 'AES-256-GCM',
    saltB64: b64(salt),
    ivB64: b64(iv),
    hashLockHex: input.hashLockHex.toLowerCase(),
    binding: { ...input.binding },
    ciphertextB64: b64(ct),
  };
}

/** Decrypts and re-verifies. A wrong passphrase, a moved blob or a tampered field all fail. */
export async function openSealedSecret(sealed: SealedSecret, passphrase: string, expect: SecretBinding & { readonly hashLockHex: string }): Promise<string> {
  if (sealed.v !== 1 || sealed.kdf !== 'PBKDF2-SHA256' || sealed.cipher !== 'AES-256-GCM') throw new SealedSecretError('Unrecognised sealed-secret format.');
  if (sealed.hashLockHex !== expect.hashLockHex.toLowerCase()) throw new SealedSecretError('This sealed secret belongs to a different hash lock.');
  let plain: Uint8Array;
  try {
    const key = await deriveKey(passphrase, unb64(sealed.saltB64), sealed.iterations);
    plain = new Uint8Array(
      await subtle().decrypt(
        { name: 'AES-GCM', iv: unb64(sealed.ivB64) as unknown as BufferSource, additionalData: aad(expect.hashLockHex, expect) as unknown as BufferSource },
        key,
        unb64(sealed.ciphertextB64) as unknown as BufferSource,
      ),
    );
  } catch {
    throw new SealedSecretError('The sealed secret could not be opened: wrong passphrase, or it was sealed for a different trade.');
  }
  const hex = bytesToHex(plain);
  if (!(await preimageOpens(hex, expect.hashLockHex))) throw new SealedSecretError('The opened secret does not match the hash lock.');
  return hex;
}
