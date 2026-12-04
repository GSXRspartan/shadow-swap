# Shadow Swap: testnet operator handoff (Esmeralda)

Exact commands for the operator's own machine. Two workflows, kept separate on purpose; pick one and stay inside it.

**Where things stand.** Esmeralda swaps are blocked by two upstream prerequisites (P1 lock admission, P2 amount-promising
wallet release). `tools/l1-companion/network-gate.mjs` records them as unmet, so every write path (bridge, CLI, agent)
refuses on Esmeralda **whatever you set**. What you can do today is the read-only readiness check (§3) and, on Windows,
the L1-only HTLC qualification (§2.5). Cross-layer qualification runs (§5) become possible only after a reviewed code
change records P1 and P2.

## 1. Choose a workflow

| | A. Windows-native (PowerShell) | B. WSL2 Ubuntu |
|---|---|---|
| Node, Minotari node and wallet, Shadow Swap commands | all on Windows | all inside WSL2 (Linux binaries) |
| Read-only readiness check (§3) | yes (the Ootle tool check will FAIL: expected) | yes, complete |
| L1-only HTLC qualification (`windows-setup.ps1`, §2.5) | **yes** | not scripted |
| Cross-layer agent (§5) | **no** (needs the Linux `ootle-submarine-esmeralda`; a Windows-native build is untested) | yes, once P1 and P2 are recorded |

**Do not mix them.** The companion refuses non-loopback addresses, and a WSL2 process's `127.0.0.1` is not Windows'
(default NAT mode): an agent in WSL cannot reach a wallet running on Windows, nor the reverse. Run the Minotari node,
the wallet and every Shadow Swap command in the same environment. In WSL keep the repository and wallet data under your
Linux home (`~`), not `/mnt/c`: secrets and the HTLC registry rely on `0600` file modes, which `/mnt/c` does not enforce.

Common requirements: Node.js 20+ (`node --version`), git, the released Minotari node and console wallet for the network
(never a locally patched build), and `pnpm` 9 (the repository is pinned to it).

## 2A. Windows-native setup (PowerShell)

All commands run from the repository root unless stated. Paths use `\`; quote `'@tari-ootle/...'` (a bare `@` is
PowerShell's splat operator).

```powershell
git clone https://github.com/GSXRspartan/shadow-swap.git $env:USERPROFILE\shadow-swap
Set-Location $env:USERPROFILE\shadow-swap
git switch ccr-7ed06a34-40syzz                    # the development branch this handoff was written against

corepack enable; corepack prepare pnpm@9.15.9 --activate   # or: npm install --global pnpm@9.15.9
pnpm install --frozen-lockfile
pnpm --filter '@tari-ootle/protocol-client' run build        # the companion imports packages\protocol-client\dist
Push-Location tools\l1-companion; npm ci --no-audit --no-fund; Pop-Location
```

`tools\l1-companion\test\windows-setup.ps1` does these steps, writes the node and wallet `config.toml` (§2.3), prints the
start commands and drives the L1-only qualification. Review first with `-DryRun`; run a phase with `-Phase setup|preflight|claim|errors|refund`.
It targets Windows PowerShell 5.1 and PowerShell 7.

## 2B. WSL2 setup (Ubuntu)

```bash
cd ~ && git clone https://github.com/GSXRspartan/shadow-swap.git && cd shadow-swap
git switch ccr-7ed06a34-40syzz
corepack enable && corepack prepare pnpm@9.15.9 --activate
pnpm install --frozen-lockfile
pnpm --filter @tari-ootle/protocol-client run build
(cd tools/l1-companion && npm ci --no-audit --no-fund)

# Ootle step binary (Rust stable via rustup; first build is long)
cargo build --features esmeralda --bin ootle-submarine-esmeralda \
  --manifest-path tools/ootle-submarine/Cargo.toml --release
export OOTLE_TOOL="$PWD/tools/ootle-submarine/target/release/ootle-submarine-esmeralda"   # absolute: the agent runs it from any cwd
"$OOTLE_TOOL"      # self-test: prints "FAILED: usage: ootle-submarine-esmeralda <indexer-url> step <command>" and exits 1
```

The binary is a Linux executable; it cannot be run from PowerShell.

## 2.3 Minotari node and wallet configuration (both workflows)

The wallet's gRPC denies every method that is not allow-listed. The key is `grpc_server_allow_methods` with snake_case
method names (the format `tools/submarine-localnet/minotari-localnet.sh` uses against real binaries; an older version of
this document used a non-existent `grpc_method_allowlist`, which leaves the HTLC methods disabled).

`wallet\config.toml` (wallet A, xtmSeller, gRPC 18143; for the cross-layer agent add wallet B, tariSeller, with 18153):

```toml
[wallet]
network = "esmeralda"
grpc_enabled = true
grpc_address = "/ip4/127.0.0.1/tcp/18143"
http_server_url = "http://127.0.0.1:9000"
fallback_http_server_url = "http://127.0.0.1:9000"
grpc_server_allow_methods = [
  "get_version", "get_balance", "get_address", "get_complete_address", "get_transaction_info",
  "send_sha_atomic_swap_transaction", "claim_sha_atomic_swap_transaction", "claim_htlc_refund_transaction",
]
```

`node\config.toml` (one base node for both wallets, gRPC 18142):

```toml
[base_node]
network = "esmeralda"
grpc_enabled = true
grpc_address = "/ip4/127.0.0.1/tcp/18142"
grpc_server_allow_methods = ["get_version", "get_tip_info", "fetch_matching_utxos", "search_payment_references_via_output_hash"]
[base_node.http_wallet_query_service]
port = 9000
listen_ip = "127.0.0.1"
external_address = "http://127.0.0.1:9000"
```

Start (separate terminals; `-b` base path and `-c` config; confirm with `--help` on your release). The first wallet start
creates the wallet: you choose its password and see its seed words. Never reuse a wallet that holds anything else.

```powershell
# PowerShell
& "$env:USERPROFILE\.shadow-swap-test-wallet\bin\minotari_node.exe" --network esmeralda -b "$env:USERPROFILE\.shadow-swap-test-wallet\node" -c "$env:USERPROFILE\.shadow-swap-test-wallet\node\config.toml" --non-interactive-mode
& "$env:USERPROFILE\.shadow-swap-test-wallet\bin\minotari_console_wallet.exe" --network esmeralda -b "$env:USERPROFILE\.shadow-swap-test-wallet\wallet" -c "$env:USERPROFILE\.shadow-swap-test-wallet\wallet\config.toml"
```
```bash
# WSL
minotari_node --network esmeralda -b ~/.tari/esmeralda/node -c ~/.tari/esmeralda/node/config.toml --non-interactive-mode
minotari_console_wallet --network esmeralda -b ~/.tari/esmeralda/wallet_a -c ~/.tari/esmeralda/wallet_a/config.toml
```

Not verified from the cloud: the Esmeralda-specific values (the wallet scanning endpoint, peers) and the exact flags of the
current Esmeralda release. Check them against that release's notes. Fund each wallet with a few test XTM from the
faucet (the address is printed by `get_address` / the dry-run of §2.5); only test funds, never real XTM.

## 2.5 L1-only HTLC qualification (Windows-native, optional)

`windows-setup.ps1` Steps 7-12 run `tools\l1-companion\test\esmeralda-htlc.mjs` (`--dry-run`, then `--submit --test=claim`,
`--test=errors`, and later `--test=refund --observe=<outputHashHex>` once the 720-block refund height has passed). It
qualifies the Minotari HTLC mechanics between your own test wallets. It is not a swap and says nothing about P1 or P2.

## 3. Read-only readiness check (run before anything is funded)

Sends and signs nothing. Works in both workflows; run from the repository root.

```powershell
# PowerShell
node tools\l1-companion\submarine-preflight.mjs --network esmeralda --wallet-grpc 127.0.0.1:18143 --base-node-grpc 127.0.0.1:18142 --json-file readiness.json
```
```bash
# WSL (OOTLE_TOOL exported in §2B)
node tools/l1-companion/submarine-preflight.mjs --network esmeralda --wallet-grpc 127.0.0.1:18143 --base-node-grpc 127.0.0.1:18142 --json-file readiness.json
node tools/l1-companion/submarine-preflight.mjs --network esmeralda --role tariSeller --wallet-grpc 127.0.0.1:18153 --base-node-grpc 127.0.0.1:18142
node tools/l1-companion/check-network.mjs --base-node-grpc 127.0.0.1:18142      # indexer cohort + L1/L2 clock (the cohort line needs: pnpm --filter @tari-ootle/web run build:test)
```

Flags: `--network esmeralda|localnet`, `--role xtmSeller|tariSeller|both` (default both), `--wallet-grpc`, `--base-node-grpc`,
`--indexer URL` (repeatable; defaults to both public Esmeralda indexers), `--ootle-tool PATH` (or `OOTLE_TOOL`),
`--json` (JSON on stdout), `--json-file PATH`. `--known-amount-promising-version` remains as a local what-if for the
wallet line only; it never changes a verdict.

The report keeps four things apart (schema `shadow-swap.readiness/1`):

| Section | Meaning |
|---|---|
| `local` | what this machine can check and fix: node/wallet/indexer reachability, versions and network identity, node sync, allowed HTLC methods, at least one usable watcher indexer, L1/L2 clock, deadline feasibility, the Ootle binary |
| `network` | recorded protocol compatibility (P1, P2) from `network-gate.mjs`. Not influenced by anything you set |
| `routes` | `XTM_TO_TARI` and `TARI_TO_XTM`: `AVAILABLE`, `READY_PENDING_OPERATOR_CONSENT` or `BLOCKED` with blocker codes. In `sha256-stock-htlc` both directions need both roles, so the blockers are the same |
| `settlement` | always `qualified: false`: this tool never submits |

Exit code: **0** ready, **1** a local prerequisite failed, **2** bad arguments or incomplete install (it prints the install
commands), **3** local setup is fine but the network is not compatible. Today, with a correct setup, Esmeralda ends with
**3**. That is the expected, correct result, not something to work around.

`UNVERIFIED` lines are things a read-only check cannot establish: that the binary's pinned tari-ootle revision
(`36c5360...`) is what the network runs, and that the Esmeralda test-TARI faucet works.

## 4. Operator consent

`REAL_CROSSCHAIN_SUBMIT_ENV=1` is operator consent, evaluated **in addition to** recorded compatibility. It does not lift
anything on its own, on any tool. Any other value (`0`, `true`, empty) is "no consent".

```powershell
$env:REAL_CROSSCHAIN_SUBMIT_ENV = '1'      # PowerShell
```
```bash
export REAL_CROSSCHAIN_SUBMIT_ENV=1        # WSL
```

## 5. Cross-layer qualification runs (WSL; unavailable until P1 and P2 are recorded)

Until then each of these starts, prints `WRITES BLOCKED` with the reasons, and exits without calling the Ootle tool or
writing swap state, with or without consent. The commands are kept for the day the record changes. See
`SUBMARINE_ESMERALDA_RUNBOOK.md` §5 for what each run must show and the pass/fail table.

```bash
export OOTLE_TOOL="$PWD/tools/ootle-submarine/target/release/ootle-submarine-esmeralda"
export REAL_CROSSCHAIN_SUBMIT_ENV=1
W='--wallet-grpc 127.0.0.1:18143 --wallet-b-grpc 127.0.0.1:18153'
node tools/l1-companion/esmeralda-agent.mjs ./runs/E1 --direction XTM_TO_TARI $W                     # E1
node tools/l1-companion/esmeralda-agent.mjs ./runs/E2 --direction TARI_TO_XTM $W                     # E2
node tools/l1-companion/esmeralda-agent.mjs ./runs/E3 --direction XTM_TO_TARI $W --stop-after FUND_L2   # E3: then let both refund
node tools/l1-companion/esmeralda-agent.mjs ./runs/E4 --direction XTM_TO_TARI $W --stop-after FUND_L2   # E4: stop,
node tools/l1-companion/esmeralda-agent.mjs ./runs/E4 --direction XTM_TO_TARI $W                         #     restart the wallet, resume
node tools/l1-companion/esmeralda-agent.mjs ./runs/E5 --direction XTM_TO_TARI $W --indexer https://unreachable.example.com --stop-after FUND_L2   # E5
# E6: a stock (non-promising) wallet as xtmSeller: the readiness check refuses it
```

Every action asks for `yes` first. A run directory holds `secrets.json`: never commit or attach it.

## 6. Independent verification (after each run)

```bash
# Minotari output (WSL; needs grpcurl). Node does the hex-to-base64 step, so no xxd is needed:
B64=$(node -e "console.log(Buffer.from(process.argv[1],'hex').toString('base64'))" "$OUT")
grpcurl -plaintext -import-path tools/l1-companion/proto -proto base_node.proto \
  -d "{\"hashes\":[\"$B64\"]}" 127.0.0.1:18142 tari.rpc.BaseNode/FetchMatchingUtxos
```
```powershell
# Ootle escrow from both public indexers (PowerShell; substate id from the run summary)
foreach ($i in 'a','b') { Invoke-RestMethod "https://esme-indexer-$i.ootle.tari.com/substates/$($env:ESCROW_ID)?version=0&include_proof=true" | Select-Object state, verified }
```

Both indexers must return `verified: true` and agree on `state`. The substate URL form is carried over from the earlier
runbook and could not be exercised from the cloud (see below).

## 7. Evidence

Record in `docs/acceptance/<date>-submarine-esmeralda.md`: tool versions, the full readiness report, each approval
(time, action, txid), heights and epochs, the §6 output. Never include wallet passphrases, seed words, bridge tokens or
`secrets.json`.

## 8. When P1 and P2 are met upstream

Both facts are recorded together, in one reviewed change, never by configuration:
`NETWORK_COMPATIBILITY.esmeralda` in `tools/l1-companion/network-gate.mjs` (`stealthInputLockAdmission: true` and the
released wallet version in `amountPromisingWalletVersions`) and the matching `stealthInputLockAdmission` in
`apps/web/src/services/protocolDeployment.ts` (a parity test fails if they drift). Mainnet stays refused and needs its
own reviewed change and qualification.

## Verification status of this document

| Item | Status |
|---|---|
| Clean-clone install chain (`pnpm install --frozen-lockfile`, protocol-client build, companion `npm ci`), then the companion test suite | verified on Linux in a fresh clone |
| Binary self-test and the readiness binary check against the real built executable (relative/absolute path, any cwd, `OOTLE_TOOL`) | verified on Linux |
| Readiness script end to end against in-process fake wallet, base node and indexers | verified (automated) |
| Public Esmeralda indexers (`/info`, substate URL) | **not reachable from the cloud environment** (network policy); run §3 locally |
| Real Minotari node/wallet flags and Esmeralda config values | not verifiable from the cloud |
| PowerShell commands and `windows-setup.ps1` | reviewed and structurally checked; **not executed** (no PowerShell in the cloud) |
| Windows-native build of `ootle-submarine-esmeralda` | not attempted |
