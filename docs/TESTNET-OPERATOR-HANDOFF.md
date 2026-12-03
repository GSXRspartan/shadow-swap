# Shadow Swap — testnet operator handoff (Esmeralda, Windows/WSL)

Exact commands, in order, from a fresh clone to a qualified Esmeralda swap. Everything in this file runs on the operator's own machine (Windows + WSL2 Ubuntu recommended).

## Prerequisites

| Tool | Minimum version | Install |
|---|---|---|
| Node.js | 20 LTS | `nvm install 20` |
| Rust toolchain | stable (via rustup) | `curl https://sh.rustup.rs -sSf \| sh` |
| Minotari node | network's released version | https://www.tari.com/downloads |
| Minotari console wallet | network's released version + amount promise | `amountPromisingVersions` list in code |
| `grpcurl` | any | `go install github.com/fullstorydev/grpcurl/cmd/grpcurl@latest` |

## 1. Clone and build

```bash
git clone https://github.com/gsxrspartan/shadow-swap.git
cd shadow-swap
pnpm install
pnpm build          # builds protocol-client and web packages
```

### Build the Esmeralda binary

```bash
cargo build \
  --features esmeralda \
  --bin ootle-submarine-esmeralda \
  --manifest-path tools/ootle-submarine/Cargo.toml \
  --release
# Binary: tools/ootle-submarine/target/release/ootle-submarine-esmeralda
# Self-test (should print usage and exit 1):
./tools/ootle-submarine/target/release/ootle-submarine-esmeralda
```

## 2. Minotari wallet configuration

The console wallet's config.toml must allow exactly these gRPC methods (no others):

```toml
[wallet]
grpc_method_allowlist = [
  "get_version",
  "get_address",
  "get_complete_address",
  "get_balance",
  "get_transaction_info",
  "send_sha_atomic_swap_transaction",
  "claim_sha_atomic_swap_transaction",
  "claim_htlc_refund_transaction",
]
```

Start two wallets (A = xtmSeller port 18143/18142, B = tariSeller port 18153/18152):

```bash
# Wallet A (xtmSeller)
minotari_console_wallet --network esmeralda --config config_a.toml \
  --wallet-storage-path ~/.tari/esmeralda/wallet_a

# Wallet B (tariSeller)
minotari_console_wallet --network esmeralda --config config_b.toml \
  --wallet-storage-path ~/.tari/esmeralda/wallet_b
```

Fund both wallets with small testnet amounts from the faucet (1 XTM + fees each; get the address from `get_address`).

## 3. Preflight (read-only — run before anything is funded)

```bash
# Check base node and L1/L2 clock agreement
node tools/l1-companion/check-network.mjs --base-node-grpc 127.0.0.1:18142

# Check xtmSeller wallet capability
node tools/l1-companion/submarine-preflight.mjs \
  --network esmeralda --role xtmSeller \
  --wallet-grpc 127.0.0.1:18143 \
  --base-node-grpc 127.0.0.1:18142

# Check tariSeller wallet capability
node tools/l1-companion/submarine-preflight.mjs \
  --network esmeralda --role tariSeller \
  --wallet-grpc 127.0.0.1:18153 \
  --base-node-grpc 127.0.0.1:18152
```

Expected output: every line PASS except `gate.public-network` (NOTE, until P1 is met).

## 4. Qualification runs

After P1 and P2 are confirmed:

```bash
export OOTLE_TOOL=./tools/ootle-submarine/target/release/ootle-submarine-esmeralda
export REAL_CROSSCHAIN_SUBMIT_ENV=1  # lifts the CONSENSUS_UNSAFE gate

# E1: XTM → TARI, complete
node tools/l1-companion/esmeralda-agent.mjs ./runs/E1 \
  --direction XTM_TO_TARI \
  --wallet-grpc 127.0.0.1:18143 \
  --wallet-b-grpc 127.0.0.1:18153

# E2: TARI → XTM, complete (roles swapped)
node tools/l1-companion/esmeralda-agent.mjs ./runs/E2 \
  --direction TARI_TO_XTM \
  --wallet-grpc 127.0.0.1:18143 \
  --wallet-b-grpc 127.0.0.1:18153

# E3: Abandon (stop agent after FUND_L2; both refund)
node tools/l1-companion/esmeralda-agent.mjs ./runs/E3 \
  --direction XTM_TO_TARI \
  --stop-after FUND_L2

# E4: Restart recovery (stop after FUND_L2, restart)
node tools/l1-companion/esmeralda-agent.mjs ./runs/E4 \
  --direction XTM_TO_TARI \
  --stop-after FUND_L2
# ... restart wallet B, then:
node tools/l1-companion/esmeralda-agent.mjs ./runs/E4 \
  --direction XTM_TO_TARI  # resumes from journal

# E5: Indexer unavailable (use bad URL after FUND_L2)
node tools/l1-companion/esmeralda-agent.mjs ./runs/E5 \
  --direction XTM_TO_TARI \
  --indexer https://unreachable.example.com \
  --stop-after FUND_L2
# Then re-run with working indexer

# E6: Stock (non-promising) wallet — pass --wallet-grpc to a wallet NOT in amountPromisingVersions
# Expected: preflight fails; if forced, tariSeller refuses to fund
```

## 5. Independent verification (after each run)

```bash
# Minotari: verify HTLC on chain
OUT=<outputHashHex from run>
B64=$(echo -n "$OUT" | xxd -r -p | base64 -w0)
grpcurl -plaintext \
  -import-path tari/applications/minotari_app_grpc/proto \
  -proto base_node.proto \
  -d "{\"hashes\":[\"$B64\"]}" \
  127.0.0.1:18142 tari.rpc.BaseNode/FetchMatchingUtxos

# Ootle: verify escrow from both public indexers
ESCROW_ID=<commitmentHex from run>
curl -s "https://esme-indexer-a.ootle.tari.com/substates/utxo_$(python3 -c 'print("01"*32)')_${ESCROW_ID}?version=0&include_proof=true" | jq '{state,verified}'
curl -s "https://esme-indexer-b.ootle.tari.com/substates/utxo_$(python3 -c 'print("01"*32)')_${ESCROW_ID}?version=0&include_proof=true" | jq '{state,verified}'
```

Both indexers must return `"verified": true` and agree on `state`.

## 6. Evidence filing

After each run, record in `docs/acceptance/<date>-submarine-esmeralda.md`:
- Machine versions (§2 of `SUBMARINE_ESMERALDA_RUNBOOK.md`)
- Full preflight output
- Per-run: each approval (time, action, txid), heights, epochs
- §5 verification output from both indexers

**Never** include in the evidence file: wallet passphrases, seed phrases, bridge tokens, or the contents of `secrets.json`.

## 7. After E1–E6 all pass

1. File evidence in `docs/acceptance/`.
2. Remove `'esmeralda'` from `CONSENSUS_UNSAFE_NETWORKS` in `tools/l1-companion/bridge.mjs` by a reviewed code change.
3. Remove the `CONSENSUS_UNSAFE` gate check in the bridge for Esmeralda by a reviewed code change.
4. The app will now permit Esmeralda submarine swaps from the browser extension.

Mainnet requires a separate qualification and a separate `MAINNET_REFUSED` gate removal.
