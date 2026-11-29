# Cross-chain capability matrix (2026-11-28)

This file records what Shadow Swap can and cannot do across Minotari L1 (XTM) and the Ootle L2
(TARI). Each status below is tied to source evidence. Upstream facts were checked on 2026-11-28
against tari-project source checkouts and npm registry metadata. Some primary sites (tari.com,
rfc.tari.com, the Chrome Web Store) were not reachable from the build environment; where that
matters, the limitation is stated.

## Status vocabulary

| Status | Meaning |
|---|---|
| **IMPLEMENTED** | Code exists in this repository and is covered by deterministic tests. |
| **EXPERIMENTALLY VERIFIED** | As implemented, plus observed against a live test network (evidence file cited). |
| **DESIGN-ONLY** | Specified, but there is no executable end-to-end path. |
| **BLOCKED** | A missing upstream capability or an unpublished deployment prevents use. |

No route on this page has been exercised with funded transactions in this session. Live-network
evidence comes only from the cited acceptance documents written by earlier sessions.

## Upstream facts verified this session

| Item | Verified state | Source |
|---|---|---|
| Ootle (L2) | Latest tag **v0.57.0** (CHANGELOG 2026-11-27). Networks: MainNet, StageNet, NextNet, LocalNet, Igor, Esmeralda. Ootle mainnet launched **2026-11-11**. Since v0.53.2 the wallet daemon defaults to mainnet. | `tari-project/tari-ootle` (`crates/ootle_network/src/lib.rs`, `CHANGELOG.md`); `tari-project/tari-dot-com` `_updates/2026-09-01-update-143.md` |
| RFC-0320 *Ootle Peg-In (Turbine model)* | **Implemented / stable.** One-way: XTM is burned on L1, then claimed on Ootle with `ClaimBurn` + `MinotariBurnClaimProof`, 1:1 µXTM → µT, once per burn, with a 5% exhaust burn. **There is no peg-out.** | `tari-project/rfcs` `src/RFC-0320_TurbineModel.md` |
| RFC-0310 *Minotari ⇄ Tari submarine swaps* | **Proposed (draft)**; the RFC states the swap protocol is not implemented. L1 TariScript with `height_1`/`height_2`; Ootle stealth output with an adaptor-signature claim leaf and `AfterEpoch(e_refund)` refund leaf; `e_refund` must not become spendable before `height_2`. | `tari-project/rfcs` `src/RFC-0310_SubmarineSwaps.md` |
| RFC-0240 / RFC-0230 | HTLC and atomic-swap building blocks are implemented; the second HTLC must expire before the first. | `tari-project/rfcs` |
| Minotari wallet gRPC | `SendShaAtomicSwapTransaction`, `ClaimShaAtomicSwapTransaction`, `ClaimHtlcRefundTransaction`, `CreateBurnTransaction` and `GetBurnClaimProof` are still in `wallet.proto` (development branch, v6.3.0-pre.6). `minotari_console_wallet` still ships. The lightweight `minotari-cli` wallet has **no** HTLC support. | `tari-project/tari` `applications/minotari_app_grpc/proto/wallet.proto`; `tari-project/minotari-cli` |
| `@tari-project/ootle` (ootle.ts) | 0.23.0 (2026-11-27). `Provider` / `Signer` / `WalletDaemonSigner` APIs. **No browser `window.tari` provider.** | npm registry; `tari-project/ootle.ts` |
| Sapient | Community Ootle browser extension (`chironbuilds/tari-wallet`, 0.11.4 in source). `window.tari` exposes L2 methods including `htlcFund`/`htlcClaim`/`htlcRefund` request kinds, and **no L1/Minotari method**. The version live on the Chrome Web Store could not be checked. | `chironbuilds/tari-wallet` `docs/integration/provider-api.md` |
| Tari Universe (desktop) | **Not retired.** v1.6.23 (2026-11-10), active development, embeds the L2 wallet and burn/claim. | `tari-project/universe` |
| Hosted web wallet `universe.tari.mw` | **Being retired after 2027-01-01** (maintainer announcement, supplied by the project owner; not fetched from this environment). Open source: `chironbuilds/tari-l1-wallet-ui` (CPAL-1.0). It signs L1 one-sided payments and burns in WASM; it has **no** L1 HTLC fund, claim or refund, and its `window.tari` has no L1 method. *Correction:* this row previously said only "Universe is not retired", which conflated the desktop app with the hosted web wallet. | `docs/L1_BROWSER_WALLET_ANALYSIS.md` |
| Wrapped Tari | wXTM is an **Ethereum ERC-20** behind a Tari-operated bridge. A testnet-only wTARI exists on Base Sepolia. Neither has an Ootle-native representation that Shadow Swap could trade. | `tari-project/rfcs` TIP-PROC-0005; `wxtm-bridge-frontend` `contracts/deployments.json` |
| Brale stablecoins | **No evidence found** of a Brale-issued stablecoin on Tari or Ootle. Tari's own stablecoin design (RFC-0385) is *Proposed*. | search of tari-project repos and the web; `tari-project/stable-coin` |

## Route matrix

| Route | Shadow Swap status | Evidence | What is missing |
|---|---|---|---|
| **XTM → TARI, burn-and-claim (peg-in)** | IMPLEMENTED (claim side), not live-verified this session | `packages/protocol-client/src/crossLayer/burnClaim.ts`, `/cross-layer` page, `audit_engine_tests/tests/claim_burn_authorization.rs` | The user's L1 wallet must produce the burn and its claim proof. The first step is irreversible, so the UI keeps it on its own page. |
| **TARI → XTM, peg-out** | BLOCKED (by upstream design) | RFC-0320 has no peg-out | Nothing in Shadow Swap can change this. The only exit is the exchange route below. |
| **TARI → XTM, HTLC exchange against a maker's existing XTM** | IMPLEMENTED end to end (2026-11-29: fund, claim, refund and recovery execute through the wallet request boundary and the L1 companion), SYNTHETICALLY QUALIFIED, BLOCKED for live use | `crossLayer/atomicSwap.ts`, `swapLifecycle.ts`, `swapRecovery.ts`; L2 leg engine-verified (`audit_engine_tests/tests/cross_layer_htlc.rs` h01–h10); `test/cross_layer_recovery.test.cjs` | (1) The `CrossLayerHtlc` template is not recorded for the current Esmeralda generation (`crossLayerAvailability` → `NOT_RECORDED`), and publishing it needs operator approval. (2) The L1 leg needs a local Minotari console wallet with gRPC, because no browser wallet signs L1 HTLCs. |
| **XTM → TARI, HTLC exchange against a maker's existing TARI** | IMPLEMENTED end to end, SYNTHETICALLY QUALIFIED, BLOCKED for live use | Same as above. The user funds L1 and holds the secret. | Same blockers. The user's L1 leg needs the local console wallet. |
| **RFC-0310 submarine swap** | DESIGN-ONLY upstream | RFC-0310 is *Proposed* and not implemented | Upstream implementation, plus wallet support for adaptor-signature claim leaves. |
| **L2 HTLC fund / claim / refund** | IMPLEMENTED; engine-verified | `templates/cross_layer_htlc`; `apps/web/src/services/ootleHtlcLeg.ts` | Template publication on the target network generation. |
| **L1 HTLC fund / claim / refund** | IMPLEMENTED via the local companion only | `crossLayer/l1Companion.ts`, `chains/minotari_grpc.ts` (development reference provider) | A browser-wallet L1 API (`docs/UPSTREAM_L1_DAPP_BRIDGE.md` specifies the minimum surface). |
| **Public fungible AMM swaps** | EXPERIMENTALLY VERIFIED (Esmeralda) | `docs/acceptance/2026-11-08-pool-verification-evidence.md`, `.acceptance-evidence/v0501-esmeralda-acceptance.md` | Re-verification against Ootle 0.57; no mainnet deployment. |
| **Wrapped Tari (wXTM / wTARI)** | BLOCKED (out of reach) | wXTM lives on Ethereum; wTARI on Base Sepolia | An Ootle-native wrapped asset. Shadow Swap does not bridge to EVM chains. |
| **Stablecoin markets** | DESIGN-ONLY | `docs/STABLECOIN_INTEGRATION.md`; `ROUTE_MATRIX.md` wSTABLE rows | A real issued stablecoin on Ootle. Brale is unverified and RFC-0385 is proposed. The wSTABLE rows are a generic issuer-controlled public-fungible route. |
| **Market pricing and slippage** | IMPLEMENTED | AMM: on-chain `min_output` (`amm.ts`, `SwapCard`). Cross-layer: `quoteEngine.ts` plus the new `minimumReceivedRaw` / `checkRequote` | — |

## What this session changed

The two-chain exchange could set the "Hotel California" trap: a user could fund a leg with no
recovery path. Five defects were fixed. All changes are in `swapLifecycle.ts` and the new
`swapRecovery.ts`.

1. **The L1 funder had no refund action.** `REFUND_L1` was declared but never produced. In the
   XTM → TARI direction the *user* funds L1 first, so a user whose maker never funded L2 was told
   to WAIT forever. The L1 funder is now told to refund at `L1_FUNDED`, `BOTH_FUNDED` (after the L2
   leg expires), `L2_FUNDING_SUBMITTED`, `L2_REFUNDED` and `BLOCKED`, once its refund height is
   reached.
2. **`BLOCKED` removed refund paths.** A blocked trade now still returns the client's own
   committed leg.
3. **A one-sided refund was terminal for both parties.** `L2_REFUNDED` no longer ends the trade
   for the L1 funder, and `L1_REFUNDED` no longer ends it for the L2 funder.
4. **The UI faked the chain position.** The market panel passed `{epoch 0, height 0}`, which made
   every deadline look live. `assessSwap` evaluates each unread value at both extremes and returns
   an action only when the answer does not depend on it. Otherwise it returns
   `NEEDS_CHAIN_READ` and names the missing read.
5. **Nothing advanced a record past `L1_FUNDED`.** The new reducers `applyL2EscrowObservation`
   and `applyL1Observation`:
   - are idempotent, so a duplicate read changes nothing;
   - are monotonic, so a stale read is ignored;
   - follow an L1 reorganisation backwards, and after L2 funding record it as a warning that keeps
     the refund path;
   - accept a revealed preimage only if its SHA-256 equals the hash lock, and never store it.

The same work also added:
- `FUND_L2` re-checks the counterparty's deadlines against the live position at the moment of
  commitment.
- Cross-layer L1 confirmations are now 10 on both networks, stricter than the wallet's display
  default of 3. A test proves this costs at most a quarter of the claim margin.
- `checkRequote` refuses to sign if fees or price move the output below the reviewed minimum.

## Required human or testnet verification (not done here)

1. Publish `CrossLayerHtlc` on the target Esmeralda generation (operator decision) and record its
   address in `apps/web/src/services/protocolDeployment.ts`.
2. Run one L2 HTLC fund → claim and one fund → refund on Esmeralda with Sapient. Record the
   transaction ids.
3. Run one L1 `SendShaAtomicSwapTransaction` → `ClaimShaAtomicSwapTransaction` and one
   `ClaimHtlcRefundTransaction` on Esmeralda with a local console wallet.
4. Re-run the cohort and indexer acceptance against Ootle **0.57.0**. The repository last accepted
   0.52 and 0.55.
5. No mainnet template publication, deployment or funded transaction without explicit approval.

## Update 2026-11-29: execution, witness durability and deployment readiness

See `docs/CROSS_LAYER_QUALIFICATION.md` for the full qualification report. In brief:

- **Execution.** `crossLayer/settlementExecutor.ts` executes every recovery action:
  - L2 fund, claim and refund are signed in the user's own wallet through its durable request
    flow (`apps/web/src/services/crossLayerExecution.ts`);
  - L1 fund, claim and refund are signed by the user's Minotari wallet through the local
    companion (`tools/l1-companion`).
  Both directions are exercised against a two-chain simulator
  (`test/cross_layer_execution.test.cjs`). The companion is exercised against an in-process gRPC
  wallet and base node (`tools/l1-companion/test`).
- **Witness durability.**
  - The revealed secret is read from CURRENT `CrossLayerHtlc` state (engine test h12), a verified
    local cache, or, last, a claim transaction body. Every candidate is SHA-256-checked.
  - The unrevealed secret is held only sealed (AES-256-GCM).
  - Losing the unrevealed secret costs the trade, not the funds: both refund paths remain
    (tested).
- **Settlement.** Settlement requires this trade's own committed claim. A balance increase alone
  never settles a trade.
- **The wallet-native L2 HTLC is not used for settlement.** Its refund depends on
  funder-retained data the chain cannot restore, and it reveals the secret only in transaction
  history.
- **CrossLayerHtlc template status:**
  - engine-tested on the v0.50.1 cohort (h01–h12, p01);
  - does not compile against Ootle v0.57.0 unchanged (one builder call was removed upstream);
  - the repository's reproducible build did not strip custom sections, which the engine's
    publication path refuses (fixed in `tools/build-templates.sh`);
  - walletd rewrites the WASM with `wasm-opt` before publishing, so the address must be derived
    from the optimised bytes (`tools/template-publication`).
  - Details: `docs/CROSS_LAYER_HTLC_DEPLOYMENT.md`.
