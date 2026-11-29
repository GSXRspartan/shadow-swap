# Cross-chain atomicity: the preimage-disclosure loss, reviewed against upstream

**Scope.** The single scenario round 4 demonstrated: an L2 claim exposes a valid preimage but does
not commit, and the counterparty uses it to take both legs. This asks whether a malicious
counterparty can *cause* that, whether a SHA-HTLC can prevent it cryptographically, and what the
alternatives cost.

**Nothing here changes the protocol.** No template was altered, nothing was published, no funds
moved, mainnet untouched. The deliverable is evidence, two adversarial tests, and a recommendation.

Every claim below is cited to upstream source at a pinned revision: tari-ootle **v0.57.0**
(`015986c1e60e7303747b9ddf514d6f5de365bf3e`), cross-checked against **v0.50.1**
(`0b3f364dd0eaff9997b08d722948619981b62ce7`), and tari **v6.3.0-pre.6** (`c126ebd8`).

---

## 1. Verdict

| Question | Answer |
|---|---|
| Can a counterparty obtain the secret from an uncommitted L2 transaction? | **Yes, certainly, and without any privileged position.** Not preventable by any hashlock design on Ootle. |
| Can it deliberately cause or exploit the failure? | **It can degrade liveness, not control it.** With the input declarations the wallet actually produces, a third party can *defer* the claim but not abort it, and proposal selection is randomised with no fee priority. Blocking for a whole claim window requires sustained mempool flooding and fails if it lapses once. |
| Can a SHA-HTLC prevent this cryptographically? | **No. Neither can an adaptor-signature design, nor any revised hashlock.** The reason is structural (§4). |
| So what is the final outcome? | **Dependent on liveness assumptions**, with an adversary who can attack those assumptions at a cost. **Not cryptographically prevented. Not cheaply exploitable.** |
| Does anything in Ootle enforce protection? | Finality does, *after* commitment (no reorgs). Nothing protects a transaction before it commits: there is no private mempool and no confidential instruction argument. |

**One finding needs acting on before any live run** (§3.4): whether the claim is merely *delayed*
or *terminally aborted* depends on a property of the **wallet**, not of Shadow Swap — whether it
declares the escrow input versioned or unversioned. Today's wallet declares it unversioned, which
is the safe form. Nothing in Shadow Swap pins that, and no conformance test covers it.

---

## 2. The secret is public the moment it is submitted

Not at commitment — at submission. Four independent facts, each from source:

**2.1 The preimage is plaintext in the transaction body.** The claim is
`CallMethod { component, method: "claim", args: [Literal(preimage)] }`. Instruction arguments are
`InstructionArg::Literal(bytes)` (`crates/transaction/src/args.rs`), CBOR-encoded in the clear.
Ootle has confidentiality for *amounts* (Pedersen commitments, stealth outputs) and none for
instruction arguments: there is no encrypted-argument or sealed-input facility anywhere in the
engine or transaction types.

**2.2 Every submitted transaction is broadcast to the entire network before it executes.**

> "All transactions are gossiped on a single network-wide topic […] Shared by every node that
> participates in the transaction mesh — validators and indexers alike."
> — `crates/p2p/src/gossip.rs`, `TRANSACTION_TOPIC`

> "Gossip a transaction to the rest of the network. Since transactions are published on a single
> network-wide topic, gossipsub delivers the transaction to every validator with one publish"
> — `applications/tari_validator_node/src/p2p/services/mempool/gossip.rs::forward`

**2.3 Indexers receive them, and running an indexer is permissionless.** The indexer subscribes to
the same topic (`applications/tari_indexer/src/transaction_gossip/service.rs:103`). No stake, no
committee seat, no collusion: an adversary runs the same software Shadow Swap already reads from.

**2.4 An indexer also keeps the body whatever the outcome.** "The row is recorded whether or not
the committee sequences the transaction" (`transaction_manager/mod.rs:145`), and a terminal abort
is recorded against that row (`:207`). So a counterparty running an indexer retains the preimage of
a claim that never committed, as stored data.

**Consequence.** The window of exposure is not "the time between broadcast and commitment" — the
preimage is *irrecoverably public* from the instant the wallet broadcasts. Every mitigation that
operates after submission (retry, re-read, deadline margin) protects the *trade*, never the secret.
Round 4's write-ahead `revealAttempt` marker is therefore the correct model: the client already
treats submission as disclosure.

---

## 3. Can the counterparty cause the failure?

The adversary needs the claim not to commit. The only mechanism available to a party with no
authority over the escrow is **substate lock contention**.

### 3.1 Anyone can take a write lock on anyone's component

Lock types come from the sender's own declaration, not from what the transaction does:

```rust
pub struct InputDeclaration { substate_id, version: Option<SubstateVersion>, is_write: bool }
```
— `crates/common_types/src/input_declaration.rs`, where `is_write` **defaults to true** in JSON
(`write_by_default`).

The declaration is an **upper bound**, so declaring a write and only reading is legal and expected:

> "A JSON declaration that omits it is taken as a write: an over-declaring transaction locks more
> than it needs and runs slowly, where an under-declaring one would abort part-way through
> execution."

Ingress validates only that the substate *kind* is declarable — a component is
(`crates/transaction_validation/src/inputs_are_declarable.rs`); authority over the substate is an
execution-time concern and is never consulted at locking. So the cheapest griefing transaction is
**fully authorised and succeeds**: call `terms()` on the escrow (`AccessRule::AllowAll`) while
declaring the escrow as a write input.

### 3.2 A held write lock blocks the claim

`crates/consensus/src/hotstuff/substate_store/pending_store.rs`, Write branch: an existing write
lock from another transaction refuses any further lock unless both are local-only. Upstream's own
test pins it: `it_disallows_more_than_one_write_lock_non_local_only`
(`crates/consensus_tests/src/substate_store.rs:149`).

### 3.3 Deferred, or aborted? — this is the whole severity question

```rust
fn is_versioned_lock_conflict_hard(existing_lock, existing_is_local_only, existing_version, requested_version) -> bool {
    if requested_version != existing_version { return true; }
    match existing_lock { Write => true, Output => !existing_is_local_only, Read => false }
}
```
…consulted **only when the requesting lock names a version**. Upstream tests both outcomes:

| Requesting transaction declares | Result | Upstream test |
|---|---|---|
| the input **unversioned** | **deferrable** conflict — "the proposer skips a transaction whose locks failed without a hard conflict […] the transaction may be proposed later at whatever version is live then" | `an_unversioned_lock_conflict_is_deferrable` |
| the input **versioned** | **hard** conflict — `TransactionExecution::abort(...)`, terminal for that transaction | `a_versioned_lock_conflict_is_not_deferrable`; `transaction_manager/manager.rs` "⚠️ PREPARE: Hard conflict when locking" |

A deferred claim is not lost. It stays in the pool and is retried every block, and it commits as
soon as no conflicting lock is held.

### 3.4 What the wallet actually declares — and the gap

The wallet resolves inputs with `InputDeclaration::write(substate_id)`
(`crates/wallet/ootle-rs/src/provider/input_resolver.rs:130`), and `write()` sets `version: None`:

```rust
pub fn write<T: Into<SubstateId>>(id: T) -> Self { Self::new(id.into(), None, true) }
```

So **today's wallet produces the safe form**, and griefing can only defer. That is a load-bearing
property of this protocol's safety and it lives entirely in the wallet:

- Shadow Swap does not and cannot set it — the dApp sends instructions; the wallet resolves inputs.
- A wallet that used `write_versioned` instead would turn every griefing transaction into a
  **deterministic, single-shot abort** of the claim. That is the materially worse variant.
- Nothing in this repository pins or detects it. **Action: add it to the wallet conformance
  matrix** (`apps/web/e2e/wallet-conformance.spec.ts` and
  `docs/L1_DAPP_INTERFACE_PROPOSAL.md`), and verify it on each supported wallet before a live run.

### 3.5 The adversary cannot buy or grind priority

Proposal selection is randomised, with no fee market:

```rust
let start_id = TransactionId::new(rng.random());
tx.transaction_pool_for_each_ready(block_id, filter, &start_id, max_candidates, max_reads, |rec| sample.offer(rec, &mut rng))?;
Ok(sample.into_batch(&mut rng))
```
— `crates/storage/src/consensus_models/transaction_pool.rs::get_batch_for_next_block`, whose
candidates are "the accepted records that follow a random transaction id, wrapping around".

So the adversary cannot pay to be ordered first, and cannot grind a transaction id that sorts
ahead of the claim: the sampling window moves randomly every call. Their own conflicting
transactions also contend with each other, since only one write lock on the escrow can be held at
a time.

### 3.6 Cost of the attack, and why it is not cheap

To win, the adversary must hold a write lock on the escrow in **every** block from before the
claimant's first attempt until the L2 deadline — on Esmeralda, a 4-epoch window (~2 h 40 m) at a
10 s `pacemaker_block_time` (`ESMERALDA` in `consensus_constants.rs`), so of the order of 10³
blocks. One block in which the claim is sampled ahead of their transactions ends the attack and
settles the swap honestly.

Because selection is random, denying ~10³ consecutive blocks needs the adversary's conflicting
transactions to dominate the sampled pool throughout — i.e. sustained mempool flooding with a fee
per transaction, not one cheap transaction. An order-of-magnitude estimate from the sampling model
puts the required concurrent flood in the high hundreds to low thousands of pending conflicting
transactions for an even chance; this is **derived from reading the selection code, not measured**,
and the one experiment that would settle it needs a live multi-validator network (§8).

Meanwhile the adversary's own L2 escrow stays locked for the duration, and if the attack lapses it
loses nothing but the fees — the swap simply completes.

### 3.7 The asymmetry that makes disclosure dangerous at all

The claimant's L2 claim is contendable. The counterparty's **L1 claim is not**: Minotari is a UTXO
proof-of-work chain with no lock-conflict concept, and the HTLC script's claim branch carries no
height condition —
`HashSha256 PushHash(h) Equal IfThen PushPubKey(dest) Else CheckHeightVerify(height) PushPubKey(sender) EndIf`.
Once the preimage is public, the counterparty's L1 claim will confirm, and nobody can stop it.

**That asymmetry — a blockable claim on one chain, an unblockable one on the other — is the
vulnerability.** The hashlock is not.

---

## 4. Why no hashlock design can prevent this cryptographically

Two independent reasons, and the second is the one that matters.

**4.1 The witness is the secret, and witnesses are broadcast.** In a hashlock the thing that
unlocks the escrow *is* the secret, and it must be presented in a transaction the network
validates. On Ootle every transaction is broadcast network-wide before execution (§2). Therefore
disclosure strictly precedes finality, always, by construction. No parameter choice, margin, retry
policy or template rule changes this. A design could only avoid it if the claim were final on
arrival (no BFT protocol is) or if the mempool were private (Ootle's is not, by explicit design).

**4.2 Adaptor signatures do not fix it either.** This is the key negative result, and it is why the
second alternative in the brief should be rejected rather than scheduled.

In an adaptor-signature swap the secret is not in the transaction *arguments* — it is recoverable
from the published *signature*. But the signature is in the transaction body, and the body is
gossiped before commitment exactly as before. The counterparty extracts the secret from the
broadcast signature of a transaction that never commits. Adaptor signatures move the disclosure
from an argument to a signature; they do not move it to after finality.

Adaptor-signature swaps are safe on Bitcoin-like chains for a different reason: there, a valid,
adequately-fee'd transaction confirms, and no third party can abort it. The property doing the work
is *unblockability*, not the signature scheme. Ootle's contendable claim is what breaks it, and it
breaks the adaptor construction identically.

**4.3 So the achievable goal is not "prevent disclosure" but "make disclosure unprofitable."** The
loss needs two things at once: (i) the discloser's claim does not commit — a liveness property, not
makeable cryptographic; and (ii) the counterparty can still refund its own leg — **consensus-
enforceable by the template**. Only (ii) is available to us, and the current template does not use
it: `refund` becomes available on expiry regardless of what the claimant has done. Engine test
`h13` executes precisely that.

---

## 5. The three alternatives, compared

| | Prevents disclosure | Removes the profit | L1 feasible | Browser-only feasible | Cost |
|---|---|---|---|---|---|
| **A. Keep SHA-HTLC, two-phase claim** (reserve → reveal) | No | **Yes, consensus-enforced** | unchanged | **yes** | template change + republish + deadline math |
| **B. Adaptor signatures** | **No** (§4.2) | No | **no** — nothing upstream | **no** | very high |
| **C. "No exposure before settlement"** | Impossible on Ootle (§4.1) | — | — | — | — |
| **D. Upstream lock fix** | No | **Yes — removes the tool** | unchanged | **yes** | upstream review cycle |

### A. Two-phase claim — recommended for specification
Split "acquire the exclusive right to claim" from "exercise it":

- `reserve()` — callable only by the named claimant, only before expiry, **carries no secret**.
- while a reservation holds, `refund()` is refused until `reserved_at + GRACE`.
- `claim(preimage)` — as today, allowed while reserved.

Why it changes the outcome, rather than the odds:

- The claimant discloses **only after** a committed reservation, and the reservation transaction
  contains no secret. If the adversary griefs the reservation, nothing is ever disclosed and the
  trade simply times out with both legs refunded — a failed trade, not a loss.
- Once reserved, the counterparty **cannot refund** for the grace period. Its only path to the
  profit is to deny the reveal for that entire window while its own escrow stays locked.

What it does **not** do: it is still not cryptographic, and `GRACE` is a new hostage risk in the
other direction — a claimant who reserves and never reveals locks the funder's escrow for `GRACE`.
That bounds `GRACE`, and `GRACE` must fit inside the L1 margin, so the deadline arithmetic
(`atomicSwap.ts`) changes and the published artifact and its address change. **Not implemented:
this needs a decision, not a commit.**

### B. Adaptor signatures — recommended against
Beyond §4.2: `grep -rn adaptor` over all of `base_layer` and `applications` at tari
`v6.3.0-pre.6` returns **nothing**. TariScript has `CheckSig` and `CheckMultiSig*`
(`infrastructure/tari_script/src/op_codes.rs`), so a 2-of-2 construction is *expressible*, but
there is no wallet API to build, adapt or sign one, and the HTLC script is fixed inside
`send_sha_atomic_swap_transaction`. It would require substantial upstream wallet work and a
browser-side Minotari signer that does not exist (`docs/L1_BROWSER_WALLET_ANALYSIS.md`). It buys
nothing against this threat.

### C. A claim that exposes nothing before irreversible settlement — not available
This requires either atomic-on-arrival finality or a private mempool. Ootle offers neither, and §2
shows the mempool is deliberately a single public topic.

### D. The upstream fix — the only route to an enforced guarantee
The griefing tool is that a transaction can hold a **write** lock on a substate it never writes.
The targeted change is to make the lock reflect use rather than declaration: when execution
performs no write to a write-declared input, treat it as a read lock, or make such a conflict
always deferrable. That removes the contention tool entirely while leaving legitimate
over-declaration working. Offered here as a direction for upstream discussion; it has **not** been
prototyped against the engine, and the interaction with multishard pledging (which must know lock
types before execution) is exactly the part needing upstream review.

---

## 6. What Ootle itself enforces (brief question 4)

| Mechanism | Protection |
|---|---|
| BFT finality | **Real, and post-commitment only.** A committed L2 claim cannot be reorganised, so round 3's withdrawal of L1 settlement on reorg has no L2 analogue. Irrelevant to this attack, which operates pre-commitment. |
| Private transaction inputs | **None exist.** Confidentiality covers amounts, not instruction arguments (§2.1). |
| Submission path | **No private route.** One network-wide gossip topic; the wallet's own submission publishes to it (§2.2). |
| Transaction validity window | `max_transaction_validity_epochs: 2160`. A deferred claim stays sequenceable, which helps the claimant; it does nothing about disclosure. |
| Fee market / priority | **None** (§3.5). Cuts both ways: the adversary cannot buy priority, and the victim cannot buy it back. |

---

## 7. Mitigations available without a protocol change

Risk reductions, explicitly **not** guarantees:

1. **Pin the unversioned-input property** (§3.4). Highest value for the least work. Without it the
   attack is deterministic instead of probabilistic. Belongs in wallet conformance.
2. **Pre-disclosure canary.** Before disclosing, submit a transaction that write-locks the escrow
   and carries **no secret** (e.g. `terms()` declared as a write). If it cannot commit, the escrow
   is contended — do not disclose. This narrows the exposure from the whole claim window to roughly
   one block round. It does not prevent the attack: the adversary can begin contending in the block
   after the canary commits. Modelled in
   `packages/protocol-client/test/cross_layer_execution.test.cjs`
   ("mitigation (specified, not implemented)"); costs one fee and one wallet approval, so adopting
   it is an operator decision.
3. **Keep claiming after disclosure** — already shipped in round 4, and correct: once the secret is
   out, withholding the retry can only guarantee the loss.
4. **Minimal amounts for the first live runs.** The attack's profit scales with the swap; its cost
   does not. Small amounts are below any rational attacker's threshold.

---

## 8. What was tested, and what could not be

**Added in this round:**

| Test | What it establishes |
|---|---|
| `h13_a_leaked_preimage_gives_the_claimant_no_protection_once_the_escrow_expires` (engine, both cohorts) | Once expired, the funder refunds in full while holding a valid preimage, and the claimant has **no call** that could have prevented it — `reserve`/`extend`/`lock`/`register_preimage` all fail. A failed claim records nothing on chain, so the chain cannot even show the disclosure. |
| `attack: the counterparty griefs the escrow, takes the secret from the first attempt, and ends with BOTH legs` | The end-to-end loss with an **active** adversary: the secret is public from attempt 1, round 4's retry loop runs the whole window and cannot help, the counterparty refunds L2 and claims L1 before any L1 refund is possible, and the victim ends with neither leg. |
| `attack: no client-side setting prevents it` | With the largest possible margin, a fresh read and every precondition satisfied, the first claim still discloses. `CLAIM_L2_SAFETY_EPOCHS` bounds *when* a claim may be sent, never *whether* it lands. |
| `mitigation (specified, not implemented): a no-secret write-lock probe…` | The canary detects contention before anything is disclosed; the trade then times out with both refunds instead of a loss. |

**Not testable here, and therefore not claimed:**

- The lock-contention mechanism is **verified by source reading and by upstream's own unit tests**
  (`crates/consensus_tests/src/substate_store.rs`), not by running it. `TemplateTest` executes the
  engine with no consensus layer, so it cannot model locks at all; the simulator models the
  *consequence* of contention, with the mechanism cited rather than executed.
- The feasibility and cost of sustaining contention across ~10³ randomly-sampled blocks needs a
  live multi-validator network. **This is the experiment that should decide whether mitigation 1 +
  4 suffice, or whether design A is required.** It is a measurement on Esmeralda with no funds at
  risk: fund an escrow, attempt to deny a claim on it, and count.

---

## 9. Recommendation

> **Updated by `docs/CROSS_LAYER_ATOMICITY_DECISION.md` (round 6).** Two things in this review are
> now settled by measurement rather than reading, and one claim of mine was wrong:
>
> 1. **Adaptor signatures DO exist upstream** — in **tari-ootle**, not Minotari. §4.2's grep covered
>    the wrong repository. The conclusion (do not adopt them for this threat) survives, but it is
>    re-derived from RFC-0310 and from `extract` in `crates/wallet/crypto/src/adaptor.rs`.
> 2. **The contention attack is deterministic, not probabilistic.** §3.5-§3.6 argued an adversary
>    cannot buy or grind priority and would need sustained flooding. That is true for a griefing
>    transaction that shares only the escrow — measured: the claim commits. But one that *mirrors
>    the claim's whole input set* aborts it outright, and the extra input it needs is the claimant's
>    L2 account, which the invitation exchanges. The §3.6 cost estimate does not apply.
> 3. Consequently the §9.3 plan ("pin the unversioned property, then measure") has been carried out,
>    and the answer is: **keep live trading disabled.**

1. **Do not fund real swaps, publish, or enable mainnet.** Unchanged.
2. **Correct the repository's own status.** The end-to-end routes are *not* "ready for supervised
   live testnet execution" at meaningful value. `docs/CROSS_LAYER_QUALIFICATION.md` §3a is updated
   accordingly in this round.
3. **Do these two before any live value, in this order:** pin the unversioned-input property in
   wallet conformance (§7.1), and run the contention measurement of §8 on Esmeralda.
4. **Reject adaptor signatures** (§4.2, §5B). It is the costliest option and does not address the
   threat. Do not schedule it.
5. **Do not rewrite the hashlock.** Disclosure before finality is structural; a revised hashlock
   buys nothing.
6. **Decide on design A (two-phase claim) once §8 is measured.** It is the only change that
   attacks the profit rather than the probability, it is a contained template change, and it keeps
   the browser-only architecture intact. Specified in §5A; deliberately not implemented.
7. **Raise design D upstream.** It is the only route to an enforced guarantee, and it benefits
   every Ootle application that escrows value in a component, not just this one.

**Browser-only Web Tari Universe remains the product goal and is unaffected by all of this.** None
of the recommended work needs a console wallet: §7.1 is wallet conformance, §7.2 is one extra
transaction, design A is a template change. The patched console wallet stays what it was — test
infrastructure for the L1 amount promise (`tools/minotari-mvp-patch/`).
