# Cross-layer qualification report (2026-11-29)

**Scope.** Bidirectional, noncustodial exchange of Minotari L1 XTM and Ootle L2 TARI through two
hash-locked escrows:
- the `CrossLayerHtlc` template on L2;
- Minotari's SHA-256 atomic-swap script on L1.

No funds were moved, no template was published, and nothing touched mainnet. Every "live" item
below is a **command for a human operator**, not a claimed result.

## 1. Implemented

| Area | Where |
|---|---|
| Lifecycle, refund paths for every committed leg, partial-position safety | `packages/protocol-client/src/crossLayer/swapLifecycle.ts`, `swapRecovery.ts` |
| Transaction preparation for the L2 escrow (fund, claim, refund) | `crossLayer/escrowCalls.ts` |
| Execution of every action through a signing boundary; write-ahead `pending`; resume by wallet request id; UNKNOWN on ambiguous failure | `crossLayer/settlementExecutor.ts` |
| Revealed-secret recovery (current escrow state → verified cache → transaction body) and sealed custody of the unrevealed secret | `crossLayer/witnessRecovery.ts` |
| Settlement tied to this trade's own committed claim | `swapRecovery.confirmSettlement`; `reconcileSettlement` now requires it |
| Browser wallet port (durable `tari_createTransactionRequest` flow; Stealth input for native TARI), L2 chain port, sealed-secret import | `apps/web/src/services/crossLayerExecution.ts` |
| Browser L1-tip use: the companion's last read, used only upward-biased and while under 30 minutes old, never for an L1 action | `settlementExecutor.conservativeL1TipEstimate` |
| Market page: refresh from chain, execute the assessed action, export/import the record, companion command, public escrow-state export | `apps/web/src/components/CrossLayerMarketPanel.tsx` |
| L1 companion: loopback gRPC to the console wallet and base node, sealed file custody, CLI | `tools/l1-companion` |
| Deadline budget for the 10-confirmation policy | `swapRecovery.deadlineBudget` |
| Publication tooling: admission and ABI test, walletd-equivalent `wasm-opt` prediction, guarded publish script | `audit_engine_tests/tests/cross_layer_htlc_publication.rs`, `tools/template-publication`, `tools/live-executor/publish-cross-layer-htlc.mjs` |

### Each recovery action, traced to its signing boundary

Every row below goes through `executeAction` and is preceded by a fresh read.

| Action | Who | Prepared by | Signed and submitted by | Advances on (chain evidence) |
|---|---|---|---|---|
| FUND_L1 | L1 funder | `fundL1Htlc` (secret straight into sealed custody) | Minotari wallet `SendShaAtomicSwapTransaction` | output observed, hash lock and amount checked, 10 confirmations |
| FUND_L2 | L2 funder | `buildEscrowFund` after `fundingWindowCheck` | user's L2 wallet (request id, approval in wallet) | escrow component found, read `Funded` |
| CLAIM_L2 | L1 funder | `buildEscrowClaim`: hash, claimant, amount and ≥1 safety epoch checked before the secret is used | user's L2 wallet | escrow read `Claimed` and own claim tx `COMMITTED`, which gives `SETTLED` |
| CLAIM_L1 | L2 funder | revealed secret from `recoverRevealedWitness` (SHA-256-verified) | Minotari wallet `ClaimShaAtomicSwapTransaction` | output spent by own claim tx at 10 confirmations, which gives `SETTLED` (withdrawn on reorg) |
| REFUND_L2 | L2 funder | `buildEscrowRefund` (funder key, epoch ≥ expiry) | user's L2 wallet | escrow read `Refunded` |
| REFUND_L1 | L1 funder | tip ≥ the output's own script refund height | Minotari wallet `ClaimHtlcRefundTransaction` | output spent by own refund |

## 2. Synthetically qualified (deterministic, this environment)

| Suite | Result | What it proves |
|---|---|---|
| `cross_layer_execution.test.cjs` | 16/16 | Both directions end to end. Maker disappearance, lost secret, near-expiry claim refusal, duplicate clicks or reloads, ambiguous failure, reorg before L2 funding, reorg of an L1 settlement, wrong ids, unrelated deposits, stale and duplicate observations, witness recovery through an indexer outage plus pruned history, sealed custody, deadline budget. |
| `cross_layer_recovery.test.cjs` | 23/23 | Exhaustive no-trap sweep; observation reducers; partial positions. |
| `cross_layer_lifecycle.test.cjs` | 9/9 | Including the strengthened settlement-evidence test. |
| `apps/web/test/cross-layer-execution.test.cjs` | 4/4 | Exact instructions the wallet approves; Stealth path; request → approval → one broadcast; malformed or declined replies; sealed-secret import. |
| `tools/l1-companion` (`npm test`) | 5/5 | Exact gRPC fields against an in-process wallet and base node built from the vendored upstream protos; output observation; CLI fund → refund; claim from exported escrow state → settle at depth; forged state refused; mainnet refusal. |
| Engine `cross_layer_htlc` h01–h12 | 12/12 | Contract behaviour, including h11 (no disclosure before a successful claim) and h12 (revealed preimage is current state and survives later activity). |
| Engine `cross_layer_htlc_publication` p01 | 1/1, run on the stripped reproducible artifact | The stripped reproducible artifact passes the engine's publication admission; ABI and callable surface pinned. |

### Contract properties (engine-verified, v0.50.1 cohort)

| Property | Evidence |
|---|---|
| Participant binding: only the claimant claims, only the funder refunds | h03 |
| Exact amounts and assets | h09, h07 |
| Hash-lock correctness: SHA-256, byte-identical to L1 | h02, h08 |
| Funding deadline in the future; claim strictly before, refund at or after (disjoint) | h04, h05, h07 |
| Settles exactly once (no duplicate claim or refund) | h06, h12 |
| No operator custody: `OwnerRule::None`, upgrade `Locked`, callable surface exactly 5 functions | template; p01 asserts the surface |
| No premature secret disclosure | h11 (contract); `buildEscrowClaim` plus `CLAIM_L2_SAFETY_EPOCHS` (client: a claim that could fail at expiry is never broadcast) |
| Reliable settlement recovery: preimage in current state | h01, h12 |
| Reorganisation handling | L2 is BFT-final; L1 reorgs are handled client-side (`applyL1Observation`, `confirmSettlement`) |

### Confirmation policy versus every deadline (`deadlineBudget`)

Times in seconds, from consensus timing constants. The L1 window already subtracts the maximum
10-block funding-wallet sync gap.

| Network | Total L2 window | Wait 10 confirmations | Fund L2 and finalise | Claim safety epoch | Left to claim | Claim margin | Observe reveal | L1 claim to depth | Slack |
|---|---|---|---|---|---|---|---|---|---|
| Esmeralda | 9600 | 300 | 2400 | 2400 | **4500** | 11700 | 2400 | 300 | **9000** |
| Mainnet | 43200 | 1200 | 7200 | 7200 | **27600** | 42000 | 7200 | 1200 | **33600** |

## 3. Live testnet qualified

**None in this session.** Earlier sessions' live evidence covers the AMM pool only
(`docs/acceptance/2026-11-08-pool-verification-evidence.md`).

## 4. Blocked

1. **CrossLayerHtlc is not published on any network.** Publication needs human authorisation;
   see `docs/CROSS_LAYER_HTLC_DEPLOYMENT.md`.
2. **No browser L1 signer.**
   - L1 steps need the local companion and a console wallet.
   - The hosted web wallet is being retired after 2027-01-01 and has no L1 HTLC support
     (`docs/L1_BROWSER_WALLET_ANALYSIS.md`).
3. **Counterparty L1 amount verification.** A base node cannot reveal a committed amount, so the
   protocol refuses to fund L2 unless a minimum value promise covers it. The console wallet's
   `SendShaAtomicSwapTransaction` does not obviously set one; this needs a live check (§5, step
   6). Until then the TARI → XTM taker cannot verify the maker's L1 amount from chain.
4. **Ootle 0.57.**
   - The template and engine tests are pinned to v0.50.1.
   - The template source compiles against v0.57.0 with one builder call removed, which leaves the
     safety semantics unchanged.
   - The engine suite has not been migrated, and admission on a 0.57 network is unverified.

## 5. Exact live-testnet qualification steps (human operator, Esmeralda only)

Prerequisites:
- an Esmeralda Ootle walletd at `127.0.0.1:5100`, on the v0.50.1-compatible generation that
  `protocolDeployment.ts` records as `V049_RESET`;
- the Sapient extension on Esmeralda, with two L2 accounts (maker, user);
- an Esmeralda Minotari base node with gRPC on `127.0.0.1:18142`;
- two console wallets with `--grpc-address 127.0.0.1:18143` (one per party, run in turn or on two
  machines), each funded with test XTM.

```bash
# 0. Toolchain and the reproducible artifact
rustup toolchain install 1.97.1 --profile minimal --target wasm32-unknown-unknown
TEMPLATE_OUT_DIR=$PWD/artifacts tools/build-templates.sh --check
sha256sum artifacts/cross_layer_htlc.wasm         # must equal templates/WASM_SHA256SUMS.v0501.linux

# 1. Engine qualification on the operator's machine
cargo +1.97.1 test --locked --manifest-path audit_engine_tests/Cargo.toml --test cross_layer_htlc
CROSS_LAYER_HTLC_WASM=$PWD/artifacts/cross_layer_htlc.wasm \
  cargo +1.97.1 test --locked --manifest-path audit_engine_tests/Cargo.toml --test cross_layer_htlc_publication -- --nocapture

# 2. Predict exactly what walletd will publish (same wasm-opt as walletd v0.50.1)
(cd tools/template-publication && cargo +1.97.1 run --release -- ../../artifacts/cross_layer_htlc.wasm <publishing account public key hex>)

# 3. Dry-run publication: fee estimate only, nothing submitted
node tools/live-executor/publish-cross-layer-htlc.mjs --wasm artifacts/cross_layer_htlc.wasm

# 4. ONLY with explicit authorisation: publish, then check that the address equals step 2's
node tools/live-executor/publish-cross-layer-htlc.mjs --wasm artifacts/cross_layer_htlc.wasm --submit --i-have-authorisation

# 5. Record the address (docs/CROSS_LAYER_HTLC_DEPLOYMENT.md §6), rebuild, then in the web app on Esmeralda:
#    a) TARI -> XTM, maker = console wallet A, user = Sapient + console wallet B
#    b) XTM -> TARI, roles reversed
#    For each: one full settlement, one L2 refund (let the L2 deadline pass), one L1 refund
#    (let the height pass), using the market page's buttons and:
node tools/l1-companion/cli.mjs status --record shadowswap-<id>.json --wallet-grpc 127.0.0.1:18143 --base-node-grpc 127.0.0.1:18142 --network esmeralda --l2-epoch <epoch>

# 6. Amount verification probe: after a maker funds L1, run `status` as the TAKER and record
#    whether the output reports amountUnverified (expected today) or a covering promise.
```

Record each transaction id, fee and observed stage transition in
`docs/acceptance/<date>-cross-layer-live.md`. A route moves to *live testnet qualified* only from
that file.

## 6. Results of this session's runs (2026-11-29)

| Check | Result |
|---|---|
| `pnpm -r typecheck` | clean |
| protocol-client | **461/461** |
| wallet-adapter | 33/33 |
| web (node) | **676/676** |
| web production build plus release hygiene (tracked files and bundle) | clean. The bundle still carries exactly the 5 enumerated `preimageHex` references, and the L1 claim path is not bundled. |
| L1 companion | 5/5 |
| Engine suite, all 19 files (`audit_engine_tests`, rust 1.97.1, `-D warnings`) | **109/109** |
| Reproducible template build (`tools/build-templates.sh --check`) | match (7/7 against the `.linux` manifest) |
| `tools/template-publication` (walletd-equivalent `wasm-opt`) | admission OK; published sha256 `ed39437a…`; binary hash `3ca2dff5…` |
| v0.57.0 compile probe (scratch copy) | fails unchanged (`with_upgrade_rule` removed); compiles with that line removed |
| Playwright e2e, chromium-desktop and mobile | 186 passed, 4 failed, 8 skipped |

The 4 e2e failures are 2 tests on 2 viewports. They are the same tests that fail on the untouched
base commit, because they need the live Esmeralda indexer and this sandbox's proxy refuses it
(`ERR_TUNNEL_CONNECTION_FAILED`). They are network restrictions, not product failures.

**Not run:**
- anything requiring a live wallet, a base node, walletd or Sapient (see §5);
- `cargo clippy` on `audit_engine_tests` (CI does not clippy that crate either).
