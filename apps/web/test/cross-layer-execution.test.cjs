require('./bootstrap.cjs');
/**
 * The browser side of cross-layer execution: what the wallet is actually asked to sign, and how
 * its answers map back. Every escrow step goes through the wallet's durable request flow; the
 * browser never signs, never stores a secret, and never creates a second request for one step.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const pc = require('@tari-ootle/protocol-client');
const x = require('../build-test/services/crossLayerExecution.js');

const TEMPLATE = 'ab'.repeat(32);
const ACCOUNT = 'component_' + '01'.repeat(32);
const NATIVE_TARI = 'resource_' + '01'.repeat(32);
const OTHER = 'resource_' + 'dd'.repeat(32);
const sha = (hex) => crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
const fundCall = (resource) => pc.buildEscrowFund({ templateAddress: TEMPLATE, accountAddress: ACCOUNT, resourceAddress: resource, amountRaw: '1000', hashLockHex: 'cc'.repeat(32), claimantPublicKeyHex: 'bb'.repeat(32), ownPublicKeyHex: 'aa'.repeat(32), expiresAtEpoch: 60, counterpartyLeg: '11'.repeat(32), currentEpoch: 50 });

test('the wallet is asked to approve the exact CrossLayerHtlc instructions', async () => {
  const op = x.escrowOperation(fundCall(OTHER), { balances: [] }, ACCOUNT, 'esmeralda', 'trade-1');
  assert.equal(op.kind, 'instructions');
  const fn = op.instructions.find((i) => i.CallFunction !== undefined).CallFunction;
  assert.equal(fn.address, TEMPLATE);
  assert.equal(fn.function, 'fund');
  assert.equal(fn.args.length, 5);
  assert.deepEqual(op.instructions[0].CallMethod.method, 'withdraw');

  const pre = 'a1'.repeat(32);
  const escrow = { component: 'component_' + 'ee'.repeat(32), templateAddress: TEMPLATE, resourceAddress: OTHER, amountRaw: '5', balanceRaw: '5', hashLockHex: sha(pre), claimantPublicKeyHex: 'aa'.repeat(32), funderPublicKeyHex: 'bb'.repeat(32), expiresAtEpoch: 60, counterpartyLeg: 'x', status: 'Funded' };
  const claim = await pc.buildEscrowClaim({ escrow, accountAddress: ACCOUNT, ownPublicKeyHex: 'aa'.repeat(32), currentEpoch: 50, expected: { hashLockHex: sha(pre), amountRaw: '5', resourceAddress: OTHER } }, pre);
  const claimOp = x.escrowOperation(claim, { balances: [] }, ACCOUNT, 'esmeralda', 'trade-1');
  assert.equal(claimOp.instructions[0].CallMethod.method, 'claim');
  assert.equal(claimOp.instructions.at(-1).CallMethod.method, 'deposit', 'the claimed bucket lands in your own account in the same transaction');
});

test('native TARI is funded through the wallet\'s Stealth withdrawal, like a swap', () => {
  const wallet = { balances: [{ resourceAddress: NATIVE_TARI, resourceType: 'stealth' }], walletCapabilities: { stealthWithdraw: true, transactionRequests: true } };
  const op = x.escrowOperation(fundCall(NATIVE_TARI), wallet, ACCOUNT, 'esmeralda', 'trade-1');
  assert.equal(op.kind, 'withdrawStealthAndExecute');
});

function provider(statuses) {
  const calls = [];
  let i = 0;
  return {
    calls,
    isTariWallet: true,
    request: async ({ method, params }) => {
      calls.push(method);
      if (method === 'tari_createTransactionRequest') return { requestId: 'req-1' };
      if (method === 'tari_getTransactionRequest') {
        const s = statuses[Math.min(i++, statuses.length - 1)];
        if (s instanceof Error) throw s;
        return { requestId: params.requestId, status: s, ...(s === 'submitted' ? { result: { transactionId: 'tx-9' } } : {}), ...(s === 'submitted-no-id' ? { status: 'submitted' } : {}), ...(s === 'rejected' ? { reason: 'user said no' } : {}) };
      }
      if (method === 'tari_submitTransactionRequest') return { transactionId: 'tx-9' };
      throw new Error(`unexpected ${method}`);
    },
  };
}

test('wallet answers map to pending, submitted, declined and unknown — never to a guess', async () => {
  let p = provider(['pending', 'approved']);
  const port = x.createWebL2WalletPort(p, { balances: [] }, ACCOUNT);
  const first = await port.submitEscrowCall(fundCall(OTHER), { swapId: 't', network: 'esmeralda' });
  assert.deepEqual(first, { status: 'AWAITING_APPROVAL', requestId: 'req-1' });
  const second = await port.resume('req-1');
  assert.deepEqual(second, { status: 'SUBMITTED', transactionId: 'tx-9', requestId: 'req-1' });
  assert.equal(p.calls.filter((c) => c === 'tari_createTransactionRequest').length, 1, 'one request, resumed');
  assert.equal(p.calls.filter((c) => c === 'tari_submitTransactionRequest').length, 1, 'one broadcast');

  p = provider(['submitted']);
  assert.equal((await x.createWebL2WalletPort(p, { balances: [] }, ACCOUNT).resume('req-1')).status, 'SUBMITTED');
  assert.equal(p.calls.includes('tari_submitTransactionRequest'), false, 'an already-submitted request is never broadcast again');

  // A wallet that claims "submitted" but gives no transaction id is not trusted: UNKNOWN.
  p = provider(['submitted-no-id']);
  assert.equal((await x.createWebL2WalletPort(p, { balances: [] }, ACCOUNT).resume('req-1')).status, 'UNKNOWN');

  p = provider(['rejected']);
  assert.equal((await x.createWebL2WalletPort(p, { balances: [] }, ACCOUNT).resume('req-1')).status, 'DECLINED');

  p = provider([new Error('connection reset')]);
  const unknown = await x.createWebL2WalletPort(p, { balances: [] }, ACCOUNT).resume('req-1');
  assert.equal(unknown.status, 'UNKNOWN');
  assert.equal(unknown.requestId, 'req-1', 'the request id is kept so the same request can be resumed');
});

test('a sealed secret from the companion opens only for its own trade, and is never stored', async () => {
  const pre = 'e5'.repeat(32);
  const binding = { network: 'esmeralda', swapId: 'trade-1', account: ACCOUNT };
  const sealed = await pc.sealSecret({ preimageHex: pre, hashLockHex: sha(pre), binding, passphrase: 'correct horse battery' });
  const parsed = x.parseSealedSecret(JSON.stringify(sealed));
  const custody = x.sealedSecretCustody(parsed, 'correct horse battery');
  assert.equal(await custody.load('trade-1', sha(pre)), pre);
  assert.equal(await custody.load('trade-2', sha(pre)), undefined);
  await assert.rejects(custody.store('trade-1', sha(pre), pre), /never stores/);
  assert.throws(() => x.parseSealedSecret(JSON.stringify({ ...sealed, preimageHex: pre })), /must never have/);
  assert.throws(() => x.parseSealedSecret('{"v":1}'), /not a Shadow Swap sealed-secret/);
});
