# Shadow Swap — production readiness matrix (2026-12-03)

Authoritative status of every prerequisite for public testnet (Esmeralda) and mainnet qualification.
This document is updated at the end of each development session that changes readiness status.

## Legend

| Symbol | Meaning |
|---|---|
| ✅ DONE | Implemented, tested, qualified |
| 🔒 HELD | Implemented; held for coordinated disclosure |
| ⏳ PENDING | Requires upstream action or testnet access |
| ⛔ BLOCKED | Cannot proceed until a dependency is resolved |
| — | Not applicable to this profile/network |

---

## 1. Protocol implementation (`sha256-stock-htlc` profile)

| Requirement | Status | Notes |
|---|---|---|
| Minotari HTLC: fund / claim / refund | ✅ DONE | 10/10 LocalNet qualification runs |
| Ootle escrow: build, fund, claim, refund | ✅ DONE | `tools/ootle-submarine`; 10/10 LocalNet runs |
| Escrow specification from agreed terms | ✅ DONE | `codec.rs`; deterministic from spec |
| Hash lock bound from HTLC on chain, never from announcement (R1) | ✅ DONE | tariSeller reads from chain independently |
| Write-ahead journaling (R3, R14) | ✅ DONE | Escrow spec and attempt durable before funding |
| In-flight window detection (R3) | ✅ DONE | `l2FundAttempt` with block-counted window |
| HTLC reuse prevention (R9) | ✅ DONE | Exclusive HTLC registry per wallet |
| Escrow spec from own HTLC observations (R7, R8) | ✅ DONE | tariSeller builds spec from its own HTLC read |
| Epoch lag profile (R13) | ✅ DONE | `esmeralda` timing (80 blocks/epoch, 100 lag) |
| Indexer retention check (R11) | ✅ DONE | `assessWatcherIndexer` in preflight and setup |
| Mainnet refused unconditionally (R12) | ✅ DONE | `MAINNET_REFUSED` gate in bridge; cannot be bypassed |
| All 17 independent-review findings resolved | ✅ DONE | `SUBMARINE_RELEASE_READINESS.md` |

## 2. Application-level security gates

| Gate | Status | Condition to lift |
|---|---|---|
| Compatibility gate (`network-gate.mjs`; app: `CONSENSUS_UNSAFE`) — blocks public networks | ✅ DONE (gate active) | A recorded fact, changed only by reviewed code: P1 (lock admission) and P2 (amount-promising wallet release). Operator consent (`REAL_CROSSCHAIN_SUBMIT_ENV=1`) is additionally required and never substitutes |
| `MAINNET_REFUSED` — blocks mainnet | ✅ DONE (permanent) | Cannot be lifted by any configuration; requires reviewed code change |
| Amount promise check | ✅ DONE | tariSeller refuses to fund if HTLC does not prove its amount |
| Wallet capability detection | ✅ DONE | `assessL1WalletCapability`; refusal before any funding |

## 3. Upstream prerequisites

| Item | Status | Detail |
|---|---|---|
| P1: Esmeralda lock admission | ⛔ BLOCKED | Private fix held for coordinated disclosure; app refuses until network activates it |
| P2: HTLC amount promise in released Minotari wallet | ⏳ PENDING | Patch ready (`tools/minotari-mvp-patch`); needs upstream merge + release |
| P3: Esmeralda agent build | ✅ DONE | `tools/ootle-submarine/src/bin/esmeralda.rs` + `tools/l1-companion/esmeralda-agent.mjs` |
| Ootle `PayTo::KeyAndConditions` | ⏳ PENDING | Patch ready (`tools/ootle-wallet-patch`); wallet-only, no network coordination |

## 4. Qualification runs

| Run | Status | Detail |
|---|---|---|
| LocalNet E-to-E (sha256-stock-htlc): 10 runs | ✅ DONE | Incl. adversarial, restart, abandon, duplicate-HTLC drills |
| Esmeralda E1–E6 (sha256-stock-htlc) | ⛔ BLOCKED | Requires P1 + P2; agent (P3) is ready |
| Mainnet qualification | ⛔ BLOCKED | Permanently blocked until reviewed code change lifts `MAINNET_REFUSED` |

## 5. Test suite status (2026-12-04)

Automated validation only. None of this is live-network compatibility or settlement qualification.

| Suite | Count | Result |
|---|---|---|
| `packages/protocol-client` | 589 | ✅ PASS |
| `packages/wallet-adapter` | 33 | ✅ PASS |
| `apps/web` | 744 | ✅ PASS |
| `tools/live-executor` | 13 | ✅ PASS |
| `tools/l1-companion` (node:test: companion, HTLC unit, agent, network gate, readiness) | 160 | ✅ PASS |
| `tools/l1-companion` bridge | 49 | ✅ PASS |
| **Total run here** | **1,588** | ✅ PASS |
| `tools/market-indexer` | 1 file | Not runnable in a clean checkout: needs its own dependency install (`@tari-project/ootle-wasm-bor`); not part of this total |
| `ootle-submarine` Rust lib | 0 | Library has no inline unit tests |

## 6. What must happen before an Esmeralda swap

Exactly these, in order:

1. **P1**: Coordinated disclosure of the stealth input lock-admission fix; Esmeralda activates it.
2. **P2**: HTLC amount promise merged and released in a new Minotari console wallet version; that version is added to `amountPromisingVersions` by a reviewed code change.
3. The ootle-submarine-esmeralda binary is rebuilt against the validator version Esmeralda runs (verify pinned revision matches; re-pin if needed).
4. `submarine-preflight.mjs --network esmeralda` exits 0 on the operator's machine (local setup ready AND network recorded compatible; today it exits 3).
5. Supervised E1–E6 runs at minimal value with prompt-only approval; evidence filed in `docs/acceptance/`.
6. P1 and P2 recorded for `esmeralda` in `network-gate.mjs` and the app's deployment record by one reviewed code change (not by configuration or environment).

## 7. What must happen before mainnet

All of §6, plus:

1. E1–E6 Esmeralda runs are accepted as evidence (§7 of `SUBMARINE_ESMERALDA_RUNBOOK.md`).
2. The HTLC amount promise is audited by an independent party.
3. `MAINNET_REFUSED` is removed from the bridge by a reviewed code change with a separate reviewer sign-off.
4. Full mainnet qualification runs M1–M6 (identical to E1–E6, on mainnet wallets, at minimum values).
5. Evidence filed in `docs/acceptance/`.
