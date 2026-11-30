/**
 * Shadow Swap L1 Bridge — background service worker.
 *
 * Security model enforced here:
 *
 *   1. SENDER ORIGIN VALIDATION — only messages from tabs on declared match
 *      origins are forwarded to the bridge. A message from a tab on any other
 *      origin is rejected before the bridge token is used.
 *
 *   2. PER-OPERATION APPROVAL — fund, claim and refund operations open a
 *      confirmation popup (approval.html) before forwarding to the bridge.
 *      Read-only operations (balance, chain status, inspect) are forwarded
 *      directly after the origin check.
 *
 *   3. BRIDGE TOKEN — the token is read from chrome.storage.local and sent
 *      to the bridge on every request. It is never logged, never accessible
 *      from page content, and never echoed back to the sender.
 *
 *   4. LOOPBACK — the bridge is only reachable at 127.0.0.1:18152, declared
 *      in host_permissions. The browser enforces this.
 *
 * Trust boundary: content.js (world:MAIN) sends messages to this worker.
 * This worker fetches from the bridge. Keys never leave walletd.
 */

import { BRIDGE_URL, STORAGE_TOKEN_KEY, L1_METHODS, L1_SHA_CAP_KEY } from './constants.js';

// ---- allowed tab origins ----------------------------------------------------

// Must match the content_scripts.matches entries in manifest.json exactly.
// Subdomains of shadow-swap.tari.mw are also allowed.
const ALLOWED_TAB_ORIGINS = new Set([
  'http://localhost',
  'https://shadow-swap.tari.mw',
]);

function isSenderAllowed(sender) {
  if (!sender.tab?.url && !sender.origin) return false;
  try {
    const url = new URL(sender.tab?.url || sender.origin || '');
    const origin = url.origin;
    if (ALLOWED_TAB_ORIGINS.has(origin)) return true;
    // Subdomains: *.shadow-swap.tari.mw
    if (origin.endsWith('.shadow-swap.tari.mw')) return true;
    return false;
  } catch {
    return false;
  }
}

// ---- bridge status cache ----------------------------------------------------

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

// ---- L1 method dispatch -----------------------------------------------------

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
    needsApproval: true,
  },
  [L1_METHODS.htlcInspect]: {
    path: '/htlc/inspect',
    body: (p) => ({ outputHashHex: p.outputHash ?? p.outputHashHex, role: p.role, ownSpendTxId: p.ownSpendTxId }),
    needsApproval: false,
  },
  [L1_METHODS.htlcClaim]: {
    path: '/htlc/claim',
    body: (p) => ({
      outputHashHex: p.outputHash ?? p.outputHashHex,
      preimageHex: p.preimageHex,
      feePerGramRaw: p.maxFee ? String(p.maxFee) : undefined,
    }),
    needsApproval: true,
  },
  [L1_METHODS.htlcRefund]: {
    path: '/htlc/refund',
    body: (p) => ({
      outputHashHex: p.outputHash ?? p.outputHashHex,
      feePerGramRaw: p.maxFee ? String(p.maxFee) : undefined,
    }),
    needsApproval: true,
  },
};

async function handleL1Call(method, params, sender) {
  const token = await getToken();
  if (!token) throw { code: 'NO_TOKEN', message: 'Bridge token not configured. Open extension options and enter your bridge token.' };

  const spec = METHOD_PATHS[method];
  if (!spec) throw { code: 'UNSUPPORTED_METHOD', message: `Unknown L1 method: ${method}` };

  if (spec.needsApproval) {
    const origin = sender.origin || (sender.tab?.url ? new URL(sender.tab.url).origin : '(unknown)');
    await requestApproval(method, params, origin);
  }

  return bridgeFetch(spec.path, spec.body(params ?? {}), token);
}

// ---- per-operation approval -------------------------------------------------

// Map requestId → { resolve, reject }
// In-memory only. If the service worker is terminated mid-approval, the
// approval.html window's response triggers a fresh service worker that finds
// no pending entry and ignores it. The content script's sendMessage will
// have already failed with a "message channel closed" error.
const pendingApprovals = new Map();

function genRequestId() {
  return crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2);
}

async function requestApproval(method, opParams, origin) {
  const requestId = genRequestId();

  // Store details for the approval popup
  const details = { method, params: opParams, origin, timestamp: Date.now() };
  const storageKey = `approval_${requestId}`;
  try {
    await chrome.storage.session.set({ [storageKey]: details });
  } catch {
    // Chrome <102 fallback
    await new Promise(r => chrome.storage.local.set({ [storageKey]: details }, r));
  }

  // Create a keepalive alarm to prevent service worker termination while waiting
  const alarmName = `approvalKeepAlive_${requestId}`;
  chrome.alarms.create(alarmName, { periodInMinutes: 1 });

  // Open the approval window
  chrome.windows.create({
    url: chrome.runtime.getURL(`approval.html?reqId=${encodeURIComponent(requestId)}`),
    type: 'popup',
    width: 440,
    height: 400,
    focused: true,
  });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingApprovals.delete(requestId);
      chrome.alarms.clear(alarmName);
      cleanupApproval(storageKey);
      reject(Object.assign(new Error('Approval timed out. The popup was not answered within 2 minutes.'), { code: 'USER_TIMEOUT' }));
    }, 120_000);

    pendingApprovals.set(requestId, {
      resolve: () => {
        clearTimeout(timer);
        chrome.alarms.clear(alarmName);
        cleanupApproval(storageKey);
        resolve();
      },
      reject: (err) => {
        clearTimeout(timer);
        chrome.alarms.clear(alarmName);
        cleanupApproval(storageKey);
        reject(err);
      },
    });
  });
}

function cleanupApproval(storageKey) {
  try { chrome.storage.session.remove(storageKey); } catch {}
  chrome.storage.local.remove(storageKey);
}

// ---- message handler --------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Approval popup response (from approval.html, which is an extension page)
  if (message?.type === 'approvalResponse') {
    const { requestId, approved } = message;
    const pending = pendingApprovals.get(requestId);
    if (pending) {
      pendingApprovals.delete(requestId);
      if (approved) {
        pending.resolve();
      } else {
        pending.reject(Object.assign(new Error('User rejected the operation.'), { code: 'USER_REJECTED' }));
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  // All other messages must come from tabs on allowed origins.
  if (!isSenderAllowed(sender)) {
    sendResponse({ ok: false, error: 'Origin not allowed.', code: 'ORIGIN_NOT_ALLOWED' });
    return false;
  }

  if (message?.type === 'tariL1Call') {
    handleL1Call(message.method, message.params, sender)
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

// ---- periodic status refresh ------------------------------------------------

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'bridgeStatusCheck') checkBridgeStatus();
  // approvalKeepAlive_* alarms just wake the service worker; no action needed.
});

chrome.alarms.create('bridgeStatusCheck', { periodInMinutes: 1 });

// Initial check on service worker start
checkBridgeStatus();
