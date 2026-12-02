#!/usr/bin/env bash
# A multi-committee Ootle LocalNet: N validator nodes (default 14) and one indexer, configured epoch oracle. LocalNet
# runs the devnet constants, whose committee size is 7, and the epoch manager forms floor(N / 7) committees whatever
# shard groups the oracle file names — so 14 validators make two committees of seven. The escrow, the faucet, the TARI resource and the outputs fall in
# different shard groups, so funding, claims and refunds run as cross-committee transactions. Then the same scenarios as
# run-localnet.sh. The single-committee run-localnet.sh stays the separate regression.
#
#   OOTLE_TREE=/path/to/tari-ootle  ./run-multicommittee.sh
#
# Run it with no other Ootle LocalNet on this host: nodes find each other by mDNS.
set -euo pipefail
: "${OOTLE_TREE:?set OOTLE_TREE to a tari-ootle checkout built with run-localnet.sh}"
WORK="${WORK:-$(mktemp -d)}"
TARGET="$OOTLE_TREE/target/debug"
VN="$TARGET/tari_validator_node"; IDX="$TARGET/tari_indexer"; RUN="$TARGET/ootle-submarine-localnet"
INDEXER=http://127.0.0.1:18300
echo "work dir: $WORK"

N="${N:-14}"
validators=""
for i in $(seq "$N"); do
  mkdir -p "$WORK/vn$i"
  "$VN" -b "$WORK/vn$i" --network localnet generate-identity > "$WORK/identity$i.log" 2>&1
  pk="$(grep -o 'public key: [0-9a-f]\{64\}' "$WORK/identity$i.log" | head -1 | awk '{print $3}')"
  echo "$pk" > "$WORK/vn$i/pk"
  if [ "$i" -le $((N / 2)) ]; then sg='{ "start": 1, "end_inclusive": 128 }'; else sg='{ "start": 129, "end_inclusive": 256 }'; fi
  validators="$validators${validators:+,} { \"public_key\": \"$pk\", \"claim_key\": \"$pk\", \"shard_group\": $sg, \"registration_epoch\": 0 }"
done
cat > "$WORK/oracle.json" <<EOF
{ "epoch_time": 20, "initial_epoch": 0, "base_time": "$(date -u -d '-30 seconds' +%Y-%m-%dT%H:%M:%S+0000)", "validators": [ $validators ] }
EOF

pids=()
for i in $(seq "$N"); do
  printf 'network = "localnet"\n[validator_node]\nfee_claim_public_key = "%s"\n[epoch_oracle]\noracle = "Configured"\n[epoch_oracle.configured]\nconfig_file = "%s"\n' \
    "$(cat "$WORK/vn$i/pk")" "$WORK/oracle.json" > "$WORK/vn$i/config.toml"
  "$VN" -b "$WORK/vn$i" -c "$WORK/vn$i/config.toml" --network localnet --json-rpc-address "127.0.0.1:$((18200 + i))" --metrics-listener-address "127.0.0.1:$((18400 + i))" --listener-port "$((18500 + i))" > "$WORK/vn$i.log" 2>&1 &
  pids+=($!)
done
mkdir -p "$WORK/idx"
printf 'network = "localnet"\n[epoch_oracle]\noracle = "Configured"\n[epoch_oracle.configured]\nconfig_file = "%s"\n' "$WORK/oracle.json" > "$WORK/idx/config.toml"
"$IDX" -b "$WORK/idx" -c "$WORK/idx/config.toml" --network localnet --api-listen-address 127.0.0.1:18300 --listener-port 18499 > "$WORK/idx.log" 2>&1 &
pids+=($!)
trap 'kill "${pids[@]}" 2>/dev/null || true' EXIT
until curl -sf "$INDEXER/network" >/dev/null; do sleep 2; done
sleep 90   # let every committee form and the indexer follow both shard groups

for i in $(seq "$N"); do
  printf 'vn%s: ' "$i"
  curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"get_epoch_manager_stats","params":{}}' \
    "http://127.0.0.1:$((18200 + i))/json_rpc" | python3 -c 'import sys,json; r=json.load(sys.stdin)["result"]; c=r["committee_info"]; print("epoch", r["current_epoch"], "shard group", c["shard_group"], "committees", c["num_committees"], "members", c["num_shard_group_members"])'
done

"$RUN" "$INDEXER" sha-claim
"$RUN" "$INDEXER" refund "$WORK/state_refund.json" --stop-after-fund
"$RUN" "$INDEXER" refund "$WORK/state_refund.json"
"$RUN" "$INDEXER" ptlc

# Consensus consistency: every validator of a shard group must hold the same committed state root at the same height.
for i in $(seq "$N"); do
  printf 'vn%s consensus: ' "$i"
  curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"get_consensus_status","params":{}}' \
    "http://127.0.0.1:$((18200 + i))/json_rpc" | python3 -c 'import sys,json; r=json.load(sys.stdin)["result"]; print("epoch", r["epoch"], "height", r["height"], "state", r["state"])'
done
