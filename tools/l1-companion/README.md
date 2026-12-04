# Shadow Swap L1 companion (testnets only)

Runs ONE approved Minotari L1 step of a cross-layer trade through the same executor the browser
uses (`packages/protocol-client/src/crossLayer/settlementExecutor.ts`), against **your own local**
Minotari console wallet and base node, over loopback gRPC.

It exists because no browser wallet can sign a Minotari HTLC today (see
`docs/L1_BROWSER_WALLET_ANALYSIS.md`). It is a development and testnet-qualification path. It is
**not** the intended end-user product.

## What it touches

| gRPC | Calls |
|---|---|
| Wallet (`127.0.0.1:18143`, must be enabled with `--grpc-address`) | `SendShaAtomicSwapTransaction`, `ClaimShaAtomicSwapTransaction`, `ClaimHtlcRefundTransaction`, `GetTransactionInfo` |
| Base node (`127.0.0.1:18142`), read-only | `GetTipInfo`, `SearchPaymentReferencesViaOutputHash`, `FetchMatchingUtxos` |

- **Protos:** vendored from `tari-project/tari@57766e700cd1784d73e2e7dd25fcfeb6a850f150`
  (`applications/minotari_app_grpc/proto`).
- **Loopback only:** any other address is refused, because the wallet gRPC can spend the whole
  wallet.
- **No mainnet:** a mainnet record or network is refused (`L1_APPROVED_NETWORKS`).

## The secret

When you fund L1, the wallet generates the preimage. The companion seals it immediately with
AES-256-GCM. The key is derived from `SHADOWSWAP_SECRET_PASSPHRASE` (PBKDF2-SHA256, 600k
iterations), and the authenticated data binds it to (network, account, swap, hash lock). Only the
sealed file is written:

```
$SHADOWSWAP_CUSTODY_DIR/<swapId>.sealed.json   (default ~/.shadowswap/sealed, mode 0600)
```

The trade record never contains it. To claim the L2 escrow, paste this sealed file and the same
passphrase into the web app. The secret is decrypted only for that one claim.

If the sealed file or the passphrase is lost, the trade cannot complete, but **no funds are
lost**:
- your counterparty refunds the L2 escrow at its deadline;
- you refund the L1 output at its height (`refund` below).

## Commands

From the repository root. Install once (works the same in WSL and PowerShell):

```
pnpm install --frozen-lockfile
pnpm --filter @tari-ootle/protocol-client run build     # PowerShell: quote it: --filter '@tari-ootle/protocol-client'
npm --prefix tools/l1-companion ci
```

WSL / bash:

```bash
export SHADOWSWAP_SECRET_PASSPHRASE='…at least 12 characters…'
R=shadowswap-<swapId>.json          # exported from the web app ("Export record for the L1 companion")
W='--wallet-grpc 127.0.0.1:18143 --base-node-grpc 127.0.0.1:18142 --network esmeralda'

node tools/l1-companion/cli.mjs status --record $R $W --l2-epoch <epoch>
node tools/l1-companion/cli.mjs fund   --record $R $W --l2-epoch <epoch> --yes
node tools/l1-companion/cli.mjs claim  --record $R $W --revealed-preimage <hex from the web app> --yes
node tools/l1-companion/cli.mjs refund --record $R $W --yes
```

PowerShell (same commands; `$W` is an array, not a string):

```powershell
$env:SHADOWSWAP_SECRET_PASSPHRASE = '…at least 12 characters…'
$R = 'shadowswap-<swapId>.json'
$W = '--wallet-grpc','127.0.0.1:18143','--base-node-grpc','127.0.0.1:18142','--network','esmeralda'

node tools\l1-companion\cli.mjs status --record $R @W --l2-epoch <epoch>
node tools\l1-companion\cli.mjs fund   --record $R @W --l2-epoch <epoch> --yes
```

Run the node, the wallet and these commands in the same environment (all Windows or all WSL2): the companion only
talks to loopback, and a WSL2 process cannot reach a wallet on Windows' 127.0.0.1.

**Gate.** `status` is read-only. `fund`, `claim` and `refund` additionally require the network to be recorded as
compatible (`network-gate.mjs`: stealth input lock admission and an amount-promising wallet release). `--yes` approves
that one step; it never makes a network compatible. Esmeralda is not recorded as compatible today, so these three are
refused there before the wallet is contacted. For a read-only readiness report run
`node tools/l1-companion/submarine-preflight.mjs --network esmeralda` (see `docs/TESTNET-OPERATOR-HANDOFF.md`).

Every command:
1. re-reads the chain;
2. re-assesses the trade;
3. refuses unless the requested step is still the safe one.

The updated record is written back to `$R`; import it in the web app.

## Known limit

A counterparty cannot read a committed L1 amount from a base node. Unless the output carries a
covering `minimum_value_promise`, the companion reports the amount as **unverified**, and the
protocol refuses to fund the L2 leg against it.

## Tests

`npm test` (from `tools/l1-companion`): an in-process gRPC wallet and base node, built from the same vendored protos,
plus the bridge, gate, readiness and agent tests. It covers:
- the exact wire fields;
- output observation;
- sealed custody;
- the full fund → refund cycle through the CLI;
- the mainnet refusal and the fail-closed write gate;
- the read-only readiness report against fake wallet, node and indexers.
