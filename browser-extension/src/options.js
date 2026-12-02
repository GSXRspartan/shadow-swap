const STORAGE_TOKEN_KEY = 'bridgeToken';
const BRIDGE_URL = 'http://127.0.0.1:18152';

function showStatus(msg, type) {
  const el = document.getElementById('statusMsg');
  el.textContent = msg;
  el.className = `status ${type}`;
}

function getToken() {
  return new Promise((resolve) => {
    chrome.storage.local.get([STORAGE_TOKEN_KEY], (r) => resolve(r[STORAGE_TOKEN_KEY] ?? ''));
  });
}

function setToken(token) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [STORAGE_TOKEN_KEY]: token }, resolve);
  });
}

async function init() {
  const token = await getToken();
  if (token) document.getElementById('tokenInput').value = token;
}

document.getElementById('saveBtn').addEventListener('click', async () => {
  const token = document.getElementById('tokenInput').value.trim();
  if (!token) { showStatus('Token cannot be empty.', 'err'); return; }
  await setToken(token);
  showStatus('Token saved.', 'ok');
});

document.getElementById('clearBtn').addEventListener('click', async () => {
  document.getElementById('tokenInput').value = '';
  await setToken('');
  showStatus('Token cleared.', 'ok');
});

document.getElementById('testBtn').addEventListener('click', async () => {
  const token = document.getElementById('tokenInput').value.trim();
  if (!token) { showStatus('Enter a token first.', 'err'); return; }
  showStatus('Testing…', 'ok');
  try {
    const res = await fetch(`${BRIDGE_URL}/status`, {
      headers: { 'Authorization': `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json();
    if (!res.ok) { showStatus(`Bridge error: ${data.error ?? res.status}`, 'err'); return; }
    const wallet = data.walletConnected ? '✓ wallet connected' : '✗ wallet not connected';
    showStatus(`Bridge OK — ${wallet}, network: ${data.network ?? '?'}, tip: ${data.tipHeight ?? '?'}`, 'ok');
  } catch (e) {
    showStatus(`Cannot reach bridge: ${e.message}`, 'err');
  }
});

init();
