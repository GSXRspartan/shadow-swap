#!/usr/bin/env bash
# A local Ootle network (one validator node + one indexer, configured epoch oracle, no Minotari node) built from a
# tari-ootle tree, and the submarine-swap scenarios run against it. LocalNet only: throwaway keys, no real value.
#
#   OOTLE_TREE=/path/to/tari-ootle  ./run-localnet.sh            # build, start, run all scenarios, stop
#
# OOTLE_TREE must be tari-ootle `development` @ 36c5360 with patches 0001 (lock admission) applied for the refusals to
# be enforced; LocalNet uses the devnet consensus constants, which turn the rule on. Without the patch the scenarios
# still run, but the "refused" checks fail, because nothing refuses those spends.
#
# If the build cannot download Swagger UI (utoipa-swagger-ui's build script fetches it from GitHub), point
# SWAGGER_UI_DOWNLOAD_URL at a local zip whose entries sit under `<folder>/dist/` (e.g. built from the npm package
# swagger-ui-dist@5.32.6).
set -euo pipefail

: "${OOTLE_TREE:?set OOTLE_TREE to a tari-ootle checkout}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOL="$(cd "$HERE/.." && pwd)"
WORK="${WORK:-$(mktemp -d)}"
INDEXER=http://127.0.0.1:18300
TARGET="$OOTLE_TREE/target"
VN="$TARGET/debug/tari_validator_node"
IDX="$TARGET/debug/tari_indexer"

echo "work dir: $WORK"
(cd "$OOTLE_TREE" && cargo build -p tari_validator_node -p tari_indexer --bin tari_validator_node --bin tari_indexer)

# The tool, against the same tree.
PATCH="$WORK/patch.toml"
{
  echo '[patch."https://github.com/tari-project/tari-ootle"]'
  for c in tari_ootle_transaction:crates/transaction tari_engine_types:crates/engine_types \
           tari_template_lib_types:crates/template_lib_types tari_ootle_wallet_crypto:crates/wallet/crypto \
           tari_ootle_common_types:crates/common_types ootle_byte_type:crates/ootle_byte_type \
           tari_template_test_tooling:crates/template_test_tooling tari_template_lib:crates/template_lib \
           ootle-rs:crates/wallet/ootle-rs tari_indexer_client:clients/tari_indexer_client; do
    echo "${c%%:*} = { path = \"$OOTLE_TREE/${c#*:}\" }"
  done
} > "$PATCH"
(cd "$TOOL" && CARGO_TARGET_DIR="$TARGET" cargo build --config "$PATCH" --features localnet --bin ootle-submarine-localnet)
RUN="$TARGET/debug/ootle-submarine-localnet"

# Validator identity, then the oracle config naming it as the only validator (one committee over every shard).
mkdir -p "$WORK/vn1" "$WORK/idx"
"$VN" -b "$WORK/vn1" --network localnet generate-identity > "$WORK/identity.log" 2>&1
PK="$(grep -o 'public key: [0-9a-f]\{64\}' "$WORK/identity.log" | head -1 | awk '{print $3}')"
cat > "$WORK/oracle.json" <<EOF
{ "epoch_time": 20, "initial_epoch": 0, "base_time": "$(date -u -d '-30 seconds' +%Y-%m-%dT%H:%M:%S+0000)",
  "validators": [ { "public_key": "$PK", "claim_key": "$PK", "shard_group": { "start": 1, "end_inclusive": 256 }, "registration_epoch": 0 } ] }
EOF
for node in vn1 idx; do
  {
    echo 'network = "localnet"'
    [ "$node" = vn1 ] && printf '[validator_node]\nfee_claim_public_key = "%s"\n' "$PK"
    printf '[epoch_oracle]\noracle = "Configured"\n[epoch_oracle.configured]\nconfig_file = "%s"\n' "$WORK/oracle.json"
  } > "$WORK/$node/config.toml"
done

"$VN" -b "$WORK/vn1" -c "$WORK/vn1/config.toml" --network localnet --json-rpc-address 127.0.0.1:18200 --listener-port 18188 > "$WORK/vn1.log" 2>&1 &
VN_PID=$!
"$IDX" -b "$WORK/idx" -c "$WORK/idx/config.toml" --network localnet --api-listen-address 127.0.0.1:18300 --listener-port 18189 > "$WORK/idx.log" 2>&1 &
IDX_PID=$!
trap 'kill $VN_PID $IDX_PID 2>/dev/null || true' EXIT
until curl -sf "$INDEXER/network" >/dev/null; do sleep 2; done
sleep 20   # let the indexer find the validator (mDNS) and sync a checkpoint

"$RUN" "$INDEXER" sha-claim
"$RUN" "$INDEXER" refund "$WORK/state_refund.json" --stop-after-fund
"$RUN" "$INDEXER" refund "$WORK/state_refund.json"     # a new process, resuming from the state file and the chain
"$RUN" "$INDEXER" ptlc
