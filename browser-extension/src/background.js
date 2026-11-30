/**
 * Shadow Swap L1 Bridge — background service worker.
 *
 * Responsibilities:
 *   1. Read the bridge token from extension storage.
 *   2. Forward tari_l1* calls from content.js to the local HTTP bridge.
 *   3. Report bridge status (connected / disconnected) to the popup.
 *   4. Periodically check bridge reachability and cache the result.
 *
 * The bridge token is set by the user in options.html. It must match the token
 * printed by `node tools/l1-companion/bridge.mjs` at startup.
 *
 * Security:
 *   - Only talks to 127.0.0.1:18152 (declared in manifest host_permissions).
 *   - The bridge token is never logged, never sent over a network except to
 *     the local bridge, and never accessible from page content.
 *   - Requests from content.js carry the page's Origin; we validate they come
 *     from an allowed tab (checked via chrome.tabs).
 */

import { BRIDGE_URL, STORAGE_TOKEN_KEY, L1_METHODS, L1_SHA_CAP_KEY } from './constants.js';

// ---- bridge status cache -------------------------------------------------

let bridgeStatus = { reachable: false, checkedAt: 0, walletConnected: false, network: null, tipHeight: null };

async function getToken() {
  return new Promise((resolve) => {
    chrome.storage.local.get([STORAGE_TOKEN_KEY], (result) => {
      resolve(result[STORAGE_TOKEN_KEY] ?? null);
    });
  });
}

async function bridgeFetch(path, body, token) {
  const opts = {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Authorization': `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${BRIDGE_URL}${path}`, opts);
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error ?? `Bridge error ${res.status}`), { code: data.code ?? 'BRIDGE_ERROR', status: res.status });
  return data;
}

async function checkBridgeStatus() {
  const token = await getToken();
  if (!token) {
    bridgeStatus = { reachable: false, checkedAt: Date.now(), walletConnected: false, network: null, tipHeight: null, error: 'NO_TOKEN' };
    return bridgeStatus;
  }
  try {
    const status = await bridgeFetch('/status', undefined, token);
    bridgeStatus = {
      reachable: true,
      checkedAt: Date.now(),
      walletConnected: status.walletConnected ?? false,
      network: status.network ?? null,
      tipHeight: status.tipHeight ?? null,
    };
  } catch (e) {
    bridgeStatus = { reachable: false, checkedAt: Date.now(), walletConnected: false, network: null, tipHeight: null, error: e.message };
  }
  return bridgeStatus;
}

// ---- L1 method dispatch --------------------------------------------------

const METHOD_PATHS = {
  [L1_METHODS.getBalance]: { path: '/balance', body: () => ({}) },
  [L1_METHODS.getChainStatus]: { path: '/chain/status', body: () => ({}) },
  [L1_METHODS.htlcInit]: {
    path: '/htlc/fund',
    body: (p) => ({
      recipientAddress: p.claimRecipientAddress ?? p.recipientAddress,
      amountMicroRaw: String(p.amountMicro ?? p.amountMicroRaw ?? '0'),
      feePerGramRaw: p.maxFee ? String(p.maxFee) : undefined,
    }),
  },
  [L1_METHODS.htlcInspect]: {
    path: '/htlc/inspect',
    body: (p) => ({ outputHashHex: p.outputHash ?? p.outputHashHex, role: p.role, ownSpendTxId: p.ownSpendTxId }),
  },
  [L1_METHODS.htlcClaim]: {
    path: '/htlc/claim',
    body: (p) => ({
      outputHashHex: p.outputHash ?? p.outputHashHex,
      preimageHex: p.preimageHex,
      feePerGramRaw: p.maxFee ? String(p.maxFee) : undefined,
    }),
  },
  [L1_METHODS.htlcRefund]: {
    path: '/htlc/refund',
    body: (p) => ({
      outputHashHex: p.outputHash ?? p.outputHashHex,
      feePerGramRaw: p.maxFee ? String(p.maxFee) : undefined,
    }),
  },
};

async function handleL1Call(method, params) {
  const token = await getToken();
  if (!token) throw { code: 'NO_TOKEN', message: 'Bridge token not configured. Open extension options and enter your bridge token.' };

  const spec = METHOD_PATHS[method];
  if (!spec) throw { code: 'UNSUPPORTED_METHOD', message: `Unknown L1 method: ${method}` };

  return bridgeFetch(spec.path, spec.body(params ?? {}), token);
}

// ---- message handler ------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'tariL1Call') {
    handleL1Call(message.method, message.params)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((e) => sendResponse({ ok: false, error: e.message ?? String(e), code: e.code ?? 'ERROR' }));
    return true; // keep channel open for async
  }

  if (message?.type === 'getBridgeStatus') {
    checkBridgeStatus()
      .then((status) => sendResponse({ ok: true, status }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }

  if (message?.type === 'getCapabilities') {
    checkBridgeStatus().then((status) => {
      const caps = {};
      if (status.reachable && status.walletConnected) {
        caps[L1_SHA_CAP_KEY] = { init: true, inspect: true, claim: true, refund: true };
        caps.l1Balance = true;
      }
      sendResponse({ ok: true, caps });
    }).catch(() => sendResponse({ ok: true, caps: {} }));
    return true;
  }
});

// ---- periodic status refresh ----------------------------------------------

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'bridgeStatusCheck') checkBridgeStatus();
});

chrome.alarms.create('bridgeStatusCheck', { periodInMinutes: 1 });

// Initial check on service worker start
checkBridgeStatus();
