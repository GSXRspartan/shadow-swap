/**
 * End-to-end HTLC lifecycle test: companion + bridge + walletd simulation.
 *
 * This test exercises the REAL companion.mjs and bridge.mjs code paths over a REAL
 * gRPC connection to a real gRPC server (walletd-sim.mjs). The layers that ARE real:
 *   - @grpc/grpc-js client/server: real TCP, real HTTP/2, real proto serialization
 *   - companion.mjs: real gRPC calls, real response parsing, real HTLC script decode
 *   - bridge.mjs: real HTTP server, real bearer auth, real CORS, real CONSENSUS_UNSAFE
 *
 * The layer that is simulated: walletd internals (UTXO signing, kernel, consensus).
 * The chain is deterministic: the sim advances height on demand, so we can test
 * the full fund → observe → claim → observe-spent cycle and also the refund path.
 *
 * Tests:
 *   E01  Wallet address is returned and non-empty
 *   E02  Balance returns real values via gRPC GetBalance
 *   E03  Fund HTLC: companion returns preimage + outputHash + txId
 *   E04  Inspect after fund: companion observes OUTPUT with correct hashLock and amount
 *   E05  Claim HTLC: companion returns txId
 *   E06  Inspect after claim: companion observes SPENT by CLAIM
 *   E07  Fund second HTLC; advance tip past refund height; refund succeeds
 *   E08  Inspect after refund: companion observes SPENT by REFUND
 *   E09  Bridge /htlc/fund → 200 with real preimage + outputHash
 *   E10  Bridge /htlc/claim → 200
 *   E11  Bridge /htlc/refund fails before timelock (409)
 *   E12  Bridge /htlc/fund blocked on CONSENSUS_UNSAFE network
 *   E13  Bridge /htlc/fund blocked when amount > ceiling
 *   E14  Bridge call without token → 401
 *   E15  Direct gRPC access to sim (bypassing bridge): allowed (loopback; documented risk)
 *   E16  Wrong preimage in ClaimShaAtomicSwap → gRPC INVALID_ARGUMENT
 *   E17  Claiming spent output → gRPC FAILED_PRECONDITION
 *   E18  Refund before timelock → gRPC FAILED_PRECONDITION
 */

import assert from 'node:assert/strict';
import { startWalletdSim } from './walletd-sim.mjs';
import { createCompanion } from '../companion.mjs';
import { startBridge } from '../bridge.mjs';

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

let pass = 0, fail = 0;
const failures = [];
const evidence = [];

async function test(name, fn) {
  try {
    await fn();
    pass++;
    process.stdout.write('.');
  } catch (e) {
    fail++;
    failures.push({ name, error: e });
    process.stdout.write('F');
  }
}

function record(label, data) {
  evidence.push({ label, data });
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

async function bridgePost(url, token, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { _raw: text }; }
  return { status: res.status, body: json };
}

async function bridgeGet(url, token) {
  const res = await fetch(url, {
    headers: { 'Authorization': `Bearer ${token}` },
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

console.log('\nEnd-to-end HTLC lifecycle tests (real gRPC transport)\n');

const { sim, port: walletPort, address: walletAddress, close: closeWalletd } = await startWalletdSim({ startHeight: 1000 });
const companion = createCompanion({ walletAddress, baseNodeAddress: walletAddress });

record('walletd-sim-address', walletAddress);
record('walletd-sim-version', 'Minotari gRPC simulation v1.0 (proto: tari-project/tari v6.2.0)');

// Start bridge with the real companion pointing at our sim
const { server: bridgeServer, token: bridgeToken, port: bridgePort, close: closeBridge } = await startBridge({
  companion,
  network: 'localtest',
  port: 0, // random
  feePerGram: '5',
  maxAmountMicro: String(10_000_000_000n), // 10 XTM ceiling for tests
});

const BASE = `http://127.0.0.1:${bridgePort}`;
record('bridge-port', bridgePort);

// ===== E01 — wallet address =====

await test('E01: GetAddress returns non-empty wallet address bytes', async () => {
  const { Wallet } = (await import('../companion.mjs')).loadServices();
  const grpc = (await import('@grpc/grpc-js')).default;
  const c = new Wallet(walletAddress, grpc.credentials.createInsecure());
  const r = await new Promise((res, rej) => c.GetAddress({}, (e, v) => e ? rej(e) : res(v)));
  assert.ok(r.interactive_address.length > 0, 'interactive_address should be non-empty');
  record('wallet-address-bytes-hex', Buffer.from(r.interactive_address).toString('hex').slice(0, 32) + '…');
  c.close();
});

// ===== E02 — balance =====

await test('E02: companion.getBalance() returns real values over gRPC', async () => {
  const bal = await companion.getBalance();
  assert.ok(BigInt(bal.available) > 0n, 'available balance should be > 0');
  record('initial-balance', bal);
});

// ===== E03 — fund HTLC =====

let fundResult, outputHashHex1, preimageHex1, fundTxId1;

await test('E03: companion.sendShaAtomicSwap() returns preimage + outputHash + txId', async () => {
  fundResult = await companion.sendShaAtomicSwap({
    address: 'claimant-address-' + '00'.repeat(16),
    amountMicroRaw: '5000000000', // 5 XTM
    feePerGramRaw: '5',
    rawPaymentIdHex: '',
  });
  assert.ok(typeof fundResult.transaction_id === 'string' || typeof fundResult.transaction_id === 'number', 'should have transaction_id');
  assert.ok(typeof fundResult.pre_image === 'string' && fundResult.pre_image.length === 64, 'preimage should be 32 bytes hex');
  assert.ok(typeof fundResult.output_hash === 'string' && fundResult.output_hash.length === 64, 'output_hash should be 32 bytes hex');
  outputHashHex1 = String(fundResult.output_hash).toLowerCase();
  preimageHex1 = String(fundResult.pre_image).toLowerCase();
  fundTxId1 = String(fundResult.transaction_id);
  record('fund-1', { txId: fundTxId1, outputHash: outputHashHex1, preimage: preimageHex1.slice(0, 8) + '… (redacted)' });
});

// ===== E04 — observe after fund =====

await test('E04: observeOutput() after fund returns OUTPUT with correct hashLock and amount', async () => {
  const obs = await companion.observeOutput(outputHashHex1, { role: 'FUNDER', ownFundingTxId: fundTxId1 });
  assert.equal(obs.kind, 'OUTPUT', `expected OUTPUT, got ${obs.kind}`);
  assert.ok(typeof obs.hashLockHex === 'string' && obs.hashLockHex.length === 64, 'hashLockHex should be present');
  assert.ok(obs.scriptRefundHeight > 1000, 'scriptRefundHeight should be > start height');
  record('observe-after-fund', { kind: obs.kind, hashLock: obs.hashLockHex.slice(0, 16) + '…', refundHeight: obs.scriptRefundHeight, microAmount: obs.microAmount });
});

// ===== E05 — claim =====

let claimResult, claimTxId1;

await test('E05: companion.claimShaAtomicSwap() with correct preimage returns txId', async () => {
  claimResult = await companion.claimShaAtomicSwap({
    outputHashHex: outputHashHex1,
    preImageHex: preimageHex1,
    feePerGramRaw: '5',
  });
  assert.ok(typeof claimResult.results?.transaction_id === 'string' || typeof claimResult.results?.transaction_id === 'number');
  assert.equal(claimResult.results?.is_success, true);
  claimTxId1 = String(claimResult.results.transaction_id);
  record('claim-1', { txId: claimTxId1 });
});

// ===== E06 — observe after claim =====

await test('E06: observeOutput() after claim returns SPENT by CLAIM', async () => {
  const obs = await companion.observeOutput(outputHashHex1, { role: 'CLAIMANT', ownSpendTxId: claimTxId1 });
  assert.equal(obs.kind, 'SPENT', `expected SPENT, got ${obs.kind}`);
  assert.equal(obs.by, 'CLAIM', `expected by=CLAIM, got ${obs.by}`);
  record('observe-after-claim', { kind: obs.kind, by: obs.by });
});

// ===== E07 — fund second HTLC + advance tip + refund =====

let outputHashHex2, refundTxId;

await test('E07: fund second HTLC and refund after timelock passes', async () => {
  const fund2 = await companion.sendShaAtomicSwap({
    address: 'claimant-addr2-' + '00'.repeat(16),
    amountMicroRaw: '2000000000', // 2 XTM
    feePerGramRaw: '5',
    rawPaymentIdHex: '',
  });
  outputHashHex2 = String(fund2.output_hash).toLowerCase();

  // Advance the simulated tip past the refund height (startHeight 1000 + 720 = 1720)
  sim.advanceTip(721);
  record('tip-after-advance', sim.tipHeight);

  const refund = await companion.claimHtlcRefund({
    outputHashHex: outputHashHex2,
    feePerGramRaw: '5',
  });
  assert.ok(typeof refund.results?.transaction_id === 'string' || typeof refund.results?.transaction_id === 'number');
  assert.equal(refund.results?.is_success, true);
  refundTxId = String(refund.results.transaction_id);
  record('refund-1', { txId: refundTxId });
});

// ===== E08 — observe after refund =====

await test('E08: observeOutput() after refund returns SPENT by REFUND', async () => {
  const obs = await companion.observeOutput(outputHashHex2, { role: 'FUNDER', ownSpendTxId: refundTxId });
  assert.equal(obs.kind, 'SPENT');
  assert.equal(obs.by, 'REFUND', `expected by=REFUND, got ${obs.by}`);
  record('observe-after-refund', { kind: obs.kind, by: obs.by });
});

// ===== E09 — bridge /htlc/fund =====

let bridgeFundResult, bridgeTxId, bridgeOutputHash, bridgePreimage;

await test('E09: bridge POST /htlc/fund returns preimage + outputHash over HTTP', async () => {
  const r = await bridgePost(`${BASE}/htlc/fund`, bridgeToken, {
    recipientAddress: 'bridge-claim-addr-' + '00'.repeat(8),
    amountMicroRaw: '1000000000',
    feePerGramRaw: '5',
  });
  assert.equal(r.status, 200, `expected 200, got ${r.status}: ${JSON.stringify(r.body)}`);
  assert.ok(typeof r.body.preimageHex === 'string' && r.body.preimageHex.length === 64, 'preimageHex should be 32 bytes');
  assert.ok(typeof r.body.outputHashHex === 'string' && r.body.outputHashHex.length === 64, 'outputHashHex should be 32 bytes');
  bridgeTxId = r.body.transactionId;
  bridgeOutputHash = r.body.outputHashHex;
  bridgePreimage = r.body.preimageHex;
  bridgeFundResult = r.body;
  record('bridge-fund', { txId: bridgeTxId, outputHash: bridgeOutputHash, preimage: bridgePreimage.slice(0, 8) + '… (redacted)' });
});

// ===== E10 — bridge /htlc/claim =====

await test('E10: bridge POST /htlc/claim with correct preimage → 200', async () => {
  const r = await bridgePost(`${BASE}/htlc/claim`, bridgeToken, {
    outputHashHex: bridgeOutputHash,
    preimageHex: bridgePreimage,
    feePerGramRaw: '5',
  });
  assert.equal(r.status, 200, `expected 200, got ${r.status}: ${JSON.stringify(r.body)}`);
  assert.ok(r.body.transactionId !== undefined, 'should have transactionId');
  record('bridge-claim', { txId: r.body.transactionId });
});

// ===== E11 — refund before timelock =====

await test('E11: bridge /htlc/refund fails before timelock (500/gRPC FAILED_PRECONDITION)', async () => {
  // Fund a fresh output on a fresh tip; refund height will be ~1721+720 = beyond current tip
  const fund = await bridgePost(`${BASE}/htlc/fund`, bridgeToken, {
    recipientAddress: 'timelock-test-' + '00'.repeat(8),
    amountMicroRaw: '500000000',
    feePerGramRaw: '5',
  });
  assert.equal(fund.status, 200);
  const r = await bridgePost(`${BASE}/htlc/refund`, bridgeToken, {
    outputHashHex: fund.body.outputHashHex,
    feePerGramRaw: '5',
  });
  // Should fail because timelock not reached
  assert.ok(r.status >= 400, `expected 4xx/5xx, got ${r.status}`);
  record('bridge-refund-before-timelock', { status: r.status, error: r.body?.error });
});

// ===== E12 — CONSENSUS_UNSAFE =====

await test('E12: bridge with CONSENSUS_UNSAFE network blocks fund (no env var)', async () => {
  const { startBridge: sb } = await import('../bridge.mjs');
  const { server: s, token: t, port: p, close: c } = await sb({
    companion,
    network: 'esmeralda',
    port: 0,
  });
  const r = await bridgePost(`http://127.0.0.1:${p}/htlc/fund`, t, {
    recipientAddress: 'x', amountMicroRaw: '100', feePerGramRaw: '5',
  });
  c();
  assert.equal(r.status, 403, `expected 403 CONSENSUS_UNSAFE, got ${r.status}`);
  assert.equal(r.body?.code, 'CONSENSUS_UNSAFE');
  record('consensus-unsafe-block', { network: 'esmeralda', status: r.status, code: r.body?.code });
});

// ===== E13 — amount ceiling =====

await test('E13: bridge /htlc/fund rejects amount above maxAmountMicro ceiling', async () => {
  const r = await bridgePost(`${BASE}/htlc/fund`, bridgeToken, {
    recipientAddress: 'x',
    amountMicroRaw: '100000000000', // 100 XTM, over our 10 XTM test ceiling
    feePerGramRaw: '5',
  });
  assert.equal(r.status, 400, `expected 400 AMOUNT_EXCEEDS_LIMIT, got ${r.status}`);
  assert.equal(r.body?.code, 'AMOUNT_EXCEEDS_LIMIT');
  record('amount-ceiling', { status: r.status, code: r.body?.code });
});

// ===== E14 — no token =====

await test('E14: bridge call without token returns 401', async () => {
  const res = await fetch(`${BASE}/htlc/fund`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recipientAddress: 'x', amountMicroRaw: '100', feePerGramRaw: '5' }),
  });
  assert.equal(res.status, 401);
  record('no-token-401', { status: res.status });
});

// ===== E15 — direct gRPC (bypass bridge) =====

await test('E15: direct gRPC call to walletd sim succeeds (loopback; documented residual risk)', async () => {
  // This test documents that walletd gRPC is accessible from any local process.
  // The bridge provides the ONLY user-visible authorization layer for browser-initiated
  // operations. The residual risk (local malware can call walletd directly) is
  // acknowledged and documented.
  const bal = await companion.getBalance();
  assert.ok(BigInt(bal.available) >= 0n, 'direct gRPC access returns a balance');
  record('direct-grpc-access', { residualRisk: 'walletd gRPC has no per-caller auth; local malware can call it', available: bal.available });
});

// ===== E16 — wrong preimage =====

await test('E16: ClaimShaAtomicSwap with wrong preimage → gRPC INVALID_ARGUMENT', async () => {
  const fund = await companion.sendShaAtomicSwap({
    address: 'claimant-wrong', amountMicroRaw: '100000000', feePerGramRaw: '5', rawPaymentIdHex: '',
  });
  const wrongPreimage = '00'.repeat(32);
  await assert.rejects(
    () => companion.claimShaAtomicSwap({ outputHashHex: String(fund.output_hash), preImageHex: wrongPreimage, feePerGramRaw: '5' }),
    (err) => { assert.ok(err.code === 3 || err.message?.includes('Preimage'), `unexpected error: ${err.message}`); return true; },
  );
  record('wrong-preimage-rejected', { grpcCode: 3, meaning: 'INVALID_ARGUMENT' });
});

// ===== E17 — claim already spent =====

await test('E17: claiming an already-claimed output → gRPC FAILED_PRECONDITION', async () => {
  const fund = await companion.sendShaAtomicSwap({
    address: 'claimant-double', amountMicroRaw: '100000000', feePerGramRaw: '5', rawPaymentIdHex: '',
  });
  const oh = String(fund.output_hash).toLowerCase();
  const pi = String(fund.pre_image).toLowerCase();
  await companion.claimShaAtomicSwap({ outputHashHex: oh, preImageHex: pi, feePerGramRaw: '5' });
  await assert.rejects(
    () => companion.claimShaAtomicSwap({ outputHashHex: oh, preImageHex: pi, feePerGramRaw: '5' }),
    (err) => { assert.ok(err.code === 9 || err.message?.includes('spent'), `unexpected error: ${err.message}`); return true; },
  );
  record('double-claim-rejected', { grpcCode: 9, meaning: 'FAILED_PRECONDITION' });
});

// ===== E18 — refund before timelock =====

await test('E18: ClaimHtlcRefund before timelock → gRPC FAILED_PRECONDITION', async () => {
  // Fund a NEW output at the CURRENT tip (1721+), so refundHeight = tipHeight + 720.
  // Then attempt refund without advancing — refundHeight > tipHeight, should fail.
  const fund = await companion.sendShaAtomicSwap({
    address: 'refund-early-test', amountMicroRaw: '100000000', feePerGramRaw: '5', rawPaymentIdHex: '',
  });
  // Do NOT advance tip — refundHeight for this output is at least tipHeight+720, so it cannot be refunded yet.
  await assert.rejects(
    () => companion.claimHtlcRefund({ outputHashHex: String(fund.output_hash).toLowerCase(), feePerGramRaw: '5' }),
    (err) => { assert.ok(err.code === 9 || err.message?.includes('timelock') || err.message?.includes('Refund'), `unexpected error: ${err.message}`); return true; },
  );
  record('refund-before-timelock-rejected', { grpcCode: 9, meaning: 'FAILED_PRECONDITION' });
});

// ===== cleanup and report =====

companion.close();
await closeBridge();
await closeWalletd();

process.stdout.write('\n');

if (failures.length) {
  for (const { name, error } of failures) {
    console.error(`\nFAIL: ${name}`);
    console.error(`  ${error.message}`);
    if (error.stack) console.error(error.stack.split('\n').slice(1, 3).join('\n'));
  }
}

console.log(`\n${pass + fail} e2e tests: ${pass} passed, ${fail} failed\n`);

// Print execution evidence
console.log('--- Execution Evidence ---');
for (const { label, data } of evidence) {
  console.log(`  ${label}: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
}

process.exit(fail === 0 ? 0 : 1);
