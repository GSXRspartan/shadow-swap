# CrossLayerHtlc: reproducible publication package (Esmeralda)

**Status:** prepared, **not published**. Publication spends testnet funds and creates a permanent
template, so it requires explicit human authorisation (`--submit --i-have-authorisation`).

## 1. Source identity

| Item | Value |
|---|---|
| Source | `templates/cross_layer_htlc/src/lib.rs` (this branch) |
| Template name | `CrossLayerHtlc` |
| Dependencies | `tari_template_lib`, `tari_template_abi` @ tari-ootle `0b3f364dd0eaff9997b08d722948619981b62ce7` (v0.50.1), resolved by the committed `templates/cross_layer_htlc/Cargo.lock` (`--locked`) |
| Toolchain | Rust **1.97.1**, `wasm32-unknown-unknown` |
| Profile | `opt-level = "z"`, `lto = true`, `panic = "abort"`, plus `--config profile.release.strip="symbols"` |
| Host-path independence | `--remap-path-prefix` for the checkout and `CARGO_HOME` (`tools/build-templates.sh`) |

## 2. Reproducible artifact

```bash
rustup toolchain install 1.97.1 --profile minimal --target wasm32-unknown-unknown
TEMPLATE_OUT_DIR=$PWD/artifacts tools/build-templates.sh --check
```

| Item | Value |
|---|---|
| sha256 (stripped, Linux) | `dd9d49f50b7496aafa04c907756252868ec239a9c98db73522ca3f7363c626c8` |
| Size | 138,649 bytes |
| Manifest | `templates/WASM_SHA256SUMS.v0501.linux` |
| Reproduced | byte-identical across two fresh builds (`tools/build-templates.sh --write` then `--check`) and from a second checkout path (2026-11-29) |

**Why a new manifest.** The committed `templates/WASM_SHA256SUMS.v0501` did not reproduce in any
second environment (audit P7-M1). Its build also did not strip custom sections, and the engine's
**publication** path refuses any custom section except `tari_tdef`
(`engine/src/wasm/module.rs`, `reject_disallowed_custom_sections`). This was observed directly:
the unstripped artifact fails admission with `DisallowedCustomSection { name: "name" }`.
`tools/build-templates.sh` now strips, as upstream's own template compiler does, and checks
against the Linux manifest. The old manifest is kept unchanged for provenance.

## 3. ABI (from the engine's own definition of the artifact; test p01)

```
fund               function (asset: Bucket, hash_lock: Hash32, claimant: RistrettoPublicKeyBytes, expires_at_epoch: u64, counterparty_leg: String) -> Component<CrossLayerHtlc>
claim              method   (preimage: Vec<u8>) -> Bucket
refund             method   () -> Bucket
terms              method   () -> HtlcTerms
revealed_preimage  method   () -> Option<Vec<u8>>
abi_version 0; template definition V2
```

Nothing else is callable: no admin, withdraw, upgrade or rules entry point. The test asserts the
exact set of five functions. The browser's instruction builder (`crossLayer/escrowCalls.ts`)
targets exactly these argument types, and the wire fixtures pin their encodings
(`instruction_wire_v048`: `PublicKey` ↔ `RistrettoPublicKeyBytes`, `Bytes` ↔ `Vec<u8>`).

## 4. What walletd actually publishes, and the address

`tari_walletd`'s `transactions.publish_template` runs `wasm-opt` (optimise for size, strip debug,
producers and target features) and publishes the **output**
(`applications/tari_walletd/src/services/wasm_optimizer.rs` at the pinned rev). If optimisation
fails it **silently publishes the input**. So the address is derived from bytes that are not the
artifact.

```
template_binary_hash = Blake2b-256 domain-separated ("com.tari.ootle.engine", label "Template") over the published bytes
template_address     = Blake2b-256 domain-separated ("com.tari.ootle.engine", label "Template") over (author_public_key ‖ template_binary_hash)
```

(`PublishedTemplateAddress::from_author_and_binary_hash`, `engine_types/src/published_template.rs`.)

`tools/template-publication` reproduces walletd's optimisation (same `wasm-opt` 0.116.1 and the
same passes), runs the engine's publication admission on the result, and prints both hashes:

```bash
(cd tools/template-publication && cargo +1.97.1 run --release -- ../../artifacts/cross_layer_htlc.wasm <author public key hex>)
```

| Item | Value (this environment) |
|---|---|
| walletd-equivalent published sha256 | `516bad5004b8dcb61db8763a6b1bb11289f9a3d486edf42c4d54900b432b3660` |
| Published size | 118,945 bytes |
| Admission | OK: `WasmModule::validate_code` accepts it; template `CrossLayerHtlc`, 5 callable functions |
| template_binary_hash | `ba3d6e18797845f5f903f86a1d01f0bd92233a557135110f9369e5a6cc404405` |
| template_address | depends on the publishing account's public key; printed by the tool when the key is given |

Derivation test vector (NOT an address to use): with author key `00…00` (32 zero bytes), the
tool prints `c8b48a7d92e710dde61333e61840e37f83408b687ea8a9c17e34adf9d3c0aa02`.

The input must be exactly the pinned artifact. Feeding the tool a different input yields different published bytes and therefore a different
address, which is why `publish-cross-layer-htlc.mjs` accepts only the pinned artifact. `publish-cross-layer-htlc.mjs` refuses any artifact
except the pinned one.

After publication, the address walletd reports **must equal** the predicted one. If it does not,
walletd's optimiser differs from the pinned one (or fell back to the input). Do not record the
address until the difference is explained.

## 5. Fees

Fees are not hardcoded; the dry run in step 2 of §6 is authoritative. For reference, observed
receipts on this network:

| Template | Bytes | Fee (µT) | Source |
|---|---|---|---|
| Pool (v0.42 generation) | 243,934 | 1,239,998 | `docs/ESMERALDA_V042_DEPLOYMENT.md` |
| FixedPriceListing (v0.42) | 196,726 | 929,645 | same |
| Pool V2 (v0.50.1) | — | 1,535,828 | `apps/web/src/services/protocolDeployment.ts` |

Fees scale with size. At 118,945 published bytes, expect roughly 0.7–1.1 M µT. The
guarded script's default ceiling is 3,000,000 µT, and the executor's hard maximum is 5,000,000 µT.

## 6. Publication and integration procedure (human operator)

1. **Build and verify** (§2). Run the engine suites:
   ```bash
   cargo +1.97.1 test --locked --manifest-path audit_engine_tests/Cargo.toml --test cross_layer_htlc
   CROSS_LAYER_HTLC_WASM=$PWD/artifacts/cross_layer_htlc.wasm cargo +1.97.1 test --locked \
     --manifest-path audit_engine_tests/Cargo.toml --test cross_layer_htlc_publication -- --nocapture
   ```
2. **Dry run.** Prints the fee; submits nothing.
   ```bash
   node tools/live-executor/publish-cross-layer-htlc.mjs --wasm artifacts/cross_layer_htlc.wasm
   ```
3. **Predict the address** with the publishing account's public key (§4).
4. **Publish, only with explicit authorisation.**
   ```bash
   node tools/live-executor/publish-cross-layer-htlc.mjs --wasm artifacts/cross_layer_htlc.wasm --submit --i-have-authorisation
   ```
   Confirm that the reported `templateAddress` equals step 3's prediction.
5. **Record it** in `apps/web/src/services/protocolDeployment.ts`, in the `ESMERALDA_V049` row:
   ```ts
   crossLayerHtlcTemplates: ['<64-hex template address>'],
   status: '… CrossLayerHtlc published <date>, tx <id>, fee <µT>, artifact sha256 <…>, published sha256 <…>.',
   ```
   Then:
   - `pnpm --filter @tari-ootle/web test`. `crossLayerAvailability` now returns
     `{ available: true }`, and `isTrustedCrossLayerTemplate` accepts escrows of this template
     only.
   - Add the receipt to `docs/acceptance/`.
6. **Run the live qualification** (`docs/CROSS_LAYER_QUALIFICATION.md` §5).

## 6a. The same artifact publishes to the same address on BOTH supported cohorts

`tools/template-compat-057` runs the **v0.57.0** engine's own publication admission
(`WasmModule::validate_and_load` — custom sections, module structure, the embedded
`TemplateDef`, the exports, and the branch-table cap added in v0.56) over the very bytes walletd
would publish, and derives the hashes with v0.57.0's own functions. Measured 2026-11-29:

| | v0.50.1 cohort (`tools/template-publication`) | v0.57.0 cohort (`tools/template-compat-057`) |
|---|---|---|
| Admission of the published bytes | OK | OK |
| Template name / callable surface | `CrossLayerHtlc` / claim, fund, refund, revealed_preimage, terms | identical |
| ABI | identical | identical |
| `template_binary_hash` | `ba3d6e18…` | `ba3d6e18…` |
| `template_address` (author `00…00`) | `c8b48a7d…` | `c8b48a7d…` |

**One artifact, one address, both cohorts.** The operator does not need to know which engine
version Esmeralda is running before building or publishing; the address is the same either way.
Execution semantics are now pinned on both as well (§6b).

## 6b. Behaviour (h01–h13) on BOTH cohorts, against the exact published bytes

Admission is not behaviour. The same test file (`audit_engine_tests/tests/cross_layer_htlc.rs`;
`audit_engine_tests_057/tests/` symlinks it) runs on each engine, in two modes: compiled from the one
`lib.rs`, and — with `CROSS_LAYER_HTLC_PUBLISHED_WASM` set — loading the exact walletd-optimised bytes
through that engine's own publication admission instead of compiling anything. Measured 2026-11-29:

| Engine | From source | Exact published bytes `516bad50…` |
|---|---|---|
| v0.50.1 (`0b3f364d`) | **13/13** | **13/13** |
| v0.57.0 (`015986c1`) | **13/13** | **13/13** |

Negative controls (so a pass cannot be vacuous): a wrong `CROSS_LAYER_HTLC_PUBLISHED_SHA256` fails
before anything runs, and a truncated WASM is refused by v0.57.0's admission. Upstream 0.56.0's
"read-only vault operations require scope" change is covered: `terms()` reads the escrow vault from
its own component, and h01–h13 call it.

## 7. Network compatibility

| Network or version | Status |
|---|---|
| Esmeralda `V049_RESET` generation (v0.50.1 cohort; repository accepted indexers up to 0.55 as the same generation) | Target. Built and engine-tested on this cohort. |
| **Ootle v0.57.0** (latest tag, 2026-11-27) | **Admission AND behaviour verified** (§6a, §6b): the published bytes pass v0.57.0's own publication path, derive the same address, and pass h01–h13 executed by the v0.57.0 engine. The template source now builds against BOTH cohorts, because the `with_upgrade_rule(UpdateRule::Locked)` call was removed — it was a no-op restating the default on v0.50.1 (`upgrade_rule` is initialised to `Locked`) and the method no longer exists on v0.57.0, where `create()` passes `Locked` itself and `rules_updater` also defaults to `Locked`. Immutability is therefore unchanged on both. |
| Mainnet | **Not qualified. Do not publish.** |
