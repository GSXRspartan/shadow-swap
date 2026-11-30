/**
 * Tests for the browser-side MinotariWalletProvider backed by window.tari.
 *
 * The adapter in `services/tariWindowL1Provider.ts` is independently testable
 * before any real wallet with L1 capabilities exists: mock providers exercising
 * arbitrary `tari_getCapabilities` reply shapes drive every routing path.
 *
 * Tests are grouped as:
 *   1. detectL1Capabilities — pure function; no I/O
 *   2. TariBrowserL1Provider.create — capability read + factory
 *   3. All-false (no capabilities) — every gated operation refuses
 *   4. Routing with future capabilities — each operation calls the right L1 method
 *   5. listInFlightSwaps / discoverWallets — always succeed
 *   6. readiness — UNAVAILABLE without capabilities, READY with them
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// Compiled service files
const { detectL1Capabilities, TariBrowserL1Provider, L1_SHA_CAP_KEY, L1_FUTURE_METHODS } = require('../build-test/services/tariWindowL1Provider.js');
// TariProviderError for assertion
const { TariProviderError } = require('../build-test/services/tariWindow.js');
// WalletLegCapabilities value
const { NO_WALLET_LEG_CAPABILITIES } = require('@tari-ootle/protocol-client/crosschain');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const RESOURCE_ADDRESS = 'resource_' + 'a'.repeat(64);
const CLAIMANT_WALLET = 'otl_esm_1' + 'q'.repeat(127);
const HASH_LOCK = 'a'.repeat(64);
const PREIMAGE = 'b'.repeat(64);
const COMMITMENT = 'c'.repeat(64);
const CONDITIONS = [{ HashLock: { hash: 'd'.repeat(64) } }];

/**
 * Build a mock TariProvider. `capabilitiesReply` is what `tari_getCapabilities`
 * returns. `l1Replies` maps future method name → reply object (for routing tests).
 */
function mockProvider(capabilitiesReply = {}, l1Replies = {}) {
  const calls = [];
  const provider = {
    isTariWallet: true,
    calls,
    async request(envelope) {
      calls.push({ method: envelope.method, params: envelope.params });
      if (envelope.method === 'tari_getCapabilities') return capabilitiesReply;
      if (envelope.method === 'tari_getNetwork') return 'esmeralda';
      const l1Reply = l1Replies[envelope.method];
      if (l1Reply !== undefined) return l1Reply;
      throw Object.assign(new Error(`No reply configured for ${envelope.method}`), { code: -32601 });
    },
  };
  return provider;
}

/** Full future capabilities reply: l1ShaAtomicSwap fully enabled. */
const FULL_L1_CAPS = {
  l1Balance: true,
  [L1_SHA_CAP_KEY]: { init: true, inspect: true, claim: true, refund: true },
};

/** Create a TariBrowserL1Provider with the given capabilities reply. */
async function makeProvider(capabilitiesReply = {}, l1Replies = {}) {
  const p = mockProvider(capabilitiesReply, l1Replies);
  const l1 = await TariBrowserL1Provider.create(p, 'esmeralda');
  return { l1, p };
}

// ---------------------------------------------------------------------------
// 1. detectL1Capabilities — pure function
// ---------------------------------------------------------------------------

test('detectL1Capabilities: null/primitive input returns all-false', () => {
  assert.deepEqual(detectL1Capabilities(null), NO_WALLET_LEG_CAPABILITIES);
  assert.deepEqual(detectL1Capabilities(undefined), NO_WALLET_LEG_CAPABILITIES);
  assert.deepEqual(detectL1Capabilities('string'), NO_WALLET_LEG_CAPABILITIES);
  assert.deepEqual(detectL1Capabilities(42), NO_WALLET_LEG_CAPABILITIES);
});

test('detectL1Capabilities: empty object returns all-false', () => {
  assert.deepEqual(detectL1Capabilities({}), NO_WALLET_LEG_CAPABILITIES);
});

test('detectL1Capabilities: l1ShaAtomicSwap key absent → all-false', () => {
  // This is the current state of every live wallet
  const rawCaps = { htlcFund: true, scriptPathSpend: true, l1Balance: false };
  assert.deepEqual(detectL1Capabilities(rawCaps), NO_WALLET_LEG_CAPABILITIES);
});

test('detectL1Capabilities: l1ShaAtomicSwap is not an object → all-false', () => {
  assert.deepEqual(detectL1Capabilities({ [L1_SHA_CAP_KEY]: true }), NO_WALLET_LEG_CAPABILITIES);
  assert.deepEqual(detectL1Capabilities({ [L1_SHA_CAP_KEY]: null }), NO_WALLET_LEG_CAPABILITIES);
  assert.deepEqual(detectL1Capabilities({ [L1_SHA_CAP_KEY]: 'yes' }), NO_WALLET_LEG_CAPABILITIES);
});

test('detectL1Capabilities: future l1ShaAtomicSwap fully enabled', () => {
  const caps = detectL1Capabilities({
    l1Balance: true,
    [L1_SHA_CAP_KEY]: { init: true, inspect: true, claim: true, refund: true },
  });
  assert.equal(caps.l1Balance, true);
  assert.equal(caps.l1ShaInit, true);
  assert.equal(caps.l1ShaInspect, true);
  assert.equal(caps.l1ShaClaim, true);
  assert.equal(caps.l1ShaRefund, true);
  // L2 flags are always false from this function
  assert.equal(caps.l2HtlcFund, false);
  assert.equal(caps.l2HtlcClaim, false);
  assert.equal(caps.l2HtlcRefund, false);
  assert.equal(caps.l1NormalSend, false);
});

test('detectL1Capabilities: partial future caps — only advertised sub-flags are true', () => {
  const caps = detectL1Capabilities({
    l1Balance: true,
    [L1_SHA_CAP_KEY]: { init: true, inspect: false, claim: false, refund: false },
  });
  assert.equal(caps.l1ShaInit, true);
  assert.equal(caps.l1ShaInspect, false);
  assert.equal(caps.l1ShaClaim, false);
  assert.equal(caps.l1ShaRefund, false);
});

test('detectL1Capabilities: l1Balance only — no HTLC flags', () => {
  const caps = detectL1Capabilities({
    l1Balance: true,
    [L1_SHA_CAP_KEY]: { init: false, inspect: false, claim: false, refund: false },
  });
  assert.equal(caps.l1Balance, true);
  assert.equal(caps.l1ShaInit, false);
  assert.equal(caps.l1ShaInspect, false);
  assert.equal(caps.l1ShaClaim, false);
  assert.equal(caps.l1ShaRefund, false);
});

test('detectL1Capabilities: flag values other than true === false do not enable', () => {
  // Only `true` (boolean) counts, not 1 or "yes"
  const caps = detectL1Capabilities({
    l1Balance: 1,
    [L1_SHA_CAP_KEY]: { init: 1, inspect: 'yes', claim: 1, refund: 'true' },
  });
  assert.equal(caps.l1Balance, false);
  assert.equal(caps.l1ShaInit, false);
  assert.equal(caps.l1ShaInspect, false);
});

test('detectL1Capabilities: returns a fresh object each call (not a shared reference)', () => {
  const a = detectL1Capabilities({});
  const b = detectL1Capabilities({});
  a.l1Balance = true;
  assert.equal(b.l1Balance, false, 'mutations to one result must not affect another');
});

// ---------------------------------------------------------------------------
// 2. TariBrowserL1Provider.create — factory
// ---------------------------------------------------------------------------

test('create: provider that returns empty capabilities → all-false', async () => {
  const { l1 } = await makeProvider({});
  const caps = l1.capabilities();
  assert.equal(caps.l1ShaInit, false);
  assert.equal(caps.l1ShaInspect, false);
  assert.equal(caps.l1ShaClaim, false);
  assert.equal(caps.l1ShaRefund, false);
});

test('create: provider that throws on tari_getCapabilities → all-false (never throws)', async () => {
  const p = {
    isTariWallet: true,
    async request(envelope) {
      if (envelope.method === 'tari_getCapabilities') throw new Error('wallet offline');
      return {};
    },
  };
  // Should not throw
  const l1 = await TariBrowserL1Provider.create(p, 'esmeralda');
  const caps = l1.capabilities();
  assert.deepEqual(caps, NO_WALLET_LEG_CAPABILITIES);
});

test('create: provider that returns full future capabilities', async () => {
  const { l1 } = await makeProvider(FULL_L1_CAPS);
  const caps = l1.capabilities();
  assert.equal(caps.l1Balance, true);
  assert.equal(caps.l1ShaInit, true);
  assert.equal(caps.l1ShaInspect, true);
  assert.equal(caps.l1ShaClaim, true);
  assert.equal(caps.l1ShaRefund, true);
});

test('create: providerName / primitivesStatus / network are always readable', async () => {
  const { l1 } = await makeProvider({});
  assert.equal(l1.providerName(), 'tari-browser-l1');
  assert.equal(l1.primitivesStatus(), 'PENDING_TRACE');
  assert.equal(l1.network(), 'esmeralda');
});

// ---------------------------------------------------------------------------
// 3. All-false (no capabilities) — every gated operation refuses
// ---------------------------------------------------------------------------

/** Assert op rejects with TariProviderError(code='UNSUPPORTED_METHOD'). */
async function assertUnsupported(op) {
  await assert.rejects(op, (err) => {
    assert.ok(err instanceof TariProviderError, `Expected TariProviderError, got ${err.constructor.name}`);
    assert.equal(err.code, 'UNSUPPORTED_METHOD', `Expected UNSUPPORTED_METHOD, got ${err.code}`);
    return true;
  });
}

test('all-false: balance refuses with UNSUPPORTED_METHOD', async () => {
  const { l1 } = await makeProvider({});
  await assertUnsupported(() => l1.balance('addr'));
});

test('all-false: chainStatus refuses with UNSUPPORTED_METHOD', async () => {
  const { l1 } = await makeProvider({});
  await assertUnsupported(() => l1.chainStatus());
});

test('all-false: constructHtlcFunding refuses with UNSUPPORTED_METHOD', async () => {
  const { l1 } = await makeProvider({});
  assert.throws(
    () => l1.constructHtlcFunding({ amountRaw: '1000', claimRecipient: 'addr', hashHex: HASH_LOCK, refundHeight: '1000', resourceAddress: RESOURCE_ADDRESS }),
    (err) => {
      assert.ok(err instanceof TariProviderError);
      assert.equal(err.code, 'UNSUPPORTED_METHOD');
      return true;
    },
  );
});

test('all-false: authorizeFunding refuses with UNSUPPORTED_METHOD', async () => {
  const { l1 } = await makeProvider({});
  const dummyIntent = { amountRaw: '1000', claimRecipient: 'addr', hashHex: HASH_LOCK, refundHeight: '1000', resourceAddress: RESOURCE_ADDRESS };
  await assertUnsupported(() => l1.authorizeFunding({ intent: dummyIntent, feeEstimate: '0' }));
});

test('all-false: submitFunding refuses with UNSUPPORTED_METHOD', async () => {
  const { l1 } = await makeProvider({});
  await assertUnsupported(() => l1.submitFunding({ amountRaw: '1000', claimRecipient: 'addr', hashHex: HASH_LOCK, refundHeight: '1000', resourceAddress: RESOURCE_ADDRESS }));
});

test('all-false: observeHtlc refuses with UNSUPPORTED_METHOD', async () => {
  const { l1 } = await makeProvider({});
  await assertUnsupported(() => l1.observeHtlc('txid_1'));
});

test('all-false: constructClaim refuses with UNSUPPORTED_METHOD', async () => {
  const { l1 } = await makeProvider({});
  await assertUnsupported(() => l1.constructClaim('txid', PREIMAGE, 'addr', 'op_1'));
});

test('all-false: authorizeClaim refuses with UNSUPPORTED_METHOD', async () => {
  const { l1 } = await makeProvider({});
  await assertUnsupported(() => l1.authorizeClaim('txid', PREIMAGE));
});

test('all-false: submitClaim refuses with UNSUPPORTED_METHOD', async () => {
  const { l1 } = await makeProvider({});
  await assertUnsupported(() => l1.submitClaim('txid', PREIMAGE));
});

test('all-false: constructRefund refuses with UNSUPPORTED_METHOD', async () => {
  const { l1 } = await makeProvider({});
  await assertUnsupported(() => l1.constructRefund('txid', 'addr', 'op_1'));
});

test('all-false: authorizeRefund refuses with UNSUPPORTED_METHOD', async () => {
  const { l1 } = await makeProvider({});
  await assertUnsupported(() => l1.authorizeRefund('txid'));
});

test('all-false: submitRefund refuses with UNSUPPORTED_METHOD', async () => {
  const { l1 } = await makeProvider({});
  await assertUnsupported(() => l1.submitRefund('txid'));
});

test('all-false: lookupTransaction refuses with UNSUPPORTED_METHOD', async () => {
  const { l1 } = await makeProvider({});
  await assertUnsupported(() => l1.lookupTransaction('txid'));
});

test('all-false: error message names the missing capability', async () => {
  const { l1 } = await makeProvider({});
  await assert.rejects(
    () => l1.balance('addr'),
    (err) => {
      assert.ok(err.message.includes('L1 SHA HTLC'), `Error should mention the capability type: ${err.message}`);
      assert.ok(err.message.includes('balance'), `Error should name the operation: ${err.message}`);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// 4. Routing with future capabilities — each operation calls the right method
// ---------------------------------------------------------------------------

test('future-caps: submitFunding calls tari_l1HtlcInit with correct params', async () => {
  const { l1, p } = await makeProvider(FULL_L1_CAPS, {
    [L1_FUTURE_METHODS.htlcInit]: { transactionId: 'l1_tx_1', preimageHex: PREIMAGE, outputHash: 'hash_1' },
  });
  const result = await l1.submitFunding({ amountRaw: '1000000', claimRecipient: 'addr', hashHex: HASH_LOCK, refundHeight: '1000', resourceAddress: RESOURCE_ADDRESS });
  assert.equal(result.l1TxId, 'l1_tx_1');
  assert.equal(result.walletPreimageHex, PREIMAGE);
  assert.equal(result.outputHashHex, 'hash_1');
  const initCall = p.calls.find((c) => c.method === L1_FUTURE_METHODS.htlcInit);
  assert.ok(initCall, 'tari_l1HtlcInit must have been called');
  assert.equal(initCall.params.amountMicro, '1000000');
  assert.equal(initCall.params.claimRecipientAddress, 'addr');
});

test('future-caps: submitFunding throws MALFORMED_REPLY when wallet returns no transactionId', async () => {
  const { l1 } = await makeProvider(FULL_L1_CAPS, {
    [L1_FUTURE_METHODS.htlcInit]: { someOtherField: 'x' },
  });
  await assert.rejects(
    () => l1.submitFunding({ amountRaw: '1', claimRecipient: 'addr', hashHex: HASH_LOCK, refundHeight: '1000', resourceAddress: RESOURCE_ADDRESS }),
    (err) => {
      assert.ok(err instanceof TariProviderError);
      assert.equal(err.code, 'MALFORMED_REPLY');
      return true;
    },
  );
});

test('future-caps: observeHtlc calls tari_l1HtlcInspect and maps the reply', async () => {
  const { l1, p } = await makeProvider(FULL_L1_CAPS, {
    [L1_FUTURE_METHODS.htlcInspect]: {
      exists: true, spent: false, amountRaw: '5000000', hashHex: HASH_LOCK,
      confirmations: '6', currentHeight: '100', amountAuthoritative: true,
    },
  });
  const obs = await l1.observeHtlc('output_hash_1');
  assert.equal(obs.l1TxId, 'output_hash_1');
  assert.equal(obs.exists, true);
  assert.equal(obs.spent, false);
  assert.equal(obs.amountRaw, '5000000');
  assert.equal(obs.confirmations, '6');
  const inspectCall = p.calls.find((c) => c.method === L1_FUTURE_METHODS.htlcInspect);
  assert.ok(inspectCall, 'tari_l1HtlcInspect must have been called');
  assert.equal(inspectCall.params.outputHash, 'output_hash_1');
});

test('future-caps: submitClaim calls tari_l1HtlcClaim with correct params', async () => {
  const { l1, p } = await makeProvider(FULL_L1_CAPS, {
    [L1_FUTURE_METHODS.htlcClaim]: { transactionId: 'claim_tx_1' },
  });
  const result = await l1.submitClaim('output_hash_1', PREIMAGE);
  assert.equal(result.l1TxId, 'claim_tx_1');
  const claimCall = p.calls.find((c) => c.method === L1_FUTURE_METHODS.htlcClaim);
  assert.ok(claimCall, 'tari_l1HtlcClaim must have been called');
  assert.equal(claimCall.params.outputHash, 'output_hash_1');
  assert.equal(claimCall.params.preimageHex, PREIMAGE);
});

test('future-caps: submitClaim throws MALFORMED_REPLY when wallet returns no transactionId', async () => {
  const { l1 } = await makeProvider(FULL_L1_CAPS, {
    [L1_FUTURE_METHODS.htlcClaim]: {},
  });
  await assert.rejects(
    () => l1.submitClaim('hash', PREIMAGE),
    (err) => {
      assert.ok(err instanceof TariProviderError);
      assert.equal(err.code, 'MALFORMED_REPLY');
      return true;
    },
  );
});

test('future-caps: submitRefund calls tari_l1HtlcRefund with correct params', async () => {
  const { l1, p } = await makeProvider(FULL_L1_CAPS, {
    [L1_FUTURE_METHODS.htlcRefund]: { transactionId: 'refund_tx_1' },
  });
  const result = await l1.submitRefund('output_hash_2');
  assert.equal(result.l1TxId, 'refund_tx_1');
  const refundCall = p.calls.find((c) => c.method === L1_FUTURE_METHODS.htlcRefund);
  assert.ok(refundCall, 'tari_l1HtlcRefund must have been called');
  assert.equal(refundCall.params.outputHash, 'output_hash_2');
});

test('future-caps: submitRefund throws MALFORMED_REPLY when wallet returns no transactionId', async () => {
  const { l1 } = await makeProvider(FULL_L1_CAPS, {
    [L1_FUTURE_METHODS.htlcRefund]: {},
  });
  await assert.rejects(
    () => l1.submitRefund('hash'),
    (err) => {
      assert.ok(err instanceof TariProviderError);
      assert.equal(err.code, 'MALFORMED_REPLY');
      return true;
    },
  );
});

test('future-caps: balance calls tari_l1GetBalance and maps the reply', async () => {
  const { l1, p } = await makeProvider(FULL_L1_CAPS, {
    [L1_FUTURE_METHODS.getBalance]: { available: '500000', pendingIncoming: '100000', pendingOutgoing: '0' },
  });
  const bal = await l1.balance('some_address');
  assert.equal(bal.available, '500000');
  assert.equal(bal.pendingIncoming, '100000');
  assert.equal(bal.pendingOutgoing, '0');
  const balCall = p.calls.find((c) => c.method === L1_FUTURE_METHODS.getBalance);
  assert.ok(balCall, 'tari_l1GetBalance must have been called');
});

test('future-caps: lookupTransaction returns COMMITTED when HTLC is spent', async () => {
  const { l1 } = await makeProvider(FULL_L1_CAPS, {
    [L1_FUTURE_METHODS.htlcInspect]: { exists: true, spent: true, amountRaw: '1', confirmations: '10', currentHeight: '50' },
  });
  assert.equal(await l1.lookupTransaction('hash'), 'COMMITTED');
});

test('future-caps: lookupTransaction returns NOT_FOUND when HTLC does not exist', async () => {
  const { l1 } = await makeProvider(FULL_L1_CAPS, {
    [L1_FUTURE_METHODS.htlcInspect]: { exists: false, spent: false, amountRaw: '0', confirmations: '0', currentHeight: '50' },
  });
  assert.equal(await l1.lookupTransaction('hash'), 'NOT_FOUND');
});

test('future-caps: lookupTransaction returns UNKNOWN when HTLC exists but unspent', async () => {
  const { l1 } = await makeProvider(FULL_L1_CAPS, {
    [L1_FUTURE_METHODS.htlcInspect]: { exists: true, spent: false, amountRaw: '1', confirmations: '3', currentHeight: '50' },
  });
  assert.equal(await l1.lookupTransaction('hash'), 'UNKNOWN');
});

test('future-caps: constructHtlcFunding returns the intent and fee estimate without calling the wallet', async () => {
  const { l1, p } = await makeProvider(FULL_L1_CAPS);
  const intent = { amountRaw: '1000', claimRecipient: 'addr', hashHex: HASH_LOCK, refundHeight: '1000', resourceAddress: RESOURCE_ADDRESS };
  const result = l1.constructHtlcFunding(intent);
  assert.deepEqual(result.intent, intent);
  assert.equal(result.feeEstimate, '0');
  // No L1 methods should have been called
  const l1Calls = p.calls.filter((c) => c.method.startsWith('tari_l1'));
  assert.equal(l1Calls.length, 0, 'constructHtlcFunding must not call the wallet');
});

test('future-caps: authorizeFunding and authorize/constructClaim/Refund succeed synchronously without calling wallet', async () => {
  const { l1, p } = await makeProvider(FULL_L1_CAPS);
  const intent = { amountRaw: '1000', claimRecipient: 'addr', hashHex: HASH_LOCK, refundHeight: '1000', resourceAddress: RESOURCE_ADDRESS };
  const authFund = await l1.authorizeFunding({ intent, feeEstimate: '0' });
  assert.equal(authFund.authorized, true);
  const constructClaim = await l1.constructClaim('txid', PREIMAGE, 'addr', 'op');
  assert.equal(constructClaim.feeEstimate, '0');
  const authClaim = await l1.authorizeClaim('txid', PREIMAGE);
  assert.equal(authClaim.authorized, true);
  const constructRefund = await l1.constructRefund('txid', 'addr', 'op');
  assert.equal(constructRefund.feeEstimate, '0');
  const authRefund = await l1.authorizeRefund('txid');
  assert.equal(authRefund.authorized, true);
  const capsCalls = p.calls.filter((c) => c.method.startsWith('tari_l1'));
  assert.equal(capsCalls.length, 0, 'authorize/construct ops must not call the wallet');
});

// ---------------------------------------------------------------------------
// 5. listInFlightSwaps / discoverWallets — always succeed
// ---------------------------------------------------------------------------

test('listInFlightSwaps always returns empty array regardless of capabilities', async () => {
  const { l1: noL1 } = await makeProvider({});
  const { l1: withL1 } = await makeProvider(FULL_L1_CAPS);
  assert.deepEqual(await noL1.listInFlightSwaps('addr'), []);
  assert.deepEqual(await withL1.listInFlightSwaps('addr'), []);
});

test('discoverWallets always returns empty array regardless of capabilities', async () => {
  const { l1: noL1 } = await makeProvider({});
  const { l1: withL1 } = await makeProvider(FULL_L1_CAPS);
  assert.deepEqual(await noL1.discoverWallets(), []);
  assert.deepEqual(await withL1.discoverWallets(), []);
});

// ---------------------------------------------------------------------------
// 6. readiness
// ---------------------------------------------------------------------------

test('readiness: returns UNAVAILABLE when l1Balance is false', async () => {
  const { l1 } = await makeProvider({});
  assert.equal(await l1.readiness(), 'UNAVAILABLE');
});

test('readiness: returns READY when l1Balance is true and chain status call succeeds', async () => {
  const { l1 } = await makeProvider(FULL_L1_CAPS, {
    [L1_FUTURE_METHODS.getChainStatus]: { network: 'esmeralda', currentHeight: '100', synced: true },
  });
  assert.equal(await l1.readiness(), 'READY');
});

test('readiness: returns UNAVAILABLE when l1Balance is true but chain status call fails', async () => {
  const { l1 } = await makeProvider(FULL_L1_CAPS, {
    // No getChainStatus reply → throws → UNAVAILABLE
  });
  assert.equal(await l1.readiness(), 'UNAVAILABLE');
});
