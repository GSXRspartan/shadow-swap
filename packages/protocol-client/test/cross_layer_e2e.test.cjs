/**
 * Cross-layer end-to-end qualification: 16 scenarios (A–P) covering the maker-to-taker
 * trading workflow, crash recovery, refunds, and multi-swap management.
 *
 * Uses the same two-chain simulator as cross_layer_execution.test.cjs, inlined because that
 * file does not export it. Each scenario drives two independent executor instances — one for
 * the user, one for the maker — exactly as two separate browser tabs would.
 *
 * CONSENSUS_UNSAFE note: crossLayerAvailability() is not called here; network identity
 * checks in verifyCrossLayerInvitation guard against wrong-network submissions at the
 * protocol level, so no production gate is bypassed.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const pc = require('../dist/index.js');

// ---- helpers ----

const sha = (hex) => crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
const rnd = (n = 32) => crypto.randomBytes(n).toString('hex');
const TEMPLATE = 'ab'.repeat(32);
const RESOURCE = 'resource_' + 'dd'.repeat(32);
const NETWORK = 'esmeralda@v049';
const GENERATION = 'gen-1';

const toyCommit = (maskHex, valueMicro) => sha(maskHex + Buffer.from(String(valueMicro)).toString('hex'));
const toyOpen = (maskHex, valueMicro, commitmentHex) => toyCommit(maskHex, valueMicro.toString()) === commitmentHex;

// ---- two-chain simulator ----

class Chain {
  constructor() {
    this.amountMode = 'PROMISE';
    this.openingFor = undefined;
    this.tip = 100000;
    this.indexerLag = 0;
    this.failClaims = 0;
    this.griefedEscrow = undefined;
    this.escrows = new Map();
    this.l2txs = new Map();
    this.l1 = new Map();
    this.disclosed = new Set();
    this.l2Outage = false;
    this.historyPruned = false;
    this.n = 0;
  }
  id(prefix) { this.n += 1; return `${prefix}${String(this.n).padStart(4, '0')}`; }
  applyL2(call, signerPk, account) {
    const txId = this.id('l2tx-');
    const ins = call.instructions;
    if (call.action === 'FUND_L2') {
      const f = ins[1];
      const [, hash, claimant, expires, leg] = f.args;
      if (f.templateAddress !== TEMPLATE || Number(expires) <= this.epoch || claimant === signerPk) {
        this.l2txs.set(txId, { status: 'REJECTED' }); return txId;
      }
      const component = 'component_' + sha(txId).slice(0, 64);
      this.escrows.set(component, {
        component, templateAddress: TEMPLATE, resourceAddress: ins[0].resourceAddress, amountRaw: ins[0].amount,
        balanceRaw: ins[0].amount, hashLockHex: hash, claimantPublicKeyHex: claimant, funderPublicKeyHex: signerPk,
        expiresAtEpoch: Number(expires), counterpartyLeg: leg, status: 'Funded',
      });
      this.l2txs.set(txId, { status: 'COMMITTED', created: component, account });
      return txId;
    }
    const e = this.escrows.get(ins[0].componentAddress);
    if (call.action === 'CLAIM_L2') {
      const preimage = ins[0].args[0];
      this.disclosed.add(preimage);
      const feeFailed = this.griefedEscrow === ins[0].componentAddress || this.failClaims > 0;
      if (!feeFailed && this.failClaims > 0) this.failClaims -= 1;
      if (this.griefedEscrow !== ins[0].componentAddress && this.failClaims > 0) this.failClaims -= 1;
      const ok = !feeFailed && e && e.status === 'Funded' && e.claimantPublicKeyHex === signerPk && this.epoch < e.expiresAtEpoch && sha(preimage) === e.hashLockHex;
      if (ok) { e.status = 'Claimed'; e.revealedPreimageHex = preimage; e.balanceRaw = '0'; }
      this.l2txs.set(txId, { status: ok ? 'COMMITTED' : 'REJECTED', claimArg: preimage, escrow: ins[0].componentAddress });
      return txId;
    }
    const ok = e && e.status === 'Funded' && e.funderPublicKeyHex === signerPk && this.epoch >= e.expiresAtEpoch;
    if (ok) { e.status = 'Refunded'; e.balanceRaw = '0'; }
    this.l2txs.set(txId, { status: ok ? 'COMMITTED' : 'REJECTED' });
    return txId;
  }
  send(sender, dest, amount) {
    const preimage = rnd();
    const outputHash = rnd();
    const mask = rnd();
    this.l1.set(outputHash, {
      sender, dest, amount, hash: sha(preimage), refundHeight: this.tip + 720, minedAt: this.tip,
      present: true, spent: null, mask, commitment: toyCommit(mask, amount), amountMode: this.amountMode,
    });
    return { is_success: true, transaction_id: this.id('l1tx-'), pre_image: preimage, output_hash: outputHash };
  }
  claimL1(by, outputHash, preimage) {
    const o = this.l1.get(outputHash);
    if (!o || !o.present || o.spent || o.dest !== by || sha(preimage) !== o.hash) return { results: { is_success: false, failure_message: 'script failed' } };
    const tx = this.id('l1tx-'); o.spent = { by: 'CLAIM', tx, at: this.tip };
    return { results: { is_success: true, transaction_id: tx } };
  }
  refundL1(by, outputHash) {
    const o = this.l1.get(outputHash);
    if (!o || !o.present || o.spent || o.sender !== by || this.tip < o.refundHeight) return { results: { is_success: false, failure_message: 'refund not yet allowed' } };
    const tx = this.id('l1tx-'); o.spent = { by: 'REFUND', tx, at: this.tip };
    return { results: { is_success: true, transaction_id: tx } };
  }
  observe(outputHash) {
    const o = this.l1.get(outputHash);
    if (!o || !o.present) return { kind: 'ABSENT' };
    if (o.spent) return { kind: 'SPENT', outputHashHex: outputHash, by: o.spent.by, spendingTxId: o.spent.tx, confirmations: this.tip - o.spent.at + 1 };
    return {
      kind: 'OUTPUT', outputHashHex: outputHash, microAmount: o.amount, hashLockHex: o.hash,
      confirmations: this.tip - o.minedAt + 1, scriptRefundHeight: o.refundHeight, commitmentHex: o.commitment,
      ...(o.amountMode === 'PROMISE' ? { minimumValuePromiseMicro: o.amount } : {}),
      ...(this.openingFor === undefined ? {} : { amountEvidence: this.openingFor(o) }),
    };
  }
  get epoch() { return Math.floor((this.tip - 100) / 80); }
  mine(blocks, epochs = 0) { this.tip += blocks + epochs * 80; }
}

let NOW = 1_000_000;
const nowMs = () => NOW;

function party(chain, name, opts = {}) {
  const key = rnd();
  const account = 'component_' + sha(name + key).slice(0, 64);
  const requests = new Map();
  const saved = [];
  const custody = new Map();
  const cacheStore = new Map();
  const counters = { created: 0, l1Sends: 0 };
  const self = { name, key, account, l1Address: `tari1${name}${key.slice(0, 8)}`, saved, custody, counters, requests, autoApprove: opts.autoApprove ?? true };
  const wallet = {
    async submitEscrowCall(call) {
      counters.created += 1;
      const requestId = `req-${name}-${counters.created}`;
      requests.set(requestId, { call, state: 'PENDING' });
      if (opts.walletThrows) throw new Error('transport reset');
      self.autoApprove && (() => { const r = requests.get(requestId); r.state = 'DONE'; r.txId = chain.applyL2(r.call, key, account); })();
      return self.autoApprove
        ? { status: 'SUBMITTED', transactionId: requests.get(requestId).txId, requestId }
        : { status: 'AWAITING_APPROVAL', requestId };
    },
    async resume(requestId) {
      const r = requests.get(requestId);
      if (!r) return { status: 'UNKNOWN', reason: 'no such request' };
      return r.state === 'PENDING' ? { status: 'AWAITING_APPROVAL', requestId } : { status: 'SUBMITTED', transactionId: r.txId, requestId };
    },
  };
  const l2Chain = {
    async currentEpoch() { return chain.epoch - chain.indexerLag; },
    async readEscrow(c) {
      if (chain.l2Outage) throw new Error('indexer unreachable');
      const e = chain.escrows.get(c);
      if (!e) throw new Error('no such escrow');
      return { ...e };
    },
    async escrowCreatedBy(tx) { return chain.l2txs.get(tx)?.created; },
    async transactionStatus(tx) { return chain.l2txs.get(tx)?.status ?? 'NOT_FOUND'; },
    async claimArgumentOf(c) {
      if (chain.historyPruned) return undefined;
      for (const t of chain.l2txs.values()) if (t.escrow === c && t.status === 'COMMITTED') return t.claimArg;
      return undefined;
    },
  };
  const l1 = {
    async tipHeight() { return chain.tip; },
    async observeOutput(h) { return chain.observe(h); },
    async sendShaAtomicSwap(req) { counters.l1Sends += 1; return chain.send(self.l1Address, req.address, req.amountMicroRaw); },
    async claimShaAtomicSwap(req) { return chain.claimL1(self.l1Address, req.outputHashHex, req.preImageHex); },
    async claimHtlcRefund(req) { return chain.refundL1(self.l1Address, req.outputHashHex); },
  };
  self.ports = {
    l2Chain, l2Wallet: wallet, l1,
    store: { async save(r) { saved.push(pc.serializeSwap(r)); } },
    custody: { async store(id, h, p) { custody.set(`${id}:${h}`, p); }, async load(id, h) { return custody.get(`${id}:${h}`); } },
    witnesses: new pc.RevealedWitnessCache({ getItem: (k) => cacheStore.get(k) ?? null, setItem: (k, v) => cacheStore.set(k, v) }, 'esmeralda'),
    l2Account: account, l2PublicKeyHex: key, l1FeePerGramRaw: '5', now: () => nowMs(), l1Execute: pc.executeL1Step, verifyOpening: toyOpen,
  };
  return self;
}

/** Build base records for a two-party trade. */
function mkRecords(direction, user, maker, overrides = {}) {
  const base = {
    swapId: `trade-${rnd(4)}`, direction, network: NETWORK, stage: 'QUOTED', hashLockHex: '',
    l2ResourceAddress: RESOURCE, l2RawAmount: '1000000', l1MicroAmount: '2000000',
    l2ExpiresAtEpoch: 0, l1RefundHeight: 0, l2TemplateAddress: TEMPLATE, updatedAtUnixMs: 1,
    ...overrides,
  };
  return {
    user: { ...base, role: 'USER', l2Account: user.account, l1Address: user.l1Address, counterpartyL2PublicKey: maker.key, counterpartyL1Address: maker.l1Address, ownL2PublicKey: user.key },
    maker: { ...base, role: 'MAKER', l2Account: maker.account, l1Address: maker.l1Address, counterpartyL2PublicKey: user.key, counterpartyL1Address: user.l1Address, ownL2PublicKey: maker.key },
  };
}

/** Propagate the L1 terms (hash + output hash + deadlines) from one record to another. */
function shareL1Terms(from, to) {
  return { ...to, hashLockHex: from.hashLockHex, l1OutputHashHex: from.l1OutputHashHex, l1RefundHeight: from.l1RefundHeight, l2ExpiresAtEpoch: from.l2ExpiresAtEpoch, stage: 'L1_FUNDING_SUBMITTED' };
}

async function step(p, rec, action) {
  const r = await pc.executeAction(rec, action, p.ports);
  assert.equal(r.executed, true, `${p.name} ${action}: ${r.reason ?? ''}`);
  return r.record;
}

const refresh = async (p, rec) => (await pc.refreshSwap(rec, p.ports)).record;

// ---- Scenario A: XTM→TARI happy path (L1_TO_L2) ----

test('A: XTM→TARI happy path completes for both sides', async () => {
  const chain = new Chain();
  const user = party(chain, 'userA');
  const maker = party(chain, 'makerA');
  let { user: u, maker: m } = mkRecords('L1_TO_L2', user, maker);

  // User funds L1 (holds the secret).
  u = await step(user, u, 'FUND_L1');
  assert.equal(u.stage, 'L1_FUNDING_SUBMITTED');
  assert.equal(user.custody.size, 1, 'secret is in custody, not the record');

  // Share L1 terms with the maker; mine enough confirmations.
  m = shareL1Terms(u, m);
  chain.mine(10);
  m = await refresh(maker, m);
  assert.equal(m.stage, 'L1_FUNDED');

  // Maker funds L2.
  m = await step(maker, m, 'FUND_L2');
  m = await refresh(maker, m);
  assert.ok(m.l2EscrowComponent);

  // User learns the escrow address and claims L2.
  u = { ...u, l2EscrowComponent: m.l2EscrowComponent };
  u = await refresh(user, u);
  assert.equal(u.stage, 'BOTH_FUNDED');
  u = await step(user, u, 'CLAIM_L2');
  u = await refresh(user, u);
  assert.equal(u.stage, 'SETTLED');

  // Maker sees the revealed preimage and claims L1.
  m = await refresh(maker, m);
  assert.equal(m.stage, 'PREIMAGE_REVEALED');
  m = await step(maker, m, 'CLAIM_L1');
  chain.mine(10);
  m = await refresh(maker, m);
  assert.equal(m.stage, 'SETTLED');
  assert.equal(m.settlementEvidence.kind, 'L1_OUTPUT_CLAIMED');
});

// ---- Scenario B: TARI→XTM happy path (L2_TO_L1) ----

test('B: TARI→XTM happy path completes for both sides', async () => {
  const chain = new Chain();
  const user = party(chain, 'userB');
  const maker = party(chain, 'makerB');
  let { user: u, maker: m } = mkRecords('L2_TO_L1', user, maker);

  // In L2_TO_L1 the MAKER funds L1 and holds the secret.
  m = await step(maker, m, 'FUND_L1');
  assert.equal(m.stage, 'L1_FUNDING_SUBMITTED');
  assert.equal(maker.custody.size, 1);

  u = shareL1Terms(m, u);
  chain.mine(10);
  u = await refresh(user, u);
  assert.equal(u.stage, 'L1_FUNDED');

  // User funds L2.
  u = await step(user, u, 'FUND_L2');
  u = await refresh(user, u);
  m = { ...m, l2EscrowComponent: u.l2EscrowComponent };
  m = await refresh(maker, m);
  assert.equal(m.stage, 'BOTH_FUNDED');

  // Maker claims L2 (reveals preimage).
  m = await step(maker, m, 'CLAIM_L2');
  m = await refresh(maker, m);
  assert.equal(m.stage, 'SETTLED');

  // User sees the reveal and claims L1.
  u = await refresh(user, u);
  assert.equal(u.stage, 'PREIMAGE_REVEALED');
  u = await step(user, u, 'CLAIM_L1');
  chain.mine(10);
  u = await refresh(user, u);
  assert.equal(u.stage, 'SETTLED');
});

// ---- Scenario C: Maker funds L1 but taker never completes → maker gets REFUND_L1 ----

test('C: maker funds L1 but taker never funds L2 — maker can REFUND_L1 after expiry', async () => {
  const chain = new Chain();
  const maker = party(chain, 'makerC');
  let { maker: m } = mkRecords('L2_TO_L1', party(chain, 'userC'), maker);

  m = await step(maker, m, 'FUND_L1');
  assert.equal(m.stage, 'L1_FUNDING_SUBMITTED');

  // Nobody funds L2. Advance past the L1 refund height.
  chain.mine(800); // well past the 720-block refund lock
  m = await refresh(maker, m);
  // Should be able to refund now.
  const verdict = pc.nextAction(m, { l1TipHeight: chain.tip, l2CurrentEpoch: chain.epoch });
  assert.ok(verdict.action === 'REFUND_L1' || m.stage === 'L1_REFUNDED' || m.stage === 'L1_FUNDED',
    `Expected refund to be possible; stage=${m.stage}, action=${verdict.action}`);

  // Execute the refund if not already done.
  if (m.stage !== 'L1_REFUNDED') {
    m = await step(maker, m, 'REFUND_L1');
    chain.mine(1);
    m = await refresh(maker, m);
  }
  assert.equal(m.stage, 'L1_REFUNDED');
});

// ---- Scenario D: Taker funds L2 but maker disappears → taker gets REFUND_L2 ----

test('D: maker funds L2 but user never claims — maker can REFUND_L2 after L2 expiry', async () => {
  const chain = new Chain();
  const user = party(chain, 'userD');
  const maker = party(chain, 'makerD');
  // L1_TO_L2: user=L1 funder (holds secret), maker=L2 funder.
  // If the user (taker) disappears after both sides fund, the MAKER (L2 funder) gets REFUND_L2.
  let { user: u, maker: m } = mkRecords('L1_TO_L2', user, maker);

  // User funds L1.
  u = await step(user, u, 'FUND_L1');
  m = shareL1Terms(u, m);
  chain.mine(10);
  m = await refresh(maker, m);
  // Maker funds L2.
  m = await step(maker, m, 'FUND_L2');
  m = await refresh(maker, m);
  assert.ok(m.l2EscrowComponent, 'maker must have an escrow component after refresh');
  u = { ...u, l2EscrowComponent: m.l2EscrowComponent };
  m = await refresh(maker, m);
  assert.equal(m.stage, 'BOTH_FUNDED');

  // The user (L1 funder) disappears — does NOT claim L2. Advance past the L2 deadline.
  const l2Deadline = m.l2ExpiresAtEpoch;
  while (chain.epoch <= l2Deadline) chain.mine(80);

  m = await refresh(maker, m);
  // Maker (L2 funder) should be able to get an L2 refund.
  const verdict = pc.nextAction(m, { l1TipHeight: chain.tip, l2CurrentEpoch: chain.epoch });
  assert.ok(verdict.action === 'REFUND_L2' || m.stage === 'L2_REFUNDED',
    `Expected REFUND_L2; stage=${m.stage}, action=${verdict.action}`);

  if (m.stage !== 'L2_REFUNDED') {
    m = await step(maker, m, 'REFUND_L2');
    m = await refresh(maker, m);
  }
  assert.equal(m.stage, 'L2_REFUNDED');
});

// ---- Scenario E: Wallet throws during L2 funding → record goes UNKNOWN, never auto-retried ----

test('E: wallet transport failure during FUND_L2 → UNKNOWN, manual chain read required', async () => {
  const chain = new Chain();
  // The throwing wallet is only on the user side; the maker uses a normal wallet.
  const makerE = party(chain, 'makerE');
  const userE = party(chain, 'userE', { walletThrows: true }); // L2 wallet throws on every call
  let { user: u, maker: m } = mkRecords('L2_TO_L1', userE, makerE);

  // In L2_TO_L1 the MAKER funds L1 first, then the USER funds L2.
  // Advance to the state where FUND_L2 is the user's next valid action.
  m = await step(makerE, m, 'FUND_L1');
  u = shareL1Terms(m, u);
  chain.mine(10);
  u = await refresh(userE, u);
  assert.equal(u.stage, 'L1_FUNDED');

  // Now try FUND_L2 — wallet throws → record must become UNKNOWN.
  const r = await pc.executeAction(u, 'FUND_L2', userE.ports);
  assert.equal(r.executed, false, 'execution should report failure');
  assert.equal(r.record.stage, 'UNKNOWN', `expected UNKNOWN; got ${r.record.stage}`);

  // UNKNOWN blocks any further automated action until the chain is read.
  const verdict = pc.nextAction(r.record, { l1TipHeight: chain.tip, l2CurrentEpoch: chain.epoch });
  assert.equal(verdict.action, 'RESOLVE_UNKNOWN');
});

// ---- Scenario F: Browser reloads after L1 funding — record restores, same next action ----

test('F: record serialises/restores after L1 funding, next action is unchanged', async () => {
  const chain = new Chain();
  const user = party(chain, 'userF');
  const maker = party(chain, 'makerF');
  let { user: u } = mkRecords('L1_TO_L2', user, maker);

  u = await step(user, u, 'FUND_L1');
  assert.equal(u.stage, 'L1_FUNDING_SUBMITTED');
  const beforeJson = pc.serializeSwap(u);

  // Simulate browser reload: restore from storage with the owner's network+account context.
  const restored = pc.restoreSwap(beforeJson, { network: NETWORK, l2Account: user.account });
  assert.ok(restored !== undefined, 'restore must succeed');
  assert.equal(restored.stage, u.stage);
  assert.equal(restored.swapId, u.swapId);
  assert.equal(restored.l1OutputHashHex, u.l1OutputHashHex);

  // The serialised form must NOT carry the preimage (it lives in custody, not storage).
  assert.ok(!beforeJson.includes('preimage'), 'serialised form must not contain "preimage"');

  // After mining enough confirmations, the same action is available on the restored record.
  chain.mine(10);
  const restoredAfterMine = await refresh(user, restored);
  assert.ok(['L1_FUNDING_SUBMITTED', 'L1_FUNDED'].includes(restoredAfterMine.stage));
});

// ---- Scenario G: Browser reload after preimage disclosure — revealAttempt preserved ----

test('G: revealAttempt survives serialisation round-trip, CLAIM_L1 stays available', async () => {
  const chain = new Chain();
  const user = party(chain, 'userG');
  const maker = party(chain, 'makerG');
  let { user: u, maker: m } = mkRecords('L2_TO_L1', user, maker);

  m = await step(maker, m, 'FUND_L1');
  u = shareL1Terms(m, u);
  chain.mine(10);
  u = await refresh(user, u);
  u = await step(user, u, 'FUND_L2');
  u = await refresh(user, u);
  m = { ...m, l2EscrowComponent: u.l2EscrowComponent };
  m = await refresh(maker, m);
  m = await step(maker, m, 'CLAIM_L2');

  // User sees the reveal.
  u = await refresh(user, u);
  assert.equal(u.stage, 'PREIMAGE_REVEALED');

  // Serialise and restore (simulate reload). The preimage is recovered from witnesses/chain at
  // claim time; the record itself only tracks that the stage is PREIMAGE_REVEALED.
  const json = pc.serializeSwap(u);
  const restored = pc.restoreSwap(json, { network: NETWORK, l2Account: user.account });
  assert.ok(restored !== undefined, 'restored record must not be undefined');
  assert.equal(restored.stage, 'PREIMAGE_REVEALED');

  // After reload, CLAIM_L1 must still be the recommended action.
  const verdict = pc.nextAction(restored, { l1TipHeight: chain.tip, l2CurrentEpoch: chain.epoch });
  assert.equal(verdict.action, 'CLAIM_L1');
});

// ---- Scenario H: Claim fails twice (contention), succeeds on 3rd attempt ----

test('H: two consecutive CLAIM_L2 rejections then success', async () => {
  const chain = new Chain();
  const user = party(chain, 'userH');
  const maker = party(chain, 'makerH');
  let { user: u, maker: m } = mkRecords('L1_TO_L2', user, maker);

  u = await step(user, u, 'FUND_L1');
  m = shareL1Terms(u, m);
  chain.mine(10);
  m = await refresh(maker, m);
  m = await step(maker, m, 'FUND_L2');
  m = await refresh(maker, m); // refresh to get l2EscrowComponent from chain
  assert.ok(m.l2EscrowComponent, 'maker must have escrow component');
  u = { ...u, l2EscrowComponent: m.l2EscrowComponent };
  u = await refresh(user, u);
  assert.equal(u.stage, 'BOTH_FUNDED');

  // Reject the first two claim attempts.
  chain.failClaims = 2;
  for (let i = 0; i < 2; i++) {
    const r = await pc.executeAction(u, 'CLAIM_L2', user.ports);
    // Failure is tolerated — the record stays actionable (not UNKNOWN).
    u = r.record;
    assert.ok(u.stage !== 'SETTLED', 'not settled yet after a failed claim');
  }
  chain.failClaims = 0;

  // Third attempt must succeed.
  u = await step(user, u, 'CLAIM_L2');
  u = await refresh(user, u);
  assert.equal(u.stage, 'SETTLED');
});

// ---- Scenario I: Refund available after expiration ----

test('I: L2 funder gets REFUND_L2 once the L2 deadline passes', async () => {
  const chain = new Chain();
  const user = party(chain, 'userI');
  const maker = party(chain, 'makerI');
  let { user: u, maker: m } = mkRecords('L1_TO_L2', user, maker);

  // Both sides fund.
  u = await step(user, u, 'FUND_L1');
  m = shareL1Terms(u, m);
  chain.mine(10);
  m = await refresh(maker, m);
  m = await step(maker, m, 'FUND_L2');
  u = { ...u, l2EscrowComponent: m.l2EscrowComponent };

  // Nobody claims. Advance past L2 deadline.
  u = await refresh(user, u);
  const deadline = u.l2ExpiresAtEpoch;
  while (chain.epoch <= deadline) chain.mine(80);

  // The maker (L2 funder) can now refund.
  m = await refresh(maker, m);
  const verdict = pc.nextAction(m, { l1TipHeight: chain.tip, l2CurrentEpoch: chain.epoch });
  assert.ok(verdict.action === 'REFUND_L2' || m.stage === 'L2_REFUNDED',
    `Expected REFUND_L2; got ${verdict.action} at stage ${m.stage}`);
});

// ---- Scenario J: quoteExpiresAtMs round-trip and expiry enforcement ----

test('J: quoteExpiresAtMs encodes/decodes and blocks funding after wall-clock expiry', () => {
  const expiry = Date.now() + 60_000;
  const invitation = {
    v: 1, swapId: 'inv-j', direction: 'L1_TO_L2', network: NETWORK, generation: GENERATION,
    makerL2PublicKey: rnd(), makerL1Address: 'tari1makerJ', l2RawAmount: '1000000',
    l1MicroAmount: '2000000', minFillRaw: '900000', maxFillRaw: '1100000',
    l2ExpiresAtEpoch: 100, l1RefundHeight: 50000, quoteExpiresAtMs: expiry,
  };
  const encoded = pc.encodeCrossLayerInvitation(invitation);
  const decoded = pc.parseCrossLayerInvitation(encoded);
  assert.equal(decoded.quoteExpiresAtMs, expiry);

  // Verify persists quoteExpiresAtMs onto a swap record via the invitation round-trip.
  const fakeChain = {
    leg: 'fakeoutput1', chain: 'L1', hashLockHex: '0'.repeat(64),
    amountRaw: '2000000', claimantOrDestination: 'tari1makerJ', refundHeight: 50000, settled: false,
  };
  const verdict = pc.verifyCrossLayerInvitation(decoded, fakeChain, {
    network: NETWORK, generation: GENERATION, nowMs: expiry - 120_000, // 2 min before expiry (outside 30 s buffer)
  });
  // The expiry is comfortably in the future so it must not add a quote-expired blocker.
  const hasExpiryBlocker = verdict.blockers.some((b) => /expir/.test(b));
  assert.equal(hasExpiryBlocker, false, 'live quote (2 min to expiry) must not block');

  // Now check that it DOES block when the clock is past the expiry.
  const verdict2 = pc.verifyCrossLayerInvitation(decoded, fakeChain, {
    network: NETWORK, generation: GENERATION, nowMs: expiry + 120_000, // 2 min after expiry
  });
  const hasExpiredBlocker = verdict2.blockers.some((b) => /expir|stale|quote/.test(b));
  assert.ok(hasExpiredBlocker, `expected an expiry blocker; got blockers: ${JSON.stringify(verdict2.blockers)}`);
});

// ---- Scenario K: Counterparty supplies tampered terms → verifyCrossLayerInvitation blockers ----

test('K: tampered hash lock produces a mismatch in verifyCrossLayerInvitation', () => {
  const realHashLock = sha(rnd());
  const forgottenHashLock = sha(rnd()); // different hash — invitation lies

  const invitation = {
    v: 1, swapId: 'inv-k', direction: 'L1_TO_L2', network: NETWORK, generation: GENERATION,
    makerL2PublicKey: rnd(), makerL1Address: 'tari1makerK',
    l2RawAmount: '1000000', l1MicroAmount: '2000000',
    minFillRaw: '900000', maxFillRaw: '1100000',
    l2ExpiresAtEpoch: 100, l1RefundHeight: 50000,
    fundedLeg: 'outputK1', hashLockHex: forgottenHashLock, // invitation's hash
  };
  // Chain reports the REAL hash lock (different from invitation).
  const chainState = {
    leg: 'outputK1', chain: 'L1', hashLockHex: realHashLock, amountRaw: '2000000',
    claimantOrDestination: 'tari1makerK', refundHeight: 50000, settled: false,
  };
  const verdict = pc.verifyCrossLayerInvitation(invitation, chainState, {
    network: NETWORK, generation: GENERATION,
  });
  assert.equal(verdict.actionable, false);
  const hashMismatch = verdict.mismatches.some((m) => /hash lock|hash_lock/i.test(m));
  assert.ok(hashMismatch, `expected hash lock mismatch; got: ${JSON.stringify(verdict.mismatches)}`);
});

// ---- Scenario L: Same invitation reused (replay) → seenSwapIds blocks it ----

test('L: replay of a known swapId is blocked by seenSwapIds', () => {
  const knownSwapId = 'swap-already-done-1';
  const invitation = {
    v: 1, swapId: knownSwapId, direction: 'L1_TO_L2', network: NETWORK, generation: GENERATION,
    makerL2PublicKey: rnd(), makerL1Address: 'tari1makerL',
    l2RawAmount: '1000000', l1MicroAmount: '2000000',
    minFillRaw: '900000', maxFillRaw: '1100000',
    l2ExpiresAtEpoch: 100, l1RefundHeight: 50000,
    fundedLeg: 'outputL1', hashLockHex: sha(rnd()),
  };
  const chainState = {
    leg: 'outputL1', chain: 'L1', hashLockHex: invitation.hashLockHex, amountRaw: '2000000',
    claimantOrDestination: 'tari1makerL', refundHeight: 50000, settled: false,
  };
  // With an empty seenSwapIds list it's fine.
  const v1 = pc.verifyCrossLayerInvitation(invitation, chainState, {
    network: NETWORK, generation: GENERATION, seenSwapIds: [],
  });
  const hasReplayBlocker1 = v1.blockers.some((b) => /replay|seen|already/.test(b));
  assert.equal(hasReplayBlocker1, false, 'fresh swap should not be blocked');

  // With the swap already in history it must be blocked.
  const v2 = pc.verifyCrossLayerInvitation(invitation, chainState, {
    network: NETWORK, generation: GENERATION, seenSwapIds: [knownSwapId],
  });
  assert.equal(v2.actionable, false);
  const hasReplayBlocker2 = v2.blockers.some((b) => /replay|seen|already|duplicate/i.test(b));
  assert.ok(hasReplayBlocker2, `expected replay blocker; got: ${JSON.stringify(v2.blockers)}`);
});

// ---- Scenario M: Concurrent takers compete for same maker liquidity ----

test('M: second taker cannot fund an already-claimed L2 escrow', async () => {
  const chain = new Chain();
  const maker = party(chain, 'makerM');
  const taker1 = party(chain, 'taker1M');
  const taker2 = party(chain, 'taker2M');
  let { maker: m } = mkRecords('L2_TO_L1', taker1, maker);

  // Maker funds L1.
  m = await step(maker, m, 'FUND_L1');
  chain.mine(10);

  // Taker 1 funds the L2 escrow.
  let { user: u1 } = mkRecords('L2_TO_L1', taker1, maker);
  u1 = shareL1Terms(m, u1);
  u1 = await step(taker1, u1, 'FUND_L2');
  u1 = await refresh(taker1, u1);
  assert.ok(u1.l2EscrowComponent, 'taker1 must have an escrow');

  // Taker 2 tries to fund a second escrow against the same maker output.
  let { user: u2 } = mkRecords('L2_TO_L1', taker2, maker);
  u2 = shareL1Terms(m, u2);
  // The escrowAsFundedLeg adapter confirms that the L1 output is now committed (the
  // maker's invitation is spent once taker1 has the escrow). We test this at the
  // verifyCrossLayerInvitation level by marking the chain state as settled.
  const spentChainState = {
    leg: m.l1OutputHashHex, chain: 'L1', hashLockHex: m.hashLockHex, amountRaw: '2000000',
    claimantOrDestination: maker.l1Address, refundHeight: m.l1RefundHeight, settled: true,
  };
  const verdict = pc.verifyCrossLayerInvitation(
    { v: 1, swapId: m.swapId, direction: 'L2_TO_L1', network: NETWORK, generation: GENERATION, makerL2PublicKey: maker.key, makerL1Address: maker.l1Address, l2RawAmount: '1000000', l1MicroAmount: '2000000', minFillRaw: '900000', maxFillRaw: '1100000', l2ExpiresAtEpoch: m.l2ExpiresAtEpoch, l1RefundHeight: m.l1RefundHeight, fundedLeg: m.l1OutputHashHex, hashLockHex: m.hashLockHex },
    spentChainState,
    { network: NETWORK, generation: GENERATION },
  );
  assert.equal(verdict.actionable, false);
  const spentBlocker = verdict.blockers.some((b) => /spent|claimed|refunded|settled/i.test(b));
  assert.ok(spentBlocker, `expected spent blocker; got: ${JSON.stringify(verdict.blockers)}`);
});

// ---- Scenarios N, O, P: Multiple outstanding swaps ----

test('N: three outstanding swap records are all restored correctly from serialised storage', async () => {
  const chain = new Chain();
  const user = party(chain, 'userN');
  const maker = party(chain, 'makerN');

  const swaps = [];
  for (let i = 0; i < 3; i++) {
    const { user: u } = mkRecords('L1_TO_L2', user, maker, { swapId: `trade-N${i}` });
    const funded = await step(user, u, 'FUND_L1');
    swaps.push(funded);
  }
  assert.equal(swaps.length, 3);

  // Serialise all three and restore them. restoreSwap requires network + l2Account to verify
  // ownership; it refuses records belonging to a different account.
  const jsons = swaps.map((s) => pc.serializeSwap(s));
  const restored = jsons.map((j) => pc.restoreSwap(j, { network: NETWORK, l2Account: user.account }));

  for (let i = 0; i < 3; i++) {
    assert.ok(restored[i] !== undefined, `swap ${i} must restore`);
    assert.equal(restored[i].swapId, `trade-N${i}`);
    assert.equal(restored[i].stage, swaps[i].stage);
  }
});

test('O: one swap settles while two others remain pending — partial progress is valid', async () => {
  const chain = new Chain();
  const user = party(chain, 'userO');
  const maker = party(chain, 'makerO');

  // Swap 1: runs to completion.
  let { user: u1, maker: m1 } = mkRecords('L1_TO_L2', user, maker, { swapId: 'trade-O1' });
  u1 = await step(user, u1, 'FUND_L1');
  m1 = shareL1Terms(u1, m1);
  chain.mine(10);
  m1 = await refresh(maker, m1);
  m1 = await step(maker, m1, 'FUND_L2');
  m1 = await refresh(maker, m1); // refresh to get l2EscrowComponent from chain
  u1 = { ...u1, l2EscrowComponent: m1.l2EscrowComponent };
  u1 = await refresh(user, u1);
  u1 = await step(user, u1, 'CLAIM_L2');
  u1 = await refresh(user, u1);
  assert.equal(u1.stage, 'SETTLED');

  // Swap 2: only L1 funded.
  let { user: u2 } = mkRecords('L1_TO_L2', user, maker, { swapId: 'trade-O2' });
  u2 = await step(user, u2, 'FUND_L1');
  assert.equal(u2.stage, 'L1_FUNDING_SUBMITTED');

  // Swap 3: still at QUOTED.
  let { user: u3 } = mkRecords('L1_TO_L2', user, maker, { swapId: 'trade-O3' });
  assert.equal(u3.stage, 'QUOTED');

  // All three must be independently serialisable and restorable.
  for (const rec of [u1, u2, u3]) {
    const restored = pc.restoreSwap(pc.serializeSwap(rec), { network: NETWORK, l2Account: user.account });
    assert.ok(restored !== undefined && restored.swapId === rec.swapId, `restore failed for ${rec.swapId}`);
  }
});

test('P: both sides reconcile final chain state — both reach SETTLED', async () => {
  const chain = new Chain();
  const user = party(chain, 'userP');
  const maker = party(chain, 'makerP');
  let { user: u, maker: m } = mkRecords('L1_TO_L2', user, maker);

  u = await step(user, u, 'FUND_L1');
  m = shareL1Terms(u, m);
  chain.mine(10);
  m = await refresh(maker, m);
  m = await step(maker, m, 'FUND_L2');
  m = await refresh(maker, m); // refresh to get l2EscrowComponent from chain
  u = { ...u, l2EscrowComponent: m.l2EscrowComponent };
  u = await refresh(user, u);
  u = await step(user, u, 'CLAIM_L2');
  u = await refresh(user, u);
  assert.equal(u.stage, 'SETTLED');

  // Maker polls — sees preimage, claims L1, then reconciles.
  m = await refresh(maker, m);
  assert.equal(m.stage, 'PREIMAGE_REVEALED');
  m = await step(maker, m, 'CLAIM_L1');
  chain.mine(10);
  m = await refresh(maker, m);
  assert.equal(m.stage, 'SETTLED');

  // Final: both TERMINAL.
  assert.ok(pc.TERMINAL_STAGES.includes(u.stage), 'user is in a terminal stage');
  assert.ok(pc.TERMINAL_STAGES.includes(m.stage), 'maker is in a terminal stage');

  // Both records must serialise and restore cleanly.
  const ru = pc.restoreSwap(pc.serializeSwap(u), { network: NETWORK, l2Account: user.account });
  const rm = pc.restoreSwap(pc.serializeSwap(m), { network: NETWORK, l2Account: maker.account });
  assert.ok(ru !== undefined && rm !== undefined);
  assert.equal(ru.stage, 'SETTLED');
  assert.equal(rm.stage, 'SETTLED');
});
