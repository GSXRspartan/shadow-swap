// The L1 companion against an in-process gRPC Minotari wallet + base node, built from the SAME
// vendored protos. Proves the wire mapping (exact request fields), the observation logic (absent,
// unspent with script, spent by which branch, unverified amounts), sealed custody, and a full
// fund -> wait -> refund cycle through the CLI. No real wallet, no network beyond loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import grpc from '@grpc/grpc-js';
import { createCompanion, loadServices, openCommitment, pc, requireLoopback } from '../companion.mjs';
import { run } from '../cli.mjs';

// These tests drive the CLI against an in-process fake wallet on loopback and label the records esmeralda. The real
// decision (network-gate.mjs) refuses every public network today, so they substitute it explicitly; the production
// entry point never passes deps. The refusals themselves are tested below without this double.
const FAKE_WALLET_ONLY = { authorize: () => ({ allowed: true, blockers: [] }) };

const sha = (hex) => crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');

function fakeChain() {
  const chain = { tip: 100000, outputs: new Map(), txs: new Map(), calls: [], n: 0 };
  chain.mine = (n) => { chain.tip += n; };
  return chain;
}

async function startServer(chain) {
  const { Wallet, BaseNode } = loadServices();
  const server = new grpc.Server();
  const txId = () => String(++chain.n + 1000);
  server.addService(Wallet.service, {
    SendShaAtomicSwapTransaction(call, cb) {
      chain.calls.push(['send', call.request]);
      const r = call.request.recipient;
      const preimage = crypto.randomBytes(32).toString('hex');
      const outputHash = crypto.randomBytes(32).toString('hex');
      const id = txId();
      chain.outputs.set(outputHash, { hash: sha(preimage), amount: r.amount, refundHeight: chain.tip + 720, minedAt: chain.tip, spent: null, commitment: crypto.randomBytes(32).toString('hex') });
      chain.txs.set(id, { amount: r.amount, status: 'TRANSACTION_STATUS_MINED_CONFIRMED', mined: chain.tip });
      cb(null, { transaction_id: id, pre_image: preimage, output_hash: outputHash, is_success: true, failure_message: '' });
    },
    ClaimShaAtomicSwapTransaction(call, cb) {
      chain.calls.push(['claim', call.request]);
      const o = chain.outputs.get(call.request.output);
      if (!o || o.spent || sha(call.request.pre_image) !== o.hash) return cb(null, { results: { is_success: false, failure_message: 'claim refused' } });
      const id = txId();
      o.spent = { at: chain.tip };
      chain.txs.set(id, { status: 'TRANSACTION_STATUS_MINED_CONFIRMED', mined: chain.tip });
      cb(null, { results: { transaction_id: id, is_success: true, failure_message: '' } });
    },
    ClaimHtlcRefundTransaction(call, cb) {
      chain.calls.push(['refund', call.request]);
      const o = chain.outputs.get(call.request.output_hash);
      if (!o || o.spent || chain.tip < o.refundHeight) return cb(null, { results: { is_success: false, failure_message: 'refund not yet allowed' } });
      const id = txId();
      o.spent = { at: chain.tip };
      chain.txs.set(id, { status: 'TRANSACTION_STATUS_MINED_CONFIRMED', mined: chain.tip });
      cb(null, { results: { transaction_id: id, is_success: true, failure_message: '' } });
    },
    GetTransactionInfo(call, cb) {
      const t = chain.txs.get(String(call.request.transaction_ids[0]));
      cb(null, { transactions: t ? [{ tx_id: call.request.transaction_ids[0], status: t.status, amount: t.amount ?? '0', mined_in_block_height: String(t.mined) }] : [] });
    },
  });
  server.addService(BaseNode.service, {
    GetTipInfo(_call, cb) { cb(null, { metadata: { best_block_height: String(chain.tip) }, initial_sync_achieved: true }); },
    SearchPaymentReferencesViaOutputHash(call) {
      const h = Buffer.from(call.request.hashes[0]).toString('hex');
      const o = chain.outputs.get(h);
      if (o && !o.gone) call.write({ output_hash: Buffer.from(h, 'hex'), block_height: String(o.minedAt), is_spent: o.spent !== null, spent_height: String(o.spent?.at ?? 0) });
      call.end();
    },
    FetchMatchingUtxos(call) {
      const h = Buffer.from(call.request.hashes[0]).toString('hex');
      const o = chain.outputs.get(h);
      if (o && !o.spent && !o.gone) {
        const script = pc.serializeShaHtlcScript({ hashHex: o.hash, claimPubKeyHex: '22'.repeat(32), refundPubKeyHex: '33'.repeat(32), refundHeight: String(o.refundHeight) });
        call.write({ output: { hash: Buffer.from(h, 'hex'), script: Buffer.from(script), minimum_value_promise: String(o.promise ?? 0), commitment: Buffer.from(o.commitment ?? '', 'hex') } });
      }
      call.end();
    },
  });
  const port = await new Promise((res, rej) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => (e ? rej(e) : res(p))));
  return { server, address: `127.0.0.1:${port}` };
}

test('the companion refuses to reach a wallet anywhere but loopback', () => {
  assert.throws(() => requireLoopback('10.0.0.5:18143'), /only talks to it on loopback/);
  assert.throws(() => requireLoopback('wallet.example.com:18143'), /loopback/);
  assert.equal(requireLoopback('127.0.0.1:18143'), '127.0.0.1:18143');
});

test('wire mapping: exact fields reach the wallet, and responses parse through the protocol adapter', async () => {
  const chain = fakeChain();
  const { server, address } = await startServer(chain);
  const c = createCompanion({ walletAddress: address, baseNodeAddress: address });
  try {
    const sent = await pc.fundL1Htlc(c, { address: 'tari1dest', amountMicroRaw: '2000000', feePerGramRaw: '5' });
    const [, req] = chain.calls.find((x) => x[0] === 'send');
    assert.equal(req.recipient.address, 'tari1dest');
    assert.equal(req.recipient.amount, '2000000');
    assert.equal(req.recipient.fee_per_gram, '5');
    assert.match(sent.preImageHex, /^[0-9a-f]{64}$/);

    const out = await c.observeOutput(sent.outputHashHex, { role: 'CLAIMANT', expectedMicroAmount: '2000000' });
    assert.equal(out.kind, 'OUTPUT');
    assert.equal(out.hashLockHex, sha(sent.preImageHex));
    assert.equal(out.scriptRefundHeight, 100720);
    assert.equal(out.confirmations, 1);
    // A stock wallet sets no minimum value promise, so nothing on chain states the amount.
    assert.equal(out.minimumValuePromiseMicro, '0');
    assert.equal(pc.verifyL1FundedAmount({ agreedMicro: '2000000', observed: out }).verified, false);
    chain.outputs.get(sent.outputHashHex).promise = '2000000';
    const promised = await c.observeOutput(sent.outputHashHex, { role: 'CLAIMANT', expectedMicroAmount: '2000000' });
    assert.equal(pc.verifyL1FundedAmount({ agreedMicro: '2000000', observed: promised }).basis, 'MINIMUM_VALUE_PROMISE');
    const own = await c.observeOutput(sent.outputHashHex, { role: 'FUNDER', ownFundingTxId: sent.transactionId });
    assert.equal(own.microAmount, '2000000', 'the funder reads its own amount from its own transaction');

    const claimed = await pc.claimL1Htlc(c, { outputHashHex: sent.outputHashHex, preImageHex: sent.preImageHex, feePerGramRaw: '5' });
    assert.deepEqual(chain.calls.find((x) => x[0] === 'claim')[1], { output: sent.outputHashHex, pre_image: sent.preImageHex, fee_per_gram: '5' });
    chain.mine(9);
    const spent = await c.observeOutput(sent.outputHashHex, { role: 'CLAIMANT', ownSpendTxId: claimed.transactionId });
    assert.deepEqual(spent, { kind: 'SPENT', outputHashHex: sent.outputHashHex, by: 'CLAIM', spendingTxId: claimed.transactionId, confirmations: 10 });
    // From the funder's side the same spend is the counterparty's claim.
    assert.equal((await c.observeOutput(sent.outputHashHex, { role: 'FUNDER' })).by, 'CLAIM');
    assert.deepEqual(await c.observeOutput('ff'.repeat(32)), { kind: 'ABSENT' });
    await assert.rejects(pc.refundL1Htlc(c, { outputHashHex: sent.outputHashHex, feePerGramRaw: '5' }), /refused the refund/);
  } finally {
    c.close();
    server.forceShutdown();
  }
});

test('CLI: fund seals the secret, refund is refused early and succeeds at height, nothing secret in the record', async () => {
  const chain = fakeChain();
  const { server, address } = await startServer(chain);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l1c-'));
  const recordFile = path.join(dir, 'shadowswap-trade-7.json');
  const record = {
    swapId: 'trade-7', direction: 'L1_TO_L2', network: 'esmeralda@v049', stage: 'QUOTED', role: 'USER', l2Account: 'component_' + 'aa'.repeat(32),
    l1Address: 'tari1user', counterpartyL2PublicKey: 'bb'.repeat(32), counterpartyL1Address: 'tari1maker', hashLockHex: '', l2ResourceAddress: 'resource_' + 'dd'.repeat(32),
    l2RawAmount: '1000000', l1MicroAmount: '2000000', l2ExpiresAtEpoch: 0, l1RefundHeight: 0, updatedAtUnixMs: 1,
  };
  fs.writeFileSync(recordFile, JSON.stringify(record));
  const env = { SHADOWSWAP_SECRET_PASSPHRASE: 'correct horse battery', SHADOWSWAP_CUSTODY_DIR: path.join(dir, 'sealed') };
  const flags = ['--record', recordFile, '--wallet-grpc', address, '--base-node-grpc', address, '--l2-epoch', '50'];
  try {
    await assert.rejects(run(['fund', ...flags], env, FAKE_WALLET_ONLY), /--yes/);
    const funded = await run(['fund', ...flags, '--yes'], env, FAKE_WALLET_ONLY);
    assert.equal(funded.executed, 'FUND_L1');
    const onDisk = fs.readFileSync(recordFile, 'utf8');
    const saved = JSON.parse(onDisk);
    assert.match(saved.l1OutputHashHex, /^[0-9a-f]{64}$/);
    const sealedFile = path.join(dir, 'sealed', 'trade-7.sealed.json');
    assert.ok(fs.existsSync(sealedFile));
    const preimage = await pc.openSealedSecret(JSON.parse(fs.readFileSync(sealedFile, 'utf8')), 'correct horse battery', { network: 'esmeralda@v049', swapId: 'trade-7', account: record.l2Account, hashLockHex: saved.hashLockHex });
    assert.equal(sha(preimage), saved.hashLockHex);
    assert.ok(!onDisk.includes(preimage) && !fs.readFileSync(sealedFile, 'utf8').includes(preimage), 'the secret is never on disk in the clear');
    assert.equal(saved.l2ExpiresAtEpoch > 50, true, 'the L2 deadline is fixed at funding time');

    chain.mine(9);
    const status = await run(['status', ...flags], env);
    assert.equal(status.stage, 'L1_FUNDED');
    const early = await run(['refund', ...flags, '--yes'], env, FAKE_WALLET_ONLY);
    assert.equal(early.executed, false);
    chain.mine(720);
    const refunded = await run(['refund', ...flags, '--yes'], env, FAKE_WALLET_ONLY);
    assert.equal(refunded.executed, 'REFUND_L1');
    const after = await run(['status', ...flags], env);
    assert.equal(after.stage, 'L1_REFUNDED');
    assert.equal(after.next, 'NOTHING');
  } finally {
    server.forceShutdown();
  }
});

test('CLI: a mainnet record is refused before any wallet is contacted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l1c-'));
  const file = path.join(dir, 'r.json');
  fs.writeFileSync(file, JSON.stringify({ swapId: 'm', direction: 'L1_TO_L2', network: 'mainnet', stage: 'QUOTED', role: 'USER', l2Account: 'component_' + 'aa'.repeat(32), l1Address: 'a', counterpartyL2PublicKey: 'b', counterpartyL1Address: 'c', hashLockHex: '', l2ResourceAddress: 'r', l2RawAmount: '1', l1MicroAmount: '1', l2ExpiresAtEpoch: 0, l1RefundHeight: 0, updatedAtUnixMs: 1 }));
  let contacted = false;
  await assert.rejects(run(['fund', '--record', file, '--yes'], {}, { companion: new Proxy({}, { get() { contacted = true; return () => undefined; } }) }), /will not drive a mainnet wallet/);
  assert.equal(contacted, false);
});

test('CLI: the L1 claimant recovers the secret from exported escrow STATE, claims, and settles only at depth', async () => {
  const chain = fakeChain();
  const { server, address } = await startServer(chain);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l1c-'));
  const maker = createCompanion({ walletAddress: address, baseNodeAddress: address });
  try {
    // The maker funded L1 (TARI -> XTM); the user funded the L2 escrow; the maker claimed it.
    const sent = await pc.fundL1Htlc(maker, { address: 'tari1user', amountMicroRaw: '2000000', feePerGramRaw: '5' });
    const hash = sha(sent.preImageHex);
    const COMPONENT = 'component_' + '44'.repeat(32);
    const VAULT = 'cd'.repeat(32);
    const escrowState = (preimageHex) => ({
      component: COMPONENT,
      substates: {
        [COMPONENT]: { Component: { header: { template_address: 'template_' + 'ab'.repeat(32), owner_rule: 'None' }, body: { state: [
          { '@cbor': 'tag', value: { hex: VAULT } }, { '@cbor': 'tag', value: { hex: 'ef'.repeat(32) } }, 1000000, { hex: hash }, { hex: '22'.repeat(32) }, { hex: '33'.repeat(32) }, 54, sent.outputHashHex,
          [1, []], [1, [[...Buffer.from(preimageHex, 'hex')]]],
        ] } } },
        ['vault_' + VAULT]: { Vault: { resource_container: { Fungible: { address: 'resource_' + 'ef'.repeat(32), amount: 0 } } } },
      },
    });
    const good = path.join(dir, 'escrow-good.json');
    const forged = path.join(dir, 'escrow-forged.json');
    fs.writeFileSync(good, JSON.stringify(escrowState(sent.preImageHex)));
    fs.writeFileSync(forged, JSON.stringify(escrowState('ab'.repeat(32))));
    const recordFile = path.join(dir, 'shadowswap-trade-8.json');
    fs.writeFileSync(recordFile, JSON.stringify({
      swapId: 'trade-8', direction: 'L2_TO_L1', network: 'esmeralda@v049', stage: 'PREIMAGE_REVEALED', role: 'USER', l2Account: 'component_' + 'aa'.repeat(32),
      l1Address: 'tari1user', counterpartyL2PublicKey: '33'.repeat(32), counterpartyL1Address: 'tari1maker', hashLockHex: hash, l2ResourceAddress: 'resource_' + 'ef'.repeat(32),
      l2RawAmount: '1000000', l1MicroAmount: '2000000', l2ExpiresAtEpoch: 54, l1RefundHeight: 100720, l1OutputHashHex: sent.outputHashHex, l2EscrowComponent: COMPONENT, l2FundingTxId: 'tx-l2', updatedAtUnixMs: 1,
    }));
    const flags = ['--record', recordFile, '--wallet-grpc', address, '--base-node-grpc', address, '--l2-epoch', '55'];

    // A forged state whose "revealed" value does not open the lock is refused before the wallet is asked.
    const refused = await run(['claim', ...flags, '--escrow-state', forged, '--yes'], {}, FAKE_WALLET_ONLY);
    assert.equal(refused.executed, false);
    assert.equal(chain.calls.filter((c) => c[0] === 'claim').length, 0);

    const claimed = await run(['claim', ...flags, '--escrow-state', good, '--yes'], {}, FAKE_WALLET_ONLY);
    assert.equal(claimed.executed, 'CLAIM_L1');
    assert.equal(chain.calls.filter((c) => c[0] === 'claim').length, 1);
    assert.equal(JSON.parse(fs.readFileSync(recordFile, 'utf8')).stage, 'PREIMAGE_REVEALED', 'a submitted claim is not settlement');
    chain.mine(9);
    const settled = await run(['status', ...flags, '--escrow-state', good], {});
    assert.equal(settled.stage, 'SETTLED');
    assert.ok(!fs.readFileSync(recordFile, 'utf8').includes(sent.preImageHex), 'the record never carries the secret');
  } finally {
    maker.close();
    server.forceShutdown();
  }
});

test('amount proof: Tari\'s own Pedersen check accepts the real opening and rejects every forgery', async () => {
  const verify = await openCommitment();
  assert.ok(verify !== undefined, '@chironbuilder/tari-l1-wasm must be installed for the opening path');
  const wasm = await import('@chironbuilder/tari-l1-wasm');
  // A canonical Ristretto scalar as the blinding factor, and the commitment Tari would build.
  const mask = '0a'.repeat(32);
  const commitmentHex = wasm.commitValue(mask, 2000000n);
  const observed = { commitmentHex, minimumValuePromiseMicro: '0' };
  const opening = { kind: 'COMMITMENT_OPENING', commitmentHex, valueMicro: '2000000', maskHex: mask };

  const ok = pc.verifyL1FundedAmount({ agreedMicro: '2000000', observed, evidence: opening, verifyOpening: verify });
  assert.equal(ok.verified, true);
  assert.equal(ok.basis, 'COMMITMENT_OPENING');
  assert.equal(ok.atLeastMicro, '2000000');

  const refuse = (over, why) => {
    const v = pc.verifyL1FundedAmount({ agreedMicro: '2000000', observed, evidence: { ...opening, ...over }, verifyOpening: verify });
    assert.equal(v.verified, false, why);
    return v;
  };
  refuse({ valueMicro: '9000000' }, 'a larger value than the commitment holds');
  refuse({ valueMicro: '1999999' }, 'a value below the agreed amount');
  refuse({ maskHex: '0b'.repeat(32) }, 'a different blinding factor');
  refuse({ maskHex: 'ff'.repeat(32) }, 'a non-canonical scalar the library rejects outright');
  refuse({ commitmentHex: wasm.commitValue('0b'.repeat(32), 9000000n) }, 'an opening of a different, well-funded output');
  refuse({ maskHex: 'zz'.repeat(32) }, 'malformed hex');
  // Underfunding, proven: the commitment really does hold less than was agreed.
  const underfunded = wasm.commitValue(mask, 1999999n);
  const short = pc.verifyL1FundedAmount({
    agreedMicro: '2000000',
    observed: { commitmentHex: underfunded, minimumValuePromiseMicro: '0' },
    evidence: { kind: 'COMMITMENT_OPENING', commitmentHex: underfunded, valueMicro: '1999999', maskHex: mask },
    verifyOpening: verify,
  });
  assert.equal(short.verified, false);
  assert.match(short.reason, /holds 1999999 µXTM, below the 2000000 agreed/);
});


test('CLI gate: --yes and operator consent never make esmeralda writable; the wallet is never contacted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l1c-gate-'));
  try {
    const file = path.join(dir, 'shadowswap-trade-9.json');
    fs.writeFileSync(file, JSON.stringify({
      swapId: 'trade-9', direction: 'L1_TO_L2', network: 'esmeralda@v049', stage: 'QUOTED', role: 'USER', l2Account: 'component_' + 'aa'.repeat(32),
      l1Address: 'tari1user', counterpartyL2PublicKey: 'bb'.repeat(32), counterpartyL1Address: 'tari1maker', hashLockHex: '', l2ResourceAddress: 'resource_' + 'dd'.repeat(32),
      l2RawAmount: '1000000', l1MicroAmount: '2000000', l2ExpiresAtEpoch: 0, l1RefundHeight: 0, updatedAtUnixMs: 1,
    }));
    const before = fs.readFileSync(file, 'utf8');
    for (const verb of ['fund', 'claim', 'refund']) {
      for (const consent of [undefined, '1', 'true']) {
        let contacted = false;
        const companion = new Proxy({}, { get() { contacted = true; return () => undefined; } });
        const env = consent === undefined ? {} : { REAL_CROSSCHAIN_SUBMIT_ENV: consent, SHADOWSWAP_SECRET_PASSPHRASE: 'correct horse battery', SHADOWSWAP_CUSTODY_DIR: path.join(dir, 'sealed') };
        await assert.rejects(run([verb, '--record', file, '--l2-epoch', '50', '--yes'], env, { companion }), /CONSENSUS_UNSAFE: .* is refused/, `${verb} consent=${consent}`);
        assert.equal(contacted, false, `${verb}: the wallet must not be contacted`);
      }
    }
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'the record is untouched');
    assert.equal(fs.existsSync(path.join(dir, 'sealed')), false, 'nothing was sealed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('CLI gate: read-only status is not gated', async () => {
  const chain = fakeChain();
  const { server, address } = await startServer(chain);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l1c-status-'));
  try {
    const file = path.join(dir, 'shadowswap-trade-10.json');
    fs.writeFileSync(file, JSON.stringify({
      swapId: 'trade-10', direction: 'L1_TO_L2', network: 'esmeralda@v049', stage: 'QUOTED', role: 'USER', l2Account: 'component_' + 'aa'.repeat(32),
      l1Address: 'tari1user', counterpartyL2PublicKey: 'bb'.repeat(32), counterpartyL1Address: 'tari1maker', hashLockHex: '', l2ResourceAddress: 'resource_' + 'dd'.repeat(32),
      l2RawAmount: '1000000', l1MicroAmount: '2000000', l2ExpiresAtEpoch: 0, l1RefundHeight: 0, updatedAtUnixMs: 1,
    }));
    const status = await run(['status', '--record', file, '--wallet-grpc', address, '--base-node-grpc', address, '--l2-epoch', '50'], { SHADOWSWAP_SECRET_PASSPHRASE: 'correct horse battery', SHADOWSWAP_CUSTODY_DIR: path.join(dir, 'sealed') });
    assert.ok(status.stage);
    assert.equal(chain.calls.filter((c) => ['send', 'claim', 'refund'].includes(c[0])).length, 0);
  } finally { server.forceShutdown(); fs.rmSync(dir, { recursive: true, force: true }); }
});
