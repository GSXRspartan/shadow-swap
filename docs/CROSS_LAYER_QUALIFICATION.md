# Cross-layer qualification report (2026-11-29)

**Scope.** Bidirectional, noncustodial exchange of Minotari L1 XTM and Ootle L2 TARI through two
hash-locked escrows:
- the `CrossLayerHtlc` template on L2;
- Minotari's SHA-256 atomic-swap script on L1.

No funds were moved, no template was published, and nothing touched mainnet. Every "live" item
below is a **command for a human operator**, not a claimed result.

## 1. Implemented

| Area | Where |
|---|---|
| **L1 amount verification** — minimum value promise (consensus-bound to the commitment) or a verified commitment opening; nothing else counts | `crossLayer/l1AmountVerification.ts`; enforced in `applyL1Observation` and again at `FUND_L2` |
| **Imported companion records are merged, never applied** — terms must match, cannot start a trade or move the L2 side | `crossLayer/companionRecord.ts` |
| **Conservative L1 tip** — upward-biased extrapolation, and a committing step needs a recent reading | `settlementExecutor.conservativeL1TipEstimate`, `L1_TIP_FUNDING_MAX_AGE_MS` |
| **Wallet transport** — Sapient extension, Web Tari Universe (framed), WalletConnect for Sapient Android; connector loaded only from a trusted framing origin | `apps/web/src/lib/walletTransport.ts` |
| Lifecycle, refund paths for every committed leg, partial-position safety | `packages/protocol-client/src/crossLayer/swapLifecycle.ts`, `swapRecovery.ts` |
| Transaction preparation for the L2 escrow (fund, claim, refund) | `crossLayer/escrowCalls.ts` |
| Execution of every action through a signing boundary; write-ahead `pending`; resume by wallet request id; UNKNOWN on ambiguous failure | `crossLayer/settlementExecutor.ts` |
| Revealed-secret recovery (current escrow state → verified cache → transaction body) and sealed custody of the unrevealed secret | `crossLayer/witnessRecovery.ts` |
| Settlement tied to this trade's own committed claim | `swapRecovery.confirmSettlement`; `reconcileSettlement` now requires it |
| Browser wallet port (durable `tari_createTransactionRequest` flow; Stealth input for native TARI), L2 chain port, sealed-secret import | `apps/web/src/services/crossLayerExecution.ts` |
| Browser L1-tip use: the companion's last read, used only upward-biased and while under 30 minutes old, never for an L1 action | `settlementExecutor.conservativeL1TipEstimate` |
| Market page: refresh from chain, execute the assessed action, export/import the record, companion command, public escrow-state export | `apps/web/src/components/CrossLayerMarketPanel.tsx` |
| L1 companion: loopback gRPC to the console wallet and base node, sealed file custody, CLI | `tools/l1-companion` |
| Deadline budget for the 10-confirmation policy | `swapRecovery.deadlineBudget` |
| Publication tooling: admission and ABI test, walletd-equivalent `wasm-opt` prediction, guarded publish script | `audit_engine_tests/tests/cross_layer_htlc_publication.rs`, `tools/template-publication`, `tools/live-executor/publish-cross-layer-htlc.mjs` |

### Each recovery action, traced to its signing boundary

Every row below goes through `executeAction` and is preceded by a fresh read.

| Action | Who | Prepared by | Signed and submitted by | Advances on (chain evidence) |
|---|---|---|---|---|
| FUND_L1 | L1 funder | `fundL1Htlc` (secret straight into sealed custody) | Minotari wallet `SendShaAtomicSwapTransaction` | output observed, hash lock and amount checked, 10 confirmations |
| FUND_L2 | L2 funder | `buildEscrowFund` after `fundingWindowCheck` | user's L2 wallet (request id, approval in wallet) | escrow component found, read `Funded` |
| CLAIM_L2 | L1 funder | `buildEscrowClaim`: hash, claimant, amount and ≥1 safety epoch checked before the secret is used | user's L2 wallet | escrow read `Claimed` and own claim tx `COMMITTED`, which gives `SETTLED` |
| CLAIM_L1 | L2 funder | revealed secret from `recoverRevealedWitness` (SHA-256-verified) | Minotari wallet `ClaimShaAtomicSwapTransaction` | output spent by own claim tx at 10 confirmations, which gives `SETTLED` (withdrawn on reorg) |
| REFUND_L2 | L2 funder | `buildEscrowRefund` (funder key, epoch ≥ expiry) | user's L2 wallet | escrow read `Refunded` |
| REFUND_L1 | L1 funder | tip ≥ the output's own script refund height | Minotari wallet `ClaimHtlcRefundTransaction` | output spent by own refund |

## 2. Synthetically qualified (deterministic, this environment)

| Suite | Result | What it proves |
|---|---|---|
| `cross_layer_execution.test.cjs` | 16/16 | Both directions end to end. Maker disappearance, lost secret, near-expiry claim refusal, duplicate clicks or reloads, ambiguous failure, reorg before L2 funding, reorg of an L1 settlement, wrong ids, unrelated deposits, stale and duplicate observations, witness recovery through an indexer outage plus pruned history, sealed custody, deadline budget. |
| `cross_layer_recovery.test.cjs` | 23/23 | Exhaustive no-trap sweep; observation reducers; partial positions. |
| `cross_layer_lifecycle.test.cjs` | 9/9 | Including the strengthened settlement-evidence test. |
| `apps/web/test/cross-layer-execution.test.cjs` | 4/4 | Exact instructions the wallet approves; Stealth path; request → approval → one broadcast; malformed or declined replies; sealed-secret import. |
| `tools/l1-companion` (`npm test`) | 5/5 | Exact gRPC fields against an in-process wallet and base node built from the vendored upstream protos; output observation; CLI fund → refund; claim from exported escrow state → settle at depth; forged state refused; mainnet refusal. |
| Engine `cross_layer_htlc` h01–h12 | 12/12 | Contract behaviour, including h11 (no disclosure before a successful claim) and h12 (revealed preimage is current state and survives later activity). |
| Engine `cross_layer_htlc_publication` p01 | 1/1, run on the stripped reproducible artifact | The stripped reproducible artifact passes the engine's publication admission; ABI and callable surface pinned. |

### Contract properties (engine-verified, v0.50.1 cohort)

| Property | Evidence |
|---|---|
| Participant binding: only the claimant claims, only the funder refunds | h03 |
| Exact amounts and assets | h09, h07 |
| Hash-lock correctness: SHA-256, byte-identical to L1 | h02, h08 |
| Funding deadline in the future; claim strictly before, refund at or after (disjoint) | h04, h05, h07 |
| Settles exactly once (no duplicate claim or refund) | h06, h12 |
| No operator custody: `OwnerRule::None`, upgrade `Locked`, callable surface exactly 5 functions | template; p01 asserts the surface |
| No premature secret disclosure | h11 (contract); `buildEscrowClaim` plus `CLAIM_L2_SAFETY_EPOCHS` (client: a claim that could fail at expiry is never broadcast) |
| Reliable settlement recovery: preimage in current state | h01, h12 |
| Reorganisation handling | L2 is BFT-final; L1 reorgs are handled client-side (`applyL1Observation`, `confirmSettlement`) |

### Confirmation policy versus every deadline (`deadlineBudget`)

Times in seconds, from consensus timing constants. The L1 window already subtracts the maximum
10-block funding-wallet sync gap.

| Network | Total L2 window | Wait 10 confirmations | Fund L2 and finalise | Claim safety epoch | Left to claim | Claim margin | Observe reveal | L1 claim to depth | Slack |
|---|---|---|---|---|---|---|---|---|---|
| Esmeralda | 9600 | 300 | 2400 | 2400 | **4500** | 11700 | 2400 | 300 | **9000** |
| Mainnet | 43200 | 1200 | 7200 | 7200 | **27600** | 42000 | 7200 | 1200 | **33600** |

## 2a. Secret disclosure and deadline safety (independent review, 2026-11-29)

### What the protocol actually guarantees

It is **not atomic**, and nothing claims it is. It is a two-chain, four-transaction exchange
whose safety rests on two facts, both engine-tested:

1. On L2 the claim and refund windows are **strictly disjoint** (`claim` asserts
   `epoch < expires_at`, `refund` asserts `epoch >= expires_at`), so they can never both
   succeed — h04, h05, h06.
2. A revealed secret is only useful to the party **already named** as the claimant on the other
   leg. The L1 script's claim branch is `PushPubKey(destination)` and the L2 escrow's claim rule
   is `public_key(claimant)`, so a third party who learns the preimage can take nothing — h03,
   h11.

The guarantee that follows, in both directions: **no party can end worse off than refunded,
provided it acts inside its own window.** Liveness is not guaranteed — a party that goes offline
past its deadline loses the trade, not the funds. The standard HTLC free-option also remains: the
secret holder may simply not claim, in which case both legs refund.

### Every disclosure path asked about

| Path | Exposed? | What bounds the damage |
|---|---|---|
| **Failed L2 claim** | Yes — a rejected transaction still carries the preimage in its body | `buildEscrowClaim` re-reads the escrow and checks every condition that could make the claim fail (hash, named claimant, status, asset and amount, epoch) *before* the wallet is asked, so the realistic residue is a fee/validation failure where the escrow is still `Funded` and the claim can simply be retried. |
| **Pending / rejected request** | Yes, to the wallet | The preimage is decrypted for that one call and never stored by the browser; the record refuses secret-shaped fields (`assertRecordIsSafe`). |
| **Propagation before commitment** | Yes, to mempool observers | Same bound as a failed claim: the escrow is still claimable by us and only by us. |
| **Expired claim** | **No** | Refused by the template, and refused earlier by `buildEscrowClaim`; nothing is broadcast. |
| **Conflicting refund** | **No** | Disjoint windows; h05/h06 prove both can never succeed. |
| **Reorganisation** | L2 no (BFT-committed); L1 yes | `applyL1Observation` takes `L1_FUNDED` back to `L1_FUNDING_SUBMITTED` on lost depth or absence; `confirmSettlement` withdraws an L1 settlement whose claim was reorganised out. |
| **Stale observation** | — | Amount proofs and tip readings both expire; the committing step needs a fresh one. |
| **Indexer outage** | — | Witness recovery tries three sources and verifies every candidate; a read that fails concludes nothing. |

### Why one clear epoch of margin is the right bound, and what it assumes

The question is not "could the preimage leak" — it is "could it leak at a moment when the holder
can no longer use it". The loss case is precise: the secret becomes public **and** the secret
holder's own claim can no longer succeed, which on L2 happens only at or after expiry. So the
rule is not a probability reduction, it is an exclusion: `CLAIM_L2_SAFETY_EPOCHS` keeps a claim
from ever being broadcast in a window where it could land at or after expiry, and the template
refuses such a claim anyway.

**The assumption that remains:** that one whole L2 epoch is enough for a submitted claim to be
included or rejected (≈40 minutes on Esmeralda, against sub-minute BFT finality). If L2 liveness
degraded for longer than an epoch, a claim could be broadcast inside the safe window and still
land outside it. That is a chain-liveness assumption, not something this client can verify, and
it is stated rather than designed around.

### The cached L1 tip estimator — reviewed and tightened

The earlier estimator extrapolated at the chain's TARGET rate with a two-block margin. That is
**not** a safe upper bound: proof-of-work intervals are exponentially distributed and difficulty
adjusts with a lag, so a faster-than-target run makes the real tip exceed the estimate — and a
tip estimate that is too LOW is the dangerous direction, because it makes the refund height look
further away than it is. Changed:

- the extrapolation now assumes the chain could run at `L1_TIP_SPEED_FACTOR` (2x) the target
  rate, so the bias is genuinely upward;
- committing the L2 leg requires a tip READING no older than `L1_TIP_FUNDING_MAX_AGE_MS`
  (5 minutes), not an extrapolation stretched across the window it is measuring;
- L1 actions never use an estimate at all: they require a live `ports.l1`, which is a real read.

Where that cannot be established, the step fails closed with the remedy named (run the
companion's `status` and import the record).

### Imported records and exported escrow state cannot authorise anything

- A companion record is **merged**, never applied: `mergeCompanionRecord` refuses an import that
  disagrees about any economic term, cannot start a trade, cannot move the L2 side, cannot
  declare a settlement without evidence of this client's own L1 claim, and carries an amount
  proof only for the right output and figure.
- Exported escrow state is **public chain data** that the companion re-decodes with the same
  fail-closed decoder and re-verifies by hashing: a forged "revealed preimage" is rejected before
  the wallet is asked (tested in `tools/l1-companion`).

## 3. Live testnet qualified

**None in this session.** Earlier sessions' live evidence covers the AMM pool only
(`docs/acceptance/2026-11-08-pool-verification-evidence.md`).

## 3a. Status matrix (2026-11-29)

| Capability | Status | What would move it to the next column |
|---|---|---|
| L2 escrow fund / claim / refund, through the user's own wallet | **Ready for supervised live testnet execution** | Publish the template (§5 step 4), then run 10a–10f of the operator runbook |
| L1 HTLC fund / claim / refund, through the local companion | **Ready for supervised live testnet execution** | A console wallet with gRPC and a funded testnet balance |
| TARI → XTM, end to end incl. both refunds | **Ready for supervised live testnet execution**, with one caveat | The taker's amount proof: needs the one-line upstream `minimum_value_promise` patch, or an opening. Without either, Shadow Swap refuses to fund L2 — by design |
| XTM → TARI, end to end incl. both refunds | **Ready for supervised live testnet execution**, same caveat | As above |
| L1 amount verification by minimum value promise | **Implemented + synthetically qualified** | A funding wallet that sets one (one line upstream) |
| L1 amount verification by commitment opening | **Implemented + synthetically qualified** (real Ristretto arithmetic) | A wallet that can export `(value, mask)`; no stock gRPC does |
| Interrupted-swap recovery, duplicate submission, reload | **Implemented + synthetically qualified** | Runbook 10e/10f |
| Settlement evidence tied to this trade's own claim | **Implemented + synthetically qualified** | Observed live |
| CrossLayerHtlc contract behaviour (h01–h12) | **Synthetically qualified** against v0.50.1 | Migrating the engine suite to the cohort a live network runs |
| CrossLayerHtlc publication admission + address | **Synthetically qualified on BOTH v0.50.1 and v0.57.0** | Publication itself |
| Web Tari Universe as a supported wallet | **Implemented + synthetically qualified** | Opened inside a real wallet frame |
| Sapient extension | **Implemented**, used by the existing live-verified AMM flows | — |
| Sapient Android (WalletConnect) | **Implemented upstream, not qualified here** | The connector's opt-in transport needs a pairing test |
| Browser-native L1 signing | **Blocked** | `docs/L1_DAPP_INTERFACE_PROPOSAL.md`; no wallet implements `tari_l1*` |
| Which engine Esmeralda runs today | **Blocked in this environment** | The sandbox proxy refuses the indexer (HTTP 403). The operator runs `curl https://esme-indexer-a.ootle.tari.com/info`. It does not gate publication: the artifact is admitted by both cohorts and derives the same address on both |
| Anything on mainnet | **Mainnet unqualified** | Out of scope; the companion refuses mainnet outright |

## 4. Blocked

1. **CrossLayerHtlc is not published on any network.** Publication needs human authorisation;
   see `docs/CROSS_LAYER_HTLC_DEPLOYMENT.md`.
2. **No browser L1 signer.** A versioned interface is now specified in
   `docs/L1_DAPP_INTERFACE_PROPOSAL.md`, with every primitive checked against upstream source,
   and an adoption order whose FIRST step (`tari_l1GetOutput` returning `ownAmountMicro`) removes
   the amount-verification blocker without any signing capability.
   - L1 steps need the local companion and a console wallet.
   - The hosted web wallet is being retired after 2027-01-01 and has no L1 HTLC support
     (`docs/L1_BROWSER_WALLET_ANALYSIS.md`).
3. **Counterparty L1 amount verification — root cause found, fix specified.** Confirmed from
   source (tari@57766e70): `send_sha_atomic_swap_transaction` builds its `RecipientSpec` without
   calling the builder's existing `with_minimum_value_promise`, so **every HTLC output carries a
   promise of zero**. Nothing on chain states what it holds.
   - Shadow Swap now PROVES the amount or refuses to fund: `l1AmountVerification.ts`, enforced at
     `FUND_L2`, with eight adversarial tests.
   - The smallest upstream fix is one line (`UPSTREAM_MINIMUM_VALUE_PROMISE_PATCH`), after which
     a base-node read alone verifies the amount — no wallet, no view key, no new RPC.
   - A commitment opening is the alternative and is implemented and tested against Tari's own
     Ristretto arithmetic, but no stock gRPC exports `(value, mask)`, so it also needs a wallet
     change (a larger one).
   - Until either lands, TARI → XTM and XTM → TARI can be driven end to end only with a patched
     funding wallet; without one the taker's side stops before committing, which is the
     intended behaviour rather than a trap.
4. **Ootle 0.57 — largely resolved.**
   - The template source now builds against **both** cohorts (the removed call was a no-op on
     v0.50.1 and is the default on v0.57), with immutability unchanged on both.
   - v0.57.0's own publication admission **accepts** the exact bytes walletd publishes, with an
     identical ABI and the **same template address** as v0.50.1
     (`docs/CROSS_LAYER_HTLC_DEPLOYMENT.md` §6a).
   - Still open: the engine BEHAVIOUR suite (h01–h12) runs against v0.50.1 only, so execution
     semantics on a 0.57 network are not pinned by test.

## 5. Exact live-testnet qualification steps (human operator, Esmeralda only)

Moved to **`docs/CROSS_LAYER_OPERATOR_RUNBOOK.md`**, which is the single place those commands
live: prerequisites, build and checksum, local contract qualification, address prediction,
publication dry run, publication, verification, recording the deployment, launching the
frontend, configuring the companion, connecting Sapient, and the six live scenarios (both
directions to settlement, both refunds, interrupted recovery, duplicate submission). PowerShell
and WSL variants are given where the two differ.

Results go in `docs/acceptance/<date>-cross-layer-live.md`. A route is "live qualified" only from
that file.

## 6. Results of this session's runs (2026-11-29)

| Check | Result |
|---|---|
| `pnpm -r typecheck` | clean |
| protocol-client | **470/470** |
| wallet-adapter | 33/33 |
| web (node) | **688/688** |
| L1 companion (incl. real Ristretto arithmetic) | **6/6** |
| Engine `cross_layer_htlc` h01–h12, on the migrated artifact | **12/12** |
| Engine `cross_layer_htlc_publication` p01 | **1/1** |
| Reproducible template build (`--check`) | **7/7 match** |
| v0.50.1 publication derivation | admitted; published `516bad50…`, binary hash `ba3d6e18…` |
| v0.57.0 publication admission of the same published bytes | **admitted; same hash, same address, same ABI** |
| web production build | clean; **no third-party script** in the built page |
| release hygiene (tracked files + bundle) | clean (666 tracked files) |
| Layout overflow, `/` and `/market`, 1440 and 390 px | 0 |
| Playwright e2e, chromium-desktop + mobile | **188 passed, 2 failed, 8 skipped** (was 186/4) |

**Not run, and why:**
- Anything needing a live wallet, base node, walletd or Sapient — see the operator runbook.
- A live read of Esmeralda's version: the sandbox's egress proxy refuses the indexer with
  HTTP 403. It is a policy denial, not a transient failure, so it was reported rather than
  retried. It does not gate publication (§3a).
Playwright e2e was re-run and **improved**: **188 passed, 2 failed, 8 skipped** (was 186/4).
Both remaining failures are the same test on two viewports — it needs a live Esmeralda indexer,
which the sandbox proxy refuses, and it fails identically on the base commit. The two that
stopped failing are the console-error check (the removed third-party script was itself the
source of the page-load error in a sandbox that cannot reach that host) and the connector test,
which was rewritten to assert the new, narrower property.
- `cargo clippy` on `audit_engine_tests` — CI does not clippy that crate either.
