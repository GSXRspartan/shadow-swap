# Native submarine swaps between Minotari XTM and Ootle TARI

**Status (2026-12-01).** The protocol is implemented and its atomicity argument is checked, but it is **not live
anywhere**. It depends on one consensus property, *stealth input lock admission*, which no Ootle network enforces today.
A fix for that property is implemented and measured against upstream's own consensus code, privately, and has not been
submitted. In the app, submarine swaps are refused on every network (`submarineSwapAvailability` → `CONSENSUS_UNSAFE`),
behind an experimental flag that is off by default, and never offered on mainnet. Nothing was published, no funds
moved, and no upstream contact was made.

| | |
|---|---|
| Consensus blocker | A transaction's input locks are taken from its own declaration, before anyone checks it may spend the input. A counterparty can therefore hold the swap escrow locked against the honest claim until the refund opens. |
| Fix | **Stealth input lock admission** — refuse, before any lock, a transaction that declares a stealth TARI output it cannot spend. Implemented on upstream `development` @ `36c5360`; harness-verified; private. |
| Profiles implemented | `sha256-stock-htlc` (works with today's Minotari wallet) and `rfc0310-ptlc` (RFC-0310 adaptor construction **without its lapse path**). |
| Model | Exhaustive two-chain adversarial exploration: safe for both roles with the fix, unsafe without it, and RFC-0310's lapse path shown unsafe. |
| Real-code evidence | Minotari's TariScript interpreter (L1 scripts), Ootle's multi-validator consensus harness (lock admission), Ootle's engine (escrow spends, adaptor completion). |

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
   public-key requirements against the signers (exact), `AfterEpoch`/`BeforeEpoch` against the pinned epoch (exact),
   `HashLock` against the witness data (exact); template predicates, covenants and requirements a proof or a frame's
   badges could meet are *undecided* and never cause a refusal; or
3. it carries no top-level spend of it and the output has **no** spend key (a script-only output, which a template may
   legitimately spend by a leaf only a frame's badges satisfy).

Everything else is refused. In particular an output *with* a spend key can only be locked by its key's signer or by a
top-level spend revealing an admissible leaf.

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

**One behaviour change.** A `KeyAndScript` output can no longer be spent by its script path *from inside a template*
unless the transaction is signed by the spend key or also reveals the leaf at top level. No upstream wallet produces
such outputs for template-mediated spends today; this is called out for upstream review.

**Evidence** (upstream `development` @ `36c5360`, private branch):

| Layer | What ran | Result |
|---|---|---|
| Decision function | 13 unit tests (key-only, 2-of-2 adaptor leaf, timelocked refund, hashlock claim, forged leaf, undecided atoms, script-only, m-of-n) | 13/13 |
| Consensus manager | prepare of a real stored TARI escrow | griefer aborts holding no lock; claimant locks; rule off = upstream behaviour (3/3) |
| Multi-validator harness | upstream HotStuff/RocksDB harness, two committees, a real stealth TARI escrow, repeated griefing transactions (method withheld; private package) | rule **off**: claim never commits in 80 rounds; rule **on**: claim commits in every trial, no grief commits |
| Latency with the rule on | 5 trials each, escrow committee block height at finality | single-committee claim 2 → 3; cross-committee 14 → 15–19. Refused griefs still cross committees as aborts; no lock deferral was observed |
| Validator node | `cargo check -p tari_validator_node` with the ingress check | clean |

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
derived from the transcript hash (`unspendableKeyInput` → tari_crypto `from_uniform_bytes`). The unspendable key path is
what makes the escrow "owned" under lock admission: only a top-level spend revealing an admissible leaf may lock it.
A script-only escrow would leave the template route open and is refused by verification.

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

- sha: `E = ⌊(h1 − margin − reaction − mine − slack − lag) / EL⌋`. The latest successful reveal is before epoch `E`
  can begin at its latest, so the tariSeller's L1 claim is mined strictly before `h1`, when the stock script's refund
  branch opens and its claim branch **stays open** (interpreter-verified).
- ptlc: `Er = ⌊(h1 − 1 + reaction + commit + margin − lag) / EL⌋ + 1`. The latest `t` can be published by a valid swap
  is `h1 − 1`; the xtmSeller's claim commits before the refund can be in force at its earliest.
- The tariSeller funds only against an L1 leg mined within the quote's funding window; the xtmSeller reveals (sha) only
  while the claim can still commit before `E` can begin; the tariSeller publishes `t` (ptlc) only while the swap is
  certain to be mined before `h1`.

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
| 2 | Ootle finality | A BFT commit is final; the claimant treats a committed escrow as final. The epoch-change delay is bounded by `epochStartSlackBlocks` and every deadline is taken at the unfavourable end. | resolved under the stated liveness bound |
| 3 | Fee on the claim path | Fixed in the transcript (`l2ClaimFeeMicro`), paid from the escrowed funds via a revealed output. The pre-signature binds the whole claim transaction, so no covenant is needed. The **claimant** builds the claim: a pre-signer who chose the claim's output could create that output first and pin the claim to failure. | resolved |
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
| sha, lock admission **off** | **loses** (escrow held locked to the deadline) | safe | — |
| sha, lock admission on | safe (149,358 states) | safe (24,538) | completes |
| ptlc, lock admission **off** | **loses** | safe | — |
| ptlc, lock admission on | safe (308,514) | safe (145,701) | completes |
| RFC-0310 as written, on | safe online; **loses** if offline across `[h1, h2)` | safe | completes |
| verification disabled | **loses** (own-key escrow; short refund) | **loses** (wrong L1 lock) | — |

Offline sweeps (lock admission on): in `sha` the xtmSeller is safe for every offline window and the tariSeller must be
online between the reveal and `h1`; in `ptlc` the tariSeller is safe for every window and the xtmSeller must be online
between the swap and `Er`; RFC-0310 as written also loses for an xtmSeller offline from the start, which the no-lapse
script does not.

| Property | Status |
|---|---|
| 1. No party ends with both assets | demonstrated in the model, given lock admission and the liveness bounds |
| 2. Honest recovery | demonstrated: the honest party ends with its own asset or the counterparty's, given it is online in its window |
| 3. Disclosure never unprotected | demonstrated: every reveal is gated on a verified, final counterparty leg and a deadline check |
| 4. Deadline ordering | demonstrated for the derivations in `timing.ts`; unit-checked on Esmeralda and mainnet constants |
| 5. Rejection, delay, interruption, recovery | demonstrated over delays, refusals and offline windows; recovery is by construction (pure decisions over a write-ahead journal) and unit-tested |
| 6. Terms cannot be changed | demonstrated against malformed escrows and L1 outputs; amounts, keys, lock and deadlines are bound by the transcript and the escrow root |
| 7. No replay across swaps, networks or wallets | tested: every term changes the transcript hash, messages and the unspendable key are bound to it |

**Assumptions** (not demonstrated): lock admission is deployed and fewer than a third of each committee is Byzantine;
valid L1 transactions are mined within `l1MineDelayBlocks` and uncontended Ootle transactions commit within
`l2CommitDelayBlocks`; reorgs are shallower than `l1FinalityConfirmations`; the epoch-change delay stays within
`epochStartSlackBlocks`; the cryptography is as specified. **Unresolved:** an independent review of the model and the
consensus fix (blocked during this session — see the report); a proof beyond bounded exploration.

## 7. Evidence: actual versus simulated

| Evidence | Kind |
|---|---|
| L1 scripts — stock HTLC, no-lapse PTLC, RFC as written — 19 boundary cases | **actual** Minotari `tari_script` interpreter; the TS builders match its bytes |
| `ToRistrettoPoint(t) = t·G` equals the Ootle adaptor point | **actual** (same tari_crypto 0.24.1) |
| Lock admission | **actual** upstream consensus code: unit, manager and multi-validator harness (mock executor) |
| Escrow spends, deadlines, unspendable key, adaptor completion and extraction | **actual** upstream engine (`crates/engine/tests/shadow_swap_escrow.rs`, private) |
| Atomicity under adversarial schedules | model (scaled, exhaustive) |
| Decision function, transcript, journal, driver, app gate | TypeScript unit tests |
| Any Esmeralda transaction, any live wallet | **none** |

## 8. Integration in Shadow Swap

- `@tari-ootle/protocol-client/submarine`: deadlines, decisions, verification, transcript, escrow spec, journal, L1
  scripts, driver (ports for L1, Ootle and messages; write-ahead step runner), model.
- `apps/web/src/services/protocolDeployment.ts`: `stealthInputLockAdmission` (false on every network) and
  `submarineSwapAvailability` (mainnet refused, `CONSENSUS_UNSAFE` without the capability, experimental flag off by
  default). The existing CrossLayerHtlc gate is unchanged.
- The L1 port for `sha256-stock-htlc` maps onto the companion's existing `SendShaAtomicSwap` / `ClaimShaAtomicSwap` /
  `ClaimHtlcRefund`. The Ootle port needs a wallet that builds stealth condition-tree outputs with a chosen key path
  and spends them by script path; Shadow Swap's wallet adapter does not have one yet.

## 9. Remaining dependencies and local validation

Upstream: lock admission merged and activated on a network; a Minotari wallet path to create and spend a custom-script
output (for `rfc0310-ptlc`); a wallet or WASM export of the escrow codec (condition root, unspendable key). None of these
can be provided by this repository alone.

LOCAL_VERIFICATION_REQUIRED, on a machine with the binaries:

1. Apply the private patch to tari-ootle `development` and run `cargo test -p tari_ootle_transaction stealth_lock_admission`,
   `cargo test -p tari_consensus --lib`, `cargo test -p consensus_tests`, `cargo test -p tari_engine --test shadow_swap_escrow`.
2. Run a localnet built from the patched tree (devnet constants enable the rule) and repeat the escrow claim with a
   competing transaction naming the escrow; confirm the competitor is refused at the mempool and in consensus.
3. Minotari: confirm on a regtest/localnet node that the stock HTLC claim is accepted after the refund height (the
   interpreter says it is) and that the wallet's `ClaimHtlcRefund` supplies a non-preimage input.

## 10. Roadmap

**To public Esmeralda swaps:** responsible disclosure and upstream review of lock admission → upstream merge → Esmeralda
upgrade enabling it → escrow codec exposed by a wallet/WASM → an Ootle wallet port in Shadow Swap → a supervised
`sha256-stock-htlc` swap at minimal value between two operator-controlled wallets → then `stealthInputLockAdmission:
true` for that generation and the experimental flag for testers.

**To mainnet:** all of the above proven on Esmeralda across both directions and failure drills; independent security
review of the fix, the protocol and the code; a Minotari PTLC wallet path and the `rfc0310-ptlc` profile for privacy;
mainnet activation of lock admission by upstream; and an explicit decision to lift the mainnet refusal in this app.
