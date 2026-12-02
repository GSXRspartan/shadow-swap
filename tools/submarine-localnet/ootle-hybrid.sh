#!/usr/bin/env bash
# An Ootle LocalNet whose epochs come from the running Minotari LocalNet (hybrid epoch oracle: epochs and burns from the
# base node, the validator set from a configured list). One validator node and one indexer, loopback only.
#
#   OOTLE_TREE=/path/to/tari-ootle  WORK=/tmp/l2net  ./ootle-hybrid.sh start | stop
#
# OOTLE_TREE: tari-ootle `development` @ 36c5360 with patch 0001 for lock admission (LocalNet uses the devnet constants,
# which turn it on). The Minotari node's gRPC must be on 127.0.0.1:18142 (minotari-localnet.sh).
set -euo pipefail
: "${OOTLE_TREE:?}" "${WORK:?}"
VN="$OOTLE_TREE/target/debug/tari_validator_node"
IDX="$OOTLE_TREE/target/debug/tari_indexer"

start() {
  mkdir -p "$WORK/vn1" "$WORK/idx"
  if [ ! -f "$WORK/pk" ]; then
    "$VN" -b "$WORK/vn1" --network localnet generate-identity > "$WORK/identity.log" 2>&1
    grep -o 'public key: [0-9a-f]\{64\}' "$WORK/identity.log" | head -1 | awk '{print $3}' > "$WORK/pk"
  fi
  PK="$(cat "$WORK/pk")"
  cat > "$WORK/oracle.json" <<EOF
{ "epoch_time": 20, "initial_epoch": 0, "base_time": "2026-01-01T00:00:00+0000",
  "validators": [ { "public_key": "$PK", "claim_key": "$PK", "shard_group": { "start": 1, "end_inclusive": 256 }, "registration_epoch": 0 } ] }
EOF
  for node in vn1 idx; do
    {
      echo 'network = "localnet"'
      [ "$node" = vn1 ] && printf '[validator_node]\nfee_claim_public_key = "%s"\n' "$PK"
      printf '[epoch_oracle]\noracle = "Hybrid"\n'
      # The TARI seller reads the preimage from the committed escrow claim, possibly long after it commits (up to the
      # HTLC refund height, 720 blocks = 72 LocalNet epochs): keep transaction bodies longer than the default 50 epochs.
      [ "$node" = idx ] && printf '[indexer]\ntransaction_retention_epochs = "forever"\nindex_gossiped_transactions = true\n'
      printf '[epoch_oracle.base_layer]\nbase_node_grpc_url = "http://127.0.0.1:18142"\nscanning_interval = 2\nstart_height = 0\n'
      printf '[epoch_oracle.configured]\nconfig_file = "%s"\n' "$WORK/oracle.json"
    } > "$WORK/$node/config.toml"
  done
  "$VN" -b "$WORK/vn1" -c "$WORK/vn1/config.toml" --network localnet --json-rpc-address 127.0.0.1:18200 --listener-port 18188 >> "$WORK/vn1.log" 2>&1 &
  echo $! > "$WORK/vn1.pid"
  "$IDX" -b "$WORK/idx" -c "$WORK/idx/config.toml" --network localnet --api-listen-address 127.0.0.1:18300 --listener-port 18190 >> "$WORK/idx.log" 2>&1 &
  echo $! > "$WORK/idx.pid"
  until curl -sf http://127.0.0.1:18300/network >/dev/null; do sleep 2; done
  echo "ootle validator + indexer up (hybrid oracle on the Minotari localnet)"
}

stop() { for p in idx vn1; do [ -f "$WORK/$p.pid" ] && kill "$(cat "$WORK/$p.pid")" 2>/dev/null || true; done; }

case "${1:-start}" in start) start ;; stop) stop ;; *) echo "usage: $0 start|stop"; exit 1 ;; esac
