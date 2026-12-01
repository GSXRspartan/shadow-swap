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

Nothing here has touched a live network. Esmeralda's indexers were not reachable from the environment this was written
in, and no transaction was authorized.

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

1. **Localnet, both chains.** Build `tari_swarm_daemon`, the validator node and the indexer from the patched tree
   (devnet/localnet constants turn the rule on) and Minotari's localnet binaries. With the tool's builders and the L1
   companion: (a) stock HTLC on L1 → escrow funded → hash-lock claim → L1 claim with the preimage; (b) a second swap
   left to time out → escrow refund at `E` → L1 refund at `h1`; (c) the adaptor profile once the Minotari PTLC wallet
   path exists. Restart the driver between steps; it must resume from its journal. Then name the escrow from a key
   entitled to neither leaf and confirm the mempool refuses it and, sent straight to consensus, it aborts holding no lock.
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
