# Operator runbook — publish `CrossLayerHtlc` and run the first live cross-layer swaps

Every command a human runs, in order, to get from this branch to a completed XTM ⇄ TARI swap on
Esmeralda, including both independent refunds.

**Nothing in this file has been executed.** No template was published, no funds moved, and
mainnet is out of scope throughout. Steps 6 and later move real testnet value.

**For the shortest path to a first live swap, follow `docs/FIRST_LIVE_SWAP.md`.** This file keeps the
detail and the failure handling it refers to.

Conventions: **WSL** blocks are bash (Ubuntu); **PS** blocks are PowerShell on the Windows host.
The Rust and template work must happen in WSL — `wasmer-compiler-cranelift` refuses to build on
Windows.

---

## 0. Prerequisites

```bash
# WSL
rustup toolchain install 1.97.1 --profile minimal --target wasm32-unknown-unknown
node --version        # >= 20
corepack enable && pnpm --version   # pnpm 9.x
cd ~/shadow-swap && git fetch origin && git checkout claude/shadow-swap-production-ic95d9 && git pull
pnpm install --frozen-lockfile
```

```powershell
# PS — the two Tari wallets this needs
#   1. Ootle walletd (L2), Esmeralda, auth=None, port 5100
cd $env:USERPROFILE\.tari\ootle\shadow-swap-esmeralda-live
.\walletd.exe
#   2. Minotari console wallet (L1) with gRPC ENABLED (it is off by default)
minotari_console_wallet --network esmeralda --grpc-address /ip4/127.0.0.1/tcp/18143   # a multiaddr, not host:port
#   3. A Minotari base node, gRPC on 18142 (its default)
minotari_node
```

You need **two** funded L1 wallets (maker and taker) and **two** Ootle L2 accounts in Sapient.
Run the two L1 wallets on separate machines, or one at a time against separate wallet databases.

---

## 1. Build the artifact and verify its checksum

```bash
# WSL
cd ~/shadow-swap
TEMPLATE_OUT_DIR=$PWD/artifacts tools/build-templates.sh --check
sha256sum artifacts/cross_layer_htlc.wasm
grep cross_layer_htlc templates/WASM_SHA256SUMS.v0501.linux
```

The two hashes must be identical. `--check` already fails the build if any template drifts; this
is the explicit confirmation.

Expected at the time of writing: `dd9d49f50b7496aafa04c907756252868ec239a9c98db73522ca3f7363c626c8`, 138,649 bytes.

## 2. Qualify the contract locally

```bash
# WSL
cargo +1.97.1 test --locked --manifest-path audit_engine_tests/Cargo.toml --test cross_layer_htlc
CROSS_LAYER_HTLC_WASM=$PWD/artifacts/cross_layer_htlc.wasm \
CROSS_LAYER_HTLC_EXPECT_SHA256=$(sha256sum artifacts/cross_layer_htlc.wasm | cut -d' ' -f1) \
  cargo +1.97.1 test --locked --manifest-path audit_engine_tests/Cargo.toml \
  --test cross_layer_htlc_publication -- --nocapture
```

Expect h01–h12 green (12/12) and p01 green.

Then run the behaviour suite on the cohort **the network runs**, against the exact bytes walletd
will publish (produced by step 3's `--out`): `audit_engine_tests` for indexer 0.50–0.55,
`audit_engine_tests_057` for 0.56/0.57 (`node tools/l1-companion/check-network.mjs` reports it):

```bash
# WSL
CROSS_LAYER_HTLC_PUBLISHED_WASM=$PWD/artifacts/cross_layer_htlc.published.wasm \
CROSS_LAYER_HTLC_PUBLISHED_SHA256=516bad5004b8dcb61db8763a6b1bb11289f9a3d486edf42c4d54900b432b3660 \
  cargo +1.97.1 test --locked --manifest-path audit_engine_tests_057/Cargo.toml --test cross_layer_htlc
```

## 3. Predict the published bytes and the template address

walletd runs `wasm-opt` over the artifact and publishes the **output**, so the address is a
function of bytes you have not yet seen. Reproduce them first.

```bash
# WSL — your Ootle account's public key, 64 hex, from Sapient or walletd
AUTHOR=<64-hex account public key>
(cd tools/template-publication && cargo +1.97.1 run --release -- \
   ../../artifacts/cross_layer_htlc.wasm "$AUTHOR" --out ../../artifacts/cross_layer_htlc.published.wasm)
```

Record `published_sha256`, `template_binary_hash` and `template_address`. Optionally confirm a
newer engine would admit the same bytes to the same address:

```bash
# WSL — optional, builds a second Ootle cohort (slow)
(cd tools/template-compat-057 && cargo +1.97.1 run --release -- \
   ../../artifacts/cross_layer_htlc.published.wasm "$AUTHOR")
```

## 4. Publication dry run — shows the fee, submits nothing

```bash
# WSL (walletd must be reachable on 127.0.0.1:5100)
node tools/live-executor/publish-cross-layer-htlc.mjs --wasm artifacts/cross_layer_htlc.wasm
```

It refuses any artifact that is not the pinned one, prints walletd's own fee estimate
(`requiredFees`, µT) and exits. Sanity: comparable templates cost ≈0.9–1.5 M µT; the script's
ceiling is 3 M µT and the executor's hard maximum is 5 M µT.

## 5. Publish — only after you decide to

```bash
# WSL
node tools/live-executor/publish-cross-layer-htlc.mjs \
  --wasm artifacts/cross_layer_htlc.wasm --submit --i-have-authorisation
```

Then **verify the committed template**:

```bash
# WSL — the address walletd reports must equal step 3's prediction
ADDR=<templateAddress from the output>
curl -s "https://esme-indexer-a.ootle.tari.com/templates/$ADDR" | head -c 400
```

If they differ, stop: walletd's optimiser is not the one that was reproduced. Do not record the
address until that is explained.

## 6. Record the deployment

Edit `apps/web/src/services/protocolDeployment.ts`, in the `ESMERALDA_V049` entry:

```ts
crossLayerHtlcTemplates: ['<64-hex template address>'],
status: 'CrossLayerHtlc published <date>, tx <id>, fee <µT>, artifact sha256 dd9d49f5…, published sha256 516bad50…',
```

```bash
# WSL
pnpm --filter @tari-ootle/web run test     # crossLayerAvailability now returns available
pnpm --filter @tari-ootle/web run build
git add -A && git commit -m "ops(esmeralda): record the published CrossLayerHtlc template" && git push
```

## 7. Launch the frontend

```bash
# WSL
pnpm --filter @tari-ootle/protocol-client run build
pnpm --filter @tari-ootle/wallet-adapter run build
pnpm --filter @tari-ootle/web run build
pnpm --filter @tari-ootle/web exec vite preview --port 4173 --host 127.0.0.1
```

Open `http://127.0.0.1:4173`. To trust a self-hosted wallet origin as well, build with:

```bash
VITE_WALLET_DAPP_ORIGINS="https://wallet.example.org" pnpm --filter @tari-ootle/web run build
```

(The CSP, the meta policy and the connector loader all follow from that one setting. Wildcards
and non-https origins are rejected at build time.)

## 8. Configure the L1 companion

```bash
# WSL
cd ~/shadow-swap/tools/l1-companion && npm ci && cd ~/shadow-swap
pnpm --filter @tari-ootle/protocol-client run build       # the companion imports its dist/
export SHADOWSWAP_SECRET_PASSPHRASE='<at least 12 characters, remember it>'
export SHADOWSWAP_CUSTODY_DIR="$HOME/.shadowswap/sealed"
W='--wallet-grpc 127.0.0.1:18143 --base-node-grpc 127.0.0.1:18142 --network esmeralda'
```

```powershell
# PS — if you run the companion on Windows instead
$env:SHADOWSWAP_SECRET_PASSPHRASE = '<at least 12 characters>'
$env:SHADOWSWAP_CUSTODY_DIR = "$env:USERPROFILE\.shadowswap\sealed"
```

Check it can reach both daemons (this only reads):

```bash
# WSL
node tools/l1-companion/cli.mjs status --record /dev/null $W 2>&1 | head -3   # expect a record error, not a connection error
```

## 9. Connect Sapient

In the browser: open the app, connect Sapient, confirm the network badge reads **Esmeralda**, and
that the swap page lists your L2 balances. On `/market`, "Required wallet permissions" should
show the L2 legs as signable and the L1 legs as needing the companion.

## 10. The live qualification sequence

Run all six. Record every transaction id, fee and stage transition.

### 10a. TARI → XTM, full settlement

| # | Who | Where | Command / action |
|---|---|---|---|
| 1 | maker | companion | `node tools/l1-companion/cli.mjs fund --record shadowswap-<id>.json $W --l2-epoch <epoch> --yes` |
| 2 | maker | browser | export the record; send it and the offer to the taker |
| 3 | taker | companion | `node tools/l1-companion/cli.mjs status --record shadowswap-<id>.json $W --l2-epoch <epoch>` |
| 4 | taker | browser | import that record. **`amountProof` must be non-null.** If it is null, see §11. |
| 5 | taker | browser | "Fund your L2 escrow" → approve in Sapient |
| 6 | maker | browser | "Claim L2" → approve. This publishes the preimage. |
| 7 | taker | browser | export the escrow state ("Export escrow state for the companion") |
| 8 | taker | companion | `node tools/l1-companion/cli.mjs claim --record shadowswap-<id>.json --escrow-state escrow-<id>.json $W --yes` |
| 9 | both | — | `status` until stage `SETTLED` (the taker's L1 claim needs 10 confirmations) |

### 10b. XTM → TARI, full settlement

The same, with the roles reversed: the **taker** funds L1 first (the L1 funder always holds the
secret), the maker funds L2, the taker claims L2, the maker claims L1.

### 10c. L2 refund

Fund both legs, then let the L2 deadline pass without claiming. The L2 funder's
"Refund your L2 escrow" button becomes available; approve it. Expect stage `L2_REFUNDED`.

### 10d. L1 refund

Fund L1 only, do not fund L2, and wait for the output's refund height (720 blocks ≈ 6 h on
Esmeralda):

```bash
node tools/l1-companion/cli.mjs refund --record shadowswap-<id>.json $W --yes
```

Expect a refusal before the height and `L1_REFUNDED` after it.

### 10e. Interrupted-swap recovery

Close the browser between funding and claiming, reopen it, import the companion record. The trade
must come back at the right stage with its refund path intact.

### 10f. Duplicate submission

Click a fund or claim button twice, and reload between the two clicks. Exactly one wallet request
and one broadcast must result.

Write the results to `docs/acceptance/<date>-cross-layer-live.md`. A route is only "live
qualified" from that file.

---

## 11. If the taker's `amountProof` is null

Expected with today's stock console wallet: a Minotari amount is a commitment, and
`send_sha_atomic_swap_transaction` sets no minimum value promise, so nothing on chain states what
the output holds. Shadow Swap refuses to fund L2 against it — that refusal is the feature.

Three ways forward, best first:

1. **Patch the funding wallet (one line).** See `UPSTREAM_MINIMUM_VALUE_PROMISE_PATCH` in
   `packages/protocol-client/src/crossLayer/l1AmountVerification.ts`. Rebuild the console wallet,
   fund again, and `amountProof.basis` becomes `MINIMUM_VALUE_PROMISE` with no further changes.
2. **Supply a commitment opening.** If the funder can export `(value, mask)` for the output,
   write `{"kind":"COMMITMENT_OPENING","commitmentHex":"…","valueMicro":"…","maskHex":"…"}` and
   pass `--opening opening-<id>.json` to the taker's `status`. It is checked against the
   commitment the companion read from the base node, so a false one cannot pass. (No stock gRPC
   exports the mask today, so this needs a wallet change too — a smaller one than §7 of the
   handoff.)
3. **Do not proceed.** Both legs remain refundable; nothing is lost by stopping here.

## 10g. Wallet requirement to verify before any meaningful value

The L2 claim's safety against a contending third party depends on the **wallet** declaring the
escrow input *unversioned*. Today's wallet does (`InputDeclaration::write` sets no version), which
makes a lock conflict merely defer the claim; a wallet declaring it versioned would turn the same
conflict into a terminal abort. Shadow Swap cannot set this — the dApp sends instructions and the
wallet resolves inputs — so it must be verified per wallet.

For each wallet used, capture the submitted transaction's declared inputs (walletd logs them; for
the extension and Web Universe, ask the maintainer or read the gossiped transaction from an
indexer) and confirm the escrow component appears with **no version**. Record it in the acceptance
file. Background and why it matters: `docs/CROSS_LAYER_ATOMICITY_REVIEW.md` §3.4.

## 11a. If the indexer version is refused

`check-network.mjs` prints `REFUSED by this build` when the official indexers run a version this
build has never been verified against — expected if Esmeralda has moved to 0.56 or 0.57. The app
then refuses the indexer, so nothing can be read or funded. Do **not** work around it; verify it:

1. Confirm it is the same generation: `/info` reports `network: esmeralda`, and a known V049
   substate still reads (the Pool component recorded in `protocolDeployment.ts`):
   `curl -s https://esme-indexer-a.ootle.tari.com/substates/<that component address> | head -c 300`.
   Upstream's notes for 0.56.0 and 0.57.0 announce no reset and an unchanged CBOR encoding, which
   is what this checks.
2. Run the contract behaviour suite on `audit_engine_tests_057` (step 2) — 12/12 expected.
3. Only then add the minor to `classifyIndexerVersion` in `apps/web/src/lib/ootleCohort.ts`
   (beside the 0.55 entry, same `V049_RESET` / `CBOR_VALUES`), with the date and what you
   observed, run `pnpm --filter @tari-ootle/web run test`, and commit it.

## 12. Safety rules that apply throughout

- Never pass `--submit --i-have-authorisation` without having decided to publish.
- The companion refuses any network but a testnet, and talks only to loopback.
- The sealed secret file is the only durable copy of an unrevealed preimage. Losing it costs the
  trade, not the funds: both refunds still work.
- Approve wallet requests promptly. A claim approved after its escrow expired is no longer
  submitted by Shadow Swap, but a wallet that broadcasts on approval by itself cannot be stopped.
- If a claim of yours fails after you approved it, **claim again at once**: treat the secret as
  public. Shadow Swap will keep offering the claim until the escrow expires.
- Use a secret passphrase you use nowhere else: a wallet's connector script runs in the page you
  type it into.
- Mainnet is unqualified. Do not point any of this at it.
