# Contention measurement — can a third party stop an HTLC claim from committing?

An **isolated, in-process multi-validator** experiment. It runs upstream's own consensus harness,
which spawns real validators, real committees and real HotStuff rounds against RocksDB — no
network, no public Esmeralda traffic, no real value, no synthetic assets beyond the substates the
harness creates for itself.

Why it matters: a cross-layer HTLC claim carries its preimage in the transaction body, and Ootle
gossips every transaction network-wide **before** executing it, so a claim that does not commit has
already leaked the secret (`docs/CROSS_LAYER_ATOMICITY_REVIEW.md`). The question is whether a
counterparty can *cause* that.

## Run it

```bash
# WSL — needs the 1.93+ stable toolchain, protobuf-compiler, cmake, clang
git clone https://github.com/tari-project/tari-ootle.git ~/ootle057 && cd ~/ootle057
git checkout v0.57.0            # 015986c1e60e7303747b9ddf514d6f5de365bf3e
cp ~/shadow-swap/tools/contention-measurement/shadow_swap_contention.rs crates/consensus_tests/src/
# register the module
sed -i 's/^mod substate_store;/mod shadow_swap_contention;\nmod substate_store;/' crates/consensus_tests/src/lib.rs
cargo test -p consensus_tests shadow_swap -- --nocapture --test-threads 1
```

Expect `4 passed`. The first build is long (the whole consensus stack).

## What it measures

Two committees, the escrow component in one and the claimant's other input in the other, so the
claim is multishard — which a real claim is (the escrow, the claimant's account, the resource and a
vault do not share a shard group). Both transactions declare the escrow as an **unversioned** write,
which is what the wallet's input resolver emits (`InputDeclaration::write` sets no version). The two
are sent to different committees to reach the simultaneous-sequencing case rather than whichever one
a single proposer happened to see first.

## Results (measured 2026-11-29, tari-ootle v0.57.0)

| The griefing transaction declares | The honest claim |
|---|---|
| the escrow only (plus its own unrelated input) | **Commit** |
| the escrow plus **4 other substates in the claimant's committee**, none of them the claimant's | **Commit** |
| the escrow **plus the claim's own other input** (a mirrored input set) | **Abort(ForeignPledgeInputConflict)** |
| the same, against a *refund* instead of a claim | **Abort(ForeignPledgeInputConflict)** |

### What follows

1. **A counterparty can deterministically abort the claim** — with a cheap transaction it is fully
   authorised to send, because an input's lock type comes from the sender's own declaration and
   ingress validates only that the substate *kind* is declarable. The griefing transaction aborts
   too; it costs a fee, and the attacker does not care, because the preimage was gossiped before
   any of this was decided.
2. **But only if it can name the claim's other input.** Sharing the escrow alone is not enough, and
   blanketing the claimant's committee with four unrelated substates is not a substitute: the
   deadlock needs the *same pair* pledged by two committees.
3. **So input unpredictability is a candidate mitigation**: if the claim deposits into, and pays its
   fee from, a freshly derived account the counterparty has never seen, only the escrow is shared
   and the measurement says the claim commits. This is **promising, not proven** — see below.
4. **Contention can deny a refund but cannot force one**, which matters for the two-phase
   reservation candidate: an adversary cannot use it to take an escrow that is reserved.

### What this does NOT establish

- One validator per committee and two committees, against Esmeralda's 40-per-shard-group committees
  and real preshard count. The mechanism should not depend on committee size, but that is reasoning,
  not measurement.
- The send pattern is **forced** to produce simultaneous sequencing. It shows the abort is reachable
  and cheap; it does not measure how often an attacker achieves it unaided.
- **Unresolved, and the reason mitigation 3 is not yet a recommendation:** the claim must also touch
  the *resource* substate, which every transaction in that resource touches and which an attacker
  can name. The wallet declares resources `read`, and a read/write conflict across committees was
  not measured here. Until it is, "make the other input unpredictable" is a hypothesis.
- Nothing here measures the economics of sustaining an attack across a whole claim window.

## Relationship to upstream's own tests

The harness's existing tests establish the surrounding mechanics and all pass on this revision:

| Upstream test | Establishes |
|---|---|
| `substate_store::an_unversioned_lock_conflict_is_deferrable` | an unversioned conflict is skipped, not fatal |
| `substate_store::a_versioned_lock_conflict_is_not_deferrable` | a **versioned** declaration makes the same conflict a hard abort |
| `deferred_lock_conflict::a_transaction_deferred_for_a_lock_conflict_is_executed_once` | a deferred transaction is still executed, exactly once |
| `consensus::multishard_unversioned_input_conflict` | fully overlapping multishard inputs abort both transactions |
| `consensus::multishard_unversioned_input_conflict_delay_prepare` | the same conflict can instead be *delayed*, depending on pledge state |

The file here is an addition to that harness, not a modification of it.
