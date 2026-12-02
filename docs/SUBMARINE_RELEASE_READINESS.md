# Submarine swaps: release readiness (2026-12-01)

Release candidate: the **hash-lock profile** (`sha256-stock-htlc`). The PTLC profile (`rfc0310-ptlc`) stays
experimental: no Minotari wallet can create or spend its L1 output. Nothing here enables a swap on a public network: the
app refuses Esmeralda (`CONSENSUS_UNSAFE`) and mainnet (`MAINNET_REFUSED`), and the L1 bridge now refuses mainnet
unconditionally.

Companion documents: [upstream changes and dependency inventory](SUBMARINE_UPSTREAM_CHANGES.md),
[compatibility matrix](SUBMARINE_COMPATIBILITY_MATRIX.md), [Esmeralda runbook](SUBMARINE_ESMERALDA_RUNBOOK.md),
[protocol](SUBMARINE_SWAP_PROTOCOL.md), local evidence in `tools/submarine-localnet/evidence-2026-12-01-review/`.

## 1. Independent review

The whole path was reviewed, not only the test results: protocol client (`packages/protocol-client/src/submarine`),
the local agent (`tools/submarine-localnet/cross-layer.mjs`), the Ootle leg (`tools/ootle-submarine`), the L1
companion and bridge (`tools/l1-companion`) and the app's gate. Seventeen findings, most severe first:

| # | Severity | Finding | Resolution | Regression coverage |
|---|---|---|---|---|
| R1 | critical | The agent verified the HTLC's lock against itself (observed vs observed) and bound the tariSeller's lock to the value the **counterparty** announced. A dishonest xtmSeller could announce H′ ≠ the HTLC's H: the escrow would lock on H′, the xtmSeller would claim it with its preimage of H′, and that preimage would not open the HTLC — the tariSeller loses the TARI. | The tariSeller binds its lock from the HTLC script read from its own base node; both parties verify the HTLC against `agreedShaL1Output(own bound terms)`. | unit test; LocalNet swap 9 (`xtm-lies-lock`): the announced decoy is ignored, the escrow locks on the chain's H, the decoy claim is refused by Ootle, both sides refund |
| R9 | critical | One HTLC could back two swaps. Verification checks amount, claim key, lock and refund window — all of which an earlier HTLC between the same parties for the same amounts also satisfies — so an xtmSeller could point two swaps at one HTLC and take two escrows against one claimable output. | The tariSeller reserves every HTLC it relies on, across all its swaps, by exclusive creation (atomic under concurrency). The app's session store must do the same. | LocalNet swaps 5 + 8 (`xtm-reuses-htlc`, concurrent): exactly one escrow was funded against the HTLC. In the scripted run the adversary's swap reserved it first, so swap 5 was the one refused (its XTM refunded at the refund height) and swap 8's escrow was refunded after E; the script now starts the adversary after swap 5 has funded |
| R13 | high | The LocalNet timing profile assumed Ootle's epoch lags L1 by 100 blocks (the testnet constant); LocalNet runs the devnet constants (3). Every LocalNet epoch started 97 blocks earlier than the deadlines assumed — the direction in which a first reveal can be judged safe when it is late. | Profile corrected (measured: height 751 ↔ epoch 74). New guard `clockConsistent`: no escrow funding and no first reveal while the observed epoch is ahead of the profile. The preflight checks the clock on every network. Esmeralda (100) and mainnet (780) profiles match upstream. | unit test (measured pair; stale profile refused; an in-flight claim continues) |
| R8 | high | The xtmSeller verified the escrow against the spec file the **tariSeller** wrote. | Each party derives the escrow spec from its own terms and its own reading of the HTLC refund height. | swaps 5–7, 9, 10 |
| R7 | high | The escrow's commit epoch (needed to check it was committed before its deadline) came from a counterparty message. | Each party uses its own first observation of the escrow (an upper bound). | swaps 5–7 |
| R11 | high | The tariSeller learns the preimage only from the committed escrow claim, via the indexer. An indexer forgets transaction bodies after `transaction_retention_epochs` (default 50) and lists claims submitted elsewhere only with `index_gossiped_transactions`. On LocalNet the HTLC window (720 blocks = 72 epochs) exceeds the default retention. | `assessWatcherIndexer` (reads the indexer's own `/info`) is checked before any funding and in the preflight; the LocalNet indexer keeps transactions. Recommended upstream: report the destroying transaction in `get_substate`. | unit test; capability check in every swap |
| R12 | high | The L1 bridge allowed HTLC fund/claim/refund on **mainnet** when one environment variable was set. | Mainnet refused unconditionally (`MAINNET_REFUSED`). | bridge tests G02, G02b |
| R3 | high | The escrow spec (and so its id) was written only after funding: a crash in between left a funded escrow the agent did not watch. | Write-ahead: spec and attempt recorded before the funding leaves. | swap 10 (funding attempts during the outage) |
| R14 | medium | A claim or refund whose submission failed stayed "pending" forever and was never retried, although its leaf was still open. A failed escrow funding could not be retried at all. | Attempts are in flight only within their landing window (mine/commit delay + reaction); then re-offered. A funding is re-opened only when the validator reports the escrow's deterministic id as never created after the commit window (`recordFundL2NotLanded`); a duplicate funding cannot pay twice (same substate id). HTLC funding is never retried. | unit test; swap 10 |
| R4 | medium | An unreachable indexer crashed the agent. | Epochs: consensus and epoch manager are enough; settlement: the validator is authoritative; missing answers decide nothing; a failed tick is retried. | swap 10 |
| R5 | medium | The claim watcher scanned a bounded window. | Pages back (100/page, the indexer maximum) to the escrow's own funding or a persisted checkpoint. | swaps 5–7 |
| R6 | medium | State writes had no fsync and no backup; a torn record could be read as an older one. | `store.mjs`: fsync + atomic rename + directory fsync + `.bak`; a corrupt record halts the party (`StateCorruptError`) instead of falling back. | `store.test.mjs` (3) |
| R2 | medium | Ootle claim/refund fees were hard-coded, not the agreed `l2ClaimFeeMicro`. | Taken from the terms. | all swaps |
| R15 | medium (privacy) | The amount promise makes the HTLC's XTM amount public; the patch README said nothing new was disclosed. | Corrected; the funding approval lists it as a disclosure; opening-sharing recommended upstream (`SUBMARINE_UPSTREAM_CHANGES.md` §1). | session view test |
| R17 | high (liveness) | The agent pinned the escrow refund's `max_epoch` to E + 20, so a tariSeller that returns more than 20 epochs after E can never submit its refund (the validators refuse an expired transaction). Found by resuming a swap ~90 epochs after E. | The refund's expiry is pinned from the epoch it is sent in. | swap 8: refused as expired ~90 epochs after E before the fix; after it, the refund commits at epoch 303 (E = 157) |
| R16 | low (liveness) | A refund was submitted when the highest epoch view reached E while the validators' consensus (which pins the transaction) was still behind; lock admission refused it as not yet spendable (safe: no lock, no fee) and it was retried 10 blocks later. | The agent waits for the consensus epoch to reach E before sending a refund. Recommended in the protocol client: carry the pin epoch in the observation and gate `AfterEpoch` actions on it. | swap 3 (observed), later refunds |
| R10 | low (liveness) | A crash between the wallet's HTLC send and recording its result loses the output hash; the tariSeller never funds; the XTM is refundable from the wallet's own history at the refund height. | Documented; never retried (a retry would fund a second HTLC). | — |

**Checked and found sound** (with the evidence): atomic settlement in both directions (swaps 1, 2, 6, 7, 10); amount
verification (stock HTLC refused, swap 4; escrow id = commitment of transcript mask and agreed amount); fees and
rounding (integer µ-units throughout, no conversion or rounding in the profile; fees from the terms); immutable terms
(transcript hash over every term; the lock binds once; tampered records refused); timeout coordination (deadline
calculus + R13 guard); L1 finality before funding (`l1FinalityConfirmations`, quote window); restart recovery (swaps 1,
2); refunds without the counterparty (swaps 3, 4, 5, 8, 9); prolonged indexer unavailability (swap 10); a party returning
long after its deadline (swap 8, R17); concurrent swaps with independent participants (swaps 5–8: four wallets, two of
them in two swaps at once with opposite roles).

**Pre-existing public wording, for the owner's judgment.** The app's `CONSENSUS_UNSAFE` reason and
`tools/ootle-submarine/README.md` already describe, in general terms, that without lock admission a counterparty can
hold the escrow locked against the claim. This round added no further detail; the private package is unchanged.

## 2. Local qualification results

See `tools/submarine-localnet/README.md` (table) and `evidence-2026-12-01-review/`. Both networks run from pinned
revisions: Minotari `v6.3.0-pre.6` (+ the wallet change for the xtmSeller, except swap 4) and Ootle `36c5360` + the
private consensus change. Every outcome is read back from the Minotari base node and from the Ootle validator and a
proof-verified indexer answer.

## 3. Application integration

| Piece | State |
|---|---|
| Availability gate (`submarineSwapAvailability`) | unchanged; refuses mainnet and every network without lock admission |
| Route explanation (`explainSubmarineRoute`) | network, wallet and indexer reasons, in the order a user can act on; shown on the TARI ⇄ XTM page |
| Wallet capability check before funding | `probeHtlcCapabilities` (no funds moved) + `assessL1WalletCapability`; bridge `GET /capabilities`; agent setup; preflight |
| Watcher indexer check | `assessWatcherIndexer` from the indexer's `/info` |
| Funding review and authorization | `describeSubmarineSession().next`: what is broadcast, whether it is irreversible, what becomes public, the fees; the agent asks for each approval (`--approve prompt`, default) |
| Settlement progress, deadlines, fees, refund availability | session view (`describeSubmarineSession`), written by the agent after every look at the chains, opened by the app's panel (validated, network-bound, display only) |
| Automatic monitoring | the local agent (journal-driven ticks; watcher with checkpoints) |
| Interrupted-session recovery | journals + durable store; resume = run the agent again on the same directory |
| Refund execution | agent, after approval; needs nothing from the counterparty |

**Not in the browser, and why.** The browser cannot build the Ootle escrow (no wallet API makes a `KeyAndScript` output
until change 2 is released) and has no L1 signer for the HTLC; so the app shows and explains, and the local agent signs
after the user's approval. A browser-executed flow is a release item after change 2.

## 4. Mainnet release checklist

- [ ] Coordinated disclosure of the lock-admission fix completed; fix merged upstream; activated on Esmeralda.
- [ ] A released Minotari wallet proves the HTLC amount (promise, accepted with its privacy cost, or opening export).
- [ ] `PayTo::KeyAndConditions` (or equivalent) released, if browser/Universe execution is wanted.
- [ ] Esmeralda agent build reviewed (no auto-approval path; Esmeralda profile; `localnet` feature off).
- [ ] Esmeralda runbook E1–E6 passed with released software, evidence filed.
- [ ] Independent external security review of the protocol, the agent, and the consensus fix.
- [ ] Mainnet activation of lock admission by upstream; mainnet timing profile confirmed on chain by the preflight.
- [ ] Session store with the HTLC registry (R9) and the durable store (R6) in whatever client ships.
- [ ] An explicit, reviewed decision to lift `MAINNET_REFUSED` in the app and the bridge.

## 5. Remaining blockers, in the recommended order

1. **Lock admission upstream** (disclosure → review → release → Esmeralda activation). Everything public depends on it.
2. **HTLC amount proof in a released wallet**, choosing between the one-line promise (public amount) and the
   opening export (private, larger change). Decide the privacy question first; it changes what is submitted.
3. **Esmeralda agent build** (network profile, approval prompt only, packaging for Windows/WSL as in the earlier
   runbooks) — can proceed in parallel with 1–2.
4. **Esmeralda qualification** per the runbook.
5. **Ootle wallet `KeyAndConditions`** upstream (wallet-only, no coordination) — enables browser/Universe execution.
6. **External review**, then mainnet activation and the mainnet decision.
