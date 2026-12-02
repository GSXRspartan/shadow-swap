#!/usr/bin/env bash
# An isolated Minotari LocalNet: one base node, console wallets A–D (independent participants) and an on-demand miner,
# all on loopback.
# Disposable keys and coins only. Built from stock tari `v6.3.0-pre.6` (c126ebd8f0ea3ae3970d39f3dd6b4f4641dac87f), the
# revision the L1 companion's protos are byte-identical to. LocalNet has difficulty 1 and coinbase maturity 2, so the
# miner below produces blocks on demand and "time" on L1 is the number of blocks mined.
#
#   TARI_TREE=/path/to/tari  WORK=/tmp/l1net  ./minotari-localnet.sh start   # build if needed, start node + wallets
#   ./minotari-localnet.sh mine <n> [wallet]      # mine n blocks paying the coinbase to wallet A (default), B, C or D
#   ./minotari-localnet.sh stop
#
# Ports: node gRPC 18142, node P2P 18189, node HTTP wallet service 9000; wallet gRPC A 18143, B 18153, C 18163, D 18173.
set -euo pipefail

: "${WORK:?set WORK to a scratch directory}"
BIN="${MINOTARI_BIN:-${TARI_TREE:-}/target/release}"
NODE_GRPC=127.0.0.1:18142
cmd="${1:-start}"
WALLETS="A:18143 B:18153 C:18163 D:18173"
port_of() { case "$1" in A) echo 18143 ;; B) echo 18153 ;; C) echo 18163 ;; D) echo 18173 ;; *) echo "unknown wallet $1" >&2; exit 1 ;; esac; }

node_config() {
  cat > "$WORK/node/config.toml" <<'EOF'
[base_node]
network = "localnet"
grpc_enabled = true
grpc_address = "/ip4/127.0.0.1/tcp/18142"
mining_enabled = true
second_layer_grpc_enabled = true
grpc_server_allow_methods = [
  "list_headers", "get_header_by_hash", "get_blocks", "get_constants", "get_version", "get_tokens_in_circulation",
  "get_network_difficulty", "get_new_block_template", "get_new_block", "get_new_block_with_coinbases",
  "get_new_block_template_with_coinbases", "get_new_block_blob", "submit_block", "submit_block_blob",
  "submit_transaction", "get_sync_info", "get_sync_progress", "get_tip_info", "search_kernels", "search_utxos",
  "fetch_matching_utxos", "transaction_state", "identify", "get_network_state", "get_mempool_stats",
  "search_payment_references", "search_payment_references_via_output_hash",
  "get_active_validator_nodes", "get_validator_node_changes", "get_shard_key", "get_template_registrations", "get_side_chain_utxos", "get_mempool_transactions",
]
[base_node.http_wallet_query_service]
port = 9000
listen_ip = "127.0.0.1"
external_address = "http://127.0.0.1:9000"
[base_node.p2p]
public_addresses = ["/ip4/127.0.0.1/tcp/18189"]
allow_test_addresses = true
[base_node.p2p.transport]
type = "tcp"
tcp.listener_address = "/ip4/127.0.0.1/tcp/18189"
EOF
}

wallet_config() { # name grpc_port
  cat > "$WORK/$1/config.toml" <<EOF
[wallet]
network = "localnet"
grpc_enabled = true
grpc_address = "/ip4/127.0.0.1/tcp/$2"
http_server_url = "http://127.0.0.1:9000"
fallback_http_server_url = "http://127.0.0.1:9000"
scanning_interval = 1
grpc_server_allow_methods = [
  "get_version", "get_balance", "get_address", "get_complete_address", "transfer", "get_transaction_info",
  "get_completed_transactions", "send_sha_atomic_swap_transaction", "claim_sha_atomic_swap_transaction",
  "claim_htlc_refund_transaction", "identify", "get_network_status", "get_state",
]
EOF
}

start() {
  [ -x "$BIN/minotari_node" ] || { echo "build first: (cd \$TARI_TREE && cargo build --release --bin minotari_node --bin minotari_console_wallet --bin minotari_miner)"; exit 1; }
  mkdir -p "$WORK/node"; for w in $WALLETS; do mkdir -p "$WORK/wallet${w%%:*}"; done
  echo "$BIN" > "$WORK/bin"
  node_config
  "$BIN/minotari_node" --network localnet -b "$WORK/node" -c "$WORK/node/config.toml" --non-interactive-mode > "$WORK/node.log" 2>&1 &
  echo $! > "$WORK/node.pid"
  until (exec 3<>/dev/tcp/127.0.0.1/18142) 2>/dev/null && (exec 3<>/dev/tcp/127.0.0.1/9000) 2>/dev/null; do sleep 1; done
  for w in $WALLETS; do
    name="wallet${w%%:*}"; port="${w#*:}"
    wallet_config "$name" "$port"
    "$BIN/minotari_console_wallet" --network localnet -b "$WORK/$name" -c "$WORK/$name/config.toml" \
      --password "localnet-only-$name" --non-interactive-mode > "$WORK/$name.log" 2>&1 &
    echo $! > "$WORK/$name.pid"
  done
  for w in $WALLETS; do until (exec 3<>"/dev/tcp/127.0.0.1/${w#*:}") 2>/dev/null; do sleep 1; done; done   # gRPC up
  echo "started node and wallets in $WORK"
}

mine() { # n [A|B|C|D]
  local n="$1" who="${2:-A}" port addr
  port="$(port_of "$who")"
  addr="$(node "$(dirname "$0")/l1-address.mjs" "127.0.0.1:$port")"
  "$(cat "$WORK/bin")/minotari_miner" --network localnet -b "$WORK/miner" --non-interactive --max-blocks "$n" \
    -p miner.base_node_grpc_address=http://127.0.0.1:18142 -p "miner.wallet_payment_address=$addr" \
    -p miner.num_mining_threads=1 -p miner.mine_on_tip_only=false -p miner.proof_of_work_algo=Sha3x \
    >> "$WORK/miner.log" 2>&1
}

restart_wallet() { # A|B|C|D — stop it, wait for it to exit (it holds a database lock), start it again on the same data
  local name="wallet$1" port pid
  port="$(port_of "$1")"
  pid="$(cat "$WORK/$name.pid")"
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 60); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  MINOTARI_WALLET_PASSWORD="localnet-only-$name" "$(cat "$WORK/bin")/minotari_console_wallet" --network localnet \
    -b "$WORK/$name" -c "$WORK/$name/config.toml" --non-interactive-mode >> "$WORK/$name.log" 2>&1 &
  echo $! > "$WORK/$name.pid"
  until (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; do sleep 1; done
}

restart_node() { # stop the base node, wait, start it again on the same data
  local pid; pid="$(cat "$WORK/node.pid")"
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 120); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  "$(cat "$WORK/bin")/minotari_node" --network localnet -b "$WORK/node" -c "$WORK/node/config.toml" --non-interactive-mode >> "$WORK/node.log" 2>&1 &
  echo $! > "$WORK/node.pid"
  until (exec 3<>/dev/tcp/127.0.0.1/18142) 2>/dev/null; do sleep 1; done
}

stop() {
  for p in walletA walletB walletC walletD node; do [ -f "$WORK/$p.pid" ] && kill "$(cat "$WORK/$p.pid")" 2>/dev/null || true; done
}

case "$cmd" in
  start) start ;;
  mine) shift; mine "$@" ;;
  restart-wallet) restart_wallet "$2" ;;
  restart-node) restart_node ;;
  stop) stop ;;
  *) echo "usage: $0 start | mine <n> [A|B|C|D] | restart-wallet A|B|C|D | restart-node | stop"; exit 1 ;;
esac
