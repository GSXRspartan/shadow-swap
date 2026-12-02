# Taking over the Web Tari Universe wallet — what it is, what it costs, what it is missing

Written for the operator who is considering maintaining and hosting
[`chironbuilds/tari-l1-wallet-ui`](https://github.com/chironbuilds/tari-l1-wallet-ui) after the
hosted instance at `universe.tari.mw` is retired. Everything below was read from the repository
at the commit named; nothing is inferred from the product's marketing.

**Nothing here has been acted on.** No fork was created, no wallet was deployed, and no funds
were moved. Those need separate approval.

## 1. Upstream

| | |
|---|---|
| Repository | `https://github.com/chironbuilds/tari-l1-wallet-ui` |
| Commit read | `aec8e76` — "Lockfile: resolve ootle-sdk 0.7.0 from npm, not the local tarball", 2026-11-28 |
| Preceding commit | `557d1f8` — "Ootle 0.57: SDK 0.7.0 (was 0.5.1), ootle 0.23, ootle-wasm 0.57" |
| Hosted at | `https://universe.tari.mw` (retiring after 2027-01-01, per the maintainer's announcement) |
| Shape | Vite + React 19 SPA, TypeScript, plus `api/` serverless functions and a standalone `server/` gRPC→HTTP proxy |

## 2. Licence, and the discrepancy you asked about

- The repository's `LICENSE` is the **Common Public Attribution License 1.0 (CPAL-1.0)**.
- The vendored `vendor/tari-l1-wasm` (`@chironbuilder/tari-l1-wasm` 6.0.1-pre.2) is
  **BSD-3-Clause**, and its README states it is the source of the npm package, built from the
  Tari monorepo's `base_layer/tari_l1_wasm` plus an `integration.patch`.

**The discrepancy.** The retirement announcement describes the wallet as open source and invites
others to run it; the licence it is actually published under is CPAL-1.0, which is a
*copyleft, network-triggered, attribution-required* licence, not a permissive one. In practice
that means a fork you host publicly carries obligations the announcement does not mention:

1. **Network use is distribution.** CPAL §1.12/§14 extend the licence's reach to software made
   available over a network. Simply hosting a modified wallet triggers the source-provision duty;
   you cannot keep your changes private.
2. **Attribution is mandatory and specific.** CPAL §14 (Exhibit B) lets the original author
   require a visible attribution notice — typically a logo or "Powered by" line of bounded size
   displayed in the UI on each user interaction. **Exhibit B's filled-in text is not present in
   the repository's LICENSE as read.** Before shipping, get the author's Exhibit B text in
   writing; an empty Exhibit B is ambiguous rather than permissive.
3. **Same-licence derivative works.** Your modifications to covered files stay CPAL-1.0. Adding
   L1 HTLC support to the wallet's own files means publishing that work under CPAL-1.0.
4. **Shadow Swap is MIT.** Do not vendor CPAL-covered files into this repository: it would mix
   licences and pull Shadow Swap into CPAL's obligations. This is exactly why
   `apps/web/src/lib/walletTransport.ts` loads the connector **from the wallet's own origin at
   runtime** instead of copying `tari-connector.js` into `apps/web/public/`. If, after a legal
   review, you decide to vendor it, the loader already accepts a local path
   (`vendoredConnectorPath`), so only configuration changes.

**Recommended before any fork:** a short written confirmation from the author covering the
Exhibit B attribution text, and whether BSD-3 terms may apply to the connector files you need.

## 3. Build and hosting

```bash
npm ci
npm run build          # tsc --noEmit && vite build  -> dist/
npm run server:local   # the gRPC->HTTP proxy, bound to 127.0.0.1
```

- **Static output.** `dist/` is a plain SPA; any static host serves it.
- **Vercel-shaped by default.** `vercel.json` declares `api/**/*.js` functions (`maxDuration: 60`,
  `includeFiles: server/proto/**`) and `rewrites` that map `/rpc/<network>/*` onto public RPC
  hosts. On another host you must reproduce those routes yourself, or run `server/index.js`.
- **The proxy exists for a reason.** `src/lib/rpc.ts` notes the public query service allows
  cross-origin reads but **not** `POST /json_rpc`, so broadcasting a transaction needs a
  same-origin path. Without the proxy or the rewrites, users can scan but cannot send.
- **Connector assets are committed, not built from the SPA**: `public/tari-connector.js`
  (~25 kB, the `window.tari` bridge), `public/tari-connector.v1.js` (a frozen copy to pin
  against), `public/tari-connector-wc.js` (~537 kB, the WalletConnect transport for Sapient
  Android, built by `npm run build:connector-wc`), `public/tari-connect.js` (the connect UI).

### Infrastructure you must provide

| Need | Why | Note |
|---|---|---|
| Static hosting + TLS on a fixed origin | The origin IS the wallet's identity and its storage partition (§8) | A CDN is enough for `dist/` |
| A base-node query service, or the bundled proxy | Scanning and **broadcasting**; the public service refuses cross-origin POSTs | Default upstream `grpc.tari.com:443` |
| An Ootle indexer per network | The L2 side | Shadow Swap's own list is in `apps/web/src/lib/networks.ts` |
| A build pipeline that can pin WASM | Reproducible wallet builds | See §5 |

## 4. RPC and base-node dependencies

- `server/index.js`: Node + `@grpc/grpc-js` + `@grpc/proto-loader` + `protobufjs`, upstream
  `GRPC_HOST` (default `grpc.tari.com:443`, TLS on), binding `127.0.0.1` unless `HTTP_PUBLIC=1`.
  Guards worth keeping: `MAX_BLOCK_BATCH` 1000, `PARALLEL_STREAMS` 4, 2 MB body cap, 16 MB gRPC
  receive cap, 10 s/20 s deadlines.
- `src/lib/rpc.ts`: `/get_tip_info`, block/output paging by a server-side cursor, `/json_rpc`
  broadcast, `/generate_burn_output_proof`.
- `vercel.json` rewrites `/rpc/mainnet/*` → `rpc.tari.com`, `/rpc/esmeralda/*` → its testnet
  counterpart. Replacing these with your own endpoints is the single highest-value change for
  independence.

## 5. WebAssembly dependencies

| Package | Role | Licence |
|---|---|---|
| `@chironbuilder/tari-l1-wasm` 6.0.1-pre.2 (vendored) | L1 keys, addresses, UTXO recovery, **transaction building and signing**, Pedersen/Schnorr/BLAKE2b | BSD-3-Clause |
| `@tari-project/ootle-wasm`, `ootle-wasm-bor` ^0.57.0 | Ootle engine types and CBOR decoding | upstream Tari |
| `@chironbuilder/ootle-sdk` ^0.7.0, `@tari-project/ootle*` ^0.23.0 | Ootle provider, indexer client, signer | upstream Tari |
| `hash-wasm`, `@noble/hashes`, `tari-cipherseed` | Hashing and the 24-word seed | — |

`vendor/tari-l1-wasm`'s README states the crate **does not build standalone**: it is a member of
the Tari monorepo workspace and carries two edits to `tari_transaction_components`
(`integration.patch`). Budget for keeping a patched monorepo checkout if you intend to change L1
behaviour — which adding HTLC support (§7) requires.

## 6. Security-sensitive components

Treat changes to these as consensus- or custody-critical:

| File | Why |
|---|---|
| `src/lib/cipherseed.ts` | Seed generation and the 24-word phrase |
| `src/lib/pinLock.ts` | Encrypts the seed at rest under the PIN; auto-lock |
| `src/store.tsx` | Persists the wallet under `localStorage["tari-l1-wallet/v1"]` |
| `src/lib/dappBridge.ts` | The `tari-dapp-bridge/1` postMessage protocol; the wallet is the parent and replies only to the embedding origin |
| `public/tari-connector.js` | The dApp side; holds `KNOWN_WALLET_ORIGINS` and reads the embedder via `ancestorOrigins`/referrer |
| `src/lib/rpc.ts`, `scanner.ts`, `scan-worker.ts` | Untrusted chain data entering the wallet |
| `vendor/tari-l1-wasm` | All signing |

Two properties to preserve verbatim: the seed never leaves the page, and the dApp iframe cannot
read wallet storage (separate origins).

## 7. What is missing for Shadow Swap: L1 HTLC

Verified absent at `aec8e76`:

- `WasmTxBuilder` has no script parameter — it builds one-sided payments and burns only, so it
  **cannot fund** an HTLC output.
- There is no script-input/witness API — it **cannot claim** (preimage) or **refund**
  (`CheckHeightVerify` + sender key) a script-locked output. `addInput` takes only the wallet's
  own scanned outputs.
- The scanner has no script-path recognition, so an HTLC addressed to the user is **not
  discovered**.
- `window.tari` exposes 28 methods, all Ootle (L2) or ownership proofs. **No `tari_l1*` method.**
  Its `htlcFund`/`htlcClaim`/`htlcRefund` request kinds are **Ootle** script-path outputs, not
  Minotari.

The smallest useful additions, in dependency order, are specified in
`docs/L1_DAPP_INTERFACE_PROPOSAL.md` (versioned method list, approval model, capability flags).

### A one-line upstream fix worth doing first

Independently of the wallet, Shadow Swap's largest remaining safety gap is that a counterparty
cannot verify an L1 HTLC's amount. The fix is one line in `tari-project/tari`'s
`send_sha_atomic_swap_transaction` (`.with_minimum_value_promise(amount)`), recorded in
`packages/protocol-client/src/crossLayer/l1AmountVerification.ts` as
`UPSTREAM_MINIMUM_VALUE_PROMISE_PATCH`. It benefits every dApp, not just this one, and it is far
cheaper than the wallet work.

## 8. Users, origins and backups — the migration risk

**The browser origin partitions the wallet.** The seed is stored under
`localStorage["tari-l1-wallet/v1"]` for `https://universe.tari.mw`. A wallet served from
`https://wallet.example.org` **cannot see it**, and there is no way to move it silently — nor
should there be.

Consequences for a migration:

1. Existing users must **export** before the old host disappears: the 24-word phrase or the
   enciphered backup hex (both already in the UI).
2. On the new origin they **restore**. Same seed, same addresses, same funds.
3. A PIN is origin-local and will be set again.
4. **Communicate before 2027-01-01.** After the old origin stops serving, a user who never
   exported has no in-app path to their seed. It is not lost — the funds are on chain and the
   seed is standard Tari CipherSeed, restorable in any compatible wallet — but recovery stops
   being self-service.
5. Backup compatibility is good news: the phrase is "compatible with the official Tari wallet
   (Tari CipherSeed), in any of Tari's languages", so a fork is not a lock-in.
6. If you later change origin again, the same exercise repeats. Choose the final origin first.

## 9. Maintenance burden

Honest estimate, from what the repository contains:

| Item | Ongoing cost |
|---|---|
| Tracking Tari/Ootle releases | **High.** The repo moved to Ootle 0.57 within a day of release; SDKs, `ootle-wasm` and bindings move together, and a stale decoder cannot read new substates. |
| Hosting | Low. A static origin plus an RPC path. |
| The gRPC proxy | Medium. It is the write path; an outage means users cannot broadcast. |
| Security review | **High per change.** Any edit to the signing, seed, PIN or bridge files is custody-critical. |
| Adding L1 HTLC (§7) | **Highest.** New consensus-critical transaction construction in Rust/WASM, plus a patched monorepo checkout, plus review. |
| Licence compliance | One-off (Exhibit B, source availability), then low. |

A realistic shape: one engineer who can work in both Rust and TypeScript, part-time for upkeep,
full-time for the HTLC work, plus a reviewer for anything touching signing.

## 10. Recommended sequence

1. **Settle the licence** (§2) before writing any code: Exhibit B text, source-availability plan.
2. **Stand up a fork unchanged** on your own origin, with your own RPC routes. Prove build,
   scan, send and the dApp bridge still work. No functional changes.
3. **Tell users to export and restore** (§8), well before the old origin stops.
4. **Land the one-line upstream `minimum_value_promise` patch** (§7) — the cheapest real safety
   win, and it needs no wallet fork.
5. **Add `tari_l1*` read methods** (balance, chain status, capabilities): low risk, immediately
   useful to Shadow Swap for amount verification without the companion.
6. **Add L1 HTLC fund/claim/refund** per `docs/L1_DAPP_INTERFACE_PROPOSAL.md`, behind a
   capability flag, testnet-only at first.
7. **Keep the local companion** (`tools/l1-companion`) working throughout. It is the path that
   already drives the same executor, so cross-layer qualification never waits on the wallet.

## 11. What Shadow Swap already does for you

- `VITE_WALLET_DAPP_ORIGINS` adds your origin to the trusted list; the CSP, the meta policy and
  the connector loader all follow from it. No wildcards, no user-supplied origins.
- The connector is fetched from the wallet's own origin, so Shadow Swap has **no runtime
  dependency on `universe.tari.mw`** and the built app loads **no third-party script at all**.
- `transportMismatch` refuses to let an installed extension answer inside your wallet's frame.
- Capabilities are feature-detected; a wallet that lacks an operation fails closed rather than
  being assumed to have it.
- Tests: `apps/web/test/wallet-transport.test.cjs`.
