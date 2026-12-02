# Minotari wallet patch: an HTLC output that states its amount

**Not applied to any network by this repository.** The patch is for the operator's own L1
console wallet build, for supervised Esmeralda testing, and is prepared separately as an
upstream contribution. Nothing here was submitted upstream.

## Why

A Minotari amount is a Pedersen commitment. `send_sha_atomic_swap_transaction` builds the HTLC
output with `RecipientSpec::stealth`, whose `minimum_value_promise` defaults to **zero**, so
nothing on chain states what the output holds. Shadow Swap therefore refuses to fund the L2 leg
against it (`l1AmountProof` stays null) — correctly, because the alternative is trusting the
counterparty's word for the amount.

Measured, not inferred: on stock `v6.3.0-pre.6` the extended upstream test below fails with
`left: MicroMinotari(0), right: MicroMinotari(10000)` — a 10,000 µT HTLC promising nothing.

## Exact upstream target

| Item | Value |
|---|---|
| Repository | `https://github.com/tari-project/tari` |
| Release | `v6.3.0-pre.6` = `c126ebd8f0ea3ae3970d39f3dd6b4f4641dac87f` (2026-11-26, latest tag) |
| Also applies cleanly to | `development` @ `57766e700cd1784d73e2e7dd25fcfeb6a850f150` (2026-11-27) |
| File changed | `base_layer/wallet/src/transaction_service/service.rs` (+1 line) |
| Test extended | `base_layer/wallet/tests/transaction_service_tests/service.rs`, `test_htlc_send_and_claim` (+36) |
| Patch | `0001-wallet-htlc-output-promises-its-amount.patch` (git format-patch, this directory) |

The functional change, in full:

```diff
         tx_builder.with_recipient_spec(
             RecipientSpec::stealth(destination.clone(), amount, output_features, payment_id.clone())
+                .with_minimum_value_promise(amount)
                 .with_keys(RecipientKeys::DiffieHellmanEncrypted)
```

## Why it is safe and complete as one line

- `RecipientSpec::with_minimum_value_promise` exists at both revisions
  (`base_layer/transaction_components/src/transaction_builder/models.rs:180`).
- The builder passes it to `WalletOutputBuilder::with_minimum_value_promise` **before** the
  metadata signature is made (`transaction_builder/builder.rs:1195`), so the range proof and the
  signature are both produced over the promised value. Nothing else needs to change.
- The identical pattern — stealth, `DiffieHellmanEncrypted`, non-zero promise — already ships in
  the same file (`service.rs:2762`).
- Consensus enforces it: the range proof proves `value − promise ≥ 0` for exactly this
  commitment, and the metadata signature signs the promise. The test proves both directions.
- **Privacy cost (corrected 2026-12-01):** the promise is readable by anyone with a base node, so the
  HTLC's XTM amount becomes public, not just known to the counterparty. The L2 escrow amount stays
  hidden. See `docs/SUBMARINE_UPSTREAM_CHANGES.md` §1 for the review and the privacy-preserving
  alternative (sharing the commitment opening with the counterparty off chain).
- The claim and refund paths are unchanged and still pass (`test_htlc_send_and_claim`,
  `test_htlc_send_and_refund`, `test_htlc_send_and_claim_payment_id_fee`).

## Results in this environment (Linux, rustc 1.97.0 stable)

| Run | Result |
|---|---|
| Patched `v6.3.0-pre.6`, the three HTLC tests | **3 passed** |
| Stock `v6.3.0-pre.6` + extended test only (control) | **fails**: promise 0 for a 10,000 µT output |
| Patch on `development@57766e70` | applies cleanly (`git apply --check`) |
| Companion protos vs `v6.3.0-pre.6` | all 7 `.proto` files byte-identical |
| Patched `minotari_console_wallet`, release build | builds; `--version` → `minotari_console_wallet 6.3.0-pre.6` (needs `libudev-dev`, see below) |

## Build it (WSL)

```bash
# WSL — Ubuntu build dependencies (libudev-dev is for the wallet's Ledger support, hidapi)
sudo apt-get install -y protobuf-compiler cmake clang pkg-config libudev-dev
git clone https://github.com/tari-project/tari.git ~/tari-mvp && cd ~/tari-mvp
git checkout v6.3.0-pre.6          # c126ebd8f0ea3ae3970d39f3dd6b4f4641dac87f
git am ~/shadow-swap/tools/minotari-mvp-patch/0001-wallet-htlc-output-promises-its-amount.patch

# The regression test (expect: 3 passed)
cargo test --locked -p minotari_wallet --test wallet_integration_tests -- --exact \
  transaction_service_tests::service::test_htlc_send_and_claim \
  transaction_service_tests::service::test_htlc_send_and_refund \
  transaction_service_tests::service::test_htlc_send_and_claim_payment_id_fee

# The wallet binary the L1 FUNDER runs
cargo build --release --locked -p minotari_console_wallet
./target/release/minotari_console_wallet --version
```

```powershell
# PS — native Windows build is possible upstream but not exercised here; prefer WSL above.
# To run the WSL-built wallet from Windows, keep its data dir inside WSL and expose gRPC on 127.0.0.1:18143.
```

Only the **L1 funder's** wallet needs the patch: it is the one that creates the HTLC output. The
counterparty's stock wallet verifies it through its base node.

## Independent amount verification (not using Shadow Swap code)

Anyone can check the promise straight from a base node with `grpcurl`, using upstream's own protos:

```bash
# WSL — the output hash comes from the funder's `fund` output / the companion record
OUT=<64-hex output hash>
B64=$(echo -n "$OUT" | xxd -r -p | base64 -w0)
grpcurl -plaintext -import-path ~/tari-mvp/applications/minotari_app_grpc/proto -proto base_node.proto \
  -d "{\"hashes\":[\"$B64\"]}" 127.0.0.1:18142 tari.rpc.BaseNode/FetchMatchingUtxos \
  | grep -E '"minimumValuePromise"|"commitment"'
```

`minimumValuePromise` must equal the agreed µXTM. Because the base node only stores outputs whose
range proof verified, a promise it serves is one consensus checked. Shadow Swap's companion
performs the same read (`tools/l1-companion/companion.mjs`, `observeOutput`) and records
`amountProof.basis = MINIMUM_VALUE_PROMISE`.

## Live verification checklist (Esmeralda, minimal values)

1. [ ] Funder runs the **patched** `minotari_console_wallet` (`--version` from the build above).
2. [ ] Fund a minimal HTLC through the companion (`cli.mjs fund ... --yes`); record the output hash.
3. [ ] `grpcurl` above shows `minimumValuePromise` = the agreed µXTM, at ≥ 10 confirmations.
4. [ ] Counterparty runs `cli.mjs status`; the record shows `amountProof.basis: MINIMUM_VALUE_PROMISE`
       and `atLeastMicro` ≥ the agreed amount.
5. [ ] Counterparty imports the record; "L1 amount proof" shows proven; FUND_L2 is offered.
6. [ ] **Negative**: fund a second HTLC from a **stock** wallet; `status` shows `amountProof: null`
       and FUND_L2 is refused. Let it refund at its height.
7. [ ] Complete the swap; the claimant's L1 claim validates (the promise does not affect claiming).
8. [ ] Record output hashes, promise values and fees in `docs/acceptance/<date>-cross-layer-live.md`.

## Can a stock wallet export a commitment opening instead?

Checked at `v6.3.0-pre.6`; **no mechanism does so safely.**

| Mechanism | Exports | Verdict |
|---|---|---|
| `export-utxos` (console CLI) | value, commitment, `encrypted_data`, promise — **no mask** | proves nothing: the value is the wallet's claim |
| `export-tx` | the transaction: commitments and proofs, no openings | no opening |
| `export-view-key-and-spend-key` | the wallet's **private view key** (and public spend key) | **refused**: reveals the amount of every output the wallet has ever received — unrelated secrets, and Shadow Swap never takes wallet keys |
| wallet gRPC (`wallet.proto`) | no method returns a mask | no opening |

The funder's wallet does hold the HTLC output's mask (it stores the output so it can refund
it), so a per-output "export opening" command is possible — but that is a new wallet feature,
larger than this one line, and the promise makes it unnecessary.
