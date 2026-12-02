# Shadow Swap L1 Bridge — Extension Rebuild Guide

## Version pins

| Component | Pinned to |
|---|---|
| `tools/l1-companion/companion.mjs` proto source | `tari-project/tari@57766e700cd1784d73e2e7dd25fcfeb6a850f150` |
| `@chironbuilder/tari-l1-wasm` (openCommitment) | `6.0.1-pre.2` |
| Extension manifest version | `1.0.0` |
| Bridge API version | `1.0.0` |

## Architecture summary

```
Shadow Swap web page
  └─ window.tari (from Sapient or Universe's embedded provider)
      └─ patched by content.js (runs in MAIN world)
            tari_l1* calls → chrome.runtime.sendMessage
                             → background.js service worker
                             → fetch http://127.0.0.1:18152/htlc/{fund,claim,refund,inspect}
                             → bridge.mjs HTTP server
                             → companion.mjs gRPC client
                             → Minotari walletd (127.0.0.1:18143)
                             → Minotari base node (127.0.0.1:18142)
```

## First-time setup

1. Start your Minotari wallet with gRPC enabled:
   ```
   minotari_console_wallet --grpc-enabled
   # or walletd with gRPC config
   ```

2. Start the L1 bridge:
   ```
   node tools/l1-companion/bridge.mjs --network esmeralda
   ```
   Note the token it prints.

3. Install the extension in Chrome:
   - Navigate to `chrome://extensions/`
   - Enable Developer mode
   - Click "Load unpacked" → select the `browser-extension/` directory

4. Click the extension icon → "Configure bridge token" → paste the token → Save

5. Click "Test connection" to verify.

## Rebuilding after a Tari upstream update

A new Tari release may change the wallet gRPC proto surface. The companion pins
the proto at a specific commit; a protocol change breaks the gRPC calls silently
or with a schema error.

**Step-by-step rebuild:**

```bash
# 1. Check the new Tari release for wallet.proto changes
#    Compare base_layer/core/proto/wallet.proto between old and new commit

# 2. If wallet.proto changed, update the .proto files in tools/l1-companion/proto/
cp /path/to/tari/base_layer/wallet/src/proto/*.proto tools/l1-companion/proto/

# 3. Update the pinned commit in companion.mjs
#    Change PROTO_SOURCE to the new commit hash

# 4. Run the bridge + extension tests
node tools/l1-companion/bridge.test.mjs

# 5. If tests pass, check compatibility against a running wallet
node browser-extension/scripts/check-compat.mjs

# 6. Package the extension
bash browser-extension/scripts/build.sh

# 7. Load the updated extension in Chrome (reload or reinstall)
```

**When to rebuild:**
- After any Tari minor version update (check wallet.proto diff)
- After a Shadow Swap release that changes the bridge API
- If the extension's `manifest.json` host list needs updating for a new Shadow Swap domain

## Security notes

- The bridge binds to 127.0.0.1 ONLY. It refuses all non-loopback addresses.
- Every HTTP request requires `Authorization: Bearer <token>`.
- The token is generated once and stored in `~/.shadow-swap-bridge/token` (mode 0600).
- The extension's content script runs only on declared match patterns (see `manifest.json`).
- Private keys and seed phrases NEVER leave the Minotari wallet. The bridge only forwards
  signed transaction requests over gRPC; the wallet handles all signing internally.
- The preimage (`pre_image` from `SendShaAtomicSwapTransaction`) IS returned to the bridge
  and then to the extension, because the Shadow Swap coordinator MUST reveal it to the
  counterparty after the L2 leg is funded. This is by protocol design, not a leak.
  The extension never stores it persistently; it flows through to the dApp in memory only.

## Extension installation and permissions

The extension declares:
- `storage` — stores the bridge token in `chrome.storage.local` (not synced)
- `alarms` — periodic bridge status check (once per minute)
- `http://127.0.0.1:18152/*` — the ONLY network permission; loopback only

No `tabs`, `webNavigation`, `cookies`, `identity`, or broad host permissions.
No access to L2 wallet keys, seed phrases, or private balances.

## Distributing the extension

This extension is NOT listed in the Chrome Web Store. Users install it in
developer mode from the `browser-extension/` directory or the built `.zip`.

**Never** enable automatic updates that could replace the signed HTLC transaction
construction code without the user's knowledge. A new version must be rebuilt,
reviewed, and explicitly installed by the user.

## Recovery from bridge token rotation

If the bridge token changes (bridge restarted without `--token`):
1. Open the extension options page
2. Paste the new token (shown in the bridge's console output)
3. Click "Save token"

The token is also stored at `~/.shadow-swap-bridge/token`. You can pass a fixed
token to the bridge with `--token <hex>` or by setting `SHADOW_SWAP_BRIDGE_TOKEN`.
