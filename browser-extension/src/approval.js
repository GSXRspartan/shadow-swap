/**
 * Shadow Swap L1 Bridge — approval popup script.
 *
 * Loaded by approval.html. Reads the pending approval from storage, renders
 * the operation details, and sends the user's approval or rejection back to
 * the background service worker.
 *
 * URL param: ?reqId=<requestId>
 */

(function () {
  'use strict';

  const TIMEOUT_MS = 120_000; // 2 minutes, matches background.js
  const OPERATION_LABELS = {
    'tari_l1HtlcInit': 'Fund HTLC (spends from your wallet)',
    'tari_l1HtlcClaim': 'Claim HTLC output',
    'tari_l1HtlcRefund': 'Refund HTLC (timeout recovery)',
  };

  const params = new URLSearchParams(window.location.search);
  const reqId = params.get('reqId');

  const originBadge = document.getElementById('origin-badge');
  const opContainer = document.getElementById('op-container');
  const btnApprove = document.getElementById('btn-approve');
  const btnReject = document.getElementById('btn-reject');
  const errorMsg = document.getElementById('error-msg');
  const timeoutFill = document.getElementById('timeout-fill');

  if (!reqId) {
    showError('No request ID in URL. This window should be opened by the extension.');
    return;
  }

  // Animate timeout bar
  const startTime = Date.now();
  function updateTimeout() {
    const elapsed = Date.now() - startTime;
    const pct = Math.max(0, 100 - (elapsed / TIMEOUT_MS) * 100);
    timeoutFill.style.width = pct + '%';
    if (pct > 0) requestAnimationFrame(updateTimeout);
  }
  requestAnimationFrame(updateTimeout);

  // Load the pending approval from session storage
  chrome.storage.session.get([`approval_${reqId}`], (result) => {
    const details = result[`approval_${reqId}`];
    if (!details) {
      // Try local storage fallback (Chrome <102)
      chrome.storage.local.get([`approval_${reqId}`], (r2) => {
        const d2 = r2[`approval_${reqId}`];
        if (d2) { renderDetails(d2); }
        else { showError('Request not found. It may have already been handled or timed out.'); }
      });
      return;
    }
    renderDetails(details);
  });

  function renderDetails(details) {
    const { method, params: opParams, origin } = details;

    // Render origin
    originBadge.textContent = `Requesting site: ${origin || '(unknown)'}`;

    // Render operation
    const opLabel = OPERATION_LABELS[method] || method;
    let html = `<div class="op-label">Operation</div><div class="op-value">${escHtml(opLabel)}</div>`;

    if (method === 'tari_l1HtlcInit') {
      const amountMicro = BigInt(opParams?.amountMicro ?? opParams?.amountMicroRaw ?? '0');
      const amountXtm = formatMicro(amountMicro);
      const recipient = opParams?.claimRecipientAddress ?? opParams?.recipientAddress ?? '(unknown)';
      html += `<div class="op-sep"></div>
        <div class="op-label">Amount</div>
        <div class="op-value amount">${escHtml(amountXtm)} XTM</div>
        <div class="op-sep"></div>
        <div class="op-label">Recipient</div>
        <div class="op-value" style="font-size:11px;word-break:break-all">${escHtml(recipient)}</div>`;
    } else if (method === 'tari_l1HtlcClaim') {
      const hash = opParams?.outputHash ?? opParams?.outputHashHex ?? '?';
      html += `<div class="op-sep"></div>
        <div class="op-label">Output</div>
        <div class="op-value" style="font-size:11px">${escHtml(abbrev(hash))}</div>`;
    } else if (method === 'tari_l1HtlcRefund') {
      const hash = opParams?.outputHash ?? opParams?.outputHashHex ?? '?';
      html += `<div class="op-sep"></div>
        <div class="op-label">Output</div>
        <div class="op-value" style="font-size:11px">${escHtml(abbrev(hash))}</div>`;
    }

    opContainer.innerHTML = html;
    btnApprove.disabled = false;
    btnReject.disabled = false;
  }

  btnApprove.addEventListener('click', () => {
    btnApprove.disabled = true;
    btnReject.disabled = true;
    btnApprove.textContent = 'Approving…';
    respond(true);
  });

  btnReject.addEventListener('click', () => {
    btnApprove.disabled = true;
    btnReject.disabled = true;
    btnReject.textContent = 'Rejecting…';
    respond(false);
  });

  function respond(approved) {
    chrome.runtime.sendMessage({ type: 'approvalResponse', requestId: reqId, approved }, () => {
      window.close();
    });
  }

  function showError(msg) {
    errorMsg.style.display = 'block';
    errorMsg.textContent = msg;
    opContainer.innerHTML = '';
  }

  function escHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function abbrev(hex) {
    if (!hex || hex.length <= 16) return hex;
    return hex.slice(0, 8) + '…' + hex.slice(-8);
  }

  function formatMicro(micros) {
    // 1 XTM = 1_000_000 µT
    const whole = micros / 1_000_000n;
    const frac = micros % 1_000_000n;
    if (frac === 0n) return whole.toString();
    return `${whole}.${frac.toString().padStart(6, '0').replace(/0+$/, '')}`;
  }
})();
