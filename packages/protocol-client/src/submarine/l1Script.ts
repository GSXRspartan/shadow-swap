/**
 * TariScript for the L1 leg, byte-for-byte as Minotari serialises it (`infrastructure/tari_script/src/op_codes.rs`):
 * one opcode byte, then for `CheckHeight`/`CheckHeightVerify` an unsigned LEB128 varint height, for `PushPubKey` a
 * 32-byte compressed Ristretto key, for `PushHash` a 32-byte digest.
 *
 * Two scripts matter:
 *   - the stock wallet's SHA-256 HTLC (`SendShaAtomicSwapTransaction`), which the sha256-stock-htlc profile uses as is.
 *     The tariSeller parses the xtmSeller's output with `parseStockShaHtlc` to read its hash, claim key and refund
 *     height. Its claim branch has NO height bound: from the refund height both branches are live.
 *   - RFC-0310's point-time-lock WITHOUT the lapse path (`buildPtlcScript`). The swap branch needs t (checked with
 *     `ToRistrettoPoint` against T) and, gated, the xtmSeller's pre-image; it closes at h1. From h1 the refund branch
 *     pays the xtmSeller, forever. RFC-0310's own third branch (the lapse) is reproduced in `buildRfc0310AsWritten`
 *     for reference only: it lets the tariSeller take the XTM after h2 by publishing t at a time of his choosing,
 *     which — now that the Ootle refund is a plain timelock — only ever helps him (see the model).
 */

const OP = {
  CHECK_HEIGHT_VERIFY: 0x66,
  CHECK_HEIGHT: 0x67,
  PUSH_HASH: 0x7a,
  PUSH_PUBKEY: 0x7e,
  EQUAL: 0x80,
  EQUAL_VERIFY: 0x81,
  LT_ZERO: 0x85,
  HASH_SHA256: 0xb1,
  TO_RISTRETTO_POINT: 0xb3,
  IF_THEN: 0x61,
  ELSE: 0x62,
  END_IF: 0x63,
} as const;

export class L1ScriptError extends Error {}

function hex32(name: string, value: string): Uint8Array {
  if (!/^[0-9a-fA-F]{64}$/.test(value)) throw new L1ScriptError(`${name} must be 32 bytes of hex`);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) out[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Unsigned LEB128, as `integer-encoding`'s `VarInt` writes a u64. */
export function encodeVarU64(value: number | bigint): Uint8Array {
  let v = BigInt(value);
  if (v < 0n || v > 0xffff_ffff_ffff_ffffn) throw new L1ScriptError('height out of u64 range');
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) byte |= 0x80;
    out.push(byte);
  } while (v !== 0n);
  return Uint8Array.from(out);
}

function decodeVarU64(bytes: Uint8Array, offset: number): { value: bigint; next: number } {
  let result = 0n;
  let shift = 0n;
  for (let i = offset; i < bytes.length && i < offset + 10; i += 1) {
    const byte = bytes[i];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, next: i + 1 };
    shift += 7n;
  }
  throw new L1ScriptError('truncated varint');
}

class ScriptWriter {
  private readonly bytes: number[] = [];
  op(code: number): this {
    this.bytes.push(code);
    return this;
  }
  height(code: number, height: number | bigint): this {
    this.bytes.push(code, ...encodeVarU64(height));
    return this;
  }
  key(hex: string, name: string): this {
    this.bytes.push(OP.PUSH_PUBKEY, ...hex32(name, hex));
    return this;
  }
  hash(hex: string, name: string): this {
    this.bytes.push(OP.PUSH_HASH, ...hex32(name, hex));
    return this;
  }
  hex(): string {
    return toHex(Uint8Array.from(this.bytes));
  }
}

export interface StockShaHtlc {
  /** SHA-256 of the 32-byte preimage the funder's wallet generated. */
  readonly hashHex: string;
  /** The recipient's (tariSeller's) wallet spend key: the claim branch's script key. */
  readonly claimKeyHex: string;
  /** From this height the funder's refund branch is live — and the claim branch stays live too. */
  readonly refundHeight: number;
  /** The funder's (xtmSeller's) one-sided spend key: the refund branch's script key. */
  readonly refundKeyHex: string;
}

/** `HashSha256 PushHash(h) Equal IfThen PushPubKey(K_B) Else CheckHeightVerify(H) PushPubKey(K_A) EndIf`. */
export function buildStockShaHtlc(htlc: StockShaHtlc): string {
  return new ScriptWriter()
    .op(OP.HASH_SHA256)
    .hash(htlc.hashHex, 'hash')
    .op(OP.EQUAL)
    .op(OP.IF_THEN)
    .key(htlc.claimKeyHex, 'claim key')
    .op(OP.ELSE)
    .height(OP.CHECK_HEIGHT_VERIFY, htlc.refundHeight)
    .key(htlc.refundKeyHex, 'refund key')
    .op(OP.END_IF)
    .hex();
}

/** Parses exactly the stock wallet's HTLC script; anything else is refused. */
export function parseStockShaHtlc(scriptHex: string): StockShaHtlc {
  if (!/^([0-9a-fA-F]{2})+$/.test(scriptHex)) throw new L1ScriptError('script is not hex');
  const bytes = Uint8Array.from(scriptHex.match(/../g)!.map((b) => parseInt(b, 16)));
  let i = 0;
  const expect = (code: number, what: string) => {
    if (bytes[i] !== code) throw new L1ScriptError(`not the stock HTLC: expected ${what} at byte ${i}`);
    i += 1;
  };
  const take32 = (what: string) => {
    if (i + 32 > bytes.length) throw new L1ScriptError(`truncated ${what}`);
    const v = toHex(bytes.slice(i, i + 32));
    i += 32;
    return v;
  };
  expect(OP.HASH_SHA256, 'HashSha256');
  expect(OP.PUSH_HASH, 'PushHash');
  const hashHex = take32('hash');
  expect(OP.EQUAL, 'Equal');
  expect(OP.IF_THEN, 'IfThen');
  expect(OP.PUSH_PUBKEY, 'PushPubKey');
  const claimKeyHex = take32('claim key');
  expect(OP.ELSE, 'Else');
  expect(OP.CHECK_HEIGHT_VERIFY, 'CheckHeightVerify');
  const { value, next } = decodeVarU64(bytes, i);
  i = next;
  expect(OP.PUSH_PUBKEY, 'PushPubKey');
  const refundKeyHex = take32('refund key');
  expect(OP.END_IF, 'EndIf');
  if (i !== bytes.length) throw new L1ScriptError('trailing bytes after the stock HTLC');
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new L1ScriptError('refund height out of range');
  return { hashHex, claimKeyHex, refundHeight: Number(value), refundKeyHex };
}

export interface PtlcScriptTerms {
  /** T = t·G, the adaptor point the Ootle escrow's claim pre-signature is encrypted under. */
  readonly adaptorPointHex: string;
  /** SHA-256 of the xtmSeller's pre-image. The gate keeps the tariSeller from swapping before he has funded. */
  readonly preimageHashHex: string;
  /** K_Sb: the tariSeller's script key (swap branch). */
  readonly swapKeyHex: string;
  /** K_Sa: the xtmSeller's script key (refund branch). */
  readonly refundKeyHex: string;
  /** h1: the swap branch is valid strictly below this height, the refund branch from it. */
  readonly closeHeight: number;
}

/**
 * The RFC-0310 point-time-lock without its lapse path:
 * `CheckHeight(h1) LtZero IfThen ToRistrettoPoint PushPubKey(T) EqualVerify HashSha256 PushHash(H) EqualVerify
 *  PushPubKey(K_Sb) Else PushPubKey(K_Sa) EndIf`.
 * Swap input stack: [pre_image, t] (t on top). Refund input stack: empty.
 */
export function buildPtlcScript(terms: PtlcScriptTerms): string {
  return new ScriptWriter()
    .height(OP.CHECK_HEIGHT, terms.closeHeight)
    .op(OP.LT_ZERO)
    .op(OP.IF_THEN)
    .op(OP.TO_RISTRETTO_POINT)
    .key(terms.adaptorPointHex, 'adaptor point')
    .op(OP.EQUAL_VERIFY)
    .op(OP.HASH_SHA256)
    .hash(terms.preimageHashHex, 'pre-image hash')
    .op(OP.EQUAL_VERIFY)
    .key(terms.swapKeyHex, 'swap key')
    .op(OP.ELSE)
    .key(terms.refundKeyHex, 'refund key')
    .op(OP.END_IF)
    .hex();
}

export interface Rfc0310AsWrittenTerms extends PtlcScriptTerms {
  readonly refundPointHex: string;
  readonly lapseHeight: number;
}

/** RFC-0310 as written (reference only — not used to settle): swap below h1, refund in [h1, h2), lapse from h2. */
export function buildRfc0310AsWritten(terms: Rfc0310AsWrittenTerms): string {
  return new ScriptWriter()
    .op(OP.TO_RISTRETTO_POINT)
    .height(OP.CHECK_HEIGHT, terms.closeHeight)
    .op(OP.LT_ZERO)
    .op(OP.IF_THEN)
    .key(terms.adaptorPointHex, 'adaptor point')
    .op(OP.EQUAL_VERIFY)
    .op(OP.HASH_SHA256)
    .hash(terms.preimageHashHex, 'pre-image hash')
    .op(OP.EQUAL_VERIFY)
    .key(terms.swapKeyHex, 'swap key')
    .op(OP.ELSE)
    .height(OP.CHECK_HEIGHT, terms.lapseHeight)
    .op(OP.LT_ZERO)
    .op(OP.IF_THEN)
    .key(terms.refundPointHex, 'refund point')
    .op(OP.EQUAL_VERIFY)
    .key(terms.refundKeyHex, 'refund key')
    .op(OP.ELSE)
    .key(terms.adaptorPointHex, 'adaptor point')
    .op(OP.EQUAL_VERIFY)
    .key(terms.swapKeyHex, 'swap key')
    .op(OP.END_IF)
    .op(OP.END_IF)
    .hex();
}
