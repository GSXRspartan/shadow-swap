require('./bootstrap.cjs');
/**
 * Shadow identity and transaction states.
 *
 *   1. The celebratory artwork appears ONLY for a settled exchange. A submitted, funded or
 *      preimage-revealed trade must never look complete.
 *   2. A refund that is open is shown as such, and an uncertain outcome is shown as needing
 *      recovery — never as failed or done.
 *   3. The supplied artwork is committed as real image files of sensible size, at square
 *      aspect ratio, and every path the UI references exists. No primitive redrawing stands in.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createElement: h } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const pc = require('@tari-ootle/protocol-client');

const { swapStageVisual, transactionVisual } = require('../build-test/lib/transactionState.js');
const { TransactionState } = require('../build-test/components/TransactionState.js');
const { ProtocolMark, BRAND_MARK_SRC } = require('../build-test/components/ProtocolMark.js');

const appRoot = path.resolve(__dirname, '..');
const publicDir = path.join(appRoot, 'public');
const repoRoot = path.resolve(appRoot, '..', '..');

test('only a SETTLED exchange is shown as completed, with the success artwork', () => {
  for (const stage of pc.SWAP_STAGES) {
    const visual = swapStageVisual(stage);
    if (stage === 'SETTLED') {
      assert.equal(visual.state, 'COMPLETED');
      assert.equal(visual.art, 'success');
    } else {
      assert.notEqual(visual.state, 'COMPLETED', `${stage} must not look complete`);
      assert.notEqual(visual.art, 'success', `${stage} must not show the success artwork`);
    }
  }
  const html = renderToStaticMarkup(h(TransactionState, swapStageVisual('SETTLED')));
  assert.match(html, /shadow-swap-success-400\.webp/);
  assert.match(html, /data-state="COMPLETED"/);
  // Submitted is explicitly not settled.
  const submitted = renderToStaticMarkup(h(TransactionState, swapStageVisual('L2_FUNDING_SUBMITTED')));
  assert.doesNotMatch(submitted, /shadow-swap-success/);
  assert.match(submitted, /Transaction submitted/);
});

test('refunds and uncertain outcomes are presented as actions, not as failure or success', () => {
  const record = {
    swapId: 's', direction: 'L1_TO_L2', network: 'esmeralda@v049', stage: 'L1_FUNDED', role: 'USER',
    l2Account: 'component_' + 'aa'.repeat(32), l1Address: 'a', counterpartyL2PublicKey: 'bb', counterpartyL1Address: 'c',
    hashLockHex: 'cc'.repeat(32), l2ResourceAddress: 'r', l2RawAmount: '1', l1MicroAmount: '1', l2ExpiresAtEpoch: 54,
    l1RefundHeight: 100720, l1OutputHashHex: '11'.repeat(32), updatedAtUnixMs: 1,
  };
  const refundable = swapStageVisual(record.stage, pc.assessSwap(record, { l2CurrentEpoch: 60, l1TipHeight: 100720 }));
  assert.equal(refundable.state, 'REFUND_AVAILABLE');
  assert.match(refundable.detail, /recover it now/);

  const unknown = swapStageVisual('UNKNOWN', pc.assessSwap({ ...record, stage: 'UNKNOWN' }, {}));
  assert.equal(unknown.state, 'RECOVERY_REQUIRED');

  // With the L1 tip unread, the visual says what is being waited on rather than guessing.
  const waiting = swapStageVisual(record.stage, pc.assessSwap(record, { l2CurrentEpoch: 50 }));
  assert.equal(waiting.state, 'AWAITING_CONFIRMATION');
  assert.match(waiting.detail, /L1 tip height/);
});

test('every transaction state has a title, a tone and a non-empty explanation', () => {
  const states = ['DISCONNECTED', 'CONNECTED', 'PREPARING', 'AWAITING_APPROVAL', 'SUBMITTED', 'AWAITING_CONFIRMATION', 'COMPLETED', 'REFUND_AVAILABLE', 'REFUNDED', 'FAILED', 'RECOVERY_REQUIRED'];
  for (const s of states) {
    const v = transactionVisual(s);
    assert.ok(v.title.length > 0 && v.detail.length > 20, s);
    const html = renderToStaticMarkup(h(TransactionState, v));
    assert.match(html, /role="status"/, s);
  }
  // Approval copy must say the site cannot sign.
  assert.match(transactionVisual('AWAITING_APPROVAL').detail, /cannot sign for you/);
  // The disconnected state uses the clean mascot artwork.
  assert.match(renderToStaticMarkup(h(TransactionState, transactionVisual('DISCONNECTED'))), /shadow-mascot-240\.webp/);
  // Compact rendering drops artwork entirely, for tight spots in a form.
  assert.doesNotMatch(renderToStaticMarkup(h(TransactionState, { ...transactionVisual('DISCONNECTED'), compact: true })), /<img/);
});

test('the brand mark is the supplied artwork, not a redrawn shape', () => {
  const html = renderToStaticMarkup(h(ProtocolMark, { size: 36 }));
  assert.match(html, /<img/);
  assert.doesNotMatch(html, /<svg/);
  assert.ok(fs.existsSync(path.join(publicDir, BRAND_MARK_SRC.replace(/^\//, ''))));
});

/** Reads a WebP's canvas size from its VP8/VP8L/VP8X header. */
function webpSize(file) {
  const b = fs.readFileSync(file);
  assert.equal(b.toString('ascii', 0, 4), 'RIFF');
  assert.equal(b.toString('ascii', 8, 12), 'WEBP');
  const chunk = b.toString('ascii', 12, 16);
  if (chunk === 'VP8X') return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
  if (chunk === 'VP8L') {
    const bits = b.readUInt32LE(21);
    return [1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff)];
  }
  if (chunk === 'VP8 ') return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
  throw new Error(`unknown WebP chunk ${chunk}`);
}

test('the four Shadow artworks ship as square, web-sized derivatives with lossless masters', () => {
  const derivatives = {
    'shadow-hero': [960, 640],
    'shadow-brand-mark': [256, 96],
    'shadow-swap-success': [640, 400],
    'shadow-mascot': [480, 240],
  };
  for (const [name, sizes] of Object.entries(derivatives)) {
    for (const size of sizes) {
      const file = path.join(publicDir, 'brand', `${name}-${size}.webp`);
      assert.ok(fs.existsSync(file), `${name}-${size}.webp is missing`);
      assert.deepEqual(webpSize(file), [size, size], `${name}-${size} must keep the artwork's square aspect`);
      assert.ok(fs.statSync(file).size < 250_000, `${name}-${size} is too large for the web`);
    }
    // The master is kept out of public/ so it is versioned but never shipped to browsers.
    const master = path.join(repoRoot, 'assets', 'brand', 'shadow', 'source', `${name}.webp`);
    assert.ok(fs.existsSync(master), `${name} master is missing`);
    assert.deepEqual(webpSize(master), [1254, 1254], `${name} master must be full resolution`);
  }
});

test('favicons and app icons derived from the brand mark are declared and shipped', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(publicDir, 'manifest.json'), 'utf8'));
  const pngs = manifest.icons.filter((i) => i.type === 'image/png');
  assert.ok(pngs.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'));
  assert.ok(pngs.some((i) => i.sizes === '192x192'));
  for (const icon of manifest.icons) assert.ok(fs.existsSync(path.join(publicDir, icon.src.replace(/^\//, ''))), icon.src);
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  for (const href of ['/icon-32.png', '/icon-48.png', '/icon-180.png']) {
    assert.ok(html.includes(href), `${href} not linked`);
    assert.ok(fs.existsSync(path.join(publicDir, href.slice(1))), `${href} not shipped`);
  }
});
