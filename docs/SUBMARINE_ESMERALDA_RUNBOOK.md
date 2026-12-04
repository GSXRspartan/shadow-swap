# Submarine swaps: Esmeralda qualification runbook (hash-lock profile)

A reproducible procedure for the developer's own machine. It qualifies `sha256-stock-htlc` between **two test-wallet
pairs the operator controls**, with minimal values, every transaction approved by hand, and every outcome read back
independently from both chains.

**Two blocking preconditions remain unmet** (§1). P3 (agent build) is now met. Everything up to and including the
preflight (§3) is read-only and can be run now. Nothing in this runbook enables a swap in the app: the app keeps
refusing public networks with `CONSENSUS_UNSAFE` until the network enforces lock admission (P1), and refuses mainnet
unconditionally.

> Locally patched binaries are not evidence of public-network compatibility. A LocalNet result shows that the protocol
> and the code work against the pinned revisions; only released software on Esmeralda shows that Esmeralda works.

## 1. Preconditions (all blocking)

| # | Precondition | How it is checked | Today |
|---|---|---|---|
| P1 | Esmeralda validators enforce stealth input lock admission (upstream release, network activation) | release notes + the indexer's reported version in the cohort the app accepts; the app's `stealthInputLockAdmission` flag for the generation and `NETWORK_COMPATIBILITY.esmeralda` in `tools/l1-companion/network-gate.mjs` are set together by a reviewed code change, not by configuration | **not met** (fix held privately for coordinated disclosure) |
| P2 | A released Minotari console wallet whose HTLC proves its amount (or the opening-export alternative) | its version is added to `amountPromisingWalletVersions` in `network-gate.mjs` by a reviewed change after the operator verifies the promise on chain (§6) | **not met** |
| P3 | An agent build for Esmeralda: today `ootle-submarine-localnet` is compiled with the `localnet` feature and refuses any other network, and `cross-layer.mjs` drives LocalNet wallets | a reviewed build with an Esmeralda network profile, the approval prompt on (`--approve prompt`), and no auto-approval path | **met** (`tools/ootle-submarine/src/bin/esmeralda.rs` + `tools/l1-companion/esmeralda-agent.mjs`, built with `cargo build --features esmeralda --bin ootle-submarine-esmeralda`) |
| P4 | Operator approval to request faucet funds and to submit each transaction | written, per session | required each time |

## 2. Machine and versions (read-only)

Command syntax below is bash (WSL). On Windows-native PowerShell use `Invoke-RestMethod https://esme-indexer-a.ootle.tari.com/info`
for the indexer lines, or simply read the same facts from the readiness report (§3). See `TESTNET-OPERATOR-HANDOFF.md`
for the two workflows; do not mix a Windows wallet with a WSL agent.

```bash
# WSL (Ubuntu). Minotari: the released node/wallet the network runs (never a locally patched build).
minotari_node --version
minotari_console_wallet --version
# Ootle: the version and configuration each public indexer reports
curl -s https://esme-indexer-a.ootle.tari.com/info | jq '{version,network,current_epoch,transaction_retention_epochs,index_gossiped_transactions,verify_substate_proofs}'
curl -s https://esme-indexer-b.ootle.tari.com/info | jq '{version,network,current_epoch,transaction_retention_epochs,index_gossiped_transactions,verify_substate_proofs}'
node --version     # ≥ 20
git -C shadow-swap rev-parse HEAD
```

Record every output. The Ootle version must be one the app's cohort check accepts (`apps/web` `classifyIndexerVersion`);
`tools/l1-companion/check-network.mjs` checks it together with the L1/L2 clock.

## 3. Preflight (read-only, both parties, both roles)

The console wallet's `config.toml` must allow exactly the HTLC methods and the reads below, under the key
`grpc_server_allow_methods` (snake_case names; exact file in `TESTNET-OPERATOR-HANDOFF.md` §2.3): `send_sha_atomic_swap_transaction`,
`claim_sha_atomic_swap_transaction`, `claim_htlc_refund_transaction`, `get_version`, `get_address`, `get_complete_address`,
`get_balance`, `get_transaction_info`. Then, per wallet (one base node, gRPC 18142; wallet A 18143, wallet B 18153):

```bash
node tools/l1-companion/check-network.mjs --base-node-grpc 127.0.0.1:18142
node tools/l1-companion/submarine-preflight.mjs --network esmeralda --role xtmSeller  --wallet-grpc 127.0.0.1:18143 --base-node-grpc 127.0.0.1:18142
node tools/l1-companion/submarine-preflight.mjs --network esmeralda --role tariSeller --wallet-grpc 127.0.0.1:18153 --base-node-grpc 127.0.0.1:18142
```

What it reads, without signing or sending anything: base node reachability, version, network and sync; the wallet's version,
its address's network byte, and each HTLC method (probed with a malformed request the wallet refuses before touching a key);
each indexer's network, version, transaction retention (>= the swap's claim window: 720 blocks => 11 Esmeralda epochs),
gossip indexing and proof verification; epoch agreement between indexers; the L1/L2 clock against the timing profile;
whether a swap started now could still meet its deadlines; the Ootle binary and its pinned revision; and the recorded
network compatibility (P1, P2), reported and never changed.

**Reading the result** (`--json` / `--json-file` give the same data, schema `shadow-swap.readiness/1`): exit 1 means a local
prerequisite failed; exit 3 means everything local passes but the network is not compatible. Until P1 and P2 are recorded
the correct result on Esmeralda is **exit 3**, with both routes `BLOCKED`. There is no way to make that a pass; operator
consent is separate and never changes it. `UNVERIFIED` lines (pinned revision vs the network's, the genesis faucet) need
confirmation by a person.

## 3b. Agent build (P3: met)

```bash
# WSL, from the shadow-swap repo root. Build the Esmeralda step binary (a Linux executable):
cargo build --features esmeralda --bin ootle-submarine-esmeralda \
  --manifest-path tools/ootle-submarine/Cargo.toml --release
export OOTLE_TOOL="$PWD/tools/ootle-submarine/target/release/ootle-submarine-esmeralda"   # absolute path

# Self-test: prints usage and exits 1 (the binary refuses any network except Esmeralda).
"$OOTLE_TOOL" || echo "usage printed (exit $?) - expected"

# The agent: needs OOTLE_TOOL and loopback Minotari wallets in the same environment (WSL).
# While P1/P2 are unrecorded it is read-only whatever REAL_CROSSCHAIN_SUBMIT_ENV says: it prints WRITES BLOCKED and exits.
node tools/l1-companion/esmeralda-agent.mjs ./dry-run-dir 2>&1 | head -20
```

## 4. Test wallets

Two fresh console wallets per side (A: xtmSeller, B: tariSeller; then roles swapped), and two fresh Ootle test accounts.
Never reuse a wallet that holds anything else. Faucet requests and every transfer into these wallets need the operator's
explicit approval (P4). Values: the smallest amount above dust (e.g. 1 XTM / 1 TARI) plus fees.

## 5. Runs

Each run is one swap driven by the agent with `--approve prompt`: before each action it prints what will be broadcast,
what becomes public and the fees, and waits for `yes`. Record each approval (time, action, txid).

| Run | What | Expected |
|---|---|---|
| E1 | XTM → TARI, complete | A funds the HTLC; B's agent verifies amount (promise), claim key, lock (bound from chain), refund window, finality; B funds the escrow; A verifies it and claims (preimage public); B reads the preimage and claims the XTM |
| E2 | TARI → XTM, complete (roles swapped) | as E1 |
| E3 | abandon after the escrow is funded | B refunds the escrow from epoch E; A refunds the HTLC from its refund height |
| E4 | restart recovery | stop B's agent after `FUND_L2`, restart it (and the wallet); it resumes from its journal and completes; then the same for A after `BROADCAST_L2_CLAIM` |
| E5 | indexer unavailable | point B's agent at an unreachable indexer after funding: it stops deciding on missing answers (no crash, no action), and completes once a working indexer is configured |
| E6 | stock (non-promising) wallet as xtmSeller | refused by the preflight; if overridden, B refuses to fund; A refunds at the refund height |

## 6. Independent verification (not using Shadow Swap code)

```bash
# Minotari: the HTLC output, its promise, and whether/when it was spent (upstream protos, grpcurl)
B64=$(node -e "console.log(Buffer.from(process.argv[1],'hex').toString('base64'))" "$OUT")   # no xxd/base64 needed
grpcurl -plaintext -import-path tools/l1-companion/proto -proto base_node.proto \
  -d "{\"hashes\":[\"$B64\"]}" 127.0.0.1:18142 tari.rpc.BaseNode/FetchMatchingUtxos
grpcurl -plaintext -import-path tools/l1-companion/proto -proto base_node.proto \
  -d "{\"hashes\":[\"$B64\"]}" 127.0.0.1:18142 tari.rpc.BaseNode/SearchPaymentReferencesViaOutputHash
# Ootle: the escrow substate, proof-verified, from BOTH public indexers (PowerShell: Invoke-RestMethod on the same URL)
curl -s "https://esme-indexer-a.ootle.tari.com/substates/$ESCROW_ID?version=0&include_proof=true" | jq '{state,verified}'
curl -s "https://esme-indexer-b.ootle.tari.com/substates/$ESCROW_ID?version=0&include_proof=true" | jq '{state,verified}'
```

## 7. Pass / fail

| Criterion | Pass | Fail |
|---|---|---|
| Atomicity | every run ends with both legs claimed (E1, E2, E4) or both refunded (E3, E6), confirmed in §6 | any run where one party holds both assets, or a leg is still locked past its refund point |
| Amounts | the HTLC promise equals the agreed XTM; the escrow id equals the commitment of the transcript mask and the agreed TARI | any mismatch the agent did not refuse |
| Deadlines | the claim commits at an epoch < E; refunds only from E / h1; the preflight clock check passes throughout | a claim pinned at ≥ E, or a refund accepted early |
| Verification | both indexers return `verified: true` and agree; the base node agrees with the agent's summary | disagreement, or only unverified answers |
| Recovery | E4 resumes from the journal with no duplicate funding | a second HTLC or escrow, or a lost preimage |
| Approval | every broadcast has a recorded approval | any broadcast without one |
| Privacy | only what the approval prompt listed became public | anything else public (e.g. the preimage before the claim) |

## 8. Evidence

Write `docs/acceptance/<date>-submarine-esmeralda.md`: §2 outputs, the preflight output, per run the approvals, txids,
heights/epochs and the §6 outputs, and the pass/fail table. Exclude wallet passphrases, seed words, bridge tokens and
the secrets (`secrets.json` never leaves the machine).
