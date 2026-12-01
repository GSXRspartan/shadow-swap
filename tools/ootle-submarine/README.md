# ootle-submarine

The Ootle (L2) leg of a Shadow Swap submarine swap between Minotari XTM and Ootle TARI, built on upstream's crates
(`tari-ootle` `development` @ `36c53600881b9cec4e8ddf5ee8c96ec7a31de2ba`). Protocol design and evidence:
[`docs/SUBMARINE_SWAP_PROTOCOL.md`](../../docs/SUBMARINE_SWAP_PROTOCOL.md).

| Module | What it does |
|---|---|
| `codec` | From the agreed `EscrowSpec` (the JSON `escrowSpec()` produces in `@tari-ootle/protocol-client/submarine`): the condition tree, the unspendable key (`RistrettoPoint::from_uniform_bytes` of the transcript-derived input), the transcript mask, the commitment, the `KeyAndScript` authorization. |
| `build` | The funding transaction (an account's revealed TARI → the escrow), the hash-lock claim (`max_epoch = E − 1`, as lock admission requires), the adaptor claim and the refund; the authorization message, signatures and seal. |
| `inspect` | The summary of a claim a pre-signer is asked to sign, and `verify_claim_for_presign` (the Rust twin of `verifyPtlcClaimForPresign`). |

**Why this exists.** Upstream's wallet SDK cannot create the escrow: `pay_to_output_authorization` maps every condition
tree to a script-only output, which stealth input lock admission cannot protect (a template can spend it, so a
transaction that names it can lock it). This crate builds the `KeyAndScript` escrow from the wallet's lower-level
statement builder. Private patch 0003 adds `PayTo::KeyAndConditions` upstream so that wallets can do it themselves.

## Evidence (all offline)

`tests/engine.rs` runs the transactions this crate builds through upstream's engine (`TemplateTest`, fees on, stealth
TARI): the escrow is funded exactly (its committed id and authorization match the codec), claimed by the preimage
before `E`, refused without the key or the preimage, refunded only from `E` and only by the funder; the adaptor claim
is pre-signed only after verification, completed with `t`, accepted, and reveals `t`; every malformed claim is refused
by the pre-signer. With `--features private-lock-admission` (only against the patched tree) it also checks that lock
admission admits the claims and refunds it builds and refuses a griefer and a late-expiry claim.

**On a real local Ootle network** (`localnet/run-localnet.sh`; log in `localnet/evidence-2026-12-01/`): one validator
node and one indexer built from tari-ootle `36c5360` with the lock-admission patch, a configured epoch oracle (20 s
epochs), no Minotari node. Every transaction below was built by this crate, submitted through the indexer's REST API,
executed by the validator's consensus, and read back from the indexer:

| Scenario | Result |
|---|---|
| SHA: fund the escrow from the faucet; read it back (id = commitment of the transcript mask and amount; `KeyAndScript(unspendable, agreed root)`); claim with the preimage, `max_epoch = E − 1`; read the preimage out of the committed claim | committed; preimage recovered from chain |
| Refund path: fund, **stop the process**, resume in a new process from the state file and the chain; an early refund and a claim by another key are **refused by the node's mempool** (`StealthInputLockRefused`); after E a claim is refused; the funder refunds from E; a second refund is refused (escrow spent) | as stated, in every run |
| PTLC: fund; the claimant builds the claim; the pre-signer verifies it exactly and pre-signs under `T`; the claimant completes with `t`; `t` is recovered from the committed claim's signature | committed; `t` recovered |

Two observations from the runs: an indexer's reported epoch can lead the validators' (a claim submitted when the
indexer said `E` was pinned at `E − 1` and correctly committed), so deadlines are judged at the consensus pin and
decisions keep their epoch slack; and an indexer may serve a cached substate for a while after it changes (here up to
`substate_cache_max_serve_lag_secs` = 300), so "is it spent" is answered by the validators, not the cache.

Not run: Esmeralda (unreachable from the environment this was written in, and no transaction was authorized), a
multi-committee network, and the Minotari leg (see below).

**Across two committees** (`localnet/run-multicommittee.sh`, 14 validators: LocalNet's committee size is 7 and the epoch
manager forms ⌊N / 7⌋ committees, so the oracle file's shard groups alone do not split a smaller set): the same three
scenarios pass; funding, the refund and the adaptor claim run as cross-committee transactions (prepare, foreign pledges,
LocalAccept/AllAccept on both committees), and every member of each committee ends at the same height
(`localnet/evidence-2026-12-01/run-multicommittee-14vn.txt`, `multicommittee-transaction-placement.txt`). The
single-committee `run-localnet.sh` stays the separate regression.

**Single steps for an orchestrator** (`ootle-submarine-localnet <indexer> step …`, JSON on stdout): `new-key`,
`new-wallet`, `spec`, `fund`, `claim-sha`, `refund`, `escrow-observe`, `escrow-state` (proof-verified), `find-spend`
(the TARI seller's watcher), `read-witness`. `tools/submarine-localnet/cross-layer.mjs` drives the Ootle leg of the
cross-layer swaps through them.

## Run the local network

```bash
OOTLE_TREE=/path/to/tari-ootle  tools/ootle-submarine/localnet/run-localnet.sh
```

Builds the validator node, indexer and the scenario binary (feature `localnet`, which refuses any network but
LocalNet), starts both nodes with a configured oracle, runs the three scenarios, and stops the nodes.

## Build and test

Against the pinned upstream revision (no private patch):

```bash
cargo test
```

Against a local tari-ootle tree with patches 0001–0003 applied (reuse its `target/` to save the build):

```bash
# patch.toml maps each tari-ootle crate used here to the local tree, e.g.
#   [patch."https://github.com/tari-project/tari-ootle"]
#   tari_ootle_transaction = { path = "/path/to/tari-ootle/crates/transaction" }
#   (… tari_engine_types, tari_template_lib_types, tari_ootle_wallet_crypto, tari_ootle_common_types,
#      ootle_byte_type, tari_template_test_tooling, tari_template_lib)
CARGO_TARGET_DIR=/path/to/tari-ootle/target cargo test --config patch.toml --features private-lock-admission
```

A build with `--config patch.toml` rewrites `Cargo.lock` with local paths; `git checkout Cargo.lock` restores the
committed, git-pinned one.

Regenerate the cross-language fixture the protocol client's tests read:

```bash
OOTLE_SUBMARINE_WRITE_VECTORS=../../packages/protocol-client/test/fixtures/submarine_presign_vectors.json \
  cargo test --test engine write_cross_language_vectors
```

CLI (offline):

```bash
cargo run -- spec escrow-spec.json           # key, condition root, leaf hashes, commitment, amount
cargo run -- unspendable-key-input <hash>    # cross-check against the TypeScript client
```

## LOCAL_VERIFICATION_REQUIRED

These need the operator's machine: a funded key, a node or indexer, and, for Esmeralda, explicit approval of every
transaction. None was run here.

1. **The Minotari leg on a localnet.** The Ootle leg ran here (above); the L1 leg needs Minotari's localnet binaries
   (`minotari_node`, `minotari_console_wallet`, `minotari_miner`) and the L1 companion: stock HTLC on L1 → the escrow
   funded against it → hash-lock claim → L1 claim with the preimage read from the committed claim; and a second swap
   left to time out → escrow refund at `E` → L1 refund at `h1`. A multi-committee Ootle localnet (several validators in
   two shard groups) would also exercise the cross-committee path the private harness measured.
2. **Esmeralda, supervised.** Two operator-controlled test wallets, minimal value, each transaction printed and approved
   before submission, and every outcome read back independently from two indexers (`ootle-rs` with
   `IndexerTrust::Verify`). Esmeralda does not enforce lock admission, so this checks mechanics between wallets one
   operator controls; it is not a market swap and does not change the app's `CONSENSUS_UNSAFE` gate.
3. Before either, read the network's validator version and confirm the transaction format and stealth rules match the
   pinned revision.

## Handling

- The escrow mask is derived from the transcript so both parties can open the escrow; it hides the amount from
  everyone else and authorizes nothing.
- Claim-leaf keys must be single-use per swap: a completed authorization puts the key's badge in scope of the whole
  claim, which is why the pre-signer verifies the claim exactly.
- Nothing in this crate writes a secret to disk. A caller that stores the claimant's output mask or a preimage keeps it
  in the protocol client's secret store, never in a swap record.
