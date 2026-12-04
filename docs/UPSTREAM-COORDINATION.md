# Upstream coordination summary (sanitized, shareable)

Purpose: tell Tari developers what Shadow Swap needs from upstream releases before a `sha256-stock-htlc`
submarine swap (Minotari L1 tXTM <-> Ootle L2 TARI) can be safely qualified on a public testnet. It contains no
vulnerability detail. Anything security-sensitive is exchanged only through the project's private security
channel, never in issues, pull requests or this repository.

Shadow Swap's position until these exist: the affected routes stay disabled on Esmeralda, Nextnet and Stagenet, and
mainnet is refused unconditionally. The app records compatibility as a fact changed only by reviewed code; operator
consent never substitutes for it. A read-only readiness report shows the current state
(`node tools/l1-companion/submarine-preflight.mjs --network esmeralda`).

## Requirements

| # | Need | What Shadow Swap must be able to observe | Status |
|---|---|---|---|
| P1 | A network-level validation rule for the spending conditions of the L1 HTLC output, enforced by the validators of the target network | A released node version, and the height or date at which the target network enforces it. Detail to be shared privately; nothing about it is published here | Not available. Coordinated privately |
| P2 | A released Minotari console wallet whose HTLC output carries a value promise equal to the HTLC amount, so a counterparty can verify the amount from chain data | A released version number plus a way to confirm the promise on chain (the tooling reads the output via `FetchMatchingUtxos`) | Not released. A reference change exists in `tools/minotari-mvp-patch` for review |
| P3 | Esmeralda agent build | n/a | Done in this repository |
| W1 | Ootle wallet support for paying to a key plus conditions (`PayTo::KeyAndConditions`) | A released Ootle wallet version | Reference change in `tools/ootle-wallet-patch`; wallet-only, no network coordination needed |

## Release information that would unblock qualification

1. The released Minotari node and console wallet versions Esmeralda runs, and, once P1 is activated, the version or
   activation height that signals it. The tooling reads node version, network byte and sync state.
2. The released console wallet version containing P2, with release notes naming the HTLC amount promise.
3. The Ootle validator and indexer versions Esmeralda runs, so the pinned Ootle revision
   (`tools/ootle-submarine/Cargo.toml`) can be re-pinned to match. Today the pinned revision versus the network's is
   reported `UNVERIFIED` for a person to confirm.
4. Indexer transaction retention of at least 11 Esmeralda epochs (a 720-block claim window), the gossip-indexing
   setting and proof verification enabled, as reported by each public indexer's `/info`.
5. The verified Esmeralda genesis block hash from an authoritative source. The agent will not guess it: it is supplied
   by an operator with `--trust-genesis` after out-of-band verification.

## How qualification proceeds after upstream delivers

1. A reviewed code change records P1 and P2 for the network in `tools/l1-companion/network-gate.mjs` and in the app's
   deployment record, together. This is the only way compatibility changes.
2. `submarine-preflight.mjs --network esmeralda` must exit 0 on the operator's machine.
3. Supervised runs E1-E6 at minimal value with prompt-only approval, evidence filed in `docs/acceptance/`
   (see `SUBMARINE_ESMERALDA_RUNBOOK.md`).

## Not requested from upstream

No change to shared network behavior is requested through this document, and no mainnet activation. Shadow Swap
exercises nothing against public infrastructure beyond read-only queries.
