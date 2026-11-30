chrome.runtime.sendMessage({ type: 'getBridgeStatus' }, (response) => {
  const dot = document.getElementById('statusDot');
  const bridgeEl = document.getElementById('bridgeStatus');
  const walletEl = document.getElementById('walletStatus');
  const networkEl = document.getElementById('networkStatus');
  const tipEl = document.getElementById('tipStatus');
  const errEl = document.getElementById('errMsg');

  if (!response || !response.ok) {
    dot.className = 'dot err';
    bridgeEl.textContent = 'Extension error';
    errEl.textContent = response?.error ?? 'Could not reach background service worker.';
    return;
  }

  const s = response.status;
  if (!s) return;

  if (s.error === 'NO_TOKEN') {
    dot.className = 'dot warn';
    bridgeEl.textContent = 'Token not set';
    errEl.textContent = 'Enter your bridge token in settings.';
  } else if (!s.reachable) {
    dot.className = 'dot err';
    bridgeEl.textContent = 'Not running';
    errEl.textContent = 'Start the bridge: node tools/l1-companion/bridge.mjs';
  } else if (!s.walletConnected) {
    dot.className = 'dot warn';
    bridgeEl.textContent = 'Running';
    walletEl.textContent = 'No wallet connected';
    errEl.textContent = 'Start Minotari wallet and check gRPC address.';
  } else {
    dot.className = 'dot ok';
    bridgeEl.textContent = 'Connected';
    walletEl.textContent = 'Connected';
    networkEl.textContent = s.network ?? '—';
    tipEl.textContent = s.tipHeight != null ? `#${s.tipHeight.toLocaleString()}` : '—';
  }
});

document.getElementById('optionsBtn').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});
