# Evidence: review round (2026-12-01/02)

Produced by `run-cross-layer.sh` on fresh, isolated loopback networks (Minotari LocalNet `v6.3.0-pre.6`, four wallets;
Ootle LocalNet `36c5360` + the private consensus change, hybrid epoch oracle). Disposable keys and coins only.

| Directory | What |
|---|---|
| `main-run/` | `run-cross-layer.sh all` (swaps 1–10) with the reviewed agent; `resume-1.txt`, `resume-2.txt`, `resume.txt` finish swaps 5 and 8 afterwards (see below); `preflight-localnet-*.txt` from the same network |
| `confirm-concurrent/`, `confirm-adversarial/` | the `concurrent` and `adversarial` scenarios again on fresh networks with the final agent code (after the R16/R17 fixes and the deterministic start of swap 8) |

`summaries.json` holds each swap's summary: outcome, the L1 output and how it was spent (base node), the escrow's state
at the validator (`get_substate`) and the proof-verified indexer answer, transaction ids, capability verdicts and the
adversary's observations. `session-view-*.json` are the session snapshots the app's panel opens.

What happened after the main run, in order:

1. Swap 8 (the HTLC-reuse adversary) reserved swap 5's HTLC before swap 5's tariSeller did, so swap 5 was the swap
   refused; one escrow per HTLC held either way. Swap 5 then waited for its XTM refund height at the slow external-miner
   pace, so it was stopped and resumed after the run (`resume-1.txt`: XTM refunded).
2. Resuming swap 8 about 90 epochs after its E, its TARI refund was refused as expired (`max_epoch` pinned to E + 20):
   finding R17. Fixed; `resume-2.txt`: the refund commits at epoch 303 (E = 157).
3. `resume.txt`: swap 8 reports settlement (a scenario check returned early before: fixed).

Redactions: validator and indexer refusal texts are reduced to a classification (the patched mempool's wording belongs
to the private package); local paths are `$WORK` / `$SCRATCH`. The build script checks that no secret, preimage or key
value from the run's party stores appears in these files.
