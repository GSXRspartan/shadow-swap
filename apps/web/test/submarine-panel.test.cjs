require('./bootstrap.cjs');
/**
 * The submarine-swap panel: what a user sees before and after opening a session snapshot from their local agent.
 * The snapshot is untrusted input; it is only ever displayed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createElement: h } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { MemoryRouter } = require('react-router-dom');

const { AppProvider } = require('../build-test/state/AppContext.js');
const { SubmarineSwapPanel } = require('../build-test/components/SubmarineSwapPanel.js');
const { CrossLayerMarketPage } = require('../build-test/pages/CrossLayerMarketPage.js');
const { resolveConfig } = require('../build-test/services/config.js');
const lib = require('../build-test/lib/submarineSession.js');
const sub = require('@tari-ootle/protocol-client/submarine');

const render = (network, element) =>
  renderToStaticMarkup(h(MemoryRouter, null, h(AppProvider, { config: resolveConfig({ MODE: 'test', DEV: false, VITE_TARI_NETWORK: network }) }, element)));

async function snapshot(network = 'localnet') {
  const terms = {
    version: 1, profile: 'sha256-stock-htlc', networks: { l1: network, l2: 'x' }, swapNonce: 'a'.repeat(64),
    xtmSeller: { l1WalletId: '1'.repeat(64), l2AccountId: '2'.repeat(64), l1ScriptKey: '3'.repeat(64), l2Key: '4'.repeat(64) },
    tariSeller: { l1WalletId: '5'.repeat(64), l2AccountId: '6'.repeat(64), l1ScriptKey: '7'.repeat(64), l2Key: '8'.repeat(64) },
    xtmAmountMicro: '2000000', tariAmountMicro: '10000000', lock: { kind: 'sha256', hash: '9'.repeat(64) },
    l1: { kind: 'stock-htlc', refundWindowBlocks: 720 }, fundL1By: 200, l2ClaimFeeMicro: '20000',
  };
  const record = await sub.newSwapRecord(terms, 'xtmSeller', 't0');
  const view = sub.describeSubmarineSession({
    record, timing: sub.SUBMARINE_TIMING.localnet, l1BlockSeconds: 120, l1FeePerGram: '5', l1AmountPublic: true,
    observation: { now: 150, tipFresh: true, epoch: 4, l1: null, l2: null, secretKnown: false, presigVerified: false, preimageVerified: false, presigRequestVerified: false, counterpartyLegClaimed: false },
  });
  return { schema: lib.SESSION_SNAPSHOT_SCHEMA, writtenAt: '2026-12-01T00:00:00Z', network, transcriptHash: record.transcriptHash, view };
}

test('the first frame explains why the route is not offered, and offers no control that moves funds', () => {
  for (const network of ['esmeralda', 'mainnet', 'localnet']) {
    const html = render(network, h(SubmarineSwapPanel, null));
    assert.match(html, /XTM ⇄ TARI submarine swap \(hash lock\)/);
    assert.match(html, /Why this route is not offered/);
    assert.match(html, /not been verified in this session/);
    assert.match(html, /your Minotari wallet/);
    assert.match(html, /Open a session file/);
    assert.doesNotMatch(html, /<button[^>]*>\s*(Swap|Fund|Lock|Claim|Refund)/i, 'no funds-moving button in the browser');
  }
  assert.match(render('esmeralda', h(CrossLayerMarketPage, null)), /submarine swap \(hash lock\)/, 'reachable from the TARI ⇄ XTM page');
});

test('a session snapshot is parsed only for the app\'s own network, and only with the expected shape', async () => {
  const good = await snapshot('localnet');
  const parsed = lib.parseSessionSnapshot(JSON.stringify(good), { network: 'localnet' });
  assert.equal(parsed.view.stage, 'READY_TO_FUND_L1');
  assert.equal(parsed.view.next.approval, 'required');
  assert.throws(() => lib.parseSessionSnapshot(JSON.stringify(good), { network: 'esmeralda' }), /for localnet; the app is on esmeralda/);
  const mainnet = JSON.stringify(await snapshot('mainnet'));
  assert.throws(() => lib.parseSessionSnapshot(mainnet, { network: 'esmeralda' }), /not shown/);
  assert.throws(() => lib.parseSessionSnapshot('{', { network: 'localnet' }), /not JSON/);
  assert.throws(() => lib.parseSessionSnapshot(JSON.stringify({ ...good, schema: 'other' }), { network: 'localnet' }), /Not a Shadow Swap/);
  assert.throws(() => lib.parseSessionSnapshot(JSON.stringify({ ...good, view: { ...good.view, stage: 'SEND_ALL_FUNDS' } }), { network: 'localnet' }), /shape/);
  assert.throws(() => lib.parseSessionSnapshot(JSON.stringify({ ...good, view: { ...good.view, next: { ...good.view.next, approval: 'auto' } } }), { network: 'localnet' }), /shape/);
  assert.throws(() => lib.parseSessionSnapshot('x'.repeat(lib.MAX_SESSION_SNAPSHOT_CHARS + 1), { network: 'localnet' }), /larger/);
  assert.equal(lib.roughDuration(6000), 'about 1 h 40 min');
  assert.equal(lib.roughDuration(0), 'now');
});
