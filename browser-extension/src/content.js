/**
 * Shadow Swap L1 Bridge — content script.
 *
 * Runs in the page's main world (world: "MAIN" in manifest) so it CAN directly
 * access window.tari and window.__tariL1Bridge. This avoids the inject.js
 * pattern that requires a web-accessible resource and cross-world messaging.
 *
 * Responsibilities:
 *   1. Wait for window.tari to appear, then patch its .request method to
 *      intercept tari_l1* calls.
 *   2. Forward intercepted calls to the background service worker.
 *   3. Augment tari_getCapabilities responses with L1 flags when the bridge
 *      is reachable and has a connected wallet.
 *
 * The world: "MAIN" approach means:
 *   - Direct window access ✓
 *   - chrome.runtime.sendMessage available ✓ (content scripts have this)
 *   - Cannot use ES modules (must be a plain script) ✓
 */

(function installL1Bridge() {
  'use strict';

  // These must match src/constants.js (can't import in world:MAIN content script)
  const L1_METHODS_PREFIX = 'tari_l1';
  const L1_SHA_CAP_KEY = 'l1ShaAtomicSwap';
  const GET_CAPABILITIES_METHOD = 'tari_getCapabilities';

  let patchInstalled = false;

  function sendToBackground(type, data) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage({ type, ...data }, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          if (!response) { reject(new Error('No response from extension background')); return; }
          if (!response.ok) {
            const e = new Error(response.error ?? 'Bridge error');
            e.code = response.code ?? 'BRIDGE_ERROR';
            reject(e);
            return;
          }
          resolve(response.result ?? response);
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  function patchProvider(provider) {
    if (provider.__tariL1BridgePatched) return;
    provider.__tariL1BridgePatched = true;

    const originalRequest = provider.request.bind(provider);

    provider.request = async function patchedRequest(args) {
      const method = args?.method ?? '';
      const params = args?.params;

      // Augment tari_getCapabilities with L1 flags when bridge is available.
      if (method === GET_CAPABILITIES_METHOD) {
        const [caps, capsResult] = await Promise.all([
          sendToBackground('getCapabilities', {}).catch(() => ({ caps: {} })),
          originalRequest(args).catch(() => ({})),
        ]);
        const bridgeCaps = (caps?.caps) ?? {};
        return Object.assign({}, capsResult, bridgeCaps);
      }

      // Intercept all tari_l1* methods and forward to bridge via background worker.
      if (method.startsWith(L1_METHODS_PREFIX)) {
        const result = await sendToBackground('tariL1Call', { method, params });
        // For htlcInit, map bridge response fields to tariWindowL1Provider expectations
        if (method === 'tari_l1HtlcInit') {
          return {
            transactionId: result.transactionId ?? result.transaction_id ?? '',
            preimageHex: result.preimageHex ?? result.pre_image ?? '',
            outputHash: result.outputHashHex ?? result.output_hash ?? '',
          };
        }
        if (method === 'tari_l1HtlcClaim' || method === 'tari_l1HtlcRefund') {
          return { transactionId: result.transactionId ?? result.transaction_id ?? '' };
        }
        if (method === 'tari_l1HtlcInspect') {
          return mapInspectResult(result);
        }
        if (method === 'tari_l1GetChainStatus') {
          return { network: result.network, currentHeight: result.currentHeight, synced: result.synced ?? true };
        }
        if (method === 'tari_l1GetBalance') {
          return { available: result.available ?? '0', pendingIncoming: result.pendingIncoming ?? '0', pendingOutgoing: result.pendingOutgoing ?? '0' };
        }
        return result;
      }

      return originalRequest(args);
    };
  }

  function mapInspectResult(r) {
    if (r.kind === 'ABSENT') return { exists: false, spent: false };
    if (r.kind === 'SPENT') return { exists: true, spent: true, spentByTxId: r.spendingTxId, confirmations: String(r.confirmations ?? '0') };
    if (r.kind === 'OUTPUT') {
      return {
        exists: true,
        spent: false,
        amountRaw: r.microAmount ?? '0',
        hashHex: r.hashLockHex,
        refundHeight: String(r.scriptRefundHeight ?? '0'),
        confirmations: String(r.confirmations ?? '0'),
        currentHeight: '0',
        amountAuthoritative: false,
        commitmentHex: r.commitmentHex,
      };
    }
    return r;
  }

  function tryPatch() {
    if (patchInstalled) return;
    if (typeof window === 'undefined') return;
    const provider = window.tari;
    if (!provider || typeof provider.request !== 'function') return;
    patchProvider(provider);
    patchInstalled = true;
  }

  // Try immediately (for pages that inject window.tari before DOMContentLoaded)
  tryPatch();

  // Poll in case window.tari appears after the content script runs
  if (!patchInstalled) {
    let attempts = 0;
    const interval = setInterval(() => {
      tryPatch();
      if (patchInstalled || ++attempts > 100) clearInterval(interval);
    }, 100);
  }

  // Also hook into document mutations in case the wallet is lazy-loaded
  if (typeof MutationObserver !== 'undefined' && !patchInstalled) {
    const obs = new MutationObserver(() => { if (!patchInstalled) tryPatch(); });
    obs.observe(document.documentElement, { childList: true, subtree: true });
  }
})();
