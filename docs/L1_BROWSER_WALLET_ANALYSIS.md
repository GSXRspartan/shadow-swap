# Browser L1 signing for cross-layer exchange: options and recommendation (2026-11-29)

**Goal.** End users must not need a desktop `walletd` or a Minotari console wallet. A cross-layer
trade needs four Minotari L1 operations:

1. fund a SHA-256 HTLC;
2. claim it with a preimage;
3. refund it after its height;
4. observe it.

Today only the console wallet's gRPC performs operations 1–3 (`SendShaAtomicSwapTransaction`,
`ClaimShaAtomicSwapTransaction`, `ClaimHtlcRefundTransaction`). This file assesses whether the
open-source web wallet can become the browser path, and how that compares with waiting for an
upstream L1 dApp bridge.

## Status of the hosted web wallet

- **Retirement:** the project owner reports that the hosted web wallet at `universe.tari.mw` will
  be retired after **2027-01-01**
  (https://community.tari.com/t/retiring-the-web-universe-wallet-universe-tari-mw/750).
  - The forum is not reachable from this build environment (proxy 403), so the notice itself was
    **not independently fetched**.
  - The wallet's repository has no retirement note as of `aec8e76` (2026-11-28).
- **Desktop Tari Universe** is a separate product and is not being retired (v1.6.23, 2026-11-10).

The capability matrix is corrected accordingly. Shadow Swap must not depend on
`universe.tari.mw` as a long-term host.

## What the open-source web wallet actually does

Source: `chironbuilds/tari-l1-wallet-ui` @ `aec8e76`, licence **CPAL-1.0**. It vendors
`@chironbuilder/tari-l1-wasm` 6.0.1-pre.2 (BSD-3-Clause), whose source is `base_layer/tari_l1_wasm`
in the Tari monorepo plus an integration patch.

| Capability | Present? | Evidence |
|---|---|---|
| Browser key custody (CipherSeed; PIN-encrypted at rest) | Yes | README; `src/lib/pinLock.ts`, `src/lib/cipherseed.ts` |
| L1 one-sided (stealth) payments, built and signed in WASM | Yes | `WasmTxBuilder.addRecipient` (one-sided/dual addresses only) |
| L1 burn + Ootle claim | Yes | `WasmBurnBuilder`, `src/lib/burn.ts` |
| Chain access | Public base-node HTTP query service, or the bundled `server/` gRPC→HTTP proxy (default upstream `grpc.tari.com:443`) | `src/lib/rpc.ts`, `server/index.js` |
| **L1 HTLC funding** (custom TariScript output) | **No** | The `WasmTxBuilder` API has no script parameter; the only outputs are one-sided payments and burns |
| **L1 HTLC claim** (spend a script-locked output with the preimage as input data) | **No** | No script-input/witness API; `addInput` takes only the wallet's own scanned outputs |
| **L1 HTLC refund** (`CheckHeightVerify` branch with the sender key) | **No** | Same |
| Detect an HTLC output addressed to the user | **Not found** | The scanner recovers one-sided outputs by view key; no script-path recognition was found |
| `window.tari` L1 methods | **None** | The bridge handles 28 `tari_*` methods, all Ootle (L2) or ownership proofs; no `tari_l1*` |
| L2 `htlcFund` / `htlcClaim` / `htlcRefund` | Yes, **L2 only** | `src/lib/dappRequests.ts` (Ootle script-path outputs, not Minotari) |

**Conclusion: the current implementation provides none of the three L1 HTLC operations.**

## What a compatible fork would need

1. **`tari_l1_wasm` (Rust, Tari monorepo crate).** It must build exactly the output the console
   wallet builds:
   `HashSha256 PushHash(h) Equal IfThen PushPubKey(dest) Else CheckHeightVerify(height) PushPubKey(sender) EndIf`.
   That means:
   - generating the preimage inside the wallet (never in the dApp);
   - a metadata signature and sender offset key consistent with a scripted output;
   - spending such an output, with the preimage as input data for the claim branch, or with the
     height and sender key for the refund branch.
   This is new cryptographic transaction-construction code that must match consensus exactly,
   and must be reviewed as such.
2. **Scanner.** Recognise HTLC outputs whose claim key is the user's, so the counterparty's
   amount can be verified. This also removes the "unverified amount" limit described in
   `tools/l1-companion/README.md`.
3. **dApp bridge.** Add the eight `tari_l1*` methods specified in
   `docs/UPSTREAM_L1_DAPP_BRIDGE.md`:
   - a separate L1 permission;
   - per-transaction approval in the wallet UI;
   - capability flags;
   - the preimage never returned to the dApp until it is revealed on chain.
4. **Secret custody inside the wallet.** Seal the preimage under the wallet's own encryption key,
   not the dApp's storage. The wallet already encrypts its seed at rest, so this is the natural
   home and gives a wallet-bound key that a dApp cannot have.
5. **Hosting.** A self-hosted origin, plus the `server/` proxy or a trusted public base-node query
   service per network.

## Security implications

- **Key custody moves into a web origin.** Anything that compromises that origin (a dependency,
  the host, a CDN) can sign. The desktop console wallet and a browser extension have smaller
  attack surfaces.
- **HTLC script construction is consensus-critical.** A wrong refund height or claim key can
  strand funds. Use the same engine-backed review discipline as the L2 template.
- **Approval binding.** The wallet must show the exact amount, claim key, hash and refund height
  for the user to approve. The dApp must never be able to substitute them.
- **CPAL-1.0.** Distributing or network-deploying a modified fork carries source-availability and
  attribution obligations. A licence review is required before Shadow Swap ships one.

## Comparison

| Path | Time to first use | Who maintains it | User experience | Key custody | Risk |
|---|---|---|---|---|---|
| **A. Fork and self-host the web wallet**, adding L1 HTLC support | Long: new Rust/WASM transaction code, plus review, plus hosting | Shadow Swap, indefinitely, tracking every Tari and Ootle release (the upstream moved to Ootle 0.57 within a day of release) | Good: one browser wallet for both layers | In a web origin Shadow Swap operates, which puts it in a custodial-adjacent position | High: consensus-critical code and a hosted signer |
| **B. Upstream L1 dApp bridge** (`tari_l1*` in the wallet, per `docs/UPSTREAM_L1_DAPP_BRIDGE.md`) | Depends on upstream | The wallet maintainers | Good | The wallet's own, unchanged | Lowest for Shadow Swap |
| **C. Local companion** (this repository, `tools/l1-companion`) | Available now (testnets) | Shadow Swap; uses the upstream wallet's own gRPC | Poor: needs the console wallet | The user's own console wallet | Low; development and qualification path only |

## Recommendation

1. **Pursue B as the product path.**
   - Contribute the L1 HTLC construction to `base_layer/tari_l1_wasm` upstream (BSD-3, where the
     wallet would consume it).
   - Propose the `tari_l1*` bridge methods to the wallet maintainers, at whatever host survives
     the 2027-01-01 retirement, Sapient included.
2. **Do not operate a hosted signing wallet as Shadow Swap.** Self-hosting a fork (A) makes
   Shadow Swap the operator of a key-holding web origin. That conflicts with the noncustodial
   design, and the maintenance load is continuous.
3. **Keep C** for testnet qualification and for the few users who already run a console wallet.
   It already drives the same executor and recovery logic, so nothing in the protocol changes
   when B lands: B is just another `L1CompanionPort` implementation.
4. **Until B exists,** the only browser-only cross-layer route is the one-way burn-and-claim
   peg-in (RFC-0320). TARI → XTM still requires an L1 signer.
