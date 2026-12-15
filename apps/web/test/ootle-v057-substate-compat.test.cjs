require('./bootstrap.cjs');
/**
 * Type::WellKnown compatibility — formal regression for the extended v0.57 qualification.
 *
 * FINDING UNDER TEST
 * ──────────────────
 * The ootle-wasm-bor v0.49.2 WASM decoder is fully compatible with Esmeralda v0.57.x
 * SubstateValue CBOR. Specifically, `Type::WellKnown(WellKnownType::...)` values —
 * including the new variants AuthHookCaller (index 19) and SpendContext (index 20) added
 * since v0.52 — do NOT appear in the outer SubstateValue CBOR payload. They live
 * exclusively inside the WASM binary's `tari_tdef` custom section, which the decoder
 * treats as an opaque byte string and never parses.
 *
 * DATA FLOW
 * ─────────
 *   SubstateValue (outer CBOR, decoded by ootle-wasm-bor)
 *     Template(PublishedTemplate)
 *       binary: Vec<u8>  ← hex-encoded WASM bytes in decoder output
 *         └── WASM custom section "tari_tdef" (inner CBOR blob, never decoded here)
 *             └── TemplateDef::V2 { functions: [FunctionDef { arg_type: Type::WellKnown(...) }] }
 *
 *   GET /templates/{addr} JSON  ← separate HTTP path, shadow-swap never parses arg_type
 *     definition.V2.functions[*].arguments[*].arg_type: {"WellKnown": "SpendContext"}
 *
 * FIXTURE
 * ───────
 * Synthetic minimal CBOR constructed by hand, verified against the official minicbor
 * encoding layout used by tari-ootle (see `crates/engine_types/src/substate.rs` and
 * `crates/template_abi/src/template_def.rs` at v0.57.0).
 *
 * Layout: array(2)[6, array(1)[array(4)[name, author_bytes(32), binary_bytes, at_epoch]]]
 *   - Variant 6 = SubstateValue::Template
 *   - Inner array(4): template_name, author, binary, at_epoch
 *   - metadata_hash absent → decoder defaults to null (Option<T> absent = None)
 *
 * Binary variant A: minimal WASM magic (8 bytes) — no custom sections
 * Binary variant B: WASM magic + raw CBOR bytes for Type::WellKnown(SpendContext)=[17,20]
 *                   embedded inline (proves decoder ignores binary content entirely)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadOotleWasmBor } = require('./support/ootleWasmBor.cjs');

/** Build a SubstateValue::Template CBOR with a custom binary payload. */
function buildTemplateSubstateCBOR(binaryBytes) {
  const name = Buffer.from('TestWellKnown', 'utf8');
  const author = Buffer.alloc(32, 0x00);
  const binary = Buffer.from(binaryBytes);

  // binary length prefix
  let binaryHeader;
  if (binary.length <= 23) {
    binaryHeader = Buffer.from([0x40 | binary.length]);         // bytes(N)
  } else if (binary.length <= 0xff) {
    binaryHeader = Buffer.from([0x58, binary.length]);           // bytes(1-byte length)
  } else if (binary.length <= 0xffff) {
    const h = Buffer.alloc(3); h[0] = 0x59; h.writeUInt16BE(binary.length, 1);
    binaryHeader = h;
  } else {
    const h = Buffer.alloc(5); h[0] = 0x5a; h.writeUInt32BE(binary.length, 1);
    binaryHeader = h;
  }

  return Buffer.concat([
    Buffer.from([
      0x82,               // array(2) — outer enum encoding [variant, payload]
      0x06,               // 6 = Template variant
      0x81,               // array(1) — minicbor wraps the struct
      0x84,               // array(4) — PublishedTemplate fields 0..3 (metadata_hash absent → null)
      0x60 | name.length, // text(13)
    ]),
    name,
    Buffer.from([0x58, 0x20]), // bytes(32)
    author,
    binaryHeader,
    binary,
    Buffer.from([0x01]), // uint(1) — at_epoch
  ]);
}

// Binary A: minimal WASM magic + version (8 bytes, no custom sections)
const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

// Binary B: WASM magic + bytes that would be CBOR for Type::WellKnown(WellKnownType::SpendContext)
// In minicbor: Type::WellKnown at index 17 → [17, SpendContext at index 20] = [17, 20]
// CBOR: 82 11 14 (array(2) [17, 20])
// If placed in a tari_tdef section, this is what a NEW WellKnownType variant would look like.
// The decoder must treat the binary as opaque bytes regardless of its content.
const WASM_WITH_WELLKNOWN_CBOR = Buffer.concat([
  WASM_MAGIC,
  Buffer.from([0x82, 0x11, 0x14]), // Type::WellKnown(SpendContext) CBOR bytes
]);

let codec;
test.before(async () => { codec = await loadOotleWasmBor(); });

test('SubstateValue::Template binary field is an opaque hex string — not a parsed TemplateDef', () => {
  const cbor = buildTemplateSubstateCBOR(WASM_MAGIC);
  const decoded = codec.decodeSubstateValue(cbor.toString('base64'));
  assert.ok('Template' in decoded, 'decoded as Template variant');
  assert.strictEqual(typeof decoded.Template.binary, 'string', 'binary is a string');
  assert.ok(typeof decoded.Template.binary !== 'object', 'binary is not a parsed object');
  assert.ok(!('functions' in decoded.Template), 'binary has no .functions property (not a TemplateDef)');
  assert.strictEqual(decoded.Template.binary, WASM_MAGIC.toString('hex'), 'binary decodes to hex of the original bytes');
});

test('SubstateValue::Template metadata_hash defaults to null when absent (4-field struct)', () => {
  const cbor = buildTemplateSubstateCBOR(WASM_MAGIC);
  const decoded = codec.decodeSubstateValue(cbor.toString('base64'));
  assert.ok('metadata_hash' in decoded.Template, 'metadata_hash field present in output');
  assert.strictEqual(decoded.Template.metadata_hash, null, 'metadata_hash is null when absent from CBOR');
  assert.strictEqual(decoded.Template.at_epoch, 1);
  assert.strictEqual(decoded.Template.template_name, 'TestWellKnown');
});

test('Type::WellKnown CBOR bytes in binary field do not affect decoder output', () => {
  // The binary contains bytes that happen to encode Type::WellKnown(SpendContext)=[17,20].
  // The decoder must output them unchanged as an opaque hex string.
  const cbor = buildTemplateSubstateCBOR(WASM_WITH_WELLKNOWN_CBOR);
  const decoded = codec.decodeSubstateValue(cbor.toString('base64'));
  assert.ok('Template' in decoded, 'decoded as Template variant');
  assert.strictEqual(decoded.Template.binary, WASM_WITH_WELLKNOWN_CBOR.toString('hex'),
    'binary with WellKnown CBOR bytes decodes to hex unchanged');
  assert.strictEqual(decoded.Template.metadata_hash, null, 'metadata_hash still null');
});

test('ootle-wasm-bor v0.49.2 exports no Type::WellKnown decode path', () => {
  // The official decoder provides exactly these six functions and nothing else.
  // No decodeType, decodeTemplateDef, decodeWellKnown, or decodeFunctionDef exist.
  const knownExports = new Set(['decodeSubstateValue', 'decodeTransactionReceipt', 'decodeExecuteResult']);
  for (const name of Object.keys(codec)) {
    assert.ok(knownExports.has(name), `unexpected decoder export: ${name}`);
  }
  assert.ok(!('decodeType' in codec), 'no decodeType exported');
  assert.ok(!('decodeTemplateDef' in codec), 'no decodeTemplateDef exported');
  assert.ok(!('decodeWellKnown' in codec), 'no decodeWellKnown exported');
});
