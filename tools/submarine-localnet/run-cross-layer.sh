#!/usr/bin/env bash
# Cross-layer submarine swaps between a running Minotari LocalNet and a running Ootle LocalNet (hybrid oracle: Ootle's
# epochs come from the Minotari chain), driven by Shadow Swap's protocol client. Isolated loopback networks, disposable
# keys and coins only.
#
#   TARI_TREE=/path/to/tari          # v6.3.0-pre.6, release-built
#   TARI_WALLET_PATCHED=…            # minotari_console_wallet built with tools/minotari-mvp-patch
#   OOTLE_TREE=/path/to/tari-ootle   # 36c5360 + patch 0001, with ootle-submarine-localnet built into its target
#   WORK=/tmp/xl ./run-cross-layer.sh [all|regression|concurrent|adversarial|outage]
#
# Each run directory holds one store per party (xtmSeller/, tariSeller/), the public board (board/), the agreed terms,
# the capability verdicts and a summary.json.
#
# regression  swap1  XTM → TARI, completes; the orchestrator is interrupted mid-swap and resumed from its journals
#             swap2  TARI → XTM, completes; stopped after the escrow is funded, BOTH nodes restarted, resumed
#             swap3  XTM → TARI, the xtmSeller abandons after the escrow is funded: escrow refund at E, HTLC refund at h1
#             swap4  stock wallet: refused by the capability check before funding; then, with the check overridden, the
#                    honest tariSeller refuses the HTLC (amount not provable) and the XTM is refunded at h1
# concurrent  swap5  A → B  (XTM → TARI)      ┐ all at once, one external miner, four wallets: A and B are in two swaps
#             swap6  D → C  (C,D: TARI → XTM) │ at once with opposite roles, C and D are an independent pair
#             swap7  B → A  (A,B: TARI → XTM) │
#             swap8  ADVERSARY: A points a new swap with B at swap5's HTLC; B must refuse (one HTLC backs one swap)
# adversarial swap9  ADVERSARY: the xtmSeller announces a decoy lock; B binds to the chain, the decoy claim is refused
# outage      swap10 the indexer is down from L1 funding on: nothing is decided on missing answers, the funding retries
#                    only once the validator proves it never landed, and the swap completes when the indexer returns
set -euo pipefail
: "${TARI_TREE:?}" "${OOTLE_TREE:?}" "${WORK:?}"
: "${TARI_WALLET_PATCHED:?build minotari_console_wallet with tools/minotari-mvp-patch and point TARI_WALLET_PATCHED at it}"
WHAT="${1:-all}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export L1_WORK="$WORK/l1" OOTLE_TOOL="$OOTLE_TREE/target/debug/ootle-submarine-localnet"
mkdir -p "$WORK/l1" "$WORK/l2" "$WORK/bin-stock" "$WORK/bin-patched"
cp "$TARI_TREE"/target/release/minotari_{node,console_wallet,miner} "$WORK/bin-stock/"
cp "$WORK"/bin-stock/minotari_{node,miner} "$WORK/bin-patched/"
cp "$TARI_WALLET_PATCHED" "$WORK/bin-patched/minotari_console_wallet"

L1() { WORK="$WORK/l1" "$HERE/minotari-localnet.sh" "$@"; }
L2() { OOTLE_TREE="$OOTLE_TREE" WORK="$WORK/l2" "$HERE/ootle-hybrid.sh" "$@"; }
use_wallets() { echo "$WORK/bin-$1" > "$WORK/l1/bin"; for w in A B C D; do L1 restart-wallet "$w"; done; }
XL() { node "$HERE/cross-layer.mjs" "$@" --approve auto-localnet; }   # the wallets are checked to be on LocalNet first
consensus_epoch() {
  curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"get_consensus_status","params":{}}' \
    http://127.0.0.1:18200/json_rpc | python3 -c 'import sys,json; print(json.load(sys.stdin)["result"]["epoch"])'
}
MINER_PID=
start_miner() { ( while true; do L1 mine 1 A; sleep "${1:-8}"; done ) & MINER_PID=$!; }
stop_miner() { [ -n "$MINER_PID" ] && kill "$MINER_PID" 2>/dev/null; wait "$MINER_PID" 2>/dev/null || true; MINER_PID=; }
trap 'stop_miner; L2 stop; L1 stop' EXIT

MINOTARI_BIN="$WORK/bin-patched" L1 start
for w in A B C D; do L1 mine 10 "$w"; done
L1 mine 110 A                                     # coinbase maturity for everyone; height past the Ootle epoch lag
L2 start
until [ "$(consensus_epoch)" -ge 2 ]; do sleep 5; done
use_wallets patched
export ATTEST_LOCAL_AMOUNT_PROMISE=1              # the console wallets carry tools/minotari-mvp-patch (localnet only)

if [ "$WHAT" = all ] || [ "$WHAT" = regression ]; then
  XL "$WORK/swap1" --direction XTM_TO_TARI --stop-after BROADCAST_L2_CLAIM
  XL "$WORK/swap1" --direction XTM_TO_TARI
  XL "$WORK/swap2" --direction TARI_TO_XTM --stop-after FUND_L2
  L1 restart-node; L2 stop; sleep 5; L2 start
  XL "$WORK/swap2" --direction TARI_TO_XTM
  XL "$WORK/swap3" --direction XTM_TO_TARI --scenario xtm-abandons --idle-step 10
fi

if [ "$WHAT" = all ] || [ "$WHAT" = concurrent ]; then
  start_miner 8
  XL "$WORK/swap5" --pair A,B --direction XTM_TO_TARI --external-miner > "$WORK/swap5.log" 2>&1 & P5=$!
  XL "$WORK/swap6" --pair C,D --direction TARI_TO_XTM --external-miner > "$WORK/swap6.log" 2>&1 & P6=$!
  XL "$WORK/swap7" --pair A,B --direction TARI_TO_XTM --external-miner > "$WORK/swap7.log" 2>&1 & P7=$!
  # The adversary reuses swap5's HTLC once swap5's tariSeller relies on it (has funded its escrow). Started earlier, the
  # adversary's swap can win the reservation instead and swap5 is refused: one escrow per HTLC either way (seen in the
  # first run of this script), but swap5 then only ends at its refund height.
  until [ -f "$WORK/swap5/tariSeller/facts.json" ] && grep -q l2FundTx "$WORK/swap5/tariSeller/facts.json"; do sleep 2; done
  XL "$WORK/swap8" --pair A,B --direction XTM_TO_TARI --scenario xtm-reuses-htlc --reuse-from "$WORK/swap5" \
    --external-miner --max-ticks 40 > "$WORK/swap8.log" 2>&1 & P8=$!
  wait "$P5" "$P6" "$P7" "$P8"
  stop_miner
fi

if [ "$WHAT" = all ] || [ "$WHAT" = adversarial ]; then
  XL "$WORK/swap9" --direction XTM_TO_TARI --scenario xtm-lies-lock --idle-step 10
fi

if [ "$WHAT" = all ] || [ "$WHAT" = outage ]; then
  XL "$WORK/swap10" --direction XTM_TO_TARI --stop-after FUND_L1
  kill "$(cat "$WORK/l2/idx.pid")"; sleep 3       # the indexer only; the validator keeps running
  XL "$WORK/swap10" --direction XTM_TO_TARI --max-ticks 12 || true
  L2 stop; sleep 3; L2 start                      # the indexer returns (the validator restarts with it)
  XL "$WORK/swap10" --direction XTM_TO_TARI
fi

if [ "$WHAT" = all ] || [ "$WHAT" = regression ]; then
  use_wallets stock                               # stock wallets: no attestation of an amount promise
  if ATTEST_LOCAL_AMOUNT_PROMISE=0 XL "$WORK/swap4" --direction XTM_TO_TARI --idle-step 10; then echo "swap4: the capability check should have refused"; exit 1; fi
  cp "$WORK/swap4/capability.json" "$WORK/swap4/capability-refused.json"   # evidence of the refusal
  ATTEST_LOCAL_AMOUNT_PROMISE=0 XL "$WORK/swap4" --direction XTM_TO_TARI --idle-step 10 --ignore-capability
fi

for s in "$WORK"/swap*/; do [ -f "$s/summary.json" ] && echo "$(basename "$s"): $(cat "$s/summary.json" | tr -d '\n ')"; done
