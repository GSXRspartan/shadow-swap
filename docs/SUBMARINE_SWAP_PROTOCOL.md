# Native submarine swaps between Minotari XTM and Ootle TARI

**Status (2026-12-01, after independent review).** The protocol is implemented and its atomicity argument is checked,
but it is **not live anywhere**. It depends on one consensus property, *stealth input lock admission*, which no Ootle
network enforces today, and on one wallet capability, creating a `KeyAndScript` output, which no upstream wallet offers.
Fixes for both are implemented and tested against upstream's own code, privately, and have not been submitted. The
Ootle leg is built by `tools/ootle-submarine` from upstream's crates, executed in upstream's engine, and **run on a real
local Ootle network** (one committee, and two committees of seven validators). **Cross-layer settlement has run between a
running Minotari LocalNet and a running Ootle LocalNet** (Ootle's epochs taken from the Minotari chain), driven by this
protocol implementation: XTM → TARI and TARI → XTM settled, an abandoned swap was refunded on both chains, a stock-wallet
HTLC was correctly refused, and swaps resumed after an orchestrator crash and after both nodes restarted — each outcome
confirmed on its own network (`tools/submarine-localnet`). It has **not** run on Esmeralda (this environment cannot reach
it, and no transaction was authorized). Upstream dependencies: `docs/SUBMARINE_COMPATIBILITY_MATRIX.md`. In the
app, submarine swaps are refused on every network (`submarineSwapAvailability` → `CONSENSUS_UNSAFE`), behind an
experimental flag that is off by default, and never offered on mainnet. Nothing was published, no funds moved, and no
upstream contact was made.

| | |
|---|---|
| Consensus blocker | A transaction's input locks are taken from its own declaration, before anyone checks it may spend the input. A counterparty can therefore hold the swap escrow locked against the honest claim until the refund opens. |
| Fix | **Stealth input lock admission** — refuse, before any lock, a transaction that declares a stealth TARI output it cannot spend, and admit a `BeforeEpoch(d)` leaf only from a transaction that expires before `d`. Implemented on upstream `development` @ `36c5360`; harness-verified; private. |
| Wallet dependency | Upstream wallets map a condition tree to a script-only output (`pay_to_output_authorization`), which lock admission cannot protect. `PayTo::KeyAndConditions` (private patch 0003) adds the escrow shape; `tools/ootle-submarine` builds it today from the lower-level statement builder. |
| Profiles implemented | `sha256-stock-htlc` (works with today's Minotari wallet) and `rfc0310-ptlc` (RFC-0310 adaptor construction **without its lapse path**). |
| Model | Exhaustive two-chain adversarial exploration: safe for both roles with the fix, unsafe without it, and RFC-0310's lapse path shown unsafe. |
| Real-code evidence | Minotari's TariScript interpreter (L1 scripts), Ootle's multi-validator consensus harness (lock admission), Ootle's engine executing the transactions `tools/ootle-submarine` builds (fund, both claims, refund, fees on). |
| Independent review | 9 findings (1 critical); all resolved or documented (§11). |

---

## 1. The consensus blocker, precisely

An Ootle transaction names its inputs and, for each, whether it will write it. A shard group locks a transaction's
local inputs when it prepares it; a multishard transaction executes only once every shard group has pledged, and the
engine checks spend authorization at execution. So a transaction that names an output it cannot spend still takes the
lock first, and holds it until it aborts or expires. Upstream's own fee-pool fix (`#4093`, 2026-11-30) states the class
directly: *"Any substate can be locked this way."*

For a submarine swap the escrow is a stealth TARI output (§3). A counterparty who knows its address — it funded it —
can keep naming it in cheap transactions that hold the lock, so the claim does not commit before the refund
opens, and the counterparty refunds while keeping what it already took on the other chain. The model finds this
automatically (§6) and upstream's multi-validator harness reproduces it on a real stealth output (§7).

**A correction to earlier rounds.** `docs/CROSS_LAYER_ATOMICITY_DECISION.md` §2 reported that a claim could also be
aborted through the shared TARI *resource*, because anyone may write-declare it. That measurement used a generic
substate standing in for the resource. Since v0.57.0, consensus locks the stealth TARI resource for **read** whatever a
transaction declares (`SubstateId::is_read_only`, `declared_lock_intent`), because no transaction can write it: its
genesis rules deny mint, burn, recall and freeze, supply tracking is off, and it has no owner. So on v0.57+ the resource
is not a contention point for a TARI escrow claim. It still is on v0.50.1, and for resources that can be written. What
remains on v0.57+ is the escrow output itself — which is exactly what lock admission covers.

## 2. The fix: stealth input lock admission

**Rule.** A transaction may lock (for read or write) a stealth TARI output only if, judged before any lock is taken from
the transaction, the output's committed authorization and the epoch the transaction is pinned to:

1. it is signed by the output's spend key; or
2. one of its top-level `StealthTransfer` inputs spends that output with a witness that is *not refuted* — a revealed
   leaf included under the committed root whose atoms are not definitely false. Atoms are evaluated three-valued:
   public-key requirements against the signers (exact), `AfterEpoch(d)` against the pinned epoch, `BeforeEpoch(d)` as
   *pinned before `d` and `max_epoch < d`*, `HashLock` against the witness data (exact); template predicates, covenants
   and requirements a proof or a frame's badges could meet are *undecided* and never cause a refusal; or
3. it carries no top-level spend of it and the output has **no** spend key (a script-only output, which a template may
   legitimately spend by a leaf only a frame's badges satisfy).

Everything else is refused. In particular an output *with* a spend key can only be locked by its key's signer or by a
top-level spend revealing an admissible leaf.

**Why `BeforeEpoch` needs `max_epoch` (review finding 1).** The engine judges `BeforeEpoch(d)` at the epoch a
transaction is *pinned* to, and pins only move down; a prepared multishard transaction may wait on other shard groups
until its `max_epoch` plus `LOCAL_PREPARED_GRACE_EPOCHS` (1). So a deadline leaf alone does not bound when a spend it
admitted commits, and a counterparty that reacts to the claim must budget for the longest wait. Requiring
`max_epoch < d` bounds the commit to `d` plus the grace; the deadline derivation (§3) budgets for it. The model shows
the loss without the rule and safety with it (§6); the mechanism is in the private package.

**Why only stealth TARI.** The genesis stealth TARI resource denies mint, burn, recall and freeze under locked rules and
has no owner, so the only thing that can ever change a TARI output is spending it. A transaction that cannot spend one
has no legitimate use for a lock on it. For other stealth resources, resource-level freeze/recall/burn authorities can
legitimately write an output without its spend key, so they are left for a resource-aware extension.

**Where it runs.** (a) Consensus: in the transaction manager's prepare, after the local inputs are loaded and before any
lock — both the local-only and the multishard paths — producing an abort that holds no lock, which the other shard
groups adopt. Inputs are checked in declaration order so every validator records the same reason. Gated by a new
consensus constant (`stealth_input_lock_admission`: on for devnet/localnet, off for Esmeralda/testnet/mainnet until an
upgrade turns it on). (b) Ingress: the mempool refuses such a transaction before admission when the node holds the
output (fail-open if it does not), so honest nodes never sequence one; consensus covers a proposer that skips the check.

**Behaviour changes, for upstream review.** (1) A `KeyAndScript` output can no longer be spent by its script path from
inside a template (`ResourceAction::StealthTransfer`, `VaultAction::PayFee`) unless the transaction is signed by the
spend key or also reveals the leaf at top level; a top-level transfer naming the resource by workspace reference is not
matched either. Admitting an unseen witness would admit every griefer. No upstream wallet produces such outputs today.
(2) A spend through a `BeforeEpoch(d)` leaf must set `max_epoch < d`. The mempool check follows the same consensus
constant, so a patched node refuses nothing extra on a network where the rule is off.

**Evidence** (upstream `development` @ `36c5360`, private branch):

| Layer | What ran | Result |
|---|---|---|
| Decision function | 14 unit tests (key-only, 2-of-2 adaptor leaf, timelocked refund, hashlock claim, `max_epoch` bound, forged leaf, undecided atoms, script-only, m-of-n) | 14/14 |
| Consensus manager | prepare of a real stored TARI escrow | griefer aborts holding no lock; claimant locks; rule off = upstream behaviour (3/3) |
| Multi-validator harness | upstream HotStuff/RocksDB harness, two committees, a real stealth TARI escrow, repeated griefing transactions (method withheld; private package) | rule **off**: claim never commits in 80 rounds; rule **on**: claim commits in every trial, no grief commits |
| Latency with the rule on | 5 trials each, escrow committee block height at finality | single-committee claim 2 → 3; cross-committee 14 → 15–19. Refused griefs still cross committees as aborts; no lock deferral was observed |
| Validator node | `cargo check -p tari_validator_node` with the ingress check under the constant | clean |
| Upstream regressions | `tari_ootle_transaction` 145, `tari_ootle_transaction_validation` 86, `tari_consensus` 412, `consensus_tests` 230 (full, with the rule) | all pass |
| Built transactions | `tools/ootle-submarine` claims and refunds admitted; a griefer naming the escrow, and a hash-lock claim expiring at `E`, refused | pass |

What the harness does not prove: it uses upstream's mock executor for outcomes (the admission check runs before it, for
real), and it is a two-validator local network, not Esmeralda.

## 3. The settlement construction

Roles are named by what a party sells; both commercial directions run the same protocol:

| Direction | User | Liquidity provider |
|---|---|---|
| XTM → TARI | xtmSeller | tariSeller |
| TARI → XTM | tariSeller | xtmSeller |

**Ootle escrow (both profiles).** A stealth TARI output with authorization
`KeyAndScript { spend_key: U, condition_root: root([claim, refund]) }`, where `U` is a point with no known discrete log
derived from the transcript hash (`unspendableKeyInput` → `RistrettoPoint::from_uniform_bytes`, RFC 9496). The
unspendable key path is what makes the escrow "owned" under lock admission: only a top-level spend revealing an
admissible leaf may lock it. A script-only escrow would leave the template route open and is refused by verification.
**Upstream's own adaptor-swap example (`ootle-rs/examples/adaptor_claim.rs`) locks into a script-only output** — the
only shape its wallet can make — so it stays exposed to the escrow-locking attack even with the fix.

The escrow's blinding factor is also derived from the transcript (`escrow_mask`), so both parties can open its
commitment: the counterparty verifies the exact value and authorization on chain without a message, and either can
spend it by its leaf. The mask authorizes nothing. Every spend has one shape, built by the spender: fee instructions
`[StealthTransfer(escrow → one key-path output, fee revealed), take the fee, pay it]`, declared inputs the stealth TARI
resource and the escrow, no main instructions — the fee is fixed in the transcript and paid from the escrow.

- refund leaf: `All[AfterEpoch(E), key(tariSeller)]`.
- `sha256-stock-htlc` claim leaf: `All[HashLock{SHA-256, H}, key(xtmSeller), BeforeEpoch(E)]`.
- `rfc0310-ptlc` claim leaf: `AllOf[key(xtmSeller), key(tariSeller)]`; the tariSeller's signature is a Schnorr adaptor
  pre-signature under `T = t·G` (upstream `tari_ootle_wallet_crypto::adaptor`), completed by the xtmSeller with `t`.

**`sha256-stock-htlc`.** The xtmSeller's stock Minotari wallet (`SendShaAtomicSwapTransaction`) generates the preimage
`s` and funds `HashSha256 PushHash(H) Equal IfThen PushPubKey(K_B) Else CheckHeightVerify(h1) PushPubKey(K_A) EndIf`
with `h1 = tip + 720`. The tariSeller verifies it, funds the escrow with `E = shaEscrowEpoch(h1)`, the xtmSeller claims
the escrow (revealing `s` in the witness), and the tariSeller claims L1 with `s`. Needs no Minotari wallet change.

**`rfc0310-ptlc`.** The tariSeller samples `t`. The xtmSeller funds the no-lapse PTLC
`CheckHeight(h1) LtZero IfThen ToRistrettoPoint PushPubKey(T) EqualVerify HashSha256 PushHash(H(p)) EqualVerify
PushPubKey(K_Sb) Else PushPubKey(K_Sa) EndIf`. The tariSeller funds the escrow with `Er = ptlcRefundEpoch(h1)` and sends
the pre-signature; the xtmSeller verifies both and releases the pre-image `p`; the tariSeller swaps on L1 (publishing
`t`); the xtmSeller completes the pre-signature and claims. Needs a Minotari wallet that can create and spend a custom
TariScript output (§9).

**Deadlines** (`timing.ts`; all in L1 blocks; epoch `e` begins between `e·EL + lag` and `e·EL + lag + slack`):

- sha: `E = ⌊(h1 + 1 − margin − commit − reaction − mine − finality − slack − lag) / EL⌋ − grace`. A claim admitted
  before `E` (so `max_epoch ≤ E − 1`) commits by `latestEpochStart(E + grace) − 1 + commit` at the latest, even if held
  prepared; the tariSeller reads `s` from that commit and has its L1 claim **final** strictly before `h1`, when the
  stock script's refund branch opens and its claim branch **stays open** (interpreter-verified). The claim carries
  `max_epoch = E − 1`. The reveal window stays above 200 L1 blocks inside the stock 720 on Esmeralda and mainnet
  constants (unit-tested).
- ptlc: `Er = ⌊(h1 − 1 + reaction + commit + margin − lag) / EL⌋ + 1`. The latest `t` can be published by a valid swap
  is `h1 − 1`; the xtmSeller's claim commits before the refund can be in force at its earliest. The tariSeller swaps
  only while the swap will be **final** (`l1FinalityConfirmations`) before `h1`: a swap reorged past `h1` could not be
  re-mined, yet `t` would be public (review finding 4).
- The tariSeller funds only against an L1 leg mined within the quote's funding window and with a refund height a stock
  wallet could have set (≤ mined height + 719; finding 5); the xtmSeller reveals (sha) only while the claim can still
  commit before `E` can begin; no party funds or reveals on an L1 tip that is not corroborated by enough sources and
  recent (`assessL1Tip`; finding 6).

## 4. Protocol selection

| | A. component HTLC (current) | B. + reservation | C. RFC-0310 adaptor (no lapse) | D. SHA HTLC + stealth escrow |
|---|---|---|---|---|
| Escrow lock-protected by the fix | no — a component needs a general authority oracle | no | **yes** | **yes** |
| Revealing transaction on | Ootle | Ootle | **L1** (PoW) | Ootle (protected) |
| Minotari wallet support | stock | stock | **needs a PTLC path** | **stock** |
| On-chain linkability | hash on both chains | same | none on Ootle | hash on both chains |
| Who must stay online | tariSeller | tariSeller | xtmSeller | tariSeller |
| Model verdict with the fix | not applicable | not applicable | safe | safe |

**Selected: D (`sha256-stock-htlc`) for the first Esmeralda swaps, C (`rfc0310-ptlc`) as the target.** D needs nothing
from Minotari that does not exist; C keeps Ootle claims indistinguishable from ordinary spends and is the RFC's design,
but needs a Minotari wallet path. Each commercial direction should use the profile that puts the online obligation on
the liquidity provider (`preferredProfile`): XTM → TARI uses D, TARI → XTM uses C. Until C's wallet path exists,
TARI → XTM runs on D with the user's L1 companion as its online agent.

A and B are retired: their escrow is a component, which a fix scoped to outputs whose only change is a spend cannot
protect, and the model shows the loss.

## 5. RFC-0310 open questions

| # | Question | Resolution | Status |
|---|---|---|---|
| 1 | Parameter relationships | Drop the **lapse** path. The 2026 rewrite made the Ootle refund a plain timelock, so the lapse no longer protects anyone and gives the tariSeller a way to take the XTM for nothing if the xtmSeller misses `[h1, h2)` — even when the tariSeller never funded (model counterexample, interpreter-verified live-forever lapse branch). Without it: `Er` per §3, no deadline on the xtmSeller's L1 refund. | resolved, modelled |
| 2 | Ootle finality | A BFT commit is final; the claimant treats a committed escrow as final. The epoch-change delay is bounded by `epochStartSlackBlocks` and every deadline is taken at the unfavourable end. Epoch predicates are judged at the transaction's pin, so a deadline also budgets for a prepared transaction's grace (§2). | resolved under the stated liveness bound |
| 3 | Fee on the claim path | Fixed in the transcript (`l2ClaimFeeMicro`), paid from the escrowed funds via a revealed output. The pre-signature binds the whole claim transaction, so no covenant is needed. The **claimant** builds the claim (a pre-signer who chose its output could create that output first and pin the claim to failure), and the **pre-signer verifies it exactly** before signing — one escrow spend by the adaptor leaf, the agreed fee and expiry, no other input or instruction, current format (`verifyPtlcClaimForPresign`, mirrored in Rust and cross-checked). A fee schedule change after pre-signing can leave the claim underpaid; pre-sign with headroom (residual, §11). | resolved |
| 4 | Who samples `t` | The party whose claim is on L1 — the tariSeller — so the revealing transaction is on the chain no counterparty can contend. | resolved |
| 5 | Security argument | Executable model over every interleaving at scaled parameters, plus real-code tests of each primitive (§6–7). Not a cryptographic proof. | partially resolved |

Further findings outside the RFC's list: the escrow must be `KeyAndScript` with an unspendable key (a script-only
escrow stays contendable through templates); every counterparty leg must be verified exactly before any secret or
funds are committed — the model loses funds for each skipped check, including one where the tariSeller's L1 swap is
invalid on chain yet broadcasting it still publishes `t`; and every swap carries the usual free option for the party
that acts second, bounded by the windows.

## 6. The atomicity argument

`packages/protocol-client/src/submarine/model.ts` explores every adversary strategy (fund or not, with any malformed
parameters, reveal at any time, withhold or forge messages, race every transaction, hold the escrow locked where
consensus allows), every mining and commit delay within the bounds, every epoch-start delay, and honest offline windows.
The honest party runs the production `decideSubmarineActions` and `verifyObserved*`.

| Configuration (scaled timing) | Honest xtmSeller | Honest tariSeller | Both honest |
|---|---|---|---|
| sha, lock admission **off** | **loses** (escrow held locked to the deadline) | **loses** (a pinned claim held past `h1`) | — |
| sha, admission without the `max_epoch` rule | — | **loses** (claim pinned at h13, held to h24; L1 refund at h26) | — |
| sha, lock admission on | safe (190,776 states) | safe (28,951) | completes |
| ptlc, lock admission **off** | **loses** | safe | — |
| ptlc, lock admission on | safe (305,402) | safe (185,175) | completes |
| RFC-0310 as written, on | safe online; **loses** if offline across `[h1, h2)` | safe | completes |
| verification disabled | **loses** (own-key escrow; short refund) | **loses** (pre-signs an unverified claim) | — |

Modelled as upstream implements it: epoch predicates are judged at the pin (the adversary's claim is pinned at its
broadcast and may be held prepared, escrow locked, up to its `max_epoch` grace); a secret in a broadcast is the
adversary's at once but the honest party's only once included; a crash may fall between a broadcast's intent and the
broadcast. The previous sha derivation (no grace, no commit delay) loses under these semantics, and so does the current
one minus the grace epoch — the margin is necessary, not slack.

Offline sweeps (lock admission on): in `sha` the xtmSeller is safe for every offline window and the tariSeller must be
online between the earliest reveal and `h1` (including the held-claim window up to `E` + grace); in `ptlc` the
tariSeller is safe for every window and the xtmSeller must be online between the swap and `Er`; RFC-0310 as written
also loses for an xtmSeller offline from the start, which the no-lapse script does not.

| Property | Status |
|---|---|
| 1. No party ends with both assets | demonstrated in the model, given lock admission and the liveness bounds |
| 2. Honest recovery | demonstrated: the honest party ends with its own asset or the counterparty's, given it is online in its window |
| 3. Disclosure never unprotected | demonstrated: every reveal is gated on a verified, final counterparty leg and a deadline check |
| 4. Deadline ordering | demonstrated for the derivations in `timing.ts`; unit-checked on Esmeralda and mainnet constants |
| 5. Rejection, delay, interruption, recovery | demonstrated over delays, refusals and offline windows; recovery is by construction (pure decisions over a write-ahead journal) and unit-tested |
| 6. Terms cannot be changed | demonstrated against malformed escrows and L1 outputs; amounts, keys, lock and deadlines are bound by the transcript and the escrow root |
| 7. No replay across swaps, networks or wallets | tested: every term changes the transcript hash, messages and the unspendable key are bound to it |

**Assumptions** (not demonstrated): lock admission (with the `max_epoch` rule) is deployed and fewer than a third of
each committee is Byzantine; valid L1 transactions are mined within `l1MineDelayBlocks` and uncontended Ootle
transactions commit within `l2CommitDelayBlocks` of their LocalAccept; reorgs are shallower than
`l1FinalityConfirmations` (reorgs are not modelled; finality enters the derivations and is unit-checked); the
epoch-change delay stays within `epochStartSlackBlocks`; the observed L1 tip is fresh (`assessL1Tip`); the cryptography
is as specified. **Unresolved:** a proof beyond bounded exploration at scaled parameters; a run on a live network.

## 7. Evidence: actual versus simulated

| Evidence | Kind |
|---|---|
| L1 scripts — stock HTLC, no-lapse PTLC, RFC as written — 19 boundary cases | **actual** Minotari `tari_script` interpreter; the TS builders match its bytes |
| `ToRistrettoPoint(t) = t·G` equals the Ootle adaptor point | **actual** (same tari_crypto 0.24.1) |
| Lock admission | **actual** upstream consensus code: unit, manager and multi-validator harness (mock executor) |
| Escrow spends, deadlines, unspendable key, adaptor completion and extraction | **actual** upstream engine (`crates/engine/tests/shadow_swap_escrow.rs`, private) |
| Fund → claim (sha, ptlc) → refund, built by `tools/ootle-submarine` on stealth TARI with fees on; exact escrow check by commitment and authorization; pre-signer refusals | **actual** upstream engine (`tools/ootle-submarine/tests/engine.rs`, 6/6) |
| Lock admission on the tool's own transactions (claims/refunds admitted; griefer and late-expiry claim refused) | **actual** upstream code with the private patch |
| Rust ↔ TypeScript: unspendable-key input, pre-sign verdicts on 7 transactions | **actual** both implementations, shared fixture |
| `PayTo::KeyAndConditions` | **actual** upstream wallet crypto tests (46/46), `ootle-rs` builds |
| Atomicity under adversarial schedules | model (scaled, exhaustive) |
| Decision function, transcript, journal, driver, app gate | TypeScript unit tests |
| Ootle leg on a real local network (validator node + indexer, patched tree, configured oracle): SHA fund → claim → preimage read from the committed claim; early refund and wrong-key claim **refused by the node's mempool**; restart between funding and refund; claim after `E` refused; refund from `E`; PTLC pre-sign after verification → claim → `t` recovered from chain | **actual** network (local, single committee; `tools/ootle-submarine/localnet/`) |
| Minotari leg on a local network (stock v6.3.0-pre.6): HTLC fund/claim/refund, early refund refused, wallet and node restarts | **actual** network (`tools/submarine-localnet/l1-htlc.mjs`) |
| **Cross-layer** (Minotari LocalNet + Ootle LocalNet, hybrid epochs), protocol client driving both parties: XTM → TARI and TARI → XTM settled; abandon → both refunds; stock wallet → tariSeller refuses, HTLC refunded; crash and node-restart recovery | **actual** networks, each outcome confirmed on its own chain (`tools/submarine-localnet/evidence-2026-12-01`) |
| Ootle leg across **two committees** (14 validators): fund, claim, refusals, refund, PTLC; funding, refund and adaptor claim cross committees | **actual** network (`tools/ootle-submarine/localnet/evidence-2026-12-01`) |
| Esmeralda; mainnet | **none** — Esmeralda's indexers are refused by this environment's network policy, and no public transaction was authorized |

## 8. Integration in Shadow Swap

- `@tari-ootle/protocol-client/submarine`: deadlines, decisions, verification, transcript, escrow spec, journal, L1
  scripts, driver (ports for L1, Ootle and messages; write-ahead step runner), model.
- `apps/web/src/services/protocolDeployment.ts`: `stealthInputLockAdmission` (false on every network) and
  `submarineSwapAvailability` (mainnet refused, `CONSENSUS_UNSAFE` without the capability, experimental flag off by
  default). The existing CrossLayerHtlc gate is unchanged.
- `tools/ootle-submarine` (Rust, upstream crates pinned to `36c5360`): the escrow codec the TypeScript `EscrowCodec`
  names (condition root, unspendable key, transcript mask, commitment), the funding / claim / refund builders, the
  authorization and adaptor flow, and the pre-sign decoder and verifier. Offline CLI: `spec`, `unspendable-key-input`.
- The L1 port for `sha256-stock-htlc` maps onto the companion's existing `SendShaAtomicSwap` / `ClaimShaAtomicSwap` /
  `ClaimHtlcRefund`. The Ootle port is the tool's builders; submitting them needs an indexer and a funded key, i.e.
  the operator's machine (§9). In the browser, upstream's `@tari-project/ootle-wasm` 0.57.0 exposes the same
  lower-level statement builder (`createStealthOutputWitness` takes any authorization), so a browser port needs no
  further upstream change once `KeyAndScript` is accepted by the wallet that funds it.

## 9. Remaining dependencies and local validation

Upstream, each with the evidence and a proposed resolution:

1. **Consensus — stealth input lock admission** (with the `max_epoch` rule). Evidence: inputs are locked from
   declarations in `prepare_multishard_no_execution` before `verify_input_authorizations` runs at execution; `#4093`.
   Resolution: private patch 0001, activated by a coordinated upgrade (`stealth_input_lock_admission`).
2. **Wallet — `KeyAndScript` outputs.** Evidence: `tari_ootle_wallet_crypto::stealth::pay_to_output_authorization`
   maps every condition tree to `SpendAuthorization::Script`; `ootle-rs` `Output::with_spend_conditions` and walletd go
   through it, and `examples/adaptor_claim.rs` therefore escrows into a script-only output. Resolution: patch 0003
   (`PayTo::KeyAndConditions`, `Output::with_key_and_spend_conditions`); until then, the tool's direct construction.
3. **Minotari — a wallet path to create and spend a custom TariScript output** (only for `rfc0310-ptlc`). Evidence: the
   console wallet's gRPC exposes the SHA HTLC calls only. Resolution: the L1 MVP patch from earlier rounds.
4. **Network version.** The tool and the fix are pinned to `development` @ `36c5360` (≥ v0.57.0); Esmeralda's running
   version could not be read from here.

LOCAL_VERIFICATION_REQUIRED, on the operator's machine (exact commands in `tools/ootle-submarine/README.md`):

1. Apply patches 0001–0003 to tari-ootle `development` @ `36c5360` and run `cargo test -p tari_ootle_transaction
   stealth_lock_admission`, `-p tari_ootle_wallet_crypto`, `-p tari_consensus --lib`, `-p consensus_tests`,
   `-p tari_engine --test shadow_swap_escrow`, and `cargo test --features private-lock-admission` in
   `tools/ootle-submarine` against that tree.
2. **Localnet.** Done here: the Ootle leg (one and two committees), the Minotari leg, and the combined cross-layer swaps
   (`tools/submarine-localnet/run-cross-layer.sh`). Re-run them on the operator's machine to reproduce.
3. **Esmeralda, supervised, after explicit approval**: two operator test wallets, minimal value, every transaction
   shown and approved before it is sent, outcomes read back from two indexers (`IndexerTrust::Verify`). Without lock
   admission on Esmeralda the escrow can be held by a counterparty, so this is a mechanics check between wallets one
   operator controls, never a market swap; the app gate stays `CONSENSUS_UNSAFE`.
4. Minotari: confirm on a localnet node that the stock HTLC claim is accepted after the refund height (the interpreter
   says it is) and that the wallet's `ClaimHtlcRefund` supplies a non-preimage input.

## 10. Roadmap

**To public Esmeralda swaps:** the localnet run (§9.2) → responsible disclosure of 0001 (with 0002 on request) and an
ordinary contribution of 0003 → upstream merge → Esmeralda upgrade enabling the rule → a supervised
`sha256-stock-htlc` swap at minimal value between two operator-controlled wallets (§9.3) → the browser Ootle port on
`@tari-project/ootle-wasm` → then `stealthInputLockAdmission: true` for that generation and the experimental flag for
testers.

**To mainnet:** all of the above proven on Esmeralda across both directions and failure drills; independent security
review of the fix, the protocol and the code; a Minotari PTLC wallet path and the `rfc0310-ptlc` profile for privacy;
mainnet activation of lock admission by upstream; and an explicit decision to lift the mainnet refusal in this app.

**The SHA-256 lock with the stock wallet** is bound after funding: the wallet chooses the preimage when it funds the
HTLC, so the terms are agreed with the lock unbound and `bindShaLock` binds it, once, to the hash the funded HTLC carries;
no escrow can be built before. **The stock HTLC is not amount-verifiable** (it promises 0), so an honest tariSeller
refuses to fund against it; settling needs the HTLC-promise wallet patch (`tools/minotari-mvp-patch`).

**Observed on the local network.** An indexer's epoch can lead the validators' (a claim submitted when the indexer
reported `E` was pinned at `E − 1` and correctly committed): deadlines are judged at the consensus pin, which is why
the decisions keep epoch slack and an early refund is simply refused and retried. An indexer may serve a cached
substate for up to its `substate_cache_max_serve_lag_secs`: whether the escrow is spent is decided by the validators
(`settlementState`). A validator's epoch manager can also lead its own consensus worker by many epochs after a restart;
a party decides on the highest epoch reported (`assessEpoch`) and submits only once consensus has caught up.

## 11. Independent review (2026-12-01) and resolutions

An independent adversarial review (separate agent, no shared drafts) traced the fix and the protocol against upstream
source and ran a patched copy of the model. Its findings, most severe first:

| # | Finding | Resolution |
|---|---|---|
| 1 | **Critical (sha).** `BeforeEpoch` is judged at the pin; a claim pinned before `E` can be held prepared and commit long after `E`, after the claimant refunded L1. The model hid it by judging at commit and publishing `s` at broadcast. | Consensus: `BeforeEpoch(d)` admitted only with `max_epoch < d`. Protocol: `E` budgets for the grace and the commit delay; the claim carries `max_epoch = E − 1`. Model: pin semantics, adversary-controlled hold, secret visible to the honest party only on commit. Counterexample reproduced without the rule; safe with it. |
| 2 | **High (ptlc).** The tariSeller pre-signs a claimant-built transaction without checking it; the completed authorization puts its key's badge in scope of every instruction. | `verifyPtlcClaimForPresign` (TypeScript) / `verify_claim_for_presign` (Rust): exactly one escrow spend by the adaptor leaf, agreed fee and expiry, no other input or instruction, current format, claimant seal. `SEND_PRESIG` requires it; the model flags an unverified pre-signature. Claim-leaf keys must be single-use per swap. |
| 3 | **Medium-high.** The write-ahead `revealed` flag relaxed the sha reveal gate before anything was broadcast. | `revealAcknowledged` (recorded after the node accepts) or the network knowing the claim's id relaxes it; an intent alone does not. The model explores a crash between intent and broadcast. |
| 4 | **Medium.** Deadlines ignored L1 finality. | `ptlcSwapStillSafe` and `shaEscrowEpoch` require the L1 spend final before `h1`. |
| 5 | **Medium.** No upper bound on the sha refund height. | `verifyObservedL1Output` refuses a refund height above mined height + 719. |
| 6 | **Medium.** Decisions trusted the reported tip. | `assessL1Tip` (highest of corroborating, recent sources); no funding or reveal on a stale view. |
| 7 | **Low-medium (ptlc).** A fee schedule change after pre-signing could leave the claim underpaid. | Documented residual: pre-sign with headroom, or several fee tiers; the claimant can still not claim below the fee floor, and the tariSeller refunds at `Er`. |
| 8 | **Low.** Template-spend comment wrong; mempool check ignored the constant; a doc comment misplaced. | Comment corrected and the restriction documented (§2); mempool gated on `stealth_input_lock_admission`; function moved. |
| 9 | **Info.** A foreign shard group can lower the pin, so an entitled refund admitted at `≥ E` may fail at execution after holding the lock. | Only the entitled refunder, only after `E`: no new loss. Documented. |

Checked and found sound by the reviewer: the admission signer set matches the engine's badges; the three-valued rule
logic matches `tracker_auth`; epoch and hash-lock atoms match the engine at a given pin; admission precedes every lock
taken from declarations; verdicts are deterministic; a re-sealed authorized claim fails; the transcript encoding is
unambiguous.

## 12. Second review (2026-12-01, cross-layer implementation)

A review of the complete running path — the local agent, the protocol client and the companion as they were used in
the combined Minotari/Ootle runs, rather than the protocol alone — found seventeen issues; the full table, resolutions
and regression coverage are in [`SUBMARINE_RELEASE_READINESS.md`](SUBMARINE_RELEASE_READINESS.md) §1. The protocol-level
consequences:

- **The tariSeller binds the hash lock from the HTLC on chain**, never from a counterparty message, and verifies the HTLC
  against its own bound terms (`agreedShaL1Output`). Each party derives the escrow spec and the escrow's commit epoch
  from its own observations.
- **One HTLC backs one swap.** A tariSeller keeps a registry of the HTLCs it relies on across all its swaps;
  verification alone cannot tell two swaps' HTLCs apart.
- **Clock consistency.** A first reveal and an escrow funding are judged on L1 heights, so both require the observed
  Ootle epoch not to be ahead of the timing profile (`clockConsistent`). The LocalNet profile's epoch lag is 3 (devnet
  constants), not 100.
- **Retries.** Claims and refunds are retried once their landing window passes; an escrow funding is retried only after
  the validator reports its deterministic id as never created; an HTLC funding is never retried. A refund has no
  deadline, so its transaction expiry is set from the epoch it is sent in, and it is sent once the validators'
  consensus epoch (the pin) has reached E.
- **Watcher prerequisites.** The indexer the tariSeller reads the claim from must keep transactions for the whole HTLC
  window and index gossip (`assessWatcherIndexer`).
