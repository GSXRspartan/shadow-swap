# Cross-layer qualification report (2026-11-29)

**Scope.** Bidirectional, noncustodial exchange of Minotari L1 XTM and Ootle L2 TARI through two
hash-locked escrows:
- the `CrossLayerHtlc` template on L2;
- Minotari's SHA-256 atomic-swap script on L1.

No funds were moved, no template was published, and nothing touched mainnet. Every "live" item
below is a **command for a human operator**, not a claimed result.

> **Round 7 — consensus question resolved; live trading remains disabled.** The two-asset-loss
> question is not an application-design question: it is a property of Ootle's input-locking rules,
> measured identically on **v0.50.1 and v0.57.0** in upstream's own multi-validator harness. No
> template design (A, B, or v2) supplies the required property on current Ootle; the correct fix is
> **upstream** (authority-gated locking), prototyped privately and not raised per the brief. The
> published `CrossLayerHtlc` candidate is **unchanged**. The client now refuses settlement unless the
> network declares an `authorityGatedLocks` capability (none does), so recording a template address
> cannot by itself enable an unsafe trade. See `docs/CROSS_LAYER_ATOMICITY_DECISION.md` §2 and §5.
> This section's implementation inventory is retained because it is correct and is the substrate the
> upstream fix would make safe — not because trading is enabled.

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

> **Corrected 2026-11-29 (round 4, §2b).** This section previously said "no party can end worse
> off than refunded, provided it acts inside its own window". That overstated it. A secret holder
> who acts inside its window can still lose both legs if its claim *discloses* the secret and then
> fails to *commit* before expiry. What holds is weaker and is stated precisely in §2b.

The standard HTLC free-option also remains: the secret holder may simply not claim, in which case
both legs refund.

### Every disclosure path asked about

| Path | Exposed? | What bounds the damage |
|---|---|---|
| **Failed L2 claim** | Yes — a rejected transaction still carries the preimage in its body | `buildEscrowClaim` re-reads the escrow and checks every condition that could make the claim fail (hash, named claimant, status, asset and amount, epoch) *before* the wallet is asked, so the realistic residue is a fee/validation failure where the escrow is still `Funded` and the claim can simply be retried. |
| **Pending / rejected request** | Yes, to the wallet | The preimage is decrypted for that one call and never stored by the browser; the record refuses secret-shaped fields (`assertRecordIsSafe`). |
| **Propagation before commitment** | Yes, to mempool observers | Same bound as a failed claim: the escrow is still claimable by us and only by us. |
| **Expired claim** | **No** for a claim this client sends | Refused by `buildEscrowClaim` before the wallet is asked, and by the dApp at submit time for a request approved late (round 4). A wallet that broadcasts on approval by itself is residual (§2b). |
| **Conflicting refund** | **No** | Disjoint windows; h05/h06 prove both can never succeed. |
| **Reorganisation** | L2 no (BFT-committed); L1 yes | `applyL1Observation` takes `L1_FUNDED` back to `L1_FUNDING_SUBMITTED` on lost depth or absence; `confirmSettlement` withdraws an L1 settlement whose claim was reorganised out. |
| **Stale observation** | — | Amount proofs and tip readings both expire; the committing step needs a fresh one. |
| **Indexer outage** | — | Witness recovery tries three sources and verifies every candidate; a read that fails concludes nothing. |

### Why one clear epoch of margin is the right bound, and what it assumes

The question is not "could the preimage leak" — it is "could it leak at a moment when the holder
can no longer use it". The loss case is precise: the secret becomes public **and** the secret
holder's own claim can no longer succeed, which on L2 happens only at or after expiry.

> **Corrected 2026-11-29 (round 4).** This paragraph previously called the margin "not a
> probability reduction, an exclusion". It is a probability reduction. The margin decides when
> the FIRST claim may be sent; it cannot decide when that claim lands, whether it is rejected for
> fees, or whether it is dropped. Those make the outcome depend on L2 liveness — see §2b.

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

## 2b. Round 4 re-review: what is a guarantee and what is only a margin (2026-11-29)

> **Superseded in part by `docs/CROSS_LAYER_ATOMICITY_REVIEW.md` (round 5).** That review answers
> the question this section left open — whether the disclosing-but-failing claim can be *caused* by
> a counterparty — against upstream source. Two corrections carry back here: the secret is public
> at **submission**, not at commitment (Ootle gossips every transaction network-wide before
> executing it), and the "lock-conflict griefing (unverified offline)" row below is now
> characterised: a third party can contend for the escrow's lock with a cheap authorised
> transaction, which **defers** the claim where the wallet declares inputs unversioned (it does)
> and would **abort** it where a wallet declared them versioned. Read that review before relying
> on anything in this section.

### The scenario, answered directly

> An L2 claim exposes a valid preimage but fails to commit. Can the counterparty then claim the L1
> output with it AND refund its own L2 escrow after expiry?

**Yes. The protocol does not prevent this outcome; it reduces its probability.** It is now
demonstrated, not argued: `atomicity, the honest limit: if no claim commits before expiry, the
counterparty CAN take both legs` (protocol-client) drives exactly that sequence and asserts the
loss happens.

What is cryptographic or consensus-enforced, and what is only timing:

| Property | Kind | Evidence |
|---|---|---|
| Only the preimage opens either leg; it is the same preimage | cryptographic (SHA-256) | h02, h08 |
| Only the named key can claim each leg | consensus (access rule / script) | h03 |
| L2 claim and refund can never both succeed | consensus (disjoint windows) | h04, h05, h06 |
| The secret holder's claim **commits** before expiry once sent | **liveness assumption** | — |
| The second claimant's L1 claim is mined and buried before the refund height | **liveness assumption**, sized in blocks | gap check |

So the honest guarantee is conditional: **the L1 funder ends no worse than refunded if, once its
secret has left its device, some claim of the L2 escrow commits before expiry; the L2 funder ends
no worse than refunded if its L1 claim is mined, and buried, before the L1 refund height.**
Neither condition is cryptographic.

### Failure modes, each checked against the code

| Mode | Discloses? | Before this round | Now |
|---|---|---|---|
| Rejected for fees / validation | yes (tx body) | Cleared `pending`; inside the margin the client then said **"too close, do not claim"** — abandoning a secret already public | **Fixed**: `revealAttempt` is recorded write-ahead; once set, the client keeps claiming while the indexer epoch is before expiry (no margin), and the builder accepts the retry |
| Ambiguous wallet failure | maybe | Marked the trade `UNKNOWN`, which **blocks every action**, claim included, while the deadline runs | **Fixed**: spends are idempotent on chain, so an ambiguous claim/refund keeps its stage and may be retried. Fundings stay frozen (a second one is a second escrow) |
| Submitted, then dropped (never reaches the network) | maybe | `pending` with a request id was resumed forever — the dead request was never replaced | **Fixed**: a spend still `NOT_FOUND` after `SPEND_RESUBMIT_AFTER_MS` (10 min) is cleared and may be re-sent |
| Approved in the wallet only after expiry | yes, if broadcast | resumed and **submitted** — certain failure, certain disclosure | **Fixed for request-based wallets** (extension, web wallet): the dApp performs the submit after approval, and now refuses to broadcast a step that is no longer safe (`mayBroadcast`). A wallet that broadcasts on approval itself cannot be stopped by the dApp — residual |
| Pending, lands in the expiry epoch | yes | — | Residual. Bounded by `CLAIM_L2_SAFETY_EPOCHS` for the first claim and by immediate retry after |
| Lagging indexer epoch | first claim could be sent later than it looks | trusted the indexer | **Fixed**: the epoch is cross-checked against the L1 tip (`reconcileClocks`); the higher wins for first disclosure |
| Conflicting transactions | possible griefing | — | Residual, **unverified**: Ootle aborts a multishard transaction on a hard lock conflict (`transaction_manager/manager.rs`), and anyone may submit a transaction touching the escrow (the funder's own failing `refund` declares it as an input). An adversary would have to win every block until expiry, paying a fee each time; the client retries. Not testable offline |
| Stale claim request blocks the L1 refund | — | a never-resolving claim kept `pending`, refusing `REFUND_L1` | **Fixed**: once the escrow is settled either way, any L2 spend marker is cleared |
| L2 reorganisation | — | — | Not applicable: BFT-committed |
| L1 reorganisation of the funding output | — | handled (round 2) | unchanged: depth 10 before funding L2; a testnet can be re-mined cheaply, so depth is a testnet assumption |

### The L1 tip estimator, when blocks exceed the assumed rate

**Yes, it could still under-estimate**: `L1_TIP_SPEED_FACTOR = 2` is an assumption, and a 10x run
over the 5-minute funding window defeats it (pinned by `estimator: blocks at 10x ...`). Two repairs,
neither relying on a speed assumption:

1. **The L2 epoch bounds the L1 tip.** Ootle derives its epoch from Minotari —
   `epoch = (tip − base_layer_confirmations) / vn_epoch_length`, i.e. `(tip − 100) / 80` on
   Esmeralda (tari-ootle `epoch_oracles`, `consensus_constants.rs`; v0.50.0 notes: "epoch 12951 (L1
   height 1,036,080)" = 12951 × 80). A fresh epoch read therefore proves `tip ≥ epoch × 80 + 100`,
   and the residual error is under one epoch whatever the block rate. The same relation lets a
   fresh L1 tip correct a lagging indexer.
2. **A deadline gap counted in blocks** (`deadlineGapCheck`): the L1 refund height must be at
   least `vn_epoch_length + 10` blocks after the height at which the L2 claim window closes. Both
   deadlines are L1 heights in disguise, so this gap is fixed whatever the hash rate — fast blocks
   shorten the wall-clock time in it, not the gap. It uses no tip and no epoch reading at all, and
   it is applied when deadlines are derived and again before the L2 leg is committed.

Fast blocks still shorten the **wall-clock** time the second claimant has inside that gap. That is
the one part that remains an operational assumption: the second claimant (or its software) must
be watching.

### Fresh observations at the irreversible boundaries

| Boundary | Fresh reading required |
|---|---|
| FUND_L1 (deadlines fixed) | the L1 node's own tip, checked against the L2 epoch; a mistyped `--l2-epoch` or a syncing node is refused |
| FUND_L2 (commit second leg) | amount proof ≤ 30 min; L1 tip reading ≤ 5 min or the companion live; L2 epoch now; tip raised to the epoch floor; block gap |
| CLAIM_L2, first disclosure | escrow re-read now; epoch = max(indexer, L1-implied) + one clear epoch |
| CLAIM_L2, after disclosure | escrow re-read now; indexer epoch < expiry |
| Wallet submit after approval | the action is re-assessed against a fresh read before the dApp submits |

## 3. Live testnet qualified

**None in this session.** Earlier sessions' live evidence covers the AMM pool only
(`docs/acceptance/2026-11-08-pool-verification-evidence.md`).

## 3a. Status matrix (2026-11-29)

| Capability | Status | What would move it to the next column |
|---|---|---|
| L2 escrow fund / claim / refund, through the user's own wallet | **Ready for supervised live testnet execution** | Publish the template (§5 step 4), then run 10a–10f of the operator runbook |
| L1 HTLC fund / claim / refund, through the local companion | **Ready for supervised live testnet execution** | A console wallet with gRPC and a funded testnet balance |
| TARI → XTM, end to end incl. both refunds | **NOT READY — live trading recommended to stay disabled** | `CROSS_LAYER_ATOMICITY_DECISION.md`: the L2 claim can be deterministically aborted by the counterparty. Either the upstream lock fix, or a measured result that a claim with unpredictable inputs cannot be aborted |
| XTM → TARI, end to end incl. both refunds | **NOT READY — live trading recommended to stay disabled** | As above |
| L1 amount verification by minimum value promise | **Implemented + synthetically qualified**; the wallet side is **patched and tested upstream-style** (3/3 HTLC tests at `v6.3.0-pre.6`; the control fails on stock) | Observed live (`FIRST_LIVE_SWAP.md` step 13, checklist in the patch README) |
| L1 amount verification by commitment opening | **Implemented + synthetically qualified** (real Ristretto arithmetic) | A wallet that can export `(value, mask)`; no stock gRPC does |
| Interrupted-swap recovery, duplicate submission, reload | **Implemented + synthetically qualified** | Runbook 10e/10f |
| Settlement evidence tied to this trade's own claim | **Implemented + synthetically qualified** | Observed live |
| CrossLayerHtlc contract behaviour (h01–h13) | **Synthetically qualified on BOTH v0.50.1 and v0.57.0**, from source AND on the exact published bytes | Live execution |
| CrossLayerHtlc publication admission + address | **Synthetically qualified on BOTH v0.50.1 and v0.57.0** | Publication itself |
| Web Tari Universe as a supported wallet | **Implemented + synthetically qualified**; late-approval guard and request durability checked against the wallet's source (`aec8e76`) | Opened inside a real wallet frame (`FIRST_LIVE_SWAP.md` step 12) |
| Sapient extension | **Implemented**, used by the existing live-verified AMM flows | — |
| Sapient Android (WalletConnect) | **Implemented upstream, not qualified here** | The connector's opt-in transport needs a pairing test |
| Browser-native L1 signing | **Blocked** | `docs/L1_DAPP_INTERFACE_PROPOSAL.md`; no wallet implements `tari_l1*` |
| Which engine Esmeralda runs today | **Blocked in this environment** (proxy 403) | `node tools/l1-companion/check-network.mjs --base-node-grpc 127.0.0.1:18142`. It does not gate publication or behaviour (both cohorts qualified). It DOES gate the app if the indexer reports a version this build was never verified against (0.56/0.57): runbook §11a |
| Atomicity under a disclosing-but-failed claim | **Exploitable.** The claim can be deterministically aborted by a counterparty mirroring its input set — MEASURED in an isolated multi-validator harness (`tools/contention-measurement/`) | The upstream lock fix, or a measured result that unpredictable claim inputs cannot be aborted (`CROSS_LAYER_ATOMICITY_DECISION.md` §5) |
| Epoch ⇄ L1 clock coupling the deadline checks rely on | **Synthetically qualified** against upstream constants and a published activation point | `check-network.mjs` clock agreement on the live network |
| Anything on mainnet | **Mainnet unqualified** | Out of scope; the companion refuses mainnet outright |

## 3b. Design decision (round 6, 2026-11-29)

`docs/CROSS_LAYER_ATOMICITY_DECISION.md` compares the current SHA-HTLC (A), a two-phase reservation
(B, built here as `templates/cross_layer_htlc_v2` with 7/7 engine tests, unpublished), and
RFC-0310's adaptor-signature settlement (C). **All three let an adversary end with both assets**,
for the same reason: the Ootle-side claim is contendable and the Ootle-side refund is time-based.
The decision is to keep live cross-layer trading disabled, which is also its current structural
state (`crossLayerHtlcTemplates` is empty on every network, so the market reports itself
unavailable). Two candidate routes out are named there, the cheaper one being an upstream change to
how an input's lock type is chosen.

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
3. **Counterparty L1 amount verification — fixed upstream-style, not yet upstream.** Stock
   `v6.3.0-pre.6` builds every HTLC output with a minimum value promise of **0** — now measured,
   not inferred (the extended upstream test fails: `left: 0, right: 10000`). The one-line patch
   (`tools/minotari-mvp-patch/`) makes the promise the amount; with it, the three upstream HTLC
   tests pass and the console wallet builds. Until it ships upstream, the L1 funder in a live test
   must run the patched build. No stock wallet mechanism exports a commitment opening safely.
4. **Indexer version gate.** If Esmeralda's indexers now report 0.56/0.57, this build refuses them
   until the version is observed and classified (runbook §11a). Upstream's notes announce no reset
   and an unchanged CBOR encoding, and the contract is qualified on v0.57.0, so this is expected
   to be a one-line, evidence-backed change — but it is the operator's to make.
5. **The preimage-disclosure loss is not prevented.** See
   `docs/CROSS_LAYER_ATOMICITY_REVIEW.md`: the secret is public at submission, and a counterparty
   that contends for the escrow's substate lock can keep the claim from committing. It is
   liveness-dependent rather than cheaply exploitable — the conflict only defers the claim with the
   input declarations today's wallet emits, and proposal selection is randomised with no fee
   priority — but it is not cryptographically excluded, and neither a revised hashlock nor adaptor
   signatures would exclude it.
6. **Other residual risks that no code here removes** (§2b): a wallet that broadcasts a late
   approval by itself; claims landing in the expiry epoch; and the wall-clock watch the second
   claimant must keep inside a block-counted gap.

## 5. Exact live-testnet qualification steps (human operator, Esmeralda only)

The shortest path to a first live swap is **`docs/FIRST_LIVE_SWAP.md`** (15 steps). The detail and
failure handling are in **`docs/CROSS_LAYER_OPERATOR_RUNBOOK.md`**, which is the single place those commands
live: prerequisites, build and checksum, local contract qualification, address prediction,
publication dry run, publication, verification, recording the deployment, launching the
frontend, configuring the companion, connecting Sapient, and the six live scenarios (both
directions to settlement, both refunds, interrupted recovery, duplicate submission). PowerShell
and WSL variants are given where the two differ.

Results go in `docs/acceptance/<date>-cross-layer-live.md`. A route is "live qualified" only from
that file.

## 6. Results of this session's runs (2026-11-29, round 4)

| Check | Result |
|---|---|
| `pnpm -r typecheck` | clean |
| protocol-client | **481/481** (was 470: +11 atomicity, clock and late-approval tests) |
| wallet-adapter | 33/33 |
| web (node) | **691/691** (was 688) |
| L1 companion (incl. real Ristretto arithmetic) | 6/6 |
| Engine h01–h12, v0.50.1, from source / exact published bytes | **12/12 / 12/12** |
| Engine h01–h12, **v0.57.0**, from source / exact published bytes | **12/12 / 12/12** |
| Engine publication p01 (v0.50.1) | 1/1 |
| Negative controls: wrong artifact hash; truncated WASM under v0.57.0 admission | both refused |
| Reproducible template build (`--check`) | 7/7 match |
| Upstream wallet, patched `v6.3.0-pre.6`: three HTLC tests | **3/3** |
| Upstream wallet, stock `v6.3.0-pre.6` + extended test (control) | **fails as expected** (promise 0) |
| Patched `minotari_console_wallet` release build | builds; `6.3.0-pre.6` |
| Companion protos vs `v6.3.0-pre.6` | 7/7 byte-identical |
| web production build | clean; **no third-party script**; a malformed connector SRI pin fails the build |
| release hygiene (tracked files + bundle) | clean |
| Playwright e2e, chromium-desktop + mobile | **188 passed, 2 failed, 8 skipped** — the same live-indexer test on two viewports as last round |

**Not run, and why:**
- Anything needing a live wallet, base node, walletd, Sapient or Web Universe.
- Any request to Esmeralda: the sandbox proxy refuses it (HTTP 403, a policy denial — reported,
  not retried). `check-network.mjs` was therefore syntax-checked and its logic tested offline
  (`clockAgreement`), but never run against the network.
- e2e note: this image ships a different Chromium revision than the pinned Playwright 1.56.1
  expects, so the suite was launched with the pre-installed binary through a temporary,
  untracked config override. The project's config is unchanged.
