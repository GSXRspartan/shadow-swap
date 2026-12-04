// Read-only readiness diagnostics: report logic (pure fixtures) and the real submarine-preflight.mjs run as a
// subprocess against in-process fake L1 (gRPC) and indexer (HTTP) servers on loopback. No public network, real
// wallet or key is involved; the preflight never needs REAL_CROSSCHAIN_SUBMIT_ENV and sends nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildReadinessReport, EXIT, READINESS_SCHEMA, renderReadinessText } from '../readiness.mjs';
import { loadServices } from '../companion.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const sub = require('../../../packages/protocol-client/dist/submarine/index.js');
const grpc = createRequire(new URL('../package.json', import.meta.url))('@grpc/grpc-js');
const SCRATCH = mkdtempSync(path.join(os.tmpdir(), 'readiness-unit-'));
process.on('exit', () => { try { rmSync(SCRATCH, { recursive: true, force: true }); } catch {} });

const HTLC_OK = { SendShaAtomicSwapTransaction: 'allowed', ClaimShaAtomicSwapTransaction: 'allowed', ClaimHtlcRefundTransaction: 'allowed' };

// ---- fixtures -------------------------------------------------------------------------------------------------------

function tipFor(network) {
  const t = sub.SUBMARINE_TIMING[network];
  return { tip: 100_000, epoch: Math.floor((100_000 - t.epochLagBlocks) / t.l1BlocksPerEpoch) };
}

function green(network, over = {}) {
  const byte = sub.MINOTARI_NETWORK_BYTES[network];
  const { tip, epoch } = tipFor(network);
  const indexer = (u) => ({ url: u, ok: true, info: { version: '0.57.0', network, current_epoch: epoch, transaction_retention_epochs: null, index_gossiped_transactions: true, verify_substate_proofs: true } });
  return {
    network, now: '2026-12-04T00:00:00.000Z', env: {},
    baseNode: { ok: true, tipHeight: tip, synced: true, version: '5.0.0', networkByte: byte },
    wallet: { ok: true, probe: { version: '6.3.0-pre.6', networkByte: byte, methods: { ...HTLC_OK } } },
    walletBalance: { available: '1000000', pendingIncoming: '0' },
    indexers: [indexer('http://i1'), indexer('http://i2')],
    ootleTool: { path: '/x/tool', status: 'ok', detail: '/x/tool present and responds with usage', pinnedRevision: 'a'.repeat(40) },
    // localnet's amount promise is a local property: attest it as a local build would
    assertedAmountPromisingVersions: network === 'localnet' ? ['6.3.0-pre.6'] : [],
    ...over,
  };
}
const status = (r, id) => r.checks.find((c) => c.id === id)?.status;
const ids = (r, st) => r.checks.filter((c) => c.status === st).map((c) => c.id);

// ---- report logic -------------------------------------------------------------------------------------------------

test('localnet with a healthy local setup: ready, routes available', () => {
  const r = buildReadinessReport(green('localnet'));
  assert.equal(r.schema, READINESS_SCHEMA);
  assert.equal(r.readOnly, true);
  assert.deepEqual(r.local.failed, []);
  assert.equal(r.exitCode, EXIT.READY);
  assert.equal(r.routes.XTM_TO_TARI.status, 'AVAILABLE');
  assert.equal(r.routes.TARI_TO_XTM.status, 'AVAILABLE');
});

test('esmeralda with a perfect local setup: local ready, network NOT compatible, both routes BLOCKED, exit 3', () => {
  const r = buildReadinessReport(green('esmeralda'));
  assert.equal(r.local.ready, true, r.local.failed.join());
  assert.equal(r.network.compatible, false);
  assert.equal(r.exitCode, EXIT.NETWORK_NOT_COMPATIBLE);
  for (const route of Object.values(r.routes)) {
    assert.equal(route.status, 'BLOCKED');
    const codes = route.blockers.map((b) => b.code);
    assert.ok(codes.includes('CONSENSUS_UNSAFE') && codes.includes('WALLET_AMOUNT_PROMISE_UNAVAILABLE'), codes.join());
  }
  assert.equal(status(r, 'network.p1-lock-admission'), 'fail');
  assert.equal(status(r, 'network.p2-amount-promise'), 'fail');
  assert.equal(status(r, 'l2.ootle-revision'), 'unverified');
  assert.equal(status(r, 'faucet.l2-genesis'), 'unverified');
  assert.equal(r.settlement.qualified, false);
  const kinds = Object.fromEntries(r.prerequisites.map((p) => [p.id, p.kind]));
  assert.equal(kinds['network.p1-lock-admission'], 'upstream');
  assert.equal(kinds['network.p2-amount-promise'], 'upstream');
});

test('operator consent never changes network compatibility, route status or exit code', () => {
  const without = buildReadinessReport(green('esmeralda'));
  const withConsent = buildReadinessReport(green('esmeralda', { env: { REAL_CROSSCHAIN_SUBMIT_ENV: '1' } }));
  assert.equal(withConsent.network.operatorConsent, true);
  assert.equal(withConsent.network.compatible, false);
  assert.deepEqual(withConsent.routes, without.routes);
  assert.equal(withConsent.exitCode, without.exitCode);
});

test('an operator-asserted amount-promising version does not make esmeralda compatible', () => {
  const r = buildReadinessReport(green('esmeralda', { assertedAmountPromisingVersions: ['6.3.0-pre.6'] }));
  assert.equal(r.network.compatible, false);
  assert.equal(r.routes.XTM_TO_TARI.status, 'BLOCKED');
  assert.equal(status(r, 'l1.wallet.asserted-version'), 'info');
});

test('local failures: unreachable base node and wallet are connectivity failures with hints, exit 1', () => {
  const r = buildReadinessReport(green('esmeralda', {
    baseNode: { ok: false, error: { code: '14', text: 'connect ECONNREFUSED' } },
    wallet: { ok: false, error: { code: '14', text: 'connect ECONNREFUSED' } },
  }));
  assert.equal(r.exitCode, EXIT.LOCAL_NOT_READY);
  assert.ok(r.local.failed.includes('l1.base-node.reachable') && r.local.failed.includes('l1.wallet.reachable'));
  assert.ok(r.checks.find((c) => c.id === 'l1.base-node.reachable').hint.includes('--grpc-enabled'));
  assert.equal(r.components.baseNode.reachable, false);
});

test('local failures: wrong base node network, wrong wallet network, unsynced node, disabled HTLC method', () => {
  const esme = sub.MINOTARI_NETWORK_BYTES.esmeralda;
  const r = buildReadinessReport(green('esmeralda', {
    baseNode: { ok: true, tipHeight: 100_000, synced: false, version: '5', networkByte: sub.MINOTARI_NETWORK_BYTES.mainnet },
    wallet: { ok: true, probe: { version: '6.3.0-pre.6', networkByte: sub.MINOTARI_NETWORK_BYTES.localnet, methods: { ...HTLC_OK, ClaimHtlcRefundTransaction: 'disabled' } } },
  }));
  assert.equal(esme, 0x26);
  assert.equal(status(r, 'l1.base-node.network'), 'fail');
  assert.equal(status(r, 'l1.base-node.synced'), 'fail');
  assert.equal(status(r, 'l1.wallet.xtmSeller'), 'fail');
  assert.equal(r.exitCode, EXIT.LOCAL_NOT_READY);
  assert.match(r.checks.find((c) => c.id === 'l1.wallet.xtmSeller').detail, /localnet|ClaimHtlcRefundTransaction/);
});

test('an unreported base node network or version is unverified, not assumed good', () => {
  const r = buildReadinessReport(green('esmeralda', { baseNode: { ok: true, tipHeight: 100_000, synced: true, version: null, networkByte: null } }));
  assert.equal(status(r, 'l1.base-node.network'), 'unverified');
  assert.equal(status(r, 'l1.base-node.version'), 'unverified');
});

test('indexers: one dead indexer is tolerated, none usable is a local failure', () => {
  const g = green('esmeralda');
  const dead = { url: 'http://dead', ok: false, error: { code: 'ECONNREFUSED', text: 'fetch failed' } };
  const one = buildReadinessReport({ ...g, indexers: [dead, g.indexers[0]] });
  assert.equal(status(one, 'l2.indexer.any'), 'pass');
  assert.equal(one.local.ready, true);
  const short = { ...g.indexers[0], info: { ...g.indexers[0].info, transaction_retention_epochs: 3, verify_substate_proofs: false, network: 'mainnet' } };
  const none = buildReadinessReport({ ...g, indexers: [dead, short] });
  assert.equal(status(none, 'l2.indexer.any'), 'fail');
  assert.equal(none.exitCode, EXIT.LOCAL_NOT_READY);
  assert.match(none.checks.find((c) => c.id === 'l2.indexer http://i1').detail, /keeps transactions 3 epochs/);
});

test('binary: unset and missing OOTLE_TOOL fail locally with a build hint; the pinned revision is reported', () => {
  for (const [st, hint] of [['unset', /OOTLE_TOOL/], ['missing', /cargo build/]]) {
    const r = buildReadinessReport(green('esmeralda', { ootleTool: { path: null, status: st, detail: st, pinnedRevision: 'b'.repeat(40) } }));
    assert.equal(status(r, 'l2.ootle-tool'), 'fail');
    assert.match(r.checks.find((c) => c.id === 'l2.ootle-tool').hint, hint);
    assert.match(r.checks.find((c) => c.id === 'l2.ootle-revision').detail, /b{40}/);
    assert.equal(r.exitCode, EXIT.LOCAL_NOT_READY);
  }
});

test('clock disagreement between L1 and the indexers fails locally', () => {
  const g = green('esmeralda');
  const r = buildReadinessReport({ ...g, indexers: g.indexers.map((i) => ({ ...i, info: { ...i.info, current_epoch: i.info.current_epoch + 5 } })) });
  assert.equal(status(r, 'clock.l1-l2'), 'fail');
});

test('the report is JSON-serialisable, stable in shape, and the text form states each layer separately', () => {
  const r = buildReadinessReport(green('esmeralda'));
  const back = JSON.parse(JSON.stringify(r));
  assert.deepEqual(Object.keys(back).sort(), ['checks', 'components', 'exitCode', 'generatedAt', 'local', 'network', 'prerequisites', 'readOnly', 'routes', 'schema', 'settlement', 'targetNetwork']);
  assert.equal(back.targetNetwork, 'esmeralda');
  for (const c of back.checks) assert.deepEqual(Object.keys(c).sort(), ['blocking', 'category', 'detail', 'hint', 'id', 'scope', 'status']);
  const text = renderReadinessText(r);
  for (const needle of ['readiness (esmeralda)', 'LOCAL PREREQUISITES   READY', 'NETWORK COMPATIBILITY NOT COMPATIBLE', 'ROUTE XTM_TO_TARI', 'ROUTE TARI_TO_XTM', 'SETTLEMENT            NOT QUALIFIED', 'Outstanding prerequisites', 'Exit code 3']) {
    assert.ok(text.includes(needle), needle);
  }
});

// ---- the real preflight against in-process fakes ----------------------------------------------------------------------

async function startFakeL1({ networkByte, nodeNetworkByte = networkByte, version = '6.3.0-pre.6', synced = true, tip = 100_000, methods = 'allowed' }) {
  const { Wallet, BaseNode } = loadServices();
  const server = new grpc.Server();
  const refuse = (call, cb) => (methods === 'disabled'
    ? cb({ code: grpc.status.PERMISSION_DENIED, details: 'method not allowed by configuration' })
    : cb({ code: grpc.status.INVALID_ARGUMENT, details: 'request is malformed' }));
  server.addService(Wallet.service, {
    GetVersion(_c, cb) { cb(null, { version }); },
    GetAddress(_c, cb) { cb(null, { one_sided_address: Buffer.concat([Buffer.from([networkByte]), Buffer.alloc(66, 1)]), interactive_address: Buffer.alloc(0) }); },
    GetBalance(_c, cb) { cb(null, { available_balance: '5000000', pending_incoming_balance: '0', pending_outgoing_balance: '0', timelocked_balance: '0' }); },
    SendShaAtomicSwapTransaction: refuse,
    ClaimShaAtomicSwapTransaction: refuse,
    ClaimHtlcRefundTransaction: refuse,
  });
  server.addService(BaseNode.service, {
    GetTipInfo(_c, cb) { cb(null, { metadata: { best_block_height: String(tip) }, initial_sync_achieved: synced }); },
    GetVersion(_c, cb) { cb(null, { version: '5.0.0', network: nodeNetworkByte }); },
  });
  const port = await new Promise((res, rej) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => (e ? rej(e) : res(p))));
  return { address: `127.0.0.1:${port}`, close: () => server.forceShutdown() };
}

async function startFakeIndexer(info) {
  const server = http.createServer((req, res) => {
    if (req.url === '/info') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(info)); } else { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

function writeToolStub() {
  const stub = path.join(SCRATCH, `ootle-stub-${Math.random().toString(16).slice(2)}.sh`);
  writeFileSync(stub, '#!/bin/sh\necho "usage: ootle-submarine-esmeralda <indexer> step ..." >&2\nexit 1\n');
  chmodSync(stub, 0o755);
  return stub;
}

function runPreflight(args, env = {}) {
  const home = mkdtempSync(path.join(SCRATCH, 'home-'));
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(HERE, '..', 'submarine-preflight.mjs'), ...args], {
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, ...env }, timeout: 60_000, encoding: 'utf8',
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}

const posix = process.platform === 'win32' ? { skip: 'POSIX shell stub' } : {};

async function scenario(network, { l1 = {}, indexerInfo = {}, env = {}, tool = true } = {}) {
  const byte = sub.MINOTARI_NETWORK_BYTES[network];
  const { epoch } = tipFor(network);
  const fake = await startFakeL1({ networkByte: byte, ...l1 });
  const idx = await startFakeIndexer({ version: '0.57.0', network, current_epoch: epoch, transaction_retention_epochs: null, index_gossiped_transactions: true, verify_substate_proofs: true, ...indexerInfo });
  try {
    const args = ['--network', network, '--wallet-grpc', fake.address, '--base-node-grpc', fake.address, '--indexer', idx.url, '--json'];
    if (tool) args.push('--ootle-tool', writeToolStub());
    const r = await runPreflight(args, env);
    return { ...r, report: JSON.parse(r.stdout) };
  } finally { fake.close(); idx.close(); }
}

test('preflight e2e: esmeralda fakes with a flawless local setup -> exit 3, routes BLOCKED, nothing submitted', posix, async () => {
  const { code, report } = await scenario('esmeralda');
  assert.equal(code, 3);
  assert.equal(report.local.ready, true, report.local.failed.join());
  assert.equal(report.network.compatible, false);
  assert.equal(report.routes.XTM_TO_TARI.status, 'BLOCKED');
  assert.equal(report.components.baseNode.version, '5.0.0');
  assert.equal(report.components.wallet.version, '6.3.0-pre.6');
  assert.equal(report.components.indexers[0].version, '0.57.0');
  assert.equal(report.settlement.performed, false);
});

test('preflight e2e: operator consent in the environment changes nothing', posix, async () => {
  const a = await scenario('esmeralda');
  const b = await scenario('esmeralda', { env: { REAL_CROSSCHAIN_SUBMIT_ENV: '1' } });
  assert.equal(b.code, 3);
  assert.equal(b.report.network.compatible, false);
  assert.equal(b.report.network.operatorConsent, true);
  assert.deepEqual(b.report.routes, a.report.routes);
});

test('preflight e2e: localnet fakes with an attested amount promise -> exit 0', posix, async () => {
  const fake = await startFakeL1({ networkByte: sub.MINOTARI_NETWORK_BYTES.localnet });
  const idx = await startFakeIndexer({ version: '0.57.0', network: 'localnet', current_epoch: tipFor('localnet').epoch, transaction_retention_epochs: null, index_gossiped_transactions: true, verify_substate_proofs: true });
  try {
    const r = await runPreflight(['--network', 'localnet', '--wallet-grpc', fake.address, '--base-node-grpc', fake.address, '--indexer', idx.url, '--ootle-tool', writeToolStub(), '--known-amount-promising-version', '6.3.0-pre.6', '--json']);
    const report = JSON.parse(r.stdout);
    assert.equal(r.code, 0, report.local.failed.join());
    assert.equal(report.routes.TARI_TO_XTM.status, 'AVAILABLE');
  } finally { fake.close(); idx.close(); }
});

test('preflight e2e: wrong wallet network, disabled methods and unsynced node are reported and exit 1', posix, async () => {
  const { code, report } = await scenario('esmeralda', { l1: { networkByte: sub.MINOTARI_NETWORK_BYTES.localnet, methods: 'disabled', synced: false } });
  assert.equal(code, 1);
  for (const id of ['l1.wallet.xtmSeller', 'l1.wallet.tariSeller', 'l1.base-node.synced']) assert.ok(report.local.failed.includes(id), id);
});

test('preflight e2e: nothing listening -> connectivity failures with hints, exit 1, no hang', posix, async () => {
  const r = await runPreflight(['--network', 'esmeralda', '--wallet-grpc', '127.0.0.1:1', '--base-node-grpc', '127.0.0.1:1', '--indexer', 'http://127.0.0.1:1', '--json']);
  const report = JSON.parse(r.stdout);
  assert.equal(r.code, 1);
  for (const id of ['l1.base-node.reachable', 'l1.wallet.reachable', 'l2.indexer.any', 'l2.ootle-tool']) assert.ok(report.local.failed.includes(id), id);
  assert.equal(report.components.baseNode.reachable, false);
});

test('preflight e2e: human-readable output carries each layer and the exit explanation', posix, async () => {
  const fake = await startFakeL1({ networkByte: sub.MINOTARI_NETWORK_BYTES.esmeralda });
  const idx = await startFakeIndexer({ version: '0.57.0', network: 'esmeralda', current_epoch: tipFor('esmeralda').epoch, transaction_retention_epochs: null, index_gossiped_transactions: true, verify_substate_proofs: true });
  try {
    const r = await runPreflight(['--network', 'esmeralda', '--wallet-grpc', fake.address, '--base-node-grpc', fake.address, '--indexer', idx.url, '--ootle-tool', writeToolStub()]);
    assert.equal(r.code, 3);
    assert.match(r.stdout, /LOCAL PREREQUISITES   READY/);
    assert.match(r.stdout, /NETWORK COMPATIBILITY NOT COMPATIBLE \(CONSENSUS_UNSAFE, WALLET_AMOUNT_PROMISE_UNAVAILABLE\)/);
    assert.match(r.stdout, /SETTLEMENT            NOT QUALIFIED/);
  } finally { fake.close(); idx.close(); }
});

test('preflight refuses mainnet and unknown networks outright', posix, async () => {
  for (const network of ['mainnet', 'nextnet']) {
    const r = await runPreflight(['--network', network]);
    assert.equal(r.code, 2, network);
  }
});
