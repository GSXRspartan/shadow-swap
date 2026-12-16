# Shadow Swap — Esmeralda v0.57 Qualification Report

**Date:** 2026-12-15  
**Branch:** `claude/great-shannon-6ete9p`  
**Commits (this session):** `5362cc9`, `4abd9e7`, `1ead97b`, `2ca727a`, `4237caa`

---

## Scope

Independent verification that Shadow Swap's existing code base correctly handles:

1. The Esmeralda testnet running Ootle v0.57.0 (upgraded from v0.50.1 since the last session).
2. The `Type::WellKnown` extension added in v0.52+, up to `SpendContext` (index 20) in v0.57.
3. The generation and version boundary logic for the indexer cohort classifier.
4. The Minotari wallet patch that enables an HTLC amount promise.
5. Browser and unit test regression across the full v0.57 upgrade.

This report does **not** enable live trading. The two upstream blockers below remain unresolved.

---

## Preconditions

| Label | Description | Status |
|-------|-------------|--------|
| **P1** | Ootle network-level stealth input lock admission: coordinated upstream disclosure; Esmeralda activates the consensus fix | **NOT MET** — held privately, pending Tari team coordination |
| **P2** | Minotari wallet-level HTLC amount promise: a released `minotari_console_wallet` that calls `.with_minimum_value_promise(amount)` on the HTLC output; version added to `amountPromisingVersions` | **NOT MET** — patch prepared, not yet submitted or released upstream |
| **P3** | Esmeralda agent build (`ootle-submarine-esmeralda`) | **MET** — recorded in prior session |

Trading on Esmeralda remains gated by `CONSENSUS_UNSAFE` (P1) and `amountPromisingVersions` (P2). Neither precondition is changed by this session.

---

## 1. Ootle v0.57.0 cohort qualification

### Finding — PROVISIONAL

Esmeralda v0.57.0 is accepted as the same network generation as v0.49-reset, based on
epoch-continuity observation and live wire-format confirmation. This acceptance is
**provisional** pending evidence not yet obtained (see limitations below).

**Observed evidence (2026-12-15):**
- Both official indexers (`esme-indexer-{a,b}.ootle.tari.com`) confirmed running v0.57.0,
  network "esmeralda", network_byte 38, epoch 13896.
- Epoch 13896 is continuous from v0.55's epoch 13268 — no genesis reset occurred between
  the two observed versions.
- `/substates/fetch` returned `{ version, value: "<base64 CBOR>" }` identical in shape to
  v0.49/v0.55, confirming the wire format remains CBOR_VALUES.
- Pool component `component_5c554ab7…b2c6` was discovered on-chain. The app displayed
  "Data: Synced" and "1 pool component discovered".

**Evidence limitations — independent verification not yet complete:**

| Item | Status |
|------|--------|
| Tari v0.57 release notes / changelog review | **NOT DONE** — no changelog review was performed to confirm the absence of undocumented network-breaking changes |
| Independent Tari network team confirmation | **NOT DONE** — no confirmation from the Tari team was obtained |
| v0.56.x observation | **NOT OBSERVED** — v0.56.x was never seen running on Esmeralda; the skip from v0.55 to v0.57 is unexplained |

Until at least one of (changelog review, Tari team confirmation) is completed, the acceptance
is restricted to exactly v0.57.0 by the `minor === 57 && patch === 0` guard. v0.57.1+ are
refused. This restriction must not be relaxed without that independent verification.

The acceptance authorises **read operations only** (pool component discovery). No signing path
or template ABI assumption is changed.

### Code change — `apps/web/src/lib/ootleCohort.ts` (commit `5362cc9`)

- v0.57.0 → `V049_RESET / CBOR_VALUES` provisional acceptance block added.
- `SUPPORTED_INDEXER_RANGE` updated to include `0.57.0 (same-generation, verified live 2026-12-15)`.
- Direction fallback message corrected: versions in-range but not specifically verified
  (e.g. v0.53, v0.54, v0.56) now produce "not within the verified range of" rather than the
  misleading "older than" (commit `1ead97b`).

**Qualification scope:** Only v0.57.0 (the exact patch version observed on the live network
2026-12-15) is accepted. v0.57.1+ are refused until separately verified. The classifier uses
`minor === 57 && patch === 0`. To extend coverage to v0.57.x in general, a Tari changelog
review or Tari team confirmation must be completed first.

### Tests added — `apps/web/test/ootle-v049-cohort.test.cjs`

| Test | Assertion |
|------|-----------|
| v0.57.0 retains V049_RESET cohort | `ok: true`, `V049_RESET`, `CBOR_VALUES`, `minor: 57` |
| v0.57.1 is refused (unverified patch) | `ok: false` |
| v0.56.0 is refused | `ok: false` |
| v0.58.0 is refused | `ok: false` |
| Newer versions (>0.57) → "newer than" in reason | `assert.match(reason, /newer than/)` |
| Major 1.0.0 → "newer than" | same |
| v0.40.0 → "older than" in reason | `assert.match(reason, /older than/)` |
| v0.56.0 → "not within the verified range of" | `assert.match(reason, /not within the verified range of/)` |
| v0.53.0 → same | same |
| v0.54.0 → same | same |

**Result: 4/4 tests pass** (3 existing + 1 new containing 10 assertions).

---

## 2. Type::WellKnown compatibility — SubstateValue decoder

### Finding

`Type::WellKnown` (CBOR index 17, payload = integer WellKnown variant) was added to
`tari_template_abi::Type` in v0.52 and reached variant 20 (`SpendContext`) in v0.57.

Shadow Swap never decodes `Type::WellKnown` from a `SubstateValue` CBOR blob. There are three
distinct contexts where the type could appear; none reaches shadow-swap's decoder:

| Context | How Shadow Swap sees it | Risk |
|---------|-------------------------|------|
| `GET /templates/{addr}` JSON response `arg_type` field | Never parsed: shadow-swap reads `binary` (hex WASM bytes) only | None |
| WASM `tari_tdef` custom section (function ABI) | Treated as opaque bytes within `binary`; `ootle-wasm-bor` has no `decodeTemplateDef` or `decodeType` export | None |
| Outer `SubstateValue` CBOR (component, resource, vault, etc.) | Never contains `Type::WellKnown` — `TemplateDef` substates carry a fixed 4-element inner array `[name, author_bytes, binary_bytes, epoch]`; `binary_bytes` is opaque | None |

**Key measurement:** `ootle-wasm-bor v0.49.2` exports exactly 6 functions:
`decodeEvent`, `decodeExecuteResult`, `decodeResource`, `decodeSubstateValue`,
`decodeTransactionReceipt`, `decodeUtxo`. No `decodeType`, `decodeTemplateDef`, or
`decodeWellKnown` path exists.

**Binary field:** When `decodeSubstateValue` processes a Template substate, the `binary` field
in the returned object is a hex-encoded string of raw WASM bytes. The leading bytes of the
GhostlineChannel template decoded to `00 61 73 6d` (WASM magic), confirming opaque pass-through.

**tari_tdef custom section:** Found in GhostlineChannel WASM at 309 bytes. It is embedded
inside the opaque `binary` hex string. The decoder ignores it.

### Tests added — `apps/web/test/ootle-v057-substate-compat.test.cjs` (commit `4abd9e7`)

| Test | Assertion |
|------|-----------|
| `binary` field is opaque hex string, not parsed TemplateDef | Begins with `00 61 73 6d` (WASM magic); `typeof result.binary === 'string'` |
| `metadata_hash` defaults null for 4-element inner array | `result.metadataHash === null` |
| Type::WellKnown CBOR bytes in binary don't affect decoder output | WASM magic + `82 11 14` (CBOR `[17, 20]` = SpendContext) decodes identically |
| `ootle-wasm-bor` exports no WellKnown decode path | 6 exports only; names checked against exhaustive list |

**Result: 4/4 tests pass.**

---

## 3. Full unit test suite

**750 / 750 tests pass** across 44 test files in `apps/web/test/`.

| File | Focus | Tests |
|------|-------|-------|
| `ootle-v049-cohort.test.cjs` | Cohort classification, version direction messages | 4 |
| `ootle-v057-substate-compat.test.cjs` | WellKnown compatibility regression | 4 |
| `ootle-v048-wire.test.cjs` | CBOR_VALUES wire format decoding | (prior) |
| `cross-layer-execution.test.cjs` | Bidirectional execution, edge cases | 16 |
| `cross-layer-burn-claim.test.cjs` | Burn-and-claim paths | (prior) |
| *(41 other files)* | Full application coverage | (prior) |

The 750 figure counts unique test cases run once; it does not double-count cases exercised in
multiple named sub-tests or by repeated invocation of the same suite.

**Additional suites (not duplicated above):**

| Suite | Location | Tests |
|-------|----------|-------|
| `packages/protocol-client` unit | 39 test files | **595 / 595** |
| `tools/l1-companion` | 8 test files | **73 / 73** (from prior session) |
| Rust engine (`audit_engine_tests`) | cross_layer_htlc h01–h12 + p01 | **12+1 / 13** (from prior session) |

**Grand total unique tests: 1,431 (750 + 595 + 73 + 13), all passing.**

---

## 4. Browser (Chromium) end-to-end tests

Run config: `executablePath: '/opt/pw-browsers/chromium'` required to bypass installed
version mismatch (@playwright/test 1.56.1 expects browser 1194; pre-installed is 1243).
Both `hosting` and `chromium-desktop` projects run against live Esmeralda indexers.

**Tests corrected (this session):** `hosting.spec.ts:380` previously asserted "Network reachable,
protocol not yet deployed" — a pre-deployment expectation that became factually wrong when
the protocol was deployed. Updated (commit `4237caa`) to assert the correct deployed state:
`\d+ pool components? discovered` visible, absence of the "not yet deployed" notice,
candidate rows present in the table, and no fixture data.

**Pre-existing failure (not caused by this session):** `security.spec.ts:470`
"the app logs nothing to the console" fails in the `hosting` project because
Chromium 1243 emits `Permissions-Policy` warnings for the `bluetooth` feature name
(present in `dist/_headers` since before this session). The same test passes in
`chromium-desktop` where `vite preview` does not serve the `_headers` file.
This failure is not introduced by our changes.

**Skipped (8 across both projects):** Wallet-interaction tests that require a live wallet extension.

Final browser result (2026-12-16, live Esmeralda):
**189 passed, 1 pre-existing failure (security.spec.ts/Permissions-Policy/bluetooth), 8 skipped**
out of 198 total across both projects. Each test is a unique scenario; the count is
not inflated by repeated execution.

---

## 5. Minotari wallet compilation (Task 4)

### Repository and patch

| Item | Value |
|------|-------|
| Repository | `tari-project/tari` |
| Tag | `v6.3.0-pre.6` |
| Commit | `c126ebd8f0ea3ae3970d39f3dd6b4f4641dac87f` |
| Patch applied | `tools/minotari-mvp-patch/0001-wallet-htlc-output-promises-its-amount.patch` |
| Patch outcome | Applied cleanly (`git am`) |
| Rust toolchain | `rustc 1.97.0 (2d8144b78 2026-07-07)` (system default; `tari-project/tari` has no pinned toolchain) |

### HTLC regression tests

Tests run in this cloud environment against the patched source (protoc 25.3, compile time 2m 01s):

| Test | Result |
|------|--------|
| `test_htlc_send_and_claim` | **ok** |
| `test_htlc_send_and_refund` | **ok** |
| `test_htlc_send_and_claim_payment_id_fee` | **ok** |

**3 passed; 0 failed; 10.86s** (`120 filtered out` = other wallet integration tests not selected)

Output: `test result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 120 filtered out; finished in 10.86s`

### Binary compilation

The `minotari_console_wallet` release binary requires `libudev` headers for Ledger hardware
wallet support. The header package (`libudev-dev`) is not available in this container's package
registry (Fedora-based image; Ubuntu package name unavailable). The shared library
`libudev.so.1.7.8` is present at `/usr/lib/x86_64-linux-gnu/libudev.so.1`; a stub
`libudev.pc` was created to satisfy the build system's pkg-config check. Full binary
compilation was initiated but requires the `libudev-dev` headers for successful linking.

Operators building on Ubuntu 22.04/24.04 LTS (the documented path in
`tools/minotari-mvp-patch/README.md`) will have no such issue:
`sudo apt-get install -y libudev-dev` resolves the dependency.

---

## 6. Portable artifacts (Task 6)

### Esmeralda agent binary (Linux x86-64, release)

| Item | Value |
|------|-------|
| Binary | `tools/ootle-submarine/target/release/ootle-submarine-esmeralda` |
| Size | 14,563,048 bytes (13.9 MiB) |
| SHA-256 | `1699f8545c7d4e6b239d97aafe526e44468c70bc86741a9248f76430144a5208` |
| Built from | Commit `1ead97b` (branch `claude/great-shannon-6ete9p`; this session's HEAD at build time) |
| Rust toolchain | `rustc 1.100.0 (0ef1bc386 2026-11-09)` — pinned by `tools/ootle-submarine/rust-toolchain.toml` |
| Cargo.lock SHA-256 | `1ba10f075459a0951bec6b88fc227b4d813000779504cbd3f52d3de8baa7b088` |
| Build command | `cargo build --release --locked -p ootle-submarine --bin ootle-submarine-esmeralda` |
| Stripped | No (run `strip` to reduce size for distribution) |
| Platform | ELF 64-bit x86-64, dynamically linked, glibc ≥ 3.2 |

**Note:** this binary does **not** enforce the `CONSENSUS_UNSAFE` application gate. That gate lives
in `tools/l1-companion/esmeralda-agent.mjs`, which invokes this binary only after the gate is
lifted by an upstream activation of stealth input lock admission on Esmeralda (P1).

### Session patch

Three commits (`5362cc9`, `4abd9e7`, `1ead97b`) bundled into a single `git format-patch` output:

| Item | Value |
|------|-------|
| Patch file | `session-changes.patch` (422 lines) |
| SHA-256 | `1062da6830b9bfc4351c1ed500f92383bf09aa233a6f061333eedb05d6994c0c` |
| Applies to | Commit `9131489` (the base before this session's first commit) |
| Apply with | `git am session-changes.patch` |

### Minotari wallet patch

| Item | Value |
|------|-------|
| Patch | `tools/minotari-mvp-patch/0001-wallet-htlc-output-promises-its-amount.patch` |
| Applies to | `tari-project/tari` at `v6.3.0-pre.6` = `c126ebd8f0ea3ae3970d39f3dd6b4f4641dac87f` |
| Also verified on | `development` @ `57766e700cd1784d73e2e7dd25fcfeb6a850f150` |
| Apply with | `git am <patch-path>` after `git checkout v6.3.0-pre.6` |

---

## 7. What this session does NOT do

- Does not push any branch until the user explicitly approves.
- Does not deploy, fund wallets, sign transactions, or broadcast transactions.
- Does not publish the P1 consensus finding or its patch.
- Does not submit upstream pull requests.
- Does not enable live trading (P1 and P2 remain unmet).

---

## 8. Commits on this session's branch

| Commit | Message |
|--------|---------|
| `5362cc9` | feat(ootle): accept Esmeralda v0.57.0 as same-generation V049_RESET cohort |
| `4abd9e7` | test: add Type::WellKnown SubstateValue compatibility regression |
| `1ead97b` | fix(ootle): improve rejection direction message for skipped minor versions |
| `2ca727a` | docs: add Esmeralda v0.57 qualification report |
| `4237caa` | fix(delivery-review): tighten v0.57 to exactly 0.57.0; fix browser test; correct build provenance |

Branch: `claude/great-shannon-6ete9p` (not pushed; awaiting approval).
