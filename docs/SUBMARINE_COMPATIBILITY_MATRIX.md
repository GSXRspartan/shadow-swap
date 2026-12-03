# Submarine swaps: upstream compatibility matrix (2026-12-01)

What each piece of the Minotari XTM ↔ Ootle TARI submarine swap needs from upstream, measured on local networks
(`tools/submarine-localnet`, `tools/ootle-submarine/localnet`). Revisions: tari `v6.3.0-pre.6`, tari-ootle `development` @
`36c5360`. "Qualified" means run on a local network with each outcome read back from that network; nothing below has run
on Esmeralda or mainnet.

## 1. Works with unmodified upstream

| Function | Where | Qualified |
|---|---|---|
| Minotari SHA-256 HTLC: fund, claim with the preimage, refund at the refund height, early refund refused | console wallet gRPC `SendShaAtomicSwapTransaction`, `ClaimShaAtomicSwapTransaction`, `ClaimHtlcRefundTransaction` | Minotari LocalNet, incl. wallet and node restarts |
| Reading an HTLC from chain: hash lock, claim key, refund height, spent/by whom | base node gRPC `FetchMatchingUtxos`, `SearchPaymentReferencesViaOutputHash` | yes |
| Ootle epochs from Minotari (hybrid oracle) | `epoch_oracle.oracle = "Hybrid"` | yes: Ootle epoch = ⌊(L1 height − 3) / 10⌋ on LocalNet (devnet `base_layer_confirmations` = 3; measured 751 ↔ 74; an earlier revision of this table said 100 — finding R13) |
| Stealth condition-tree spends: hash lock, `BeforeEpoch`/`AfterEpoch`, key requirements, 2-of-2 adaptor completion | Ootle engine | engine tests and LocalNet (one and two committees) |
| Building the `KeyAndScript` escrow | the wallet's lower-level statement builder (`create_transfer_statement`), used by `tools/ootle-submarine` | yes |
| Finding the claim that spent an escrow, and its witness | indexer `transactions/recent` (≤ 100 per page) + `transactions/{id}` | yes; needs an indexer that keeps transactions for the HTLC window (`transaction_retention_epochs`, default 50) and indexes gossip (`index_gossiped_transactions`), checked from its `/info` |
| Detecting an L1 wallet's HTLC capability without moving funds | console wallet gRPC: `GetVersion`, `GetAddress` (network byte), the three HTLC methods probed with malformed requests (refused after the allow-list check, before any key or output is touched) | yes (LocalNet wallets; the amount promise is not visible through the API, so it is decided by version) |
| Authoritative settlement state | validator JSON-RPC `get_substate` (Up/Down); indexer `substates/{id}?include_proof` | yes |

## 2. Needs a local modification of upstream

| Modification | Why | Status |
|---|---|---|
| **Ootle: stealth input lock admission** (consensus + mempool), including the `BeforeEpoch` ⇒ `max_epoch` rule | without it a counterparty can hold the escrow locked against the claim until the refund opens | implemented and qualified; **held privately** for coordinated disclosure; not submitted |
| **Minotari wallet: the HTLC output promises its amount** (`tools/minotari-mvp-patch`) | the stock wallet's HTLC promises 0, so the tariSeller cannot prove how much XTM it is paid; the protocol (correctly) refuses to fund | implemented and qualified (swaps 1–3 used it; swap 4 shows the stock refusal); not submitted |
| Ootle wallet: `PayTo::KeyAndConditions` | so wallets (ootle-rs, walletd, Universe) can create the escrow themselves; today they can only make script-only outputs | public, neutrally-worded patch in `tools/ootle-wallet-patch/` (clean `36c536008`: 46/46 crate tests, ootle-rs builds); wallet-only, no network coordination; not submitted |

Details, compatibility and deployment needs of each change: `SUBMARINE_UPSTREAM_CHANGES.md`. The amount promise makes
the HTLC amount public (privacy review there).

## 3. Unavailable on today's public networks

| What | Why |
|---|---|
| Any submarine swap on Esmeralda or mainnet | no public Ootle network enforces lock admission; the app refuses with `CONSENSUS_UNSAFE` |
| An amount-verifiable stock-wallet HTLC | the released wallet promises 0 |
| `rfc0310-ptlc` on L1 | no released Minotari wallet can create or spend a custom TariScript output (the console wallet gRPC exposes only the SHA HTLC calls) |
| A browser/Universe Ootle wallet that builds the escrow | needs `KeyAndConditions` (or an equivalent) in the wallet |

## 4. Before Esmeralda qualification

1. Coordinated disclosure of the lock-admission fix; upstream review, merge, and an Esmeralda upgrade that turns
   `stealth_input_lock_admission` on.
2. The HTLC amount promise in a released Minotari wallet (or another trustless way to prove the HTLC amount).
3. The Esmeralda validator version confirmed against the revision the tool is pinned to; the tool re-pinned if needed.
4. A supervised run between two operator-controlled test wallets at minimal value, each transaction approved, outcomes
   read back from two indexers (proof-verified) and a base node. The agent for this run is `tools/l1-companion/esmeralda-agent.mjs`;
   the Ootle binary is `tools/ootle-submarine/src/bin/esmeralda.rs` (feature `esmeralda`). Both are ready to build
   (item 3 above, `SUBMARINE_ESMERALDA_RUNBOOK.md §3b`).
5. Network access from the qualifying machine (this environment's policy refuses the Esmeralda indexers).

## 5. Before mainnet

Everything in §4, proven on Esmeralda in both directions and through the failure drills (abandon, restart, delays);
mainnet activation of lock admission by upstream; an independent security review of the fix, the protocol and the code;
the PTLC wallet path if the privacy profile is wanted; and an explicit decision to lift the app's mainnet refusal.
