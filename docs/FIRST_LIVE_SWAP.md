# First live cross-layer swap — the shortest exact sequence (Esmeralda)

The minimum a human operator runs, in order, to go from this branch to a completed XTM ⇄ TARI swap
in both directions plus both independent refunds. Every command is from
`docs/CROSS_LAYER_OPERATOR_RUNBOOK.md`, which has the detail and the failure handling.

**Nothing here has been executed by Shadow Swap's tooling or by any assistant.** Steps marked
**[funds]** spend testnet value; step 8 is **[permanent]**. Mainnet is out of scope throughout.

> ## ⛔ SUPERSEDED — do not follow this guide
>
> `docs/CROSS_LAYER_ATOMICITY_DECISION.md` recommends **keeping live cross-layer trading
> disabled**. A counterparty can deterministically abort the L2 claim, using an address this
> protocol hands it in the invitation — measured in `tools/contention-measurement/`. Step 8 of this
> guide publishes a permanent contract and steps 13-14 move value; neither should be done until
> that decision is revisited. The guide is kept because every step in it is still correct about
> HOW, and because the measurement that would change the decision is step 3's successor.
>
> **Use minimal amounts.** A known loss scenario is not cryptographically prevented: a counterparty
> can learn your preimage from a claim that does not commit, and can contend for the escrow's lock
> to keep it from committing. The attack's profit scales with the swap; its cost does not. Read
> `docs/CROSS_LAYER_ATOMICITY_REVIEW.md` §1 and §9 before choosing an amount.

Conventions: **WSL** = bash on Ubuntu (all Rust and template work); **PS** = PowerShell on the
Windows host (wallet binaries, if you run them there).

You need: two people (or one, alternating), each with a funded **Esmeralda** Minotari L1 wallet and
an Ootle L2 account in Sapient or Web Tari Universe, plus one base node.

| Time budget (Esmeralda) | |
|---|---|
| Builds (first time) | ~45 min |
| One direction to settlement | ~1 h (10 L1 confirmations twice, ~5 min each, plus L2) |
| L2 refund | ≥ 4 epochs ≈ 2 h 40 min after funding |
| L1 refund | 720 blocks ≈ 6 h after funding |

---

## 1. Get the qualified branch

```bash
# WSL
git clone https://github.com/GSXRspartan/shadow-swap.git ~/shadow-swap 2>/dev/null; cd ~/shadow-swap
git fetch origin claude/shadow-swap-production-ic95d9 && git checkout claude/shadow-swap-production-ic95d9
git log -1 --format='%H %s'          # must match the head of PR #21
corepack enable && pnpm install --frozen-lockfile
pnpm --filter @tari-ootle/protocol-client run build
pnpm --filter @tari-ootle/web run build:test
(cd tools/l1-companion && npm ci)
```

## 2. Build the artifact and check its checksum

```bash
# WSL
rustup toolchain install 1.97.1 --profile minimal --target wasm32-unknown-unknown
TEMPLATE_OUT_DIR=$PWD/artifacts tools/build-templates.sh --check
sha256sum artifacts/cross_layer_htlc.wasm   # dd9d49f50b7496aafa04c907756252868ec239a9c98db73522ca3f7363c626c8
```

## 3. Verify the live Esmeralda generation and its clocks (read-only)

Start your base node first (`minotari_node`, gRPC on 18142), let it sync, then:

```bash
# WSL
node tools/l1-companion/check-network.mjs --base-node-grpc 127.0.0.1:18142
```

Every line must read `PASS`. What it checks:

- both official indexers say `network: esmeralda` and a version **this build accepts**
  (`V049_RESET`). If it prints `REFUSED by this build` (expected if Esmeralda now runs 0.56/0.57),
  follow the runbook section "If the indexer version is refused" — do not edit around it;
- **clock agreement**: the indexer epoch and your node's tip satisfy
  `epoch = (tip − 100) / 80`. Every deadline check in Shadow Swap relies on this. A `FAIL` here
  means stop: either your node is not synced or the timing constants do not match the network.

## 4. Run the contract behaviour suite on the cohort the network runs

The `version` from step 3 decides the crate: `0.50`–`0.55` → `audit_engine_tests`;
`0.56`/`0.57` → `audit_engine_tests_057`. Run it against the **exact bytes walletd will publish**:

```bash
# WSL — predict the published bytes first (also gives the address, step 5)
AUTHOR=<your Ootle account public key, 64 hex>
(cd tools/template-publication && cargo +1.97.1 run --release -- \
   ../../artifacts/cross_layer_htlc.wasm "$AUTHOR" --out ../../artifacts/cross_layer_htlc.published.wasm)

SUITE=audit_engine_tests          # or audit_engine_tests_057
CROSS_LAYER_HTLC_PUBLISHED_WASM=$PWD/artifacts/cross_layer_htlc.published.wasm \
CROSS_LAYER_HTLC_PUBLISHED_SHA256=516bad5004b8dcb61db8763a6b1bb11289f9a3d486edf42c4d54900b432b3660 \
  cargo +1.97.1 test --locked --manifest-path $SUITE/Cargo.toml --test cross_layer_htlc
```

Expect `12 passed`. (Both cohorts were run this way in qualification: 12/12 each.)

## 5. Predict the template address

Step 4's first command printed `template_address` for `$AUTHOR`. Write it down. The binary hash
must be `ba3d6e18797845f5f903f86a1d01f0bd92233a557135110f9369e5a6cc404405`.

## 6. Publication dry run — submits nothing

```bash
# WSL — walletd on 127.0.0.1:5100, Esmeralda, the publishing account selected
node tools/live-executor/publish-cross-layer-htlc.mjs --wasm artifacts/cross_layer_htlc.wasm
```

## 7. Review the fee

Accept only if walletd's `requiredFees` is roughly **0.7–1.5 M µT** (comparable templates:
0.93–1.54 M µT). The script refuses above 3 M µT. Anything far outside the range: stop and ask why.

## 8. Publish — **[permanent] [funds]**, only after an explicit decision

```bash
# WSL
node tools/live-executor/publish-cross-layer-htlc.mjs \
  --wasm artifacts/cross_layer_htlc.wasm --submit --i-have-authorisation
```

## 9. Verify the committed deployment

```bash
# WSL
ADDR=<templateAddress printed by step 8>
curl -s "https://esme-indexer-a.ootle.tari.com/templates/$ADDR" | head -c 400; echo
curl -s "https://esme-indexer-b.ootle.tari.com/templates/$ADDR" | head -c 400; echo
```

Both must return the template, and `$ADDR` must equal step 5. If not: stop, record nothing.

## 10. Register it in Shadow Swap

In `apps/web/src/services/protocolDeployment.ts`, `ESMERALDA_V049`:

```ts
crossLayerHtlcTemplates: ['<ADDR>'],
status: '… CrossLayerHtlc published <date>, tx <id>, fee <µT>, artifact sha256 dd9d49f5…, published sha256 516bad50…',
```

```bash
# WSL
pnpm --filter @tari-ootle/web run test && pnpm --filter @tari-ootle/web run build
git commit -am "ops(esmeralda): record the published CrossLayerHtlc template" && git push
```

## 11. Build the patched L1 wallet and configure the companion

Whoever **funds L1** in a run must use a wallet that states its HTLC amount, or the counterparty
will (correctly) refuse to fund L2. Both people fund L1 at some point below, so both patch:

```bash
# WSL — see tools/minotari-mvp-patch/README.md
sudo apt-get install -y protobuf-compiler cmake clang pkg-config libudev-dev
git clone https://github.com/tari-project/tari.git ~/tari-mvp && cd ~/tari-mvp && git checkout v6.3.0-pre.6
git am ~/shadow-swap/tools/minotari-mvp-patch/0001-wallet-htlc-output-promises-its-amount.patch
cargo build --release --locked -p minotari_console_wallet
./target/release/minotari_console_wallet --version   # minotari_console_wallet 6.3.0-pre.6
# gRPC is OFF by default; the address is a multiaddr, not host:port
./target/release/minotari_console_wallet --network esmeralda --grpc-address /ip4/127.0.0.1/tcp/18143
```

```bash
# WSL — each person
cd ~/shadow-swap
export SHADOWSWAP_SECRET_PASSPHRASE='<12+ characters, used for nothing else>'
export SHADOWSWAP_CUSTODY_DIR="$HOME/.shadowswap/sealed"
W='--wallet-grpc 127.0.0.1:18143 --base-node-grpc 127.0.0.1:18142 --network esmeralda'
```

```powershell
# PS — if the companion runs on Windows instead
$env:SHADOWSWAP_SECRET_PASSPHRASE = '<12+ characters, used for nothing else>'
$env:SHADOWSWAP_CUSTODY_DIR = "$env:USERPROFILE\.shadowswap\sealed"
```

Use a passphrase you use nowhere else: when you claim from a page framed by a wallet, the
wallet's connector script runs in that page and can see what you type into it.

## 12. Connect the L2 wallets

```bash
# WSL
pnpm --filter @tari-ootle/web exec vite preview --port 4173 --host 127.0.0.1
```

- **Sapient (extension)**: open `http://127.0.0.1:4173` in its own tab, connect, confirm the badge
  reads **Esmeralda**.
- **Web Tari Universe**: open `https://universe.tari.mw`, add `http://127.0.0.1:4173` as a dApp
  (not `localhost`: the wallet rejects a host without a dot) and open it **inside the wallet**. The page loads the connector only because it is framed by a
  trusted origin. With both installed, close the extension's tab or Shadow Swap will refuse the
  mismatched provider. (Local preview sends no response headers, so `frame-ancestors` is not
  enforced locally; a real deployment must serve `dist/_headers`.)

Approve wallet requests **promptly**. A claim approved after its escrow expired is no longer sent
by Shadow Swap, but a wallet that broadcasts on approval by itself cannot be stopped by the page.

## 13. Minimal-value swaps, both directions **[funds]**

Use the smallest amounts the offer accepts. `<id>` is the trade id the page shows.

**13a. TARI → XTM** (maker funds L1, holds the secret):

| # | Who | Command / action |
|---|---|---|
| 1 | maker | `node tools/l1-companion/cli.mjs fund --record shadowswap-<id>.json $W --indexer https://esme-indexer-a.ootle.tari.com --yes` (reads the epoch itself; a typed `--l2-epoch` that disagrees with your node is refused) |
| 2 | maker | page: export the record; send it to the taker |
| 3 | taker | `node tools/l1-companion/cli.mjs status --record shadowswap-<id>.json $W --indexer https://esme-indexer-a.ootle.tari.com` — `amountProof.basis` must be `MINIMUM_VALUE_PROMISE` |
| 4 | taker | page: import the record → **Fund your L2 escrow** → approve |
| 5 | maker | page: **Claim L2** → approve (publishes the secret) |
| 6 | taker | page: export escrow state; `node tools/l1-companion/cli.mjs claim --record shadowswap-<id>.json --escrow-state escrow-<id>.json $W --yes` |
| 7 | both | `status` until `SETTLED` |

**13b. XTM → TARI**: the same with roles swapped — the **taker** funds L1 and claims L2; the
maker funds L2 and claims L1.

## 14. Independent refunds **[funds]**

- **L2 refund**: fund both legs, do not claim. After the L2 deadline the L2 funder's page offers
  **Refund your L2 escrow**; approve. Expect `L2_REFUNDED`. The L1 funder then refunds L1 (14b).
- **L1 refund**: fund L1 only. Before the height, `cli.mjs refund ...` must refuse; at/after it:
  `node tools/l1-companion/cli.mjs refund --record shadowswap-<id>.json $W --yes` → `L1_REFUNDED`.

## 15. Record the evidence

Every transaction id, fee, stage transition and the step 3 output, in
`docs/acceptance/<date>-cross-layer-live.md`. A route is **live qualified** only from that file.
