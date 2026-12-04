# Cross-layer wallet capability matrix

What each wallet can **actually** do for a cross-layer atomic exchange, read from source at the
revisions below rather than from documentation or memory.

| Component | Revision read |
|---|---|
| Minotari L1 | `tari-project/tari` **6.3.0-pre.2**, `3994846` (2026-10-30) |
| Ootle L2 | `tari-project/tari-ootle` **v0.48.0**, `6a25dbc` |
| Sapient | v0.6.17 documented provider surface |
| Tari Universe | `tari-project/universe` `22366ad` (2026-10-30) |

## 1. The L1 leg exists, and this is exactly what it is

`base_layer/wallet/src/transaction_service/service.rs::send_sha_atomic_swap_transaction` builds:

```text
HashSha256 PushHash(h) Equal IfThen
    PushPubKey(destination)                       // claim: the recipient, with the preimage
Else
    CheckHeightVerify(height) PushPubKey(sender)  // refund: the sender, at/after height
EndIf
```

Three properties drive the whole protocol design, and none of them is a choice we get to make:

1. **The sender's wallet generates the preimage.** `SendShaAtomicSwapRequest` carries only a
   `PaymentRecipient` — there is **no hash parameter** — and `SendShaAtomicSwapResponse` returns
   `pre_image` and `output_hash`. So **the L1 funder is necessarily the secret holder**, which
   fixes the funding order and which leg must expire first in both directions.
2. **The timeout is not configurable.** `const BLOCKS_PER_DAY: u64 = 24 * 30;` then
   `height = tip_height + BLOCKS_PER_DAY`. A fixed **720 blocks**, with the comment "2 min
   blocks … 24 hours". That comment is mainnet's block time; see §4.
3. **Ledger wallets cannot fund.** The call refuses for `LegacyWalletType::Ledger`, because the
   device signs only the standard stealth script it builds itself. Claiming and refunding are
   explicitly unaffected.

The preimage is a random `CompressedPublicKey`'s 32 bytes, and the hash is `Sha256` of those
bytes — so the L2 leg must hash the same 32 bytes with SHA-256, which it does.

## 2. L1 capability matrix

| Operation | gRPC | Available |
|---|---|---|
| Fund an HTLC | `SendShaAtomicSwapTransaction(SendShaAtomicSwapRequest)` | **Yes** — wallet gRPC, not browser |
| Claim with a preimage | `ClaimShaAtomicSwapTransaction{output, pre_image, fee_per_gram}` | **Yes** |
| Refund after expiry | `ClaimHtlcRefundTransaction{output_hash, fee_per_gram}` | **Yes**, original sender only |
| Status / discovery | `atomic_swap_status` (MCP), `GetTransactionInfo` | **Yes** |
| Choose the hash | — | **No**: the wallet generates it |
| Choose the timeout | — | **No**: hardcoded 720 blocks |
| Fund from a Ledger device | — | **No**: refused by design |
| Any of the above from a browser | — | **No** — including from a Universe Tapplet, whose only L1 send is a plain `sendOneSided`; see §3 |

`applications/minotari_mcp_wallet/src/tools/atomic_swap_tools.rs` wraps the first four as MCP
tools (`send_sha_atomic_swap`, `claim_sha_atomic_swap`, `claim_htlc_refund`,
`atomic_swap_status`), all over `WalletGrpcClient`. That is a **local** wallet surface.

## 3. Tari Universe has TWO surfaces, and only one of them matters for an HTLC

**This section has been corrected twice. Both corrections are kept visible because the mistake is
easy to repeat.** It first claimed there is "no browser-reachable L1 signing API" (wrong: Universe
reaches both layers). It then claimed Universe can sign neither HTLC leg (wrong: that is true only
of its in-app Tapplet signer, not of the ordinary embedded dApp provider).

| Surface | What it is | L2 HTLC | L1 HTLC |
|---|---|---|---|
| **Embedded dApp provider** (`window.tari`, `isEmbedded: true`) | the same 13-method dApp API the Sapient extension implements, including `tari_createTransactionRequest` / `tari_submitTransactionRequest` | **Yes** — a transaction request is an instruction list, so it can call a template method | No — an Ootle instruction list cannot express a Minotari TariScript |
| **In-app Tapplet signer** (`postMessage`) | a deliberately narrow allowlist for Tapplets hosted inside Universe | No — `sendOotleStealth` goes to an address, not a template method | No — `sendOneSided` cannot carry a custom script |

**The embedded provider is the surface Shadow Swap already targets**, and its existing AMM, pool
and SwapOffer routes run through it. A dApp never detects *which* wallet it has: the provider
boundary describes surfaces by the methods they answer, never by brand, so Sapient and Universe
are two capability sets rather than two products. `apps/web/test/tari-provider-conformance.test.cjs`
models both forms and asserts they issue identical requests.

So the practical position: **the entire L2 leg is browser-signable today**, through either Sapient
or Universe, and **the only local-wallet dependency is L1**.

### The Tapplet allowlist, for completeness

A Tapplet's signer dispatch is an explicit allowlist, with the source comment: *"Dispatch is an explicit allowlist - never a dynamic lookup
on the prototype - so a tapplet can't reach anything beyond the methods below"*, and *"do not
widen without a security review"*. The complete set:

| Tapplet method | Layer | What it does |
|---|---|---|
| `getAccount`, `getTariBalance`, `getBaseNodeStatus` | L1 | read address, balance, node status |
| **`sendOneSided{amount,address,paymentId}`** | L1 | **the only L1 send** — a plain one-sided payment |
| `getOotleAccount`, `getOotleBalance` | L2 | read account and balance |
| **`sendOotleStealth{amount,address,payRef}`** | L2 | **the only L2 send** — a plain stealth transfer to an address |
| `waitOotleTransaction` | L2 | poll a transaction this tapplet sent to a final status |
| `getBridgeEnvs`, `get`/`set`/`removeOngoingBridgeTx`, `getBackendBridgeTxs` | — | bookkeeping for Universe's built-in **wXTM** bridge tapplet |
| `isConnected`, `getNetwork`, `getAppLanguage` | — | environment |

**There is no HTLC capability on either layer**, and no atomic-swap or HTLC code anywhere in the
Universe repository. Consequences, both load-bearing:

1. **`sendOneSided` cannot carry a custom TariScript.** An L1 HTLC output *is* a custom script
   (`HashSha256 … CheckHeightVerify …`), so a Tapplet cannot fund, claim or refund one.
2. **`sendOotleStealth` is a transfer to an address, not a template call.** So a Tapplet cannot
   call `CrossLayerHtlc::fund` / `claim` / `refund` either. Universe's L2 surface is **narrower**
   than Sapient's for this purpose, which is the opposite of what one might assume from it being
   the richer application.

Universe's own internals go much further than the Tapplet allowlist — `l2_claim_burn`,
`l2_claimable_burns`, `l2_send_memo`, `l2_validate_address` and more, and it embeds an Ootle
wallet module. Notably it implements the **native burn/claim** itself. None of that is
Tapplet-reachable, and its built-in bridge is for **wXTM** (exchange-facing wrapped XTM), not for
Ootle HTLCs.

### So the best available configuration today

| Leg | Best available signer | Why |
|---|---|---|
| **L1 HTLC** (fund / claim / refund) | **local wallet gRPC** (console wallet or walletd) | the only surface that builds the HTLC script at all |
| **L2 HTLC** (fund / claim / refund) | **Sapient OR Universe's embedded provider** (browser) | transaction requests carry an instruction list, so they can call a template method |
| Reading either layer | any of the three browser surfaces | — |

### The exact missing capabilities, now sharply named

- **For Shadow Swap shipped as a Tapplet specifically:** one generic L2 **transaction-request**
  method in the Tapplet allowlist. Note this is NOT needed for Shadow Swap as an ordinary web
  page loaded in Universe — that path already has the full transaction-request surface.
- **For a fully browser-only cross-layer swap:** an L1 method that signs
  `send_sha_atomic_swap` / `claim_sha_atomic_swap` / `claim_htlc_refund`. Until that exists, the
  L1 leg needs a local wallet regardless of which browser wallet is used.

Until either lands, the L1 leg is driven by a **local-wallet adapter** against gRPC, and any
browser-only configuration keeps the route disabled.

## 4. The timing discrepancy that must not be guessed

720 blocks is a fixed **block count**, so its wall-clock length depends on the network:

| Network | `target_time` per PoW algo | Effective block | 720 blocks | `vn_epoch_length` | One L2 epoch |
|---|---|---|---|---|---|
| **Esmeralda** | 60 s × 2 algos | **~30 s** | **~6 h** | 80 blocks | **~40 min** |
| **Mainnet** | 240 s × 2 algos | 120 s | 24 h | 60 blocks | 2 h |

The dual-PoW combination `t/n` reproduces mainnet's known 2-minute block time from
`target_time: 240`, which is why it is the formula used.

**A genuine upstream inconsistency:** Esmeralda's `vn_epoch_length: 80` carries the comment
`// 15s per block * 80 ±= 20 mins`, but its configured `target_time` is 60 for both algorithms,
giving ~30 s blocks and ~40 min epochs. The comment appears stale. `atomicSwap.ts` follows the
configured constants **and** takes the observed tip height and epoch as inputs, so a live network
that disagrees with its own constants cannot silently shorten a refund window.

Consequence worth stating plainly: on Esmeralda the L1 refund window is about **six hours, not
twenty-four**. A protocol that assumed the comment would give a counterparty a quarter of the
margin it believed it had.

## 5. L2 capability matrix

| Operation | Mechanism | Status |
|---|---|---|
| One-sided HTLC escrow | `templates/cross_layer_htlc` | **ENGINE VERIFIED** (`cross_layer_htlc.rs` h01–h09, 8/8) |
| Claim with a preimage | `claim(preimage)`, claimant key only | **ENGINE VERIFIED** |
| Refund after expiry | `refund()`, funder key only | **ENGINE VERIFIED** |
| Preimage publication | persisted in component state on claim | **ENGINE VERIFIED** |
| Externally supplied hash | `fund(..., hash_lock, ...)` | **ENGINE VERIFIED** — required, since L1 picks the preimage |
| Deadline in L2 epochs | `Consensus::current_epoch()` | **ENGINE VERIFIED** |
| Same-chain escrow (NFT/P2P) | `templates/p2p_offer` | unchanged, still **ENGINE VERIFIED** |
| Native TARI withdrawal | Sapient `withdrawStealthAndExecute` | IMPLEMENTED, REQUIRES REAL WALLET TEST |
| Publishing either template | operator decision | **NOT DONE** — nothing is published |

**`SwapOffer` cannot serve as the cross-layer leg.** `fill(payment: Bucket, preimage)` requires
the counter-asset as an L2 `Bucket` in the same transaction; a cross-layer counter-asset is on L1
and can never be one. That is why a separate one-sided template exists.

## 6. Verification levels, per operation

| Operation | Level |
|---|---|
| L2 escrow: fund / claim / refund / publication / authorization / single-settlement | **Local engine verified** |
| L2 timeout arithmetic and direction mapping | **Local engine verified** (unit, 275/275 protocol-client) |
| L1 script shape and gRPC surface | **Source verified** — read at `3994846`; no L1 script has been executed here |
| L1 funding / claiming / refunding | **Blocked in this environment** — needs a local wallet and a funded L1 account |
| Composed two-layer exchange | **NOT VERIFIED.** Neither simulated nor live |
| Browser-only cross-layer trading | **Blocked for the L1 leg only.** The L2 leg is browser-signable today via Sapient or Universe's embedded provider; L1 needs a local wallet because no browser API expresses a TariScript (§3) |

**The composed exchange is not called atomic anywhere in this repository**, and will not be until
a real L1 script execution and a reconciled two-layer settlement have both been observed.

## 7. Real-wallet integration milestone — final capability matrix

Completed on the `claude/shadow-swap-production-ic95d9` branch.

| Capability | Status | Notes |
|---|---|---|
| **L2: tari_getCapabilities + flag mapping** | **Implemented + tested** | `tariWindow.ts` / `tariDappTypes.ts`; conformance suite pins the mapping. `htlcFund` → `l2HtlcFund`; `scriptPathSpend` → `l2HtlcClaim`/`l2HtlcRefund`. |
| **L2: tari_createTransactionRequest — htlcFund kind** | **Implemented + tested** | `htlcFundOperation()` builder + conformance test; strict-provider zero-violation assertion added. |
| **L2: tari_createTransactionRequest — htlcClaim kind** | **Implemented + tested** | `htlcClaimOperation()` builder + conformance test; strict-provider zero-violation assertion added. |
| **L2: tari_createTransactionRequest — htlcRefund kind** | **Implemented + tested** | `htlcRefundOperation()` builder + conformance test; strict-provider zero-violation assertion added. |
| **L2: transaction request trio (create → poll → submit)** | **Implemented + tested** | `ootleHtlcLeg.ts` drives the full trio. Conformance suite covers PENDING / FULFILLED / REJECTED paths. |
| **L2: identity — tari_requestAccounts / tari_getAccounts** | **Implemented + tested** | `tariWindow.ts`. Conformance suite verifies invitation authentication. |
| **L2: tari_getWalletAddress** | **Implemented + tested** | `fetchWalletAddress()`. Conformance suite covers address domain enforcement. |
| **L2: tari_getBalances** | **Implemented + tested** | `fetchBalances()`. |
| **L2: tari_getSubstate** | **Implemented + tested** | `readSubstate()`. |
| **L2: tari_getTransactionResult** | **Implemented + tested** | `fetchTransactionResult()`. |
| **L2: tari_signAndSubmitTransaction** | **Implemented + tested** | `signAndSubmit()`. |
| **L2 HTLC leg full lifecycle (fund → claim or refund)** | **Implemented, awaiting live wallet test** | `ootleHtlcLeg.ts`. All 16 E2E scenarios pass in the protocol-client suite. No live Esmeralda transaction yet. |
| **L1: TariBrowserL1Provider (browser stub)** | **Implemented + tested** | `tariWindowL1Provider.ts`; 45 tests cover all capability detection paths and all operation refusals. Fails closed on every L1 op when capabilities absent (all live wallets today). Routes to `tari_l1*` future methods when advertised. |
| **L1: detectL1Capabilities()** | **Implemented + tested** | Reads future `l1ShaAtomicSwap: { init, inspect, claim, refund }` from raw capabilities reply. No live wallet sets this today. |
| **L1: gRPC companion (`tools/l1-companion/`)** | **Implemented, awaiting live wallet test** | Implements `MinotariWalletProvider` over gRPC. All mock-server tests pass. No funded mainnet/Esmeralda transaction yet. |
| **L1: fund / claim / refund — browser** | **Implemented via extension + bridge** | `browser-extension/` (Chrome MV3) + `tools/l1-companion/bridge.mjs` (HTTP bridge). Extension intercepts `tari_getCapabilities` and `tari_l1*` calls; bridge calls companion gRPC; `tariWindowL1Provider.ts` unchanged. 34 integration tests pass. Requires local walletd + bridge running. See `browser-extension/EXTENSION_REBUILD.md`. |
| **L1: CONSENSUS_UNSAFE gate on public networks** | **Implemented + tested** | Bridge, CLI and agent share `tools/l1-companion/network-gate.mjs`: public networks need recorded compatibility AND `REAL_CROSSCHAIN_SUBMIT_ENV=1`; the env var alone lifts nothing; mainnet and unknown networks are refused. The legacy `isRealSubmitEnabled()` in protocol-client is consent-only and has no caller outside that package (static test). |
| **Composed two-layer exchange (funded)** | **Blocked by consensus** | Cannot be verified without live L1 HTLC execution (currently blocked in this environment) and a funded Esmeralda/mainnet account. |

## 8. Browser extension L1 integration (this session)

Architecture selected: **Chrome MV3 browser extension + local HTTP bridge**.

### Why this architecture

The hosted web wallet (`universe.tari.mw`) announced retirement after 2027-01-01. Desktop Tari Universe's embedded dApp provider has no L1 HTLC methods. CPAL-1.0 on `chironbuilds/tari-l1-wallet-ui` prohibits distributing a fork without source availability and attribution obligations. Building new Rust/WASM HTLC bindings from the monorepo is feasible but takes weeks of review. The extension + bridge approach:

- Works TODAY with any existing Minotari wallet (console wallet or walletd) that exposes gRPC
- Is fully noncustodial: keys and signing stay inside the user's local wallet
- Requires no upstream changes to the wallet or Shadow Swap's `tariWindowL1Provider.ts`
- Is reproducibly buildable: `bash browser-extension/scripts/build.sh`
- Requires a one-time setup (run bridge, paste token) with no ongoing manual steps

### Call chain

```
Shadow Swap page
  window.tari.request({ method: 'tari_l1HtlcInit', params: { amountMicro, claimRecipientAddress } })
    → content.js (MV3 content script, world:MAIN)
        intercepts tari_l1* and augments tari_getCapabilities
    → chrome.runtime.sendMessage({ type: 'tariL1Call', method, params })
    → background.js service worker
        fetch('http://127.0.0.1:18152/htlc/fund', { Authorization: Bearer <token> })
    → bridge.mjs HTTP server (127.0.0.1:18152)
    → companion.mjs gRPC → SendShaAtomicSwapTransaction → walletd (127.0.0.1:18143)
        wallet constructs HTLC script, generates preimage, signs, broadcasts
    → result flows back as { transactionId, preimageHex, outputHashHex }
```

### New files

| File | Purpose |
|---|---|
| `tools/l1-companion/bridge.mjs` | HTTP server wrapping companion. Endpoints: /status /balance /chain/status /htlc/{fund,claim,refund,inspect}. Token auth, loopback-only. |
| `browser-extension/manifest.json` | MV3 manifest. Permissions: storage, alarms, http://127.0.0.1:18152/* only. |
| `browser-extension/src/background.js` | Service worker. Forwards L1 calls to bridge. Periodic status check. |
| `browser-extension/src/content.js` | Content script (world:MAIN). Patches window.tari.request. |
| `browser-extension/src/constants.js` | Shared constants (method names, capability key). |
| `browser-extension/popup.html/src/popup.js` | Extension popup: shows bridge + wallet status. |
| `browser-extension/options.html/src/options.js` | Options page: token entry, test-connection. |
| `browser-extension/scripts/build.sh` | Packages extension as .zip for Chrome/Edge. |
| `browser-extension/scripts/check-compat.mjs` | Verifies wallet version after upstream update. |
| `browser-extension/EXTENSION_REBUILD.md` | Full rebuild and security documentation. |
| `tools/l1-companion/bridge.test.mjs` | 34 integration tests: auth, fund, claim, refund, inspect, chain, extension protocol, security. |

### No change to tariWindowL1Provider.ts

The extension is transparent to `TariBrowserL1Provider`:
1. Extension intercepts `tari_getCapabilities` and adds `l1ShaAtomicSwap: { init: true, inspect: true, claim: true, refund: true }`.
2. `detectL1Capabilities()` reads those flags, returns all-true capabilities.
3. `TariBrowserL1Provider` routes `tari_l1*` calls through `callFutureL1Method`.
4. Extension intercepts those calls, routes to bridge, returns structured replies.

### Test results

| Test suite | Tests | Status |
|---|---|---|
| `tools/l1-companion/bridge.test.mjs` (new) | 34/34 | PASS |
| `apps/web` (unchanged) | 739/739 | PASS |
| `packages/protocol-client` | 549/549 | PASS |

### Rebuild command

```bash
# After a Tari upstream update:
# 1. Update proto files in tools/l1-companion/proto/ if wallet.proto changed
# 2. Update PROTO_SOURCE in companion.mjs to new commit hash
# 3. Test:
node tools/l1-companion/bridge.test.mjs
# 4. Build:
bash browser-extension/scripts/build.sh
# 5. Load in Chrome (developer mode → Load unpacked → browser-extension/)
```
