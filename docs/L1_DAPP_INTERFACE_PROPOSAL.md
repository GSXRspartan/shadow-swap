# Proposed `tari_l1*` dApp interface — v1 draft

**Status: PROPOSED. Not one method below exists, and nothing in Shadow Swap claims otherwise.**
`walletCapabilities.ts` reports L1 browser signing as blocked, `BROWSER_MINOTARI_PROVIDER` is
`BLOCKED_EXTERNAL`, and every L1 step runs through `tools/l1-companion`. A method moves from this
file into the capability matrix only when it exists in a wallet and passes behavioural tests
against it.

This replaces the sketch in `docs/UPSTREAM_L1_DAPP_BRIDGE.md` with a versioned, primitive-checked
specification. It is written for a wallet that already holds Minotari keys in the browser —
today that is `chironbuilds/tari-l1-wallet-ui` (see `WEB_UNIVERSE_MAINTAINER_HANDOFF.md`).

## 0. Principles

1. **The dApp never holds key material.** Not a seed, not a view key, not a spend key, not a raw
   signature. The wallet builds and signs; the dApp receives the same class of public artifacts
   the Ootle `htlcFund` already returns.
2. **Every spend is approved in the wallet UI**, against the exact amount, destination, hash lock
   and refund height — never in the page.
3. **L1 is a separate permission** from the Ootle connection, with its own prompt and its own
   capability flags. Granting Ootle access must not grant L1 signing.
4. **Feature-detected, fail-closed.** A dApp reads `tari_getCapabilities` and refuses an
   operation that is not advertised. It never infers support from a wallet's name or version.
5. **Mainnet is gated separately** from testnets, as Shadow Swap's own real-submit gate is.

## 1. Primitives verified against upstream source

Checked in `tari-project/tari@57766e70` so the proposal cannot assume something the chain does
not do:

| Primitive | Where | Note |
|---|---|---|
| The HTLC script shape | `base_layer/wallet/src/transaction_service/service.rs`, `send_sha_atomic_swap_transaction` | `HashSha256 PushHash(h) Equal IfThen PushPubKey(dest) Else CheckHeightVerify(height) PushPubKey(sender) EndIf` |
| The preimage is wallet-generated | same | A random `CompressedPublicKey`; `h = SHA-256(preimage)`. There is no hash parameter, so the FUNDER is necessarily the secret holder. |
| The refund height is not a parameter | same | `last_scanned_height + 720`, from the wallet's own scanned height — not the chain tip. A wallet behind the tip shortens the claimant's window. |
| Ledger wallets cannot fund | same | Refused before input selection; claim and refund are unaffected. |
| Claim verification | `output_manager_service/service.rs`, `create_claim_sha_atomic_swap_transaction` | Script shape + `claim_key == own_spend_key` + `hash == SHA-256(pre_image)`, then DH with the view key, `EncryptedData::decrypt_data`, then `verify_mask` against the commitment. |
| Amounts are commitments | `transaction_components/.../transaction_output.rs` | `minimum_value_promise` is consensus-bound to the commitment (BulletProofPlus statement; RevealedValue metadata signature). |
| `RecipientSpec::with_minimum_value_promise` exists | `transaction_components/src/transaction_builder/models.rs` | Defaults to zero, and the atomic-swap send never calls it. |

## 2. Versioning

`tari_getCapabilities()` gains:

```ts
l1: false | {
  protocolVersion: 1;
  network: 'mainnet' | 'esmeralda' | 'igor' | 'localnet';
  read: boolean;          // tari_l1GetBalance, tari_l1GetChainStatus, tari_l1GetOutput
  htlcFund: boolean;      // tari_l1HtlcFund
  htlcClaim: boolean;     // tari_l1HtlcClaim
  htlcRefund: boolean;    // tari_l1HtlcRefund
  minimumValuePromise: boolean;  // can set one when funding (see §4)
  granted: boolean;       // has THIS origin been granted the L1 permission
}
```

`l1: false` means no L1 surface at all. Each flag is read independently; a dApp must not assume
that `htlcFund` implies `htlcClaim`.

## 3. Methods

All are `window.tari.request({ method, params })`, matching the existing transport. Amounts are
raw µXTM decimal strings; hashes and keys are lowercase hex.

### Reads (connection only, no prompt)

| Method | Params | Returns |
|---|---|---|
| `tari_l1GetChainStatus` | — | `{ tipHeight: string, scannedHeight: string, network: string, synced: boolean }` |
| `tari_l1GetBalance` | — | `{ availableMicro: string, pendingIncomingMicro: string, pendingOutgoingMicro: string }` |
| `tari_l1GetAddress` | — | `{ oneSidedAddressBase58: string }` — the receiving address, not a key |

`scannedHeight` is mandatory and must be the wallet's own, because the refund height derives from
it (§1). A dApp compares it with `tipHeight` and refuses to fund past a bounded sync gap
(Shadow Swap: `MAX_SYNC_GAP_BLOCKS`).

### `tari_l1GetOutput` (connection only, no prompt)

```ts
params: { outputHashHex: string }
returns: {
  found: boolean;
  spent: boolean;
  minedAtHeight?: string;
  confirmations?: string;
  commitmentHex?: string;
  minimumValuePromiseMicro?: string;
  script?: { kind: 'SHA_HTLC'; hashLockHex: string; claimPublicKeyHex: string; refundPublicKeyHex: string; refundHeight: string } | { kind: 'OTHER' };
  /** Present only when the output is addressed to THIS wallet and it recovered the opening. */
  ownAmountMicro?: string;
}
```

`ownAmountMicro` is the single highest-value field in this proposal. The wallet already performs
exactly this recovery when claiming (§1), so exposing it read-only lets a counterparty verify the
amount with no new cryptography and no extra disclosure — the claimant can already compute it.
It closes Shadow Swap's remaining fund-safety gap without the companion.

### Spends (each prompts in the wallet)

| Method | Params | Returns |
|---|---|---|
| `tari_l1HtlcFund` | `{ destinationAddress, amountMicro, feePerGramMicro?, minimumValuePromiseMicro? }` | `{ transactionId, outputHashHex, hashLockHex, refundHeight, commitmentHex }` |
| `tari_l1HtlcClaim` | `{ outputHashHex, preimageHex, feePerGramMicro? }` | `{ transactionId }` |
| `tari_l1HtlcRefund` | `{ outputHashHex, feePerGramMicro? }` | `{ transactionId }` |

**`tari_l1HtlcFund` must NOT return the preimage.** The upstream gRPC does, which forces every
caller to handle a secret. A browser dApp must not hold it. Instead the wallet keeps the
preimage under its own encryption, keyed by `outputHashHex`, and `tari_l1HtlcClaim` is the only
way it is ever used — by the counterparty, who supplies the preimage they read from L2. The
funder's own copy never needs to leave the wallet, because the funder claims on **L2**, not L1.

This single change removes the need for Shadow Swap's sealed-secret custody
(`witnessRecovery.sealSecret`) in the browser-native path.

### Durable requests

L1 spends must use the same durable request flow as the Ootle ones
(`tari_createTransactionRequest` → `tari_getTransactionRequest` → `tari_submitTransactionRequest`),
with `kind: 'l1HtlcFund' | 'l1HtlcClaim' | 'l1HtlcRefund'`. A reload must resume by request id and
must never produce a second broadcast — the property Shadow Swap's
`apps/web/test/cross-layer-execution.test.cjs` already pins for L2.

## 4. Fund with a minimum value promise

`tari_l1HtlcFund` should set `minimum_value_promise = amountMicro` by default and advertise
`minimumValuePromise: true`. Then any counterparty can verify the amount from a base-node read
alone, with no wallet and no opening (`l1AmountVerification.ts`). The wallet-side change is the
one-liner in `UPSTREAM_MINIMUM_VALUE_PROMISE_PATCH`; the dApp-side support already exists and is
tested.

A wallet that cannot set one must advertise `minimumValuePromise: false`, and a dApp must then
fall back to `ownAmountMicro` or refuse.

## 5. Approval content

The prompt must show, from the wallet's own construction and not from the page: the amount; the
destination address; the hash lock; the refund height **and the scanned height it derives from**;
the fee; the network. For a claim it must show which output is being claimed and that the
preimage becomes public. For a refund it must show the height condition being satisfied.

## 6. What this does not add

- No raw-script signing. The three HTLC shapes above, and nothing else — a general "sign this
  script" method would be an unbounded signing capability.
- No key export, no view-key sharing, no bulk approval, no auto-approve.
- No mainnet default: `l1.network` must match the dApp's selected network, and a mismatch is a
  refusal.

## 7. Shadow Swap side

No protocol change is required. `settlementExecutor` takes `ports.l1` (an `L1CompanionPort`) and
`ports.l1Execute`; a browser implementation of that same port backed by these methods drops in
beside the companion, and every test that exercises the companion today exercises it unchanged.

Adoption order, each independently useful:

1. `tari_l1GetChainStatus` + `tari_l1GetOutput` → the browser can verify the L1 leg and its
   amount. The companion is still needed for signing, but the dangerous step (committing L2
   against an unverified L1 leg) stops needing it.
2. `tari_l1HtlcRefund` → a user can always recover without a console wallet.
3. `tari_l1HtlcClaim` → the taker completes without a console wallet.
4. `tari_l1HtlcFund` → the companion becomes optional.
