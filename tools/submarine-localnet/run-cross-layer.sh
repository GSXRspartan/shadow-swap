#!/usr/bin/env bash
# Cross-layer submarine swaps between a running Minotari LocalNet and a running Ootle LocalNet (hybrid oracle: Ootle's
# epochs come from the Minotari chain), driven by Shadow Swap's protocol client. Isolated loopback networks, disposable
# keys and coins only.
#
#   TARI_TREE=/path/to/tari          # v6.3.0-pre.6, release-built; optionally TARI_WALLET_PATCHED=<patched console wallet>
#   OOTLE_TREE=/path/to/tari-ootle   # 36c5360 + patch 0001, with ootle-submarine-localnet built into its target
#   WORK=/tmp/xl ./run-cross-layer.sh
#
# Scenarios (each run directory holds the journals, the public "board", facts and a summary.json):
#   swap1  XTM → TARI, completes; the orchestrator is interrupted mid-swap and resumed from its journals
#   swap2  TARI → XTM, completes; stopped after the escrow is funded, BOTH nodes restarted, resumed
#   swap3  XTM → TARI, the xtmSeller abandons after the escrow is funded: escrow refund at E, HTLC refund at h1
#   swap4  stock wallet: the HTLC's amount is not provable, so the honest tariSeller never funds; HTLC refund at h1
set -euo pipefail
: "${TARI_TREE:?}" "${OOTLE_TREE:?}" "${WORK:?}"
# The console wallet with tools/minotari-mvp-patch applied (an HTLC that promises its amount). Without it no honest
# tariSeller can verify the XTM it is paid, so swaps 1–3 would end like swap4.
: "${TARI_WALLET_PATCHED:?build minotari_console_wallet with tools/minotari-mvp-patch and point TARI_WALLET_PATCHED at it}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export L1_WORK="$WORK/l1" OOTLE_TOOL="$OOTLE_TREE/target/debug/ootle-submarine-localnet"
mkdir -p "$WORK/l1" "$WORK/l2" "$WORK/bin-stock" "$WORK/bin-patched"
cp "$TARI_TREE"/target/release/minotari_{node,console_wallet,miner} "$WORK/bin-stock/"
cp "$WORK"/bin-stock/minotari_{node,miner} "$WORK/bin-patched/"
cp "$TARI_WALLET_PATCHED" "$WORK/bin-patched/minotari_console_wallet"

L1() { WORK="$WORK/l1" "$HERE/minotari-localnet.sh" "$@"; }
L2() { OOTLE_TREE="$OOTLE_TREE" WORK="$WORK/l2" "$HERE/ootle-hybrid.sh" "$@"; }
use_wallets() { echo "$WORK/bin-$1" > "$WORK/l1/bin"; L1 restart-wallet A; L1 restart-wallet B; }
trap 'L2 stop; L1 stop' EXIT

MINOTARI_BIN="$WORK/bin-patched" L1 start
L1 mine 10 A; L1 mine 10 B; L1 mine 110 A        # coins for both wallets; height past the Ootle epoch lag
L2 start
until [ "$(curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"get_consensus_status","params":{}}' http://127.0.0.1:18200/json_rpc | python3 -c 'import sys,json; print(json.load(sys.stdin)["result"]["epoch"])')" -ge 2 ]; do sleep 5; done
use_wallets patched

node "$HERE/cross-layer.mjs" "$WORK/swap1" --direction XTM_TO_TARI --stop-after BROADCAST_L2_CLAIM
node "$HERE/cross-layer.mjs" "$WORK/swap1" --direction XTM_TO_TARI

node "$HERE/cross-layer.mjs" "$WORK/swap2" --direction TARI_TO_XTM --stop-after FUND_L2
L1 restart-node; L2 stop; sleep 5; L2 start
node "$HERE/cross-layer.mjs" "$WORK/swap2" --direction TARI_TO_XTM

node "$HERE/cross-layer.mjs" "$WORK/swap3" --direction XTM_TO_TARI --scenario xtm-abandons --idle-step 10

use_wallets stock
node "$HERE/cross-layer.mjs" "$WORK/swap4" --direction XTM_TO_TARI --idle-step 10

for s in swap1 swap2 swap3 swap4; do echo "$s: $(cat "$WORK/$s/summary.json")"; done
