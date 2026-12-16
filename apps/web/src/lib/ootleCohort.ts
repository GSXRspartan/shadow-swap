/**
 * Which Ootle release cohort an indexer belongs to, and what that implies.
 *
 * WHY THIS EXISTS
 *
 * Every Ootle minor release since v0.46 changed what the indexer puts on the wire,
 * and v0.48.0 (2026-10-29) and v0.49.0 (2026-11-02) were TESTNET RESETs:
 *
 *   - v0.46.x  `POST /substates/fetch` entries are `{ version, substate: <SubstateValue JSON> }`.
 *   - v0.47.x  `GET /substates/{id}` answers `{ version, state: { up: { substate: <JSON> } }, verified }`.
 *   - v0.48.x  every engine value is its CBOR encoding, base64 in JSON:
 *              batch entries are `{ version, value: "<base64>" }`, receipts are
 *              `[address, "<base64>"]`, and `state.up.substate` is a base64 string.
 *              Esmeralda's protocol history collapses to a fresh V0 genesis, every
 *              validator/indexer/wallet database restarts, and templates must be
 *              REPUBLISHED (`crates/engine_types/src/protocol_version.rs` at
 *              `6a25dbc`). The public indexers move to `esme-indexer-{a,b}.ootle.tari.com`.
 *
 *   - v0.49.x retains the CBOR/base64 transport but starts a new Esmeralda generation.
 *   - v0.50.1 retains that v0.49-reset CBOR/base64 transport. This was read from both
 *              official Esmeralda indexers on 2026-11-07: `/info`, template catalogue,
 *              and `/substates/fetch` all preserve their v0.49 field shapes.
 *
 *   - v0.51.0 (2026-11-08, Esmeralda) is a same-generation engine upgrade, NOT a reset:
 *              epoch continued (12970) and the CBOR/base64 transport is unchanged. The
 *              cohort therefore stays V049_RESET and the wire format stays CBOR_VALUES;
 *              only the verified-version ceiling moves. Existing V2 templates and
 *              component addresses remain addressable (verified live against the
 *              upgraded indexers: /info, /transaction-receipts, /substates/fetch).
 *
 *   - v0.52.x was accepted the same way (same generation, live-verified).
 *
 *   - v0.55.0 (2026-11-20, Esmeralda) is likewise a SAME-GENERATION upgrade, NOT a reset:
 *              both official indexers report version 0.55.0, network "esmeralda",
 *              network_byte 38, epoch 13268; `/substates/fetch` still answers
 *              `{ version, value: "<base64 CBOR>" }`; and the receipt-verified Pool v2
 *              component (`component_5c554ab7…`, the esmeralda@v049 registry seed) still
 *              exists at substate version 0 with the SAME ABI method list decoded from
 *              its own state (add_liquidity, add_liquidity_exact, get_pool_balance(s),
 *              locked_lp_supply, lp_resource, lp_total_supply, remove_liquidity, swap).
 *              The wire format stays CBOR_VALUES and the generation stays V049_RESET.
 *              0.53.x and 0.54.x were never observed by this build and stay REFUSED.
 *              Per-entry shape enforcement below still refuses any value whose encoding
 *              disagrees with this cohort, so this acceptance authorises READS ONLY —
 *              it changes no signing path and no template ABI assumption.
 *
 *   - v0.57.0 (2026-12-15, Esmeralda) PROVISIONAL same-generation acceptance:
 *              Evidence basis — epoch continuity and wire-format observation only:
 *              both official indexers (`esme-indexer-{a,b}.ootle.tari.com`) reported
 *              version 0.57.0, network "esmeralda", network_byte 38, epoch 13896;
 *              epoch 13896 is continuous from v0.55's epoch 13268, with no genesis
 *              reset between them. `/substates/fetch` returned
 *              `{ version, value: "<base64 CBOR>" }` unchanged from v0.49/v0.55,
 *              confirming the wire format remains CBOR_VALUES.
 *              Evidence NOT yet obtained: (a) a Tari v0.57 release-notes / changelog
 *              review to confirm no undocumented network-breaking change; (b) independent
 *              confirmation from the Tari network team. Until one of those is done this
 *              acceptance is PROVISIONAL and restricted to exactly 0.57.0 (patch guard
 *              below). v0.57.1+ are refused; v0.56.x was never observed and stays REFUSED.
 *              Internal engine change in v0.57: `PublishedTemplateMetadata` gains a new
 *              optional CBOR field `metadata_hash` (minicbor field index #4); the
 *              pinned ootle-wasm-bor v0.49.2 decoder uses minicbor's unknown-field
 *              skip behaviour and transparently ignores the new field — template
 *              substate decodes remain backward-compatible.
 *              Catalogue entries (`/templates/catalogue`) do not expose `metadata_hash`
 *              at the JSON level; no change to `TemplateCatalogueEntry` is required.
 *              Per-entry shape enforcement below still refuses any value whose encoding
 *              disagrees with this cohort, so this acceptance authorises READS ONLY —
 *              it changes no signing path and no template ABI assumption.
 *
 * A client that guesses the format reads a CBOR receipt (a string) as "not a receipt",
 * skips it, and reports a deployed protocol as EMPTY. That is a silent false negative,
 * and it is exactly what the pre-v0.48 discovery code did. So the format is derived
 * from the endpoint's own reported version and then ENFORCED per entry: a value whose
 * shape disagrees with the declared cohort is refused, never coerced.
 *
 * The GENERATION matters for a different reason. Addresses do not survive a reset: a
 * component, template or vault recorded on pre-v0.48 Esmeralda names nothing on the
 * reset network. Every pinned address in this repository is therefore bound to the
 * generation it was observed on, and is only ever consulted against an indexer of
 * that same generation.
 *
 * An unknown version FAILS CLOSED. A newer minor has broken the wire format three
 * releases running; reading one this build has not been verified against would be a
 * guess about money-adjacent data.
 */

export type IndexerWireFormat =
  /** v0.41–v0.47: engine values are rendered as JSON by the indexer. */
  | 'JSON_VALUES'
  /** v0.48: engine values are CBOR, base64 in JSON, decoded client-side. */
  | 'CBOR_VALUES';

export type NetworkGeneration =
  /** Esmeralda as it ran up to and including v0.47.x (Protocol V2 from epoch 12220). */
  | 'PRE_V048_RESET'
  /** The network that starts over at the v0.48.0 reset (single V0 genesis). */
  | 'V048_RESET'
  /** The network that starts over again at the v0.49.0 Esmeralda reset. */
  | 'V049_RESET';

export interface IndexerCohort {
  /** The exact version string the endpoint reported. */
  readonly version: string;
  readonly major: number;
  readonly minor: number;
  readonly generation: NetworkGeneration;
  readonly wireFormat: IndexerWireFormat;
}

/** Human-readable range, used in refusals and in the documentation. */
export const SUPPORTED_INDEXER_RANGE = '0.41.x through 0.52.x, plus 0.55.x and 0.57.0 (same-generation, verified live 2026-12-15)';

/** The cohort this build's templates and engine tests are pinned to. */
export const PINNED_OOTLE_RELEASE = {
  tag: 'v0.50.1',
  commit: '0b3f364dd0eaff9997b08d722948619981b62ce7',
  published: '2026-11-06',
} as const;

const VERSION = /^v?(\d{1,4})\.(\d{1,4})(?:\.(\d{1,6}))?(?:[-+][0-9A-Za-z.+-]{0,64})?$/;

export type CohortClassification =
  | { readonly ok: true; readonly cohort: IndexerCohort }
  | { readonly ok: false; readonly reason: string };

/**
 * Classify a `GET /info` `version` value.
 *
 * Accepts `0.48.0`, `0.48.1`, `v0.47.0`, and pre-release/build suffixes on a known
 * minor (`0.48.0-rc.1`). Refuses anything else, including a missing value: the wire
 * format cannot be known without it.
 */
export function classifyIndexerVersion(version: unknown): CohortClassification {
  if (typeof version !== 'string' || version.trim() === '') {
    return { ok: false, reason: 'The endpoint did not report its software version, so the format of its replies cannot be established.' };
  }
  const text = version.trim();
  const match = VERSION.exec(text);
  if (match === null) {
    return { ok: false, reason: `The endpoint reported an unparseable version "${text.slice(0, 80)}".` };
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major === 0 && minor === 48) {
    return { ok: true, cohort: { version: text, major, minor, generation: 'V048_RESET', wireFormat: 'CBOR_VALUES' } };
  }
  if (major === 0 && minor === 49) {
    return { ok: true, cohort: { version: text, major, minor, generation: 'V049_RESET', wireFormat: 'CBOR_VALUES' } };
  }
  if (major === 0 && minor === 50) {
    return { ok: true, cohort: { version: text, major, minor, generation: 'V049_RESET', wireFormat: 'CBOR_VALUES' } };
  }
  if (major === 0 && minor === 51) {
    return { ok: true, cohort: { version: text, major, minor, generation: 'V049_RESET', wireFormat: 'CBOR_VALUES' } };
  }
  if (major === 0 && minor === 52) {
    return { ok: true, cohort: { version: text, major, minor, generation: 'V049_RESET', wireFormat: 'CBOR_VALUES' } };
  }
  // v0.55.0: verified same-generation on 2026-11-20 (see the module comment for the
  // live evidence). 0.53/0.54 were never observed and remain refused.
  if (major === 0 && minor === 55) {
    return { ok: true, cohort: { version: text, major, minor, generation: 'V049_RESET', wireFormat: 'CBOR_VALUES' } };
  }
  // v0.57.0 only: exactly this patch release was verified on-chain 2026-12-15.
  // 0.56.x was never observed and remains refused.
  // 0.57.1+ are refused until separately verified (extend the patch guard then).
  const patch = Number(match[3] ?? 0);
  if (major === 0 && minor === 57 && patch === 0) {
    return { ok: true, cohort: { version: text, major, minor, generation: 'V049_RESET', wireFormat: 'CBOR_VALUES' } };
  }
  if (major === 0 && minor >= 41 && minor <= 47) {
    return { ok: true, cohort: { version: text, major, minor, generation: 'PRE_V048_RESET', wireFormat: 'JSON_VALUES' } };
  }
  // Classify the refusal direction so the message is accurate:
  //   - Genuinely newer (>0.57): "newer than the verified range"
  //   - Genuinely older (<0.41): "older than the verified range"
  //   - In-range but not verified (0.53, 0.54, 0.56): "not within the verified range"
  //     These are skipped minor versions between accepted ones — not strictly newer or older.
  const direction =
    major > 0 || minor > 57 ? 'newer than' :
    minor < 41 ? 'older than' :
    'not within the verified range of';
  return {
    ok: false,
    reason: `The endpoint runs Ootle ${text}, which is ${direction} the range this build is verified against (${SUPPORTED_INDEXER_RANGE}). Its reply format is not assumed.`,
  };
}

export function describeGeneration(generation: NetworkGeneration): string {
  switch (generation) {
    case 'V049_RESET': return 'reset network (Ootle v0.49)';
    case 'V048_RESET': return 'reset network (Ootle v0.48)';
    case 'PRE_V048_RESET': return 'pre-reset network (Ootle ≤ v0.47)';
  }
}
