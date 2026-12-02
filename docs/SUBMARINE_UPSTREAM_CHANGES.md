# Submarine swaps: upstream changes and dependency inventory (2026-12-01)

The hash-lock (`sha256-stock-htlc`) release candidate depends on three changes to upstream Tari software. Each is
reviewed separately below: what Shadow Swap needs, the smallest change that provides it, what it affects, how it is
tested, and what deploying it takes. **None has been submitted upstream.** Submission needs the repository owner's
authorization; the consensus change additionally goes through coordinated disclosure first.

| # | Change | Repository @ pinned revision | Kind | Public material here |
|---|---|---|---|---|
| 1 | Minotari wallet: the HTLC output promises its amount | `tari-project/tari` @ `v6.3.0-pre.6` (`c126ebd8f0ea3ae3970d39f3dd6b4f4641dac87f`) | wallet | full patch: `tools/minotari-mvp-patch/` |
| 2 | Ootle wallet: `PayTo::KeyAndConditions` | `tari-project/tari-ootle` `development` @ `36c536008` | wallet SDK | full patch: `tools/ootle-wallet-patch/` |
| 3 | Ootle: stealth input lock admission | `tari-project/tari-ootle` `development` @ `36c536008` | consensus + mempool | **description only**; the patch and its evidence stay in the private disclosure package |

## 1. Minotari wallet: an HTLC that proves its amount

**Needed for.** The tariSeller must not fund the escrow until it has proof, from chain, that the HTLC holds the agreed
XTM. A Minotari amount is a Pedersen commitment; the stock wallet's `SendShaAtomicSwapTransaction` builds the HTLC with
`minimum_value_promise = 0`, so nothing on chain bounds it, and Shadow Swap (correctly) refuses to fund (cross-layer swap
4 and swap 4 of this round: refused, XTM refunded at the refund height).

**Minimal change.** One line in `base_layer/wallet/src/transaction_service/service.rs`:
`RecipientSpec::stealth(…).with_minimum_value_promise(amount)`. The range proof and metadata signature are produced over
the promise, so consensus enforces it. Test: `test_htlc_send_and_claim` extended (+36 lines) to assert the promise.

**Compatibility.** No consensus, node or protocol change; claim and refund paths unchanged (the three upstream HTLC
tests pass). Applies cleanly to `development` @ `57766e70`. Only the funder (xtmSeller) needs it; the claimant's stock
wallet claims such an output unchanged (measured: swaps 1–3, 5–7 of the local runs).

**Deployment.** A wallet release. No node upgrade, no network coordination. Shadow Swap recognizes it by wallet version
(`assessL1WalletCapability`: an allow-list, empty today, because the API does not report the behaviour); until a release
carries it, only a LocalNet operator may attest a locally patched build, and that attestation is refused for any public
network.

### Privacy review of the amount promise

The promise is public. It is not "part of the swap's public terms" in any sense an outside observer shares: the terms
are known to the two parties, while the promise is readable by **anyone** with a base node (`FetchMatchingUtxos`). What
it changes, compared with a stock HTLC:

| Property | Stock HTLC | HTLC with the promise |
|---|---|---|
| Output identifiable as a SHA-256 HTLC | yes (the script is public) | yes |
| Amount hidden from third parties | yes (commitment, promise 0) | **no**: the exact amount, range-proven |
| Amount verifiable by the counterparty | no | yes, from chain alone |
| Link between the L1 and L2 legs | yes, once the escrow claim reveals the preimage of the hash both legs carry | unchanged |
| L2 escrow amount | hidden (commitment under a transcript-derived mask only the parties can open) | unchanged |

So the promise removes amount confidentiality for the XTM leg of every swap, but not for the TARI leg, and it does not
create a cross-chain link that the hash lock does not already create. It is acceptable for the release candidate only if
the user is told, before funding, that the XTM amount becomes public; the app's funding review must say so.

**Privacy-preserving alternative (recommended upstream ask).** Keep the promise at 0 and let the funder's wallet export
the HTLC output's commitment opening (value, mask) to the counterparty off chain; the counterparty checks it against the
on-chain commitment with Tari's own Pedersen check (already wired: `openCommitment` in `tools/l1-companion`,
`verifyL1FundedAmount` in protocol-client). This needs a new per-output wallet method (the wallet holds the mask; no
current gRPC or CLI command returns it — checked at `v6.3.0-pre.6`, `tools/minotari-mvp-patch/README.md`), so it is a
larger change than one line. Revealing the mask to the counterparty discloses nothing beyond the amount it already
agreed. The `rfc0310-ptlc` profile (experimental) avoids the public hash link as well.

## 2. Ootle wallet: outputs with a key path and a condition tree

**Needed for.** The escrow is a `KeyAndScript` output (an unspendable key path and the claim/refund leaves). The engine
accepts it, but the wallet SDK cannot make one (every condition tree becomes script-only). `tools/ootle-submarine` works
around it with the lower-level statement builder; ordinary wallets (walletd, Universe, browser wallets) cannot.

**Minimal change.** `PayTo::KeyAndConditions { spend_key, conditions }` → `SpendAuthorization::KeyAndScript`, and
`ootle-rs` `Output::with_key_and_spend_conditions` (+40/−2, three files, one unit test).
`tools/ootle-wallet-patch/0001-wallet-PayTo-KeyAndConditions.patch`, rationale stated without reference to any
non-public finding.

**Compatibility.** Additive; existing variants unchanged; no transaction-format, engine or consensus change, so no
validator upgrade. Downstream crates that match `PayTo` exhaustively need one more arm.

**Regression coverage.** `key_and_conditions_commits_both_paths` (the authorization commits exactly the given key and
the condition root). Result on clean upstream `36c536008` with only this patch applied: see the run log below.

**Deployment.** A wallet SDK release; wallets adopt it by upgrading. No network coordination.

## 3. Ootle consensus: stealth input lock admission (description only)

**Needed for.** Atomicity of the escrow claim. Without it, a party that is not entitled to spend the escrow can still
cause the escrow to be held against the claim until the refund branch opens. The change makes a shard group refuse such
a transaction before it takes any lock, and requires a transaction that spends a `BeforeEpoch` leaf to set a
`max_epoch` inside that bound. The reproduction, root cause and patch are in the private disclosure package and are not
reproduced here.

**Shape of the change.** Validator node mempool and consensus (transaction manager, prepare phase) plus a transaction
crate rule; a new consensus constant, `stealth_input_lock_admission`, **off** for mainnet, testnet and Esmeralda and
on only for the development/LocalNet constants. Shadow Swap's LocalNet runs used a private build with it on.

**Compatibility.** It changes which transactions a validator will lock and sequence, so it is a **consensus rule**: every
validator of a network must run it, and turn it on at the same epoch, or validators diverge. Upstream's existing transaction, validation, consensus and
`consensus_tests` suites pass with the change applied (the multi-validator harness keeps the rule off by default; the
rule's own unit, transaction-manager and harness tests run it on). Whether any existing transaction pattern on a live
network would be refused once the rule is on is a question for upstream review before activation. Clients that spend a
`BeforeEpoch` leaf must set `max_epoch` accordingly (Shadow Swap's claims already do: `shaClaimMaxEpoch`).

**Regression coverage.** Unit tests of the rule, transaction-manager tests and multi-validator harness tests (private);
LocalNet runs with one and two committees and the cross-layer runs in this repository (public evidence of behaviour, not
of the patch).

**Deployment.** Coordinated disclosure → upstream review and merge → validator release → network-wide activation at an
agreed epoch, first on Esmeralda, later on mainnet. Shadow Swap's `CONSENSUS_UNSAFE` gate stays on for a network until
that network enforces the rule.

## Dependency inventory

| Dependency | Pinned revision | Used for | Modified? |
|---|---|---|---|
| tari (Minotari) node, miner | `v6.3.0-pre.6` `c126ebd8` | L1 chain, HTLC observation | no |
| tari console wallet | `v6.3.0-pre.6` | HTLC fund/claim/refund over gRPC | xtmSeller: change 1 |
| Minotari gRPC protos | `57766e70` (byte-identical to `v6.3.0-pre.6`) | `tools/l1-companion` | no |
| tari-ootle validator node, indexer | `36c536008` (indexer reports `0.57.0`) | L2 chain | change 3 (private build) |
| tari-ootle crates (engine types, transaction, wallet crypto, ootle-rs, indexer client) | `36c536008` | `tools/ootle-submarine` | no (change 2 optional) |
| Ootle indexer configuration | — | watcher | `transaction_retention_epochs` ≥ the swap's claim window, `index_gossiped_transactions = true`, `verify_substate_proofs = true` (checked by `assessWatcherIndexer`) |
