# Shadow Swap — final release checklist

Sequential steps required before Shadow Swap can be offered to users for Esmeralda testnet or mainnet.
"Released" means the app accepts swaps from the browser extension on that network.

---

## Esmeralda testnet release checklist

### Code and protocol

- [x] `sha256-stock-htlc` protocol implemented (`packages/protocol-client/src/submarine/`)
- [x] All 17 independent-review security findings resolved (`docs/SUBMARINE_RELEASE_READINESS.md`)
- [x] Write-ahead journaling for escrow spec and attempt (R3, R14)
- [x] HTLC registry (R9): one HTLC backs at most one swap
- [x] Escrow spec built from party's own HTLC observations (R7, R8)
- [x] Hash lock bound from chain, not from announcement (R1)
- [x] Indexer retention check at setup (R11)
- [x] Epoch lag timing profile for Esmeralda (R13)
- [x] `MAINNET_REFUSED` gate: unconditional, cannot be bypassed
- [x] Write gate (`tools/l1-companion/network-gate.mjs`): public networks need recorded compatibility (P1, P2) AND operator consent; consent never substitutes; unknown networks refused; used by the bridge, CLI and agent
- [x] Esmeralda agent build: `ootle-submarine-esmeralda` binary
- [x] Esmeralda cross-layer agent: `tools/l1-companion/esmeralda-agent.mjs`

### Upstream (blocking)

- [ ] **P1**: Coordinated disclosure of stealth input lock-admission fix; Esmeralda activates it
- [ ] **P2**: HTLC amount promise in a released Minotari console wallet; version added to `amountPromisingVersions`

### Qualification (blocking — after P1 + P2)

- [ ] `submarine-preflight.mjs --network esmeralda` PASS for both roles on the operator's machine
- [ ] E1: XTM → TARI complete — both legs claimed, verified on both indexers (proof-verified) and base node
- [ ] E2: TARI → XTM complete (roles swapped) — both legs claimed, verified
- [ ] E3: Abandon — both refunds confirmed, no locked funds
- [ ] E4: Restart recovery — journal resume without duplicate funding
- [ ] E5: Indexer unavailable — no crash, no action on missing answers; completes with working indexer
- [ ] E6: Stock (non-promising) wallet — refused by preflight; if forced, tariSeller refuses to fund
- [ ] Evidence filed in `docs/acceptance/<date>-submarine-esmeralda.md`
- [ ] Pass/fail table in evidence shows all criteria met (`SUBMARINE_ESMERALDA_RUNBOOK.md §7`)

### Gate removal (after E1–E6 accepted)

- [ ] `NETWORK_COMPATIBILITY.esmeralda` in `network-gate.mjs` and `stealthInputLockAdmission` in `apps/web/src/services/protocolDeployment.ts` updated together by reviewed PR (a parity test fails if they drift)
- [ ] PR reviewed by a second developer; reviewer confirms they read the evidence

---

## Mainnet release checklist (after Esmeralda released)

### Additional requirements

- [ ] All Esmeralda checklist items above are ✅
- [ ] Esmeralda evidence accepted as sufficient for protocol proof
- [ ] HTLC amount promise independently audited
- [ ] Mainnet qualification runs M1–M6 (identical to E1–E6, mainnet wallets, minimum values)
- [ ] Evidence filed in `docs/acceptance/<date>-submarine-mainnet.md`
- [ ] `MAINNET_REFUSED` removed from `network-gate.mjs` / `bridge.mjs` by reviewed PR with separate reviewer sign-off
- [ ] Minimum mainnet swap values confirmed adequate to cover fees with margin
- [ ] Timing parameters for mainnet profile confirmed from chain data

---

## What can proceed today (no blocking items)

| Task | Status |
|---|---|
| LocalNet development and testing | ✅ unblocked |
| Esmeralda preflight (read-only) | ✅ unblocked (runs from operator's machine) |
| Browser extension UI for swap | ✅ unblocked |
| Protocol-client and engine tests | ✅ unblocked |
| Building and distributing the esmeralda binary | ✅ unblocked |
| Preparing upstream PRs for P2 (amount promise) | ✅ unblocked |
| Coordinating P1 disclosure | ✅ unblocked (held privately; waiting for Tari team) |
| Esmeralda swap submission | ⛔ blocked on P1 + P2 |
| Mainnet swap submission | ⛔ blocked on P1 + P2 + E1–E6 + mainnet review |
