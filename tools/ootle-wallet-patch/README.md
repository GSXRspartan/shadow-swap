# Ootle wallet patch: outputs with both a key path and a condition tree

**Not submitted upstream; not applied to any network by this repository.** A local, independently reviewable patch,
prepared for an upstream contribution once its owner authorizes it.

## What it adds

The Ootle engine accepts three output authorizations: `Key`, `Script` (a condition-tree root) and `KeyAndScript`
(both). The wallet SDK can only make the first two: `pay_to_output_authorization` maps every condition tree to a
script-only output. The patch adds:

- `PayTo::KeyAndConditions { spend_key, conditions }` → `SpendAuthorization::KeyAndScript { spend_key, condition_root }`
  (`crates/wallet/crypto`), and
- `Output::with_key_and_spend_conditions(spend_key, conditions)` (`crates/wallet/ootle-rs`).

Shadow Swap's escrow is such an output: a spend key nobody can sign for (a transcript-derived point with no known
discrete log) and two leaves, the hash-lock claim and the time-locked refund. Today `tools/ootle-submarine` builds it from
the wallet's lower-level statement builder; with this patch any wallet built on ootle-rs (walletd, Tari Universe, a
browser wallet) can build it through its normal output API.

## Exact target

| Item | Value |
|---|---|
| Repository | `https://github.com/tari-project/tari-ootle` |
| Base | `development` @ `36c536008` (`36c53600881b9cec4e8ddf5ee8c96ec7a31de2ba`) |
| Files | `crates/wallet/crypto/src/pay_to.rs`, `crates/wallet/crypto/src/stealth.rs`, `crates/wallet/ootle-rs/src/stealth/spec.rs` |
| Size | +40 / −2, one new unit test (`key_and_conditions_commits_both_paths`) |
| Patch | `0001-wallet-PayTo-KeyAndConditions.patch` (`git format-patch`; the author line is a placeholder) |

## Compatibility

- **Wallet-only.** No consensus, engine, transaction-format or validator change: `KeyAndScript` outputs are already
  valid, and validators need no upgrade to accept them.
- Additive: the existing `PayTo` variants and their behaviour are unchanged. `PayTo` is a public enum, so a downstream
  crate that matches on it exhaustively needs one more arm (a source-level change for such crates, not a behaviour
  change).
- The condition tree is validated exactly as for `PayTo::Conditions` (`validated_condition_root`).

## Deployment

Nothing to coordinate on the network. Wallets pick it up by upgrading their ootle-rs / wallet-crypto dependency;
Shadow Swap can switch from its own statement-level construction to the wallet API once a release carries it, and keeps
working against wallets that do not.

## Verify

```bash
git clone https://github.com/tari-project/tari-ootle && cd tari-ootle && git checkout 36c536008
git am /path/to/shadow-swap/tools/ootle-wallet-patch/0001-wallet-PayTo-KeyAndConditions.patch
cargo test -p tari_ootle_wallet_crypto --lib key_and_conditions   # 1 passed
cargo check -p ootle-rs
```

Results in this environment (`evidence-2026-12-01.txt`): on clean upstream `36c536008` with only this patch, the new test passes, the crate's 46 unit tests pass, and `ootle-rs` builds.
