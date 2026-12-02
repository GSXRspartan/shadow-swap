# Cross-layer qualification on local networks (Minotari ↔ Ootle)

Shadow Swap's submarine-swap protocol, run between a **running Minotari LocalNet** and a **running Ootle LocalNet**, with
every outcome confirmed on each network separately. Isolated loopback networks, disposable keys and coins; nothing here
can reach a public network (the L1 companion refuses non-loopback addresses, the Ootle tool refuses any network but
LocalNet, and the app's `submarineSwapAvailability` still refuses every public network).

| Piece | What it is |
|---|---|
| `minotari-localnet.sh` | Minotari base node + four console wallets (A–D, independent participants) + an on-demand miner; `restart-wallet`, `restart-node` |
| `l1-htlc.mjs` | Minotari-only qualification: HTLC fund → verify → claim; fund → early refund refused → wallet AND node restart → refund at the refund height |
| `ootle-hybrid.sh` | Ootle validator node + indexer whose **epochs come from the Minotari chain** (hybrid oracle) |
| `cross-layer.mjs` | The local agent. Both parties run `decideSubmarineActions` over write-ahead journals, each with its own durable store and its own reads of both chains (the board between them is untrusted), and act through real ports: wallets over gRPC (L1 companion), the Ootle leg through `ootle-submarine-localnet step …`. Checks wallet capability and the watcher indexer before funding; asks for approval of every action (`--approve prompt`, default); writes the session view the app's panel opens |
| `store.mjs` | Durable party state: fsync, atomic replace, `.bak`, corrupt records halt the party (`test/store.test.mjs`) |
| `run-cross-layer.sh` | Starts both networks and runs the scenarios below (`all`, or `regression`, `concurrent`, `adversarial`, `outage`) |

## Versions

| | Revision | Modified? |
|---|---|---|
| Minotari node, miner | tari `v6.3.0-pre.6` (`c126ebd8f0ea3ae3970d39f3dd6b4f4641dac87f`) | no |
| Minotari console wallet | the same, plus `tools/minotari-mvp-patch` (the HTLC output promises its amount) | **yes, for swaps 1–3**; stock for swap 4 |
| Ootle validator node, indexer | tari-ootle `development` @ `36c5360` + private lock-admission patch | **yes** (the patch is held privately) |
| Ootle leg | `tools/ootle-submarine` on upstream crates at `36c5360` | Shadow Swap code |

## Review round (2026-12-01/02, `evidence-2026-12-01-review/`)

`run-cross-layer.sh all` on fresh networks with the reviewed code: four wallets, every party with its own store, the
board untrusted, wallet and indexer capability checked before funding, every action approved (`auto-localnet`, refused
unless both wallets report LocalNet). LocalNet epochs: ⌊(L1 height − 3) / 10⌋ (finding R13). Every outcome is read
back from the Minotari base node, the Ootle validator (`get_substate`) and a proof-verified indexer answer.

| Swap | Wallets | Scenario | Result | Minotari | Ootle |
|---|---|---|---|---|---|
| 1 | A → B | XTM → TARI; agent stopped after the claim, resumed | settled | HTLC spent by claim (3 conf.) | escrow `Down` (validator; indexer, proof-verified) |
| 2 | B → A | TARI → XTM; stopped after the escrow funding, **base node, validator and indexer restarted**, resumed | settled | claim | `Down` |
| 3 | A → B | xtmSeller abandons after the escrow: escrow refunded from E (84), HTLC refunded at its height | refunded both | refund (11 conf.) | `Down` (refund) |
| 4 | A → B, **stock wallets** | the capability check refuses the xtmSeller's wallet before funding (`capability-swap4-stock-wallet-refused.json`); overridden on purpose: the tariSeller refuses the HTLC (*"proves 0, less than the agreed 2000000"*), XTM refunded | refused, refunded | refund | no escrow |
| 5, 6, 7 | A → B, D → C, B → A | **concurrent**, external miner: A and B each in two swaps at once with opposite roles; C, D independent | 6, 7 settled; 5 see swap 8 | claims | `Down` |
| 8 | A → B, **adversary** | reuses swap 5's HTLC for a second swap (R9). Exactly one escrow was funded against it: here swap 8 reserved it first, so swap 5 was refused and its XTM refunded at the refund height; swap 8's escrow was refunded after E — **resumed ~90 epochs after E**, which exposed R17 (refund expiry pinned to E) | one escrow per HTLC | swap 5's HTLC refunded by A | escrow refunded |
| 9 | A → B, **adversary** | announces a decoy lock (R1): B binds to the HTLC's lock on chain; the decoy claim is refused by the validator; abandon: both refunded | refunded both | refund | `Down` (refund) |
| 10 | A → B | **indexer down** from L1 funding on: two funding attempts fail, each re-opened only after the validator reports the escrow id as never created; the indexer returns; settles | settled | claim | `Down` |

Preflight against the same network (`../l1-companion/submarine-preflight.mjs`): every check passes for the tariSeller;
the xtmSeller check refuses, as designed, a wallet whose amount promise cannot be established by version (a local
attestation is accepted by the agent on LocalNet, never by the preflight).

## First round (2026-12-01, `evidence-2026-12-01/`)

| Swap | Direction | What happened | Confirmed on Minotari (base node) | Confirmed on Ootle (validator + indexer proof) |
|---|---|---|---|---|
| L1 only | — | stock wallets: HTLC on chain locks on SHA-256 of the wallet's preimage, pays B's spend key, refund height = tip + 720; B claims; a second HTLC: early refund refused, A's wallet and the base node restarted, 720 blocks mined, A refunds | HTLC 1 spent by the claim; HTLC 2 spent by A's refund | — |
| 1 | XTM → TARI | A funds the HTLC; B verifies it on chain and funds the escrow (E = 134); A verifies the escrow and claims it (preimage revealed); **the orchestrator crashed here (a watcher bug, since fixed: finding 5) and was resumed from the journals**; B finds the claim on Ootle, reads the preimage and claims the XTM | HTLC spent by B's claim (3 conf.) | escrow `Down` at the validator; `Down`, verified by proof, at the indexer |
| 2 | TARI → XTM | B (xtmSeller) funds the HTLC; A (tariSeller) funds the escrow; **stopped, the Minotari node, the Ootle validator and the indexer all restarted**; resumed: the orchestrator waits for Ootle consensus to catch up, then the claims complete | HTLC spent by A's claim | escrow `Down` (validator, proof) |
| 3 | XTM → TARI | the xtmSeller **abandons** after the escrow is funded: B refunds the escrow once E (135) is reached, A returns and refunds the HTLC at its refund height (1492) | HTLC spent by A's refund (11 conf.) | escrow `Down`: B's refund |
| 4 | XTM → TARI, **stock wallet** | the HTLC promises 0, so B's verification fails (*"the L1 output proves 0, less than the agreed 2000000"*) and B never funds; A refunds at the refund height | HTLC spent by A's refund | no escrow ever created |

Both directions are the same protocol with the roles swapped; both ran end to end. The PTLC (`rfc0310-ptlc`) profile is
**not** combined here: no Minotari wallet can create or spend its L1 output (see the matrix in
`docs/SUBMARINE_COMPATIBILITY_MATRIX.md`); its Ootle half is qualified separately (`tools/ootle-submarine/localnet`).

## Findings, and what changed because of them

1. **The stock wallet's HTLC is not amount-verifiable.** `SendShaAtomicSwapTransaction` sets the output's minimum value
   promise to 0, so a counterparty cannot prove from chain how much XTM it is being paid. The protocol refuses, as it
   should (swap 4). Settling needs the wallet patch in `tools/minotari-mvp-patch` (or an upstream equivalent).
2. **The stock wallet picks the preimage when it funds**, so the SHA-256 lock cannot be in the transcript up front.
   `bindShaLock` (journal) binds it once, after funding, to the hash the funded HTLC carries; nothing that depends on the
   lock (the escrow) can be built before (regression test added).
3. **One node, several epochs.** After a restart (or when started late) an Ootle validator's epoch *manager* follows L1 at
   once while its *consensus* worker replays epochs one by one (observed: manager 75, consensus 11, ~10 s per epoch); it
   cannot sequence transactions until it catches up, and submissions time out. The orchestrator reads
   `get_consensus_status`, decides on the highest epoch reported (`assessEpoch`), and submits only once consensus has
   caught up.
4. **Cached indexer substates** (seen in the Ootle-only runs) are never taken as settlement: `settlementState` accepts only
   a validator's committed state or a proof-verified indexer answer (regression tests added); every summary above shows
   both.
5. **The indexer lists at most 100 recent transactions per page**; the TARI seller's watcher pages through them to find
   the claim that spent the escrow, without any help from the claimant.
6. The stock wallet refuses a premature HTLC refund locally (it reports the output as not spendable yet); consensus would
   refuse it as well, but the wallet never builds it.

## Run it

```bash
# Minotari: stock v6.3.0-pre.6, release; and the console wallet again with tools/minotari-mvp-patch applied.
# Ootle: 36c5360 + patch 0001; build tari_validator_node, tari_indexer and ootle-submarine-localnet (see
# tools/ootle-submarine/localnet/run-localnet.sh).
TARI_TREE=… TARI_WALLET_PATCHED=…/minotari_console_wallet OOTLE_TREE=… WORK=/tmp/xl ./run-cross-layer.sh
```

If a build cannot download Swagger UI (`utoipa-swagger-ui`), set `SWAGGER_UI_DOWNLOAD_URL=file://…` to a zip with entries
under `<folder>/dist/` (e.g. made from the npm package `swagger-ui-dist@5.32.6`).
