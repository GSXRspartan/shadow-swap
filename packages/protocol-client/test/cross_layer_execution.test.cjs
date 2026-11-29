/**
 * Cross-layer execution, end to end, against a deterministic two-chain simulator.
 *
 * The simulator mirrors the two real contracts closely enough to make the executor prove things:
 *   L2  CrossLayerHtlc: claim only by the named key, before expiry, with SHA-256(preimage) ==
 *       lock, which stores the preimage; refund only by the funder at/after expiry; settle once.
 *       A REFUSED claim still puts its preimage in the transaction body (as on a real chain), so
 *       a premature claim is observable as a disclosure.
 *   L1  Minotari SHA HTLC: claim by the destination with the preimage (no height condition),
 *       refund by the sender at/after the height, one spend wins; outputs can be reorganised away.
 *
 * Each party runs its own executor with its own wallet, companion and custody, exactly as two
 * browsers would. Nothing is signed: the "wallet" applies the approved instruction list.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const pc = require('../dist/index.js');

const sha = (hex) => crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
const rnd = (n = 32) => crypto.randomBytes(n).toString('hex');
const TEMPLATE = 'ab'.repeat(32);
const RESOURCE = 'resource_' + 'dd'.repeat(32);

/** A stand-in for `v·H + k·G`: binding and hiding enough to test the protocol's use of it. */
const toyCommit = (maskHex, valueMicro) => sha(maskHex + Buffer.from(String(valueMicro)).toString('hex'));
/** The injected verifier, standing in for Tari's own `openValue`. */
const toyOpen = (maskHex, valueMicro, commitmentHex) => toyCommit(maskHex, valueMicro.toString()) === commitmentHex;

class Chain {
  constructor() {
    this.amountMode = 'PROMISE';
    this.openingFor = undefined;
    // Ootle derives its epoch from Minotari (validators read L1 at tip - base_layer_confirmations),
    // so the two clocks are modelled as ONE: epoch = floor((tip - 100) / 80) on Esmeralda. A
    // simulator that advanced them independently would test a chain that cannot exist.
    this.tip = 100000;
    this.indexerLag = 0; // epochs the indexer reports behind consensus
    this.failClaims = 0; // the next N claims are REJECTED whatever their merit (fee payment failed)
    // An ADVERSARY holding a write lock on this escrow component. Ootle takes an input's lock type
    // from the transaction's own declaration (`InputDeclaration.is_write`, write by default in
    // JSON), validates only that the substate KIND is declarable, and treats the declaration as an
    // upper bound -- so any party may write-lock any component with a cheap, otherwise-valid
    // transaction it is fully authorised to send (e.g. reading `terms()`). A write lock held by
    // another transaction is a HARD conflict (`is_versioned_lock_conflict_hard`: existing Write =>
    // true), and a hard conflict ABORTS the transaction that requests the lock. So this models a
    // deliberate, repeatable abort of the claimant's claim. See docs/CROSS_LAYER_ATOMICITY_REVIEW.md
    this.griefedEscrow = undefined;
    this.griefTxs = 0; // what the attack costs the adversary, in transactions
    this.escrows = new Map();
    this.l2txs = new Map();
    this.l1 = new Map();
    this.disclosed = new Set();
    this.l2Outage = false;
    this.historyPruned = false;
    this.n = 0;
  }
  id(prefix) {
    this.n += 1;
    return `${prefix}${String(this.n).padStart(4, '0')}`;
  }
  // ---- L2 ----
  applyL2(call, signerPk, account) {
    const txId = this.id('l2tx-');
    const ins = call.instructions;
    if (call.action === 'FUND_L2') {
      const f = ins[1];
      const [, hash, claimant, expires, leg] = f.args;
      if (f.templateAddress !== TEMPLATE || Number(expires) <= this.epoch || claimant === signerPk) {
        this.l2txs.set(txId, { status: 'REJECTED' });
        return txId;
      }
      const component = 'component_' + sha(txId).slice(0, 64);
      this.escrows.set(component, {
        component, templateAddress: TEMPLATE, resourceAddress: ins[0].resourceAddress, amountRaw: ins[0].amount, balanceRaw: ins[0].amount,
        hashLockHex: hash, claimantPublicKeyHex: claimant, funderPublicKeyHex: signerPk, expiresAtEpoch: Number(expires), counterpartyLeg: leg, status: 'Funded',
      });
      this.l2txs.set(txId, { status: 'COMMITTED', created: component, account });
      return txId;
    }
    const e = this.escrows.get(ins[0].componentAddress);
    if (call.action === 'CLAIM_L2') {
      const preimage = ins[0].args[0];
      this.disclosed.add(preimage); // in the transaction body whatever happens next
      const griefed = this.griefedEscrow === ins[0].componentAddress;
      if (griefed) this.griefTxs += 1;
      const feeFailed = griefed || this.failClaims > 0;
      if (!griefed && this.failClaims > 0) this.failClaims -= 1;
      const ok = !feeFailed && e && e.status === 'Funded' && e.claimantPublicKeyHex === signerPk && this.epoch < e.expiresAtEpoch && sha(preimage) === e.hashLockHex;
      if (ok) {
        e.status = 'Claimed'; e.revealedPreimageHex = preimage; e.balanceRaw = '0';
      }
      this.l2txs.set(txId, { status: ok ? 'COMMITTED' : 'REJECTED', claimArg: preimage, escrow: ins[0].componentAddress });
      return txId;
    }
    const ok = e && e.status === 'Funded' && e.funderPublicKeyHex === signerPk && this.epoch >= e.expiresAtEpoch;
    if (ok) { e.status = 'Refunded'; e.balanceRaw = '0'; }
    this.l2txs.set(txId, { status: ok ? 'COMMITTED' : 'REJECTED' });
    return txId;
  }
  // ---- L1 ----
  send(sender, dest, amount) {
    const preimage = rnd();
    const outputHash = rnd();
    // A Minotari amount is a Pedersen commitment. The simulator models the commitment with a
    // toy binding hash (the REAL Ristretto arithmetic is exercised in tools/l1-companion against
    // @chironbuilder/tari-l1-wasm); `mask` is what opens it.
    const mask = rnd();
    this.l1.set(outputHash, {
      sender, dest, amount, hash: sha(preimage), refundHeight: this.tip + 720, minedAt: this.tip, present: true, spent: null,
      mask, commitment: toyCommit(mask, amount),
      // `amountMode` is how the funding wallet described the amount on chain:
      //   PROMISE  the wallet set a minimum value promise (needs the one-line upstream patch);
      //   NONE     today's stock wallet: nothing on chain says what the output holds.
      amountMode: this.amountMode,
    });
    return { is_success: true, transaction_id: this.id('l1tx-'), pre_image: preimage, output_hash: outputHash };
  }
  claimL1(by, outputHash, preimage) {
    const o = this.l1.get(outputHash);
    if (!o || !o.present || o.spent || o.dest !== by || sha(preimage) !== o.hash) return { results: { is_success: false, failure_message: 'script failed' } };
    const tx = this.id('l1tx-');
    o.spent = { by: 'CLAIM', tx, at: this.tip };
    return { results: { is_success: true, transaction_id: tx } };
  }
  refundL1(by, outputHash) {
    const o = this.l1.get(outputHash);
    if (!o || !o.present || o.spent || o.sender !== by || this.tip < o.refundHeight) return { results: { is_success: false, failure_message: 'refund not yet allowed' } };
    const tx = this.id('l1tx-');
    o.spent = { by: 'REFUND', tx, at: this.tip };
    return { results: { is_success: true, transaction_id: tx } };
  }
  observe(outputHash) {
    const o = this.l1.get(outputHash);
    if (!o || !o.present) return { kind: 'ABSENT' };
    if (o.spent) return { kind: 'SPENT', outputHashHex: outputHash, by: o.spent.by, spendingTxId: o.spent.tx, confirmations: this.tip - o.spent.at + 1 };
    return {
      kind: 'OUTPUT', outputHashHex: outputHash, microAmount: o.amount, hashLockHex: o.hash,
      confirmations: this.tip - o.minedAt + 1, scriptRefundHeight: o.refundHeight,
      commitmentHex: o.commitment,
      ...(o.amountMode === 'PROMISE' ? { minimumValuePromiseMicro: o.amount } : {}),
      ...(this.openingFor === undefined ? {} : { amountEvidence: this.openingFor(o) }),
    };
  }
  /**
   * A transaction that write-locks the escrow and carries NO secret: the "canary" of
   * docs/CROSS_LAYER_ATOMICITY_REVIEW.md §7. It conflicts with exactly what a claim conflicts with,
   * so it fails under the same griefing -- and it tells the claimant that BEFORE it discloses.
   */
  probeWriteLock(component) {
    if (this.griefedEscrow === component) { this.griefTxs += 1; return false; }
    return this.escrows.has(component);
  }
  get epoch() { return Math.floor((this.tip - 100) / 80); }
  /** `epochs` advances whole epochs' worth of L1 blocks: the only way an epoch can pass. */
  mine(blocks, epochs = 0) { this.tip += blocks + epochs * 80; }
}

/** One party: its own wallet (with approval requests), companion, custody and store. */
let NOW = 1_000;
const nowMs = () => NOW;

function party(chain, name, opts = {}) {
  const key = rnd();
  const account = 'component_' + sha(name + key).slice(0, 64);
  const requests = new Map();
  const saved = [];
  const custody = new Map();
  const cacheStore = new Map();
  const counters = { created: 0, l1Sends: 0 };
  const self = {
    name, key, account, l1Address: `tari1${name}`, saved, custody, counters, requests,
    autoApprove: opts.autoApprove ?? true,
    // `requestFlow`: as with the extension and the web wallet, the USER approves and the DAPP then
    // submits (on resume). Otherwise approval and broadcast are one step.
    approveAll() { for (const r of requests.values()) if (r.state === 'PENDING') { if (opts.requestFlow) { r.state = 'APPROVED'; } else { r.state = 'DONE'; r.txId = chain.applyL2(r.call, key, account); } } },
    ports: null,
  };
  const wallet = {
    async submitEscrowCall(call) {
      counters.created += 1;
      const requestId = `req-${name}-${counters.created}`;
      requests.set(requestId, { call, state: 'PENDING' });
      if (opts.walletThrows) throw new Error('transport reset');
      if (!self.autoApprove) return { status: 'AWAITING_APPROVAL', requestId };
      self.approveAll();
      return { status: 'SUBMITTED', transactionId: requests.get(requestId).txId, requestId };
    },
    async resume(requestId, options) {
      const r = requests.get(requestId);
      if (r === undefined) return { status: 'UNKNOWN', reason: 'no such request' };
      if (r.state === 'APPROVED') {
        if (options?.mayBroadcast === false) return { status: 'AWAITING_APPROVAL', requestId };
        r.state = 'DONE';
        r.txId = chain.applyL2(r.call, key, account);
      }
      return r.state === 'PENDING' ? { status: 'AWAITING_APPROVAL', requestId } : { status: 'SUBMITTED', transactionId: r.txId, requestId };
    },
  };
  const l2Chain = {
    async currentEpoch() { return chain.epoch - chain.indexerLag; },
    async readEscrow(c) { if (chain.l2Outage) throw new Error('indexer unreachable'); const e = chain.escrows.get(c); if (!e) throw new Error('no such escrow'); return { ...e }; },
    async escrowCreatedBy(tx) { return chain.l2txs.get(tx)?.created; },
    async transactionStatus(tx) { return chain.l2txs.get(tx)?.status ?? 'NOT_FOUND'; },
    async claimArgumentOf(c) { if (chain.historyPruned) return undefined; for (const t of chain.l2txs.values()) if (t.escrow === c && t.status === 'COMMITTED') return t.claimArg; return undefined; },
  };
  const l1 = {
    async tipHeight() { return chain.tip; },
    async observeOutput(h) { return chain.observe(h); },
    async sendShaAtomicSwap(req) { counters.l1Sends += 1; return chain.send(self.l1Address, req.address, req.amountMicroRaw); },
    async claimShaAtomicSwap(req) { return chain.claimL1(self.l1Address, req.outputHashHex, req.preImageHex); },
    async claimHtlcRefund(req) { return chain.refundL1(self.l1Address, req.outputHashHex); },
  };
  self.ports = {
    l2Chain, l2Wallet: wallet, l1, store: { async save(r) { saved.push(pc.serializeSwap(r)); } },
    custody: opts.noCustody ? undefined : { async store(id, h, p) { custody.set(`${id}:${h}`, p); }, async load(id, h) { return custody.get(`${id}:${h}`); } },
    witnesses: new pc.RevealedWitnessCache({ getItem: (k) => cacheStore.get(k) ?? null, setItem: (k, v) => cacheStore.set(k, v) }, 'esmeralda'),
    l2Account: account, l2PublicKeyHex: key, l1FeePerGramRaw: '5', now: () => nowMs(), l1Execute: pc.executeL1Step, verifyOpening: toyOpen,
  };
  return self;
}

function records(direction, user, maker) {
  const base = {
    swapId: 'trade-1', direction, network: 'esmeralda@v049', stage: 'QUOTED', hashLockHex: '', l2ResourceAddress: RESOURCE,
    l2RawAmount: '1000000', l1MicroAmount: '2000000', l2ExpiresAtEpoch: 0, l1RefundHeight: 0, l2TemplateAddress: TEMPLATE, updatedAtUnixMs: 1,
  };
  return {
    user: { ...base, role: 'USER', l2Account: user.account, l1Address: user.l1Address, counterpartyL2PublicKey: maker.key, counterpartyL1Address: maker.l1Address, ownL2PublicKey: user.key },
    maker: { ...base, role: 'MAKER', l2Account: maker.account, l1Address: maker.l1Address, counterpartyL2PublicKey: user.key, counterpartyL1Address: user.l1Address, ownL2PublicKey: maker.key },
  };
}

/** The L2 funder learns the public terms of the L1 leg (invitation), then verifies them on chain. */
function shareL1Terms(from, to) {
  return { ...to, hashLockHex: from.hashLockHex, l1OutputHashHex: from.l1OutputHashHex, l1RefundHeight: from.l1RefundHeight, l2ExpiresAtEpoch: from.l2ExpiresAtEpoch, stage: 'L1_FUNDING_SUBMITTED' };
}

async function step(p, rec, action) {
  const r = await pc.executeAction(rec, action, p.ports);
  assert.equal(r.executed, true, `${p.name} ${action}: ${r.reason ?? ''}`);
  return r.record;
}

const refresh = async (p, rec) => (await pc.refreshSwap(rec, p.ports)).record;

test('XTM -> TARI completes through both wallets, and each side settles only on its own claim', async () => {
  const chain = new Chain();
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L1_TO_L2', user, maker);

  // The user (L1 funder) funds L1; the secret goes straight into custody, never the record.
  u = await step(user, u, 'FUND_L1');
  assert.equal(u.stage, 'L1_FUNDING_SUBMITTED');
  assert.equal(user.custody.size, 1);
  assert.ok(!user.saved.some((j) => j.includes([...user.custody.values()][0])), 'the secret never reaches the swap store');

  m = shareL1Terms(u, m);
  chain.mine(8); // the mining block is the first confirmation: 9 in total
  m = await refresh(maker, m);
  assert.equal(m.stage, 'L1_FUNDING_SUBMITTED', '9 confirmations is below the policy');
  chain.mine(1);
  m = await refresh(maker, m);
  assert.equal(m.stage, 'L1_FUNDED');

  m = await step(maker, m, 'FUND_L2');
  m = await refresh(maker, m);
  assert.ok(m.l2EscrowComponent);
  u = { ...u, l2EscrowComponent: m.l2EscrowComponent };
  u = await refresh(user, u);
  assert.equal(u.stage, 'BOTH_FUNDED');

  u = await step(user, u, 'CLAIM_L2');
  u = await refresh(user, u);
  assert.equal(u.stage, 'SETTLED', 'the user settles on its own committed claim of this escrow');
  assert.equal(u.settlementEvidence.kind, 'L2_ESCROW_CLAIMED');
  assert.equal(u.pending, undefined);

  m = await refresh(maker, m);
  assert.equal(m.stage, 'PREIMAGE_REVEALED');
  m = await step(maker, m, 'CLAIM_L1');
  m = await refresh(maker, m);
  assert.notEqual(m.stage, 'SETTLED', 'an L1 claim is not settled at 1 confirmation');
  chain.mine(10);
  m = await refresh(maker, m);
  assert.equal(m.stage, 'SETTLED');
  assert.equal(m.settlementEvidence.kind, 'L1_OUTPUT_CLAIMED');
});

test('TARI -> XTM completes, recovering the revealed secret through an indexer outage and pruned history', async () => {
  const chain = new Chain();
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L2_TO_L1', user, maker);

  m = await step(maker, m, 'FUND_L1');
  u = shareL1Terms(m, u);
  chain.mine(10);
  u = await refresh(user, u);
  u = await step(user, u, 'FUND_L2');
  u = await refresh(user, u);
  m = { ...m, l2EscrowComponent: u.l2EscrowComponent };
  m = await refresh(maker, m);
  m = await step(maker, m, 'CLAIM_L2');

  // The user observes the reveal once (cached), then the indexer goes down and history is pruned.
  u = await refresh(user, u);
  assert.equal(u.stage, 'PREIMAGE_REVEALED');
  chain.l2Outage = true;
  chain.historyPruned = true;
  u = await step(user, u, 'CLAIM_L1');
  chain.mine(10);
  u = await refresh(user, u);
  assert.equal(u.stage, 'SETTLED');
  // During the outage the maker's own settlement cannot be concluded — and is not.
  m = await refresh(maker, m);
  assert.notEqual(m.stage, 'SETTLED');
  chain.l2Outage = false;
  m = await refresh(maker, m);
  assert.equal(m.stage, 'SETTLED');
});

test('maker disappears after the user funds L1: the user refunds L1 at its height (no trap)', async () => {
  const chain = new Chain();
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  let { user: u } = records('L1_TO_L2', user, maker);
  u = await step(user, u, 'FUND_L1');
  chain.mine(10);
  u = await refresh(user, u);
  assert.equal(u.stage, 'L1_FUNDED');
  const early = await pc.executeAction(u, 'REFUND_L1', user.ports);
  assert.equal(early.executed, false);
  chain.mine(720, 20);
  u = await step(user, u, 'REFUND_L1');
  u = await refresh(user, u);
  assert.equal(u.stage, 'L1_REFUNDED');
  assert.equal(pc.nextAction(u, { l2CurrentEpoch: chain.epoch, l1TipHeight: chain.tip }).action, 'NOTHING');
});

test('without an L1 executor wired in (a browser), L1 steps are refused with the companion as the remedy', async () => {
  const chain = new Chain();
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  const { user: u } = records('L1_TO_L2', user, maker);
  const { l1Execute: _drop, ...browserPorts } = user.ports;
  const r = await pc.executeAction(u, 'FUND_L1', browserPorts);
  assert.equal(r.executed, false);
  assert.equal(r.needs, 'L1_COMPANION');
  assert.equal(user.counters.l1Sends, 0);
});

test('the secret holder loses its secret: no claim, and BOTH parties still recover their funds', async () => {
  const chain = new Chain();
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L1_TO_L2', user, maker);
  u = await step(user, u, 'FUND_L1');
  m = shareL1Terms(u, m);
  chain.mine(10);
  m = await refresh(maker, m);
  m = await step(maker, m, 'FUND_L2');
  m = await refresh(maker, m);
  u = await refresh(user, { ...u, l2EscrowComponent: m.l2EscrowComponent });

  user.custody.clear(); // browser storage wiped, wallet restarted, whatever: the secret is gone
  const claim = await pc.executeAction(u, 'CLAIM_L2', user.ports);
  assert.equal(claim.executed, false);
  assert.match(claim.reason, /refundable/);
  assert.equal(chain.disclosed.size, 0, 'nothing was revealed');

  chain.mine(0, m.l2ExpiresAtEpoch - chain.epoch);
  m = await step(maker, m, 'REFUND_L2');
  m = await refresh(maker, m);
  assert.equal(m.stage, 'L2_REFUNDED');
  chain.mine(720);
  u = await refresh(user, u);
  u = await step(user, u, 'REFUND_L1');
  u = await refresh(user, u);
  assert.equal(u.stage, 'L1_REFUNDED');
});

test('a claim too close to L2 expiry is never sent, so the secret is never disclosed without the escrow', async () => {
  const chain = new Chain();
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L1_TO_L2', user, maker);
  u = await step(user, u, 'FUND_L1');
  m = shareL1Terms(u, m);
  chain.mine(10);
  m = await refresh(maker, m);
  m = await step(maker, m, 'FUND_L2');
  m = await refresh(maker, m);
  u = await refresh(user, { ...u, l2EscrowComponent: m.l2EscrowComponent });
  chain.mine(0, m.l2ExpiresAtEpoch - chain.epoch - 1); // one epoch before expiry
  const r = await pc.executeAction(u, 'CLAIM_L2', user.ports);
  assert.equal(r.executed, false);
  assert.equal(chain.disclosed.size, 0);
  assert.equal(user.counters.created, 0, 'the wallet was never even asked');
});

test('duplicate clicks and reloads resume the same wallet request instead of creating another', async () => {
  const chain = new Chain();
  const user = party(chain, 'user', { autoApprove: false });
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L2_TO_L1', user, maker);
  m = await step(maker, m, 'FUND_L1');
  u = shareL1Terms(m, u);
  chain.mine(10);
  u = await refresh(user, u);

  const first = await pc.executeAction(u, 'FUND_L2', user.ports);
  assert.equal(first.executed, true);
  assert.ok(first.awaitingApproval);
  // Reload: restore from storage, click again.
  const restored = pc.restoreSwap(user.saved.at(-1), { network: u.network, l2Account: u.l2Account });
  const second = await pc.executeAction(restored, 'FUND_L2', user.ports);
  assert.equal(second.awaitingApproval, first.awaitingApproval);
  assert.equal(user.counters.created, 1, 'exactly one wallet request exists');
  user.approveAll();
  const third = await pc.executeAction(second.record, 'FUND_L2', user.ports);
  assert.ok(third.transactionId);
  assert.equal(user.counters.created, 1);
  u = await refresh(user, third.record);
  assert.equal(u.pending, undefined);
  assert.equal(chain.escrows.size, 1, 'one escrow, not two');
  // Another action while a different one is pending is refused.
});

test('an ambiguous funding failure becomes UNKNOWN and is never blindly retried', async () => {
  const chain = new Chain();
  const user = party(chain, 'user', { walletThrows: true });
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L2_TO_L1', user, maker);
  m = await step(maker, m, 'FUND_L1');
  u = shareL1Terms(m, u);
  chain.mine(10);
  u = await refresh(user, u);
  const r = await pc.executeAction(u, 'FUND_L2', user.ports);
  assert.equal(r.executed, false);
  assert.equal(r.record.stage, 'UNKNOWN');
  const again = await pc.executeAction(r.record, 'FUND_L2', user.ports);
  assert.equal(again.executed, false);
  assert.match(again.reason, /could create a second escrow|still in flight|not the safe action/);
  assert.equal(user.counters.created, 1);
});

test('a reorganisation of the L1 output before L2 funding stops the L2 funder from committing', async () => {
  const chain = new Chain();
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L2_TO_L1', user, maker);
  m = await step(maker, m, 'FUND_L1');
  u = shareL1Terms(m, u);
  chain.mine(10);
  u = await refresh(user, u);
  assert.equal(u.stage, 'L1_FUNDED');
  chain.l1.get(u.l1OutputHashHex).present = false; // reorganised away
  const r = await pc.executeAction(u, 'FUND_L2', user.ports);
  assert.equal(r.executed, false);
  assert.equal(r.record.stage, 'L1_FUNDING_SUBMITTED');
  assert.equal(chain.escrows.size, 0);
});

test('L1 settlement is withdrawn if a reorganisation takes the claim back', async () => {
  const chain = new Chain();
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L2_TO_L1', user, maker);
  m = await step(maker, m, 'FUND_L1');
  u = shareL1Terms(m, u);
  chain.mine(10);
  u = await refresh(user, u);
  u = await step(user, u, 'FUND_L2');
  u = await refresh(user, u);
  m = await refresh(maker, { ...m, l2EscrowComponent: u.l2EscrowComponent });
  m = await step(maker, m, 'CLAIM_L2');
  u = await refresh(user, u);
  u = await step(user, u, 'CLAIM_L1');
  chain.mine(10);
  u = await refresh(user, u);
  assert.equal(u.stage, 'SETTLED');
  chain.l1.get(u.l1OutputHashHex).spent = null; // the claim is reorganised out
  u = await refresh(user, u);
  assert.equal(u.stage, 'PREIMAGE_REVEALED');
  assert.ok(u.warnings.some((w) => /reorganisation/.test(w)));
  assert.equal(pc.nextAction(u, { l2CurrentEpoch: chain.epoch, l1TipHeight: chain.tip }).action, 'CLAIM_L1');
});

test('settlement evidence: wrong ids, unrelated deposits, stale and duplicate observations', () => {
  const r = {
    swapId: 's', direction: 'L2_TO_L1', network: 'esmeralda@v049', stage: 'PREIMAGE_REVEALED', role: 'USER', l2Account: 'component_' + 'aa'.repeat(32),
    l1Address: 'a', counterpartyL2PublicKey: 'bb'.repeat(32), counterpartyL1Address: 'c', hashLockHex: 'cc'.repeat(32), l2ResourceAddress: RESOURCE,
    l2RawAmount: '1', l1MicroAmount: '1000000', l2ExpiresAtEpoch: 54, l1RefundHeight: 100720, l1OutputHashHex: '11'.repeat(32), l1ClaimTxId: 'mine',
    l1BaselineMicro: '0', updatedAtUnixMs: 1,
  };
  // An unrelated deposit raises the balance, but there is no claim evidence: not settled.
  assert.equal(pc.reconcileSettlement(r, { l1BalanceMicro: '5000000' }).stage, 'PREIMAGE_REVEALED');
  const ev = (o = {}) => ({ kind: 'L1_OUTPUT_CLAIMED', outputHashHex: '11'.repeat(32), spentBy: 'CLAIM', spendingTxId: 'mine', confirmations: 10, ...o });
  assert.equal(pc.confirmSettlement(r, ev({ spendingTxId: 'someone-else' })).outcome, 'REJECTED');
  assert.equal(pc.confirmSettlement(r, ev({ outputHashHex: '22'.repeat(32) })).outcome, 'REJECTED');
  assert.equal(pc.confirmSettlement(r, ev({ spentBy: 'REFUND' })).outcome, 'REJECTED');
  assert.equal(pc.confirmSettlement(r, ev({ confirmations: 9 })).record.stage, 'PREIMAGE_REVEALED');
  const settled = pc.confirmSettlement(r, ev()).record;
  assert.equal(settled.stage, 'SETTLED');
  assert.strictEqual(pc.confirmSettlement(settled, ev()).record, settled, 'a duplicate observation changes nothing');
  // The L2 side of the same trade belongs to the other party and cannot settle this one.
  assert.equal(pc.confirmSettlement(r, { kind: 'L2_ESCROW_CLAIMED', escrowComponent: 'x', escrowStatus: 'Claimed', escrowClaimantPublicKeyHex: 'bb', claimTxId: 'mine', claimTxStatus: 'COMMITTED' }).outcome, 'REJECTED');
  // With evidence attached, the balance cross-check may now also confirm.
  assert.equal(pc.reconcileSettlement({ ...r, settlementEvidence: { kind: 'L1_OUTPUT_CLAIMED', transactionId: 'mine' } }, { l1BalanceMicro: '1000000' }).stage, 'SETTLED');

  const l2 = { ...r, direction: 'L1_TO_L2', l2EscrowComponent: 'component_' + 'ee'.repeat(32), l2ClaimTxId: 'claim-1', ownL2PublicKey: 'aa'.repeat(32), stage: 'BOTH_FUNDED' };
  const l2ev = (o = {}) => ({ kind: 'L2_ESCROW_CLAIMED', escrowComponent: l2.l2EscrowComponent, escrowStatus: 'Claimed', escrowClaimantPublicKeyHex: 'aa'.repeat(32), claimTxId: 'claim-1', claimTxStatus: 'COMMITTED', ...o });
  for (const bad of [{ claimTxId: 'other' }, { escrowStatus: 'Funded' }, { escrowStatus: 'Refunded' }, { claimTxStatus: 'REJECTED' }, { claimTxStatus: 'UNKNOWN' }, { escrowComponent: 'component_' + 'ff'.repeat(32) }, { escrowClaimantPublicKeyHex: 'bb'.repeat(32) }]) {
    assert.equal(pc.confirmSettlement(l2, l2ev(bad)).outcome, 'REJECTED', JSON.stringify(bad));
  }
  assert.equal(pc.confirmSettlement(l2, l2ev()).record.stage, 'SETTLED');
});

// ---------------------------------------------------------------------------------------------
// Instruction builders
// ---------------------------------------------------------------------------------------------

test('escrow calls: exact instructions, and every refusal happens before the secret is used', async () => {
  const own = 'aa'.repeat(32);
  const fund = pc.buildEscrowFund({ templateAddress: 'template_' + TEMPLATE, accountAddress: 'component_' + '01'.repeat(32), resourceAddress: RESOURCE, amountRaw: '5', hashLockHex: 'cc'.repeat(32), claimantPublicKeyHex: 'bb'.repeat(32), ownPublicKeyHex: own, expiresAtEpoch: 60, counterpartyLeg: '11'.repeat(32), currentEpoch: 50 });
  assert.equal(fund.instructions[1].templateAddress, TEMPLATE);
  assert.deepEqual(fund.instructions[1].argTypes, ['Bucket', 'Hash32', 'PublicKey', 'u64', 'String']);
  assert.throws(() => pc.buildEscrowFund({ ...{ templateAddress: TEMPLATE, accountAddress: 'component_' + '01'.repeat(32), resourceAddress: RESOURCE, amountRaw: '5', hashLockHex: 'cc'.repeat(32), counterpartyLeg: 'x', currentEpoch: 50, expiresAtEpoch: 60 }, claimantPublicKeyHex: own, ownPublicKeyHex: own }), /counterparty, not you/);
  assert.throws(() => pc.buildEscrowFund({ templateAddress: TEMPLATE, accountAddress: 'component_' + '01'.repeat(32), resourceAddress: RESOURCE, amountRaw: '5', hashLockHex: 'cc'.repeat(32), claimantPublicKeyHex: 'bb'.repeat(32), ownPublicKeyHex: own, expiresAtEpoch: 52, counterpartyLeg: 'x', currentEpoch: 50 }), /no safe epoch/);

  const pre = 'a1'.repeat(32);
  const escrow = { component: 'component_' + 'ee'.repeat(32), templateAddress: TEMPLATE, resourceAddress: RESOURCE, amountRaw: '5', balanceRaw: '5', hashLockHex: sha(pre), claimantPublicKeyHex: own, funderPublicKeyHex: 'bb'.repeat(32), expiresAtEpoch: 60, counterpartyLeg: 'x', status: 'Funded' };
  const expected = { hashLockHex: sha(pre), amountRaw: '5', resourceAddress: RESOURCE };
  const claim = await pc.buildEscrowClaim({ escrow, accountAddress: 'component_' + '01'.repeat(32), ownPublicKeyHex: own, currentEpoch: 50, expected }, pre);
  assert.ok(!JSON.stringify({ escrow, expected }).includes(pre), 'the secret is never a field of the input');
  assert.equal(claim.revealsSecret, true);
  assert.deepEqual(claim.instructions[0].argTypes, ['Bytes']);
  const refuse = (over, re, secret = pre) => assert.rejects(pc.buildEscrowClaim({ escrow, accountAddress: 'component_' + '01'.repeat(32), ownPublicKeyHex: own, currentEpoch: 50, expected, ...over }, secret), re);
  await refuse({}, /does not open/, 'b2'.repeat(32));
  await refuse({ escrow: { ...escrow, claimantPublicKeyHex: 'cc'.repeat(32) } }, /different claimant/);
  await refuse({ escrow: { ...escrow, status: 'Claimed' } }, /nothing to claim/);
  await refuse({ currentEpoch: 59 }, /too close/);
  await refuse({ escrow: { ...escrow, amountRaw: '4', balanceRaw: '4' } }, /agreed asset and amount/);

  assert.throws(() => pc.buildEscrowRefund({ escrow: { ...escrow, funderPublicKeyHex: own }, accountAddress: 'component_' + '01'.repeat(32), ownPublicKeyHex: own, currentEpoch: 59 }), /refunds from epoch 60/);
  assert.throws(() => pc.buildEscrowRefund({ escrow, accountAddress: 'component_' + '01'.repeat(32), ownPublicKeyHex: own, currentEpoch: 60 }), /Only the funder/);
  const refund = pc.buildEscrowRefund({ escrow: { ...escrow, funderPublicKeyHex: own }, accountAddress: 'component_' + '01'.repeat(32), ownPublicKeyHex: own, currentEpoch: 60 });
  assert.equal(refund.instructions[0].method, 'refund');
});

// ---------------------------------------------------------------------------------------------
// Witness recovery and sealed custody
// ---------------------------------------------------------------------------------------------

test('witness recovery: durable sources first, every candidate verified, outages tolerated', async () => {
  const pre = 'c3'.repeat(32);
  const lock = sha(pre);
  const p = (source, value) => ({ source, candidate: async () => { if (value instanceof Error) throw value; return value; } });
  let r = await pc.recoverRevealedWitness(lock, [p('TRANSACTION_BODY', pre), p('ESCROW_STATE', new Error('indexer down')), p('LOCAL_REVEALED_CACHE', 'd4'.repeat(32))]);
  assert.equal(r.ok, true);
  assert.equal(r.source, 'TRANSACTION_BODY');
  assert.deepEqual(r.attempts.map((a) => a.outcome), ['UNREACHABLE', 'MISMATCH', 'VERIFIED']);
  r = await pc.recoverRevealedWitness(lock, [p('ESCROW_STATE', undefined), p('TRANSACTION_BODY', 'zz')]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.attempts.map((a) => a.outcome), ['NONE', 'MALFORMED']);

  const store = new Map();
  const cache = new pc.RevealedWitnessCache({ getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }, 'esmeralda');
  const escrow = { component: 'component_' + 'ee'.repeat(32), hashLockHex: lock, status: 'Funded', revealedPreimageHex: pre };
  assert.equal(await cache.remember(escrow), false, 'an unrevealed (still funded) escrow is never cached');
  assert.equal(await cache.remember({ ...escrow, status: 'Claimed', revealedPreimageHex: 'd4'.repeat(32) }), false, 'a wrong preimage is never cached');
  assert.equal(await cache.remember({ ...escrow, status: 'Claimed' }), true);
  assert.equal(await cache.recall(lock), pre);
  for (const [k, v] of store) store.set(k, v.replace(pre, 'd4'.repeat(32)));
  assert.equal(await cache.recall(lock), undefined, 'a tampered cache entry is treated as absent');
});

test('sealed custody: round trip, wrong passphrase, wrong trade, and no plaintext at rest', async () => {
  const pre = 'e5'.repeat(32);
  const lock = sha(pre);
  const binding = { network: 'esmeralda', swapId: 'trade-9', account: 'component_' + 'aa'.repeat(32) };
  const sealed = await pc.sealSecret({ preimageHex: pre, hashLockHex: lock, binding, passphrase: 'correct horse battery' });
  assert.ok(!JSON.stringify(sealed).includes(pre));
  assert.equal(sealed.iterations, pc.SEAL_ITERATIONS);
  assert.equal(await pc.openSealedSecret(sealed, 'correct horse battery', { ...binding, hashLockHex: lock }), pre);
  await assert.rejects(pc.openSealedSecret(sealed, 'wrong horse battery!', { ...binding, hashLockHex: lock }), pc.SealedSecretError);
  await assert.rejects(pc.openSealedSecret(sealed, 'correct horse battery', { ...binding, swapId: 'trade-10', hashLockHex: lock }), pc.SealedSecretError);
  await assert.rejects(pc.sealSecret({ preimageHex: 'f6'.repeat(32), hashLockHex: lock, binding, passphrase: 'correct horse battery' }), /does not open/);
  await assert.rejects(pc.sealSecret({ preimageHex: pre, hashLockHex: lock, binding, passphrase: 'short' }), /at least 12/);
  await assert.rejects(pc.sealSecret({ preimageHex: pre, hashLockHex: lock, binding, passphrase: 'correct horse battery', iterations: 1000 }), /at least/);
});

test('the 10-confirmation policy fits inside every deadline on both networks, after the worst sync gap', () => {
  for (const network of ['esmeralda', 'mainnet']) {
    const b = pc.deadlineBudget(network);
    assert.equal(b.ok, true, b.problems.join(' '));
    assert.equal(b.confirmationSeconds, 10 * b.l1BlockSeconds);
    assert.ok(b.l2Spend.remainingToClaim >= b.l2EpochSeconds, `${network}: at least one whole epoch remains to claim L2`);
    assert.ok(b.marginSpend.slack > b.confirmationSeconds, `${network}: the claim margin holds the L1 claim to depth with room to spare`);
    // The pieces add up exactly: nothing is double-counted or left out.
    assert.equal(b.l2Spend.awaitConfirmations + b.l2Spend.fundL2AndFinalise + b.l2Spend.claimSafety + b.l2Spend.remainingToClaim, b.l2WindowSeconds);
    assert.equal(b.marginSpend.observeReveal + b.marginSpend.l1ClaimToDepth + b.marginSpend.slack, b.marginSpend.margin);
  }
});

test('a browser funds L2 against the companion\'s recorded tip only while it is fresh, and only biased upward', async () => {
  const chain = new Chain();
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L2_TO_L1', user, maker);
  m = await step(maker, m, 'FUND_L1');
  u = shareL1Terms(m, u);
  chain.mine(10);
  // The user's COMPANION reads L1 (and records the tip); the user's BROWSER then has no L1 port.
  u = await refresh(user, u);
  assert.equal(u.stage, 'L1_FUNDED');
  assert.deepEqual(u.l1TipObservation, { height: chain.tip, atUnixMs: 1_000 });
  const { l1: _l1, l1Execute: _x, ...browser } = user.ports;

  assert.equal(pc.conservativeL1TipEstimate(u, 1_000), chain.tip + 2, 'margin applied even at age zero');
  // 60s at 30s blocks is 2 blocks at the target rate; the estimate assumes the chain could run
  // at L1_TIP_SPEED_FACTOR times that, because a tip estimate that is too LOW is the dangerous
  // direction (it makes the refund height look further away than it is).
  assert.equal(pc.conservativeL1TipEstimate(u, 1_000 + 60_000), chain.tip + 2 * pc.L1_TIP_SPEED_FACTOR + 2);
  assert.ok(pc.L1_TIP_SPEED_FACTOR >= 2);
  assert.equal(pc.conservativeL1TipEstimate(u, 1_000 + pc.L1_TIP_OBSERVATION_MAX_AGE_MS + 1), undefined, 'stale reads are not used');
  assert.equal(pc.conservativeL1TipEstimate({ ...u, l1TipObservation: undefined }, 1_000), undefined);

  const stale = await pc.executeAction(u, 'FUND_L2', { ...browser, now: () => 1_000 + pc.L1_TIP_OBSERVATION_MAX_AGE_MS + 1, l1TipEstimate: (r) => pc.conservativeL1TipEstimate(r, 1_000 + pc.L1_TIP_OBSERVATION_MAX_AGE_MS + 1) });
  assert.equal(stale.executed, false, 'no fresh L1 tip, no funding');
  assert.equal(chain.escrows.size, 0);
  // An extrapolation is allowed for DISPLAY for half an hour, but committing a leg needs a
  // reading from the last few minutes: beyond that the uncertainty exceeds the margin.
  const justPastFunding = 1_000 + pc.L1_TIP_FUNDING_MAX_AGE_MS + 1;
  const tooOldToCommit = await pc.executeAction(u, 'FUND_L2', { ...browser, now: () => justPastFunding, l1TipEstimate: (r) => pc.conservativeL1TipEstimate(r, justPastFunding) });
  assert.equal(tooOldToCommit.executed, false);
  assert.match(tooOldToCommit.reason, /extrapolated from a reading/);
  assert.equal(chain.escrows.size, 0);
  assert.ok(pc.L1_TIP_FUNDING_MAX_AGE_MS < pc.L1_TIP_OBSERVATION_MAX_AGE_MS);
  const fresh = await pc.executeAction(u, 'FUND_L2', { ...browser, l1TipEstimate: (r) => pc.conservativeL1TipEstimate(r, 1_000) });
  assert.equal(fresh.executed, true, fresh.reason);
  assert.equal(chain.escrows.size, 1);
});

// ---------------------------------------------------------------------------------------------
// L1 amount verification: a Minotari amount is a commitment, so it must be PROVEN
// ---------------------------------------------------------------------------------------------

const AGREED = '2000000';
const verdict = (over = {}) => pc.verifyL1FundedAmount({ agreedMicro: AGREED, observed: {}, verifyOpening: toyOpen, ...over });

test('amount: a consensus-enforced minimum value promise at or above the agreed amount proves the leg', () => {
  const ok = verdict({ observed: { minimumValuePromiseMicro: AGREED } });
  assert.equal(ok.verified, true);
  assert.equal(ok.basis, 'MINIMUM_VALUE_PROMISE');
  assert.match(ok.reason, /binds that promise to this exact commitment/);
  assert.equal(verdict({ observed: { minimumValuePromiseMicro: '2000001' } }).verified, true, 'a larger promise still covers it');
});

test('amount: underfunding is refused, by promise and by opening alike', () => {
  const short = verdict({ observed: { minimumValuePromiseMicro: '1999999' } });
  assert.equal(short.verified, false);
  assert.match(short.reason, /below the 2000000 agreed/);
  assert.match(short.remedy, /Do not fund your side/);

  const mask = 'aa'.repeat(32);
  const commitmentHex = toyCommit(mask, '1999999');
  const open = verdict({ observed: { commitmentHex }, evidence: { kind: 'COMMITMENT_OPENING', commitmentHex, valueMicro: '1999999', maskHex: mask } });
  assert.equal(open.verified, false);
  assert.match(open.reason, /holds 1999999 µXTM, below the 2000000 agreed/);
});

test('amount: a valid opening of the agreed amount proves the leg; a false amount cannot', () => {
  const mask = 'bb'.repeat(32);
  const commitmentHex = toyCommit(mask, AGREED);
  const ok = verdict({ observed: { commitmentHex }, evidence: { kind: 'COMMITMENT_OPENING', commitmentHex, valueMicro: AGREED, maskHex: mask } });
  assert.equal(ok.verified, true);
  assert.equal(ok.basis, 'COMMITMENT_OPENING');

  // The maker claims a larger amount than the commitment actually holds: the opening fails.
  const lie = verdict({ observed: { commitmentHex }, evidence: { kind: 'COMMITMENT_OPENING', commitmentHex, valueMicro: '9000000', maskHex: mask } });
  assert.equal(lie.verified, false);
  assert.match(lie.reason, /do not open this output's commitment, so the claimed amount is false/);
  // A different mask for the right value fails too.
  assert.equal(verdict({ observed: { commitmentHex }, evidence: { kind: 'COMMITMENT_OPENING', commitmentHex, valueMicro: AGREED, maskHex: 'cc'.repeat(32) } }).verified, false);
});

test('amount: a substituted commitment is refused even when the opening is internally valid', () => {
  const mask = 'dd'.repeat(32);
  const theirs = toyCommit(mask, '9000000'); // a real, well-funded output — but a DIFFERENT one
  const ours = toyCommit('ee'.repeat(32), AGREED);
  const swapped = verdict({ observed: { commitmentHex: ours }, evidence: { kind: 'COMMITMENT_OPENING', commitmentHex: theirs, valueMicro: '9000000', maskHex: mask } });
  assert.equal(swapped.verified, false);
  assert.match(swapped.reason, /not the .* this output carries on chain/);
  // And with no chain-read commitment at all there is nothing to check an opening against.
  assert.equal(verdict({ evidence: { kind: 'COMMITMENT_OPENING', commitmentHex: ours, valueMicro: AGREED, maskHex: 'ee'.repeat(32) } }).verified, false);
});

test('amount: malformed evidence, and a missing verifier, are refusals rather than guesses', () => {
  const mask = 'ff'.repeat(32);
  const commitmentHex = toyCommit(mask, AGREED);
  const base = { observed: { commitmentHex } };
  const bad = (over) => verdict({ ...base, evidence: { kind: 'COMMITMENT_OPENING', commitmentHex, valueMicro: AGREED, maskHex: mask, ...over } });
  for (const over of [{ maskHex: 'zz'.repeat(32) }, { maskHex: 'ab' }, { maskHex: '' }, { valueMicro: '-1' }, { valueMicro: '1.5' }, { valueMicro: '1e6' }, { valueMicro: '' }, { kind: 'TRUST_ME' }]) {
    assert.equal(bad(over).verified, false, JSON.stringify(over));
  }
  // No verifier available (a browser): an unchecked opening is just a claim.
  const noVerifier = pc.verifyL1FundedAmount({ agreedMicro: AGREED, observed: base.observed, evidence: { kind: 'COMMITMENT_OPENING', commitmentHex, valueMicro: AGREED, maskHex: mask } });
  assert.equal(noVerifier.verified, false);
  assert.match(noVerifier.reason, /No commitment-opening verifier is available/);
  // A verifier that throws is a refusal, not a crash.
  assert.equal(pc.verifyL1FundedAmount({ agreedMicro: AGREED, observed: base.observed, evidence: { kind: 'COMMITMENT_OPENING', commitmentHex, valueMicro: AGREED, maskHex: mask }, verifyOpening: () => { throw new Error('wasm not loaded'); } }).verified, false);
  // Nothing offered at all — today's stock wallet — names the one-line upstream fix.
  const none = verdict({});
  assert.equal(none.verified, false);
  assert.match(none.reason, /carries no minimum value promise/);
  assert.match(none.remedy, /UPSTREAM_MINIMUM_VALUE_PROMISE_PATCH/);
  assert.match(pc.UPSTREAM_MINIMUM_VALUE_PROMISE_PATCH, /with_minimum_value_promise\(amount\)/);
});

test('amount: with no proof the L2 leg is never funded, and the trade is held at submitted', async () => {
  const chain = new Chain();
  chain.amountMode = 'NONE'; // today's stock wallet: nothing on chain says what the output holds
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L2_TO_L1', user, maker);
  m = await step(maker, m, 'FUND_L1');
  u = shareL1Terms(m, u);
  chain.mine(10);
  u = await refresh(user, u);
  assert.equal(u.stage, 'L1_FUNDING_SUBMITTED', 'an unproven amount never reaches L1_FUNDED');
  assert.equal(u.l1AmountProof, undefined);
  const r = await pc.executeAction(u, 'FUND_L2', user.ports);
  assert.equal(r.executed, false);
  assert.equal(chain.escrows.size, 0, 'nothing was committed against an unproven leg');

  // The funder's own side is unaffected: it knows its own amount and can still recover.
  m = await refresh(maker, m);
  assert.equal(m.stage, 'L1_FUNDED');
  chain.mine(720, 20);
  m = await step(maker, m, 'REFUND_L1');
  assert.equal((await refresh(maker, m)).stage, 'L1_REFUNDED');
});

test('amount: an opening supplied by the maker is accepted only because it is checked', async () => {
  const chain = new Chain();
  chain.amountMode = 'NONE';
  chain.openingFor = (o) => ({ kind: 'COMMITMENT_OPENING', commitmentHex: o.commitment, valueMicro: o.amount, maskHex: o.mask });
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L2_TO_L1', user, maker);
  m = await step(maker, m, 'FUND_L1');
  u = shareL1Terms(m, u);
  chain.mine(10);
  u = await refresh(user, u);
  assert.equal(u.stage, 'L1_FUNDED');
  assert.equal(u.l1AmountProof.basis, 'COMMITMENT_OPENING');
  assert.equal(u.l1AmountProof.agreedMicro, u.l1MicroAmount);

  // The same maker lying about the value is caught, and the trade falls back to unproven.
  chain.openingFor = (o) => ({ kind: 'COMMITMENT_OPENING', commitmentHex: o.commitment, valueMicro: '9000000', maskHex: o.mask });
  const lied = await pc.applyL1Observation(u, chain.observe(u.l1OutputHashHex), 2_000, toyOpen);
  assert.equal(lied.record.stage, 'L1_FUNDING_SUBMITTED');
  assert.equal(lied.record.l1AmountProof, undefined, 'a stale proof is dropped, never carried forward');
  assert.match(lied.note, /claimed amount is false/);
});

test('amount: a proof for the wrong output, the wrong figure, or a stale reading cannot fund L2', async () => {
  const chain = new Chain();
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L2_TO_L1', user, maker);
  m = await step(maker, m, 'FUND_L1');
  u = shareL1Terms(m, u);
  chain.mine(10);
  u = await refresh(user, u);
  assert.equal(u.stage, 'L1_FUNDED');
  const { l1: _l1, l1Execute: _x, ...browser } = user.ports;
  const browserPorts = { ...browser, l1TipEstimate: (r) => pc.conservativeL1TipEstimate(r, nowMs()) };

  const forged = [
    ['a different output', { ...u, l1AmountProof: { ...u.l1AmountProof, outputHashHex: 'ab'.repeat(32) } }],
    ['a smaller agreed figure', { ...u, l1AmountProof: { ...u.l1AmountProof, agreedMicro: '1', atLeastMicro: '1' } }],
  ];
  for (const [what, record] of forged) {
    const r = await pc.executeAction(record, 'FUND_L2', browserPorts);
    assert.equal(r.executed, false, what);
    assert.equal(chain.escrows.size, 0, what);
  }
  // Fresh, matching and recent: this one proceeds.
  assert.equal((await pc.executeAction(u, 'FUND_L2', browserPorts)).executed, true);

  // The same record half an hour later is stale: an output can be spent or reorganised away.
  const chain2 = new Chain();
  const user2 = party(chain2, 'user');
  const maker2 = party(chain2, 'maker');
  let { user: u2, maker: m2 } = records('L2_TO_L1', user2, maker2);
  m2 = await step(maker2, m2, 'FUND_L1');
  u2 = shareL1Terms(m2, u2);
  chain2.mine(10);
  u2 = await refresh(user2, u2);
  const { l1: _a, l1Execute: _b, ...browser2 } = user2.ports;
  NOW = 1_000 + pc.L1_EVIDENCE_MAX_AGE_MS + 1;
  try {
    const stale = await pc.executeAction(u2, 'FUND_L2', { ...browser2, l1TipEstimate: (r) => pc.conservativeL1TipEstimate(r, nowMs()) });
    assert.equal(stale.executed, false);
    assert.equal(chain2.escrows.size, 0);
  } finally {
    NOW = 1_000;
  }
});

test('an imported companion record may report L1 and nothing else', async () => {
  const chain = new Chain();
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L2_TO_L1', user, maker);
  m = await step(maker, m, 'FUND_L1');
  chain.mine(10);
  // What the companion would hand back: the same trade, with the L1 side observed.
  const fromCompanion = await refresh(user, shareL1Terms(m, u));
  assert.equal(fromCompanion.stage, 'L1_FUNDED');

  // A file cannot START a trade, however well-formed it looks.
  assert.equal(pc.mergeCompanionRecord(undefined, fromCompanion).ok, false);
  assert.match(pc.mergeCompanionRecord(undefined, fromCompanion).reason, /cannot start a trade/);

  // The browser's own QUOTED record carries the invitation's terms (the deadlines and both
  // amounts); only the L1 OBSERVATIONS are missing, because a browser cannot read Minotari.
  const quoted = { ...u, l2ExpiresAtEpoch: m.l2ExpiresAtEpoch, l1RefundHeight: m.l1RefundHeight };
  const merged = pc.mergeCompanionRecord(quoted, fromCompanion);
  assert.equal(merged.ok, true, merged.reason);
  assert.equal(merged.record.stage, 'L1_FUNDED');
  assert.equal(merged.record.l1OutputHashHex, fromCompanion.l1OutputHashHex);
  assert.equal(merged.record.l1AmountProof.atLeastMicro, u.l1MicroAmount);

  // The hash lock lives in the L1 output's own script, so a companion reading may supply one the
  // browser does not have yet — but never replace one it does.
  assert.equal(merged.record.hashLockHex, fromCompanion.hashLockHex);
  const bound = pc.mergeCompanionRecord({ ...quoted, hashLockHex: 'ab'.repeat(32) }, fromCompanion);
  assert.equal(bound.ok, false);
  assert.match(bound.reason, /disagrees with this trade about hashLockHex/);

  // Every tampered term is refused outright, and nothing is partially applied.
  for (const [field, value] of [
    ['l1MicroAmount', '1'],
    ['l2RawAmount', '999999999'],
    ['counterpartyL2PublicKey', 'cd'.repeat(32)],
    ['l2ExpiresAtEpoch', 9999],
    ['network', 'esmeralda@v048'],
    ['swapId', 'someone-elses-trade'],
    ['direction', 'L1_TO_L2'],
    ['role', 'MAKER'],
  ]) {
    const bad = pc.mergeCompanionRecord(quoted, { ...fromCompanion, [field]: value });
    assert.equal(bad.ok, false, field);
    assert.match(bad.reason, /disagrees with this trade/);
  }

  // A proof for a different output, a different figure, or a short amount is refused.
  for (const over of [
    { outputHashHex: 'ef'.repeat(32) },
    { agreedMicro: '1' },
    { atLeastMicro: '1' },
    { basis: 'TRUST_ME' },
  ]) {
    const bad = pc.mergeCompanionRecord(quoted, { ...fromCompanion, l1AmountProof: { ...fromCompanion.l1AmountProof, ...over } });
    assert.equal(bad.ok, false, JSON.stringify(over));
    assert.match(bad.reason, /not about this trade/);
  }
  // A file naming a different L1 output than the trade is already bound to is refused.
  assert.equal(pc.mergeCompanionRecord(merged.record, { ...fromCompanion, l1OutputHashHex: 'ab'.repeat(32), l1AmountProof: undefined }).ok, false);

  // A claimed settlement with no evidence of this client's own L1 claim is never adopted.
  const faked = pc.mergeCompanionRecord(merged.record, { ...fromCompanion, stage: 'SETTLED', l1ClaimTxId: undefined, settlementEvidence: undefined });
  assert.notEqual(faked.ok === true ? faked.record.stage : 'refused', 'SETTLED', 'a file cannot declare a trade settled');

  // And the merged record still cannot fund L2 on an L2 claim the file asserted.
  const lying = { ...fromCompanion, stage: 'SETTLED', l2ClaimTxId: 'not-mine', settlementEvidence: { kind: 'L2_ESCROW_CLAIMED', transactionId: 'not-mine' } };
  const l2Claim = pc.mergeCompanionRecord(merged.record, lying);
  assert.equal(l2Claim.ok === true ? l2Claim.record.settlementEvidence : undefined, undefined, 'an L2 settlement claim is never taken from a file');
});

// ---------------------------------------------------------------------------------------------
// Atomicity under failure: a claim that DISCLOSES the secret without COMMITTING
// ---------------------------------------------------------------------------------------------
//
// The question is not whether this can happen — a claim carries its preimage in the transaction
// body, so a rejected, dropped or late claim discloses it — but what the protocol does next. These
// tests pin both halves of the honest answer: the client keeps claiming while consensus can still
// accept it, and if nothing commits in time the loss DOES happen. That second test exists to stop
// anyone describing the margin as a guarantee.

/** Both legs funded, from the L1 funder's (secret holder's) side. */
async function bothFunded(chain, opts = {}) {
  const user = party(chain, 'user', opts.user);
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L1_TO_L2', user, maker);
  u = await step(user, u, 'FUND_L1');
  m = shareL1Terms(u, m);
  chain.mine(10);
  m = await refresh(maker, m);
  m = await step(maker, m, 'FUND_L2');
  m = await refresh(maker, m);
  u = await refresh(user, { ...u, l2EscrowComponent: m.l2EscrowComponent });
  assert.equal(u.stage, 'BOTH_FUNDED');
  return { user, maker, u, m };
}

test('atomicity: a claim rejected AFTER disclosing the secret is retried at once — even inside the pre-disclosure margin', async () => {
  const chain = new Chain();
  const { user, maker, u: u0, m } = await bothFunded(chain);
  chain.failClaims = 1; // e.g. the fee could not be paid: rejected, but the body carried the preimage
  const first = await pc.executeAction(u0, 'CLAIM_L2', user.ports);
  assert.equal(first.executed, true);
  assert.equal(chain.disclosed.size, 1, 'the secret is now public');
  let u = await refresh(user, first.record);
  assert.equal(u.pending, undefined, 'the rejection is seen and the request cleared');
  assert.equal(u.revealAttempt.attempts, 1, 'the disclosure was recorded before the wallet was asked, and survives the rejection');

  // Time passes into the last epoch: BEFORE disclosure this is "too close to claim, wait".
  chain.mine(0, m.l2ExpiresAtEpoch - chain.epoch - 1);
  assert.equal(chain.epoch, m.l2ExpiresAtEpoch - 1);
  const fresh = pc.nextAction({ ...u, revealAttempt: undefined }, { l2CurrentEpoch: chain.epoch, l1TipHeight: chain.tip });
  assert.equal(fresh.action, 'WAIT', 'control: with no disclosure, the margin holds the claim back');
  const verdict = (await pc.refreshSwap(u, user.ports));
  assert.equal(pc.assessSwap(u, verdict.position).action, 'CLAIM_L2', 'after disclosure, holding back can only guarantee the loss');

  const retry = await pc.executeAction(u, 'CLAIM_L2', user.ports);
  assert.equal(retry.executed, true, retry.reason);
  u = await refresh(user, retry.record);
  assert.equal(u.stage, 'SETTLED');
  assert.equal(u.revealAttempt.attempts, 2);
  // The counterparty therefore can NOT also refund L2: the escrow is claimed.
  chain.mine(0, 2);
  const refund = await pc.executeAction(await refresh(maker, m), 'REFUND_L2', maker.ports);
  assert.equal(refund.executed, false);
  assert.equal(chain.escrows.get(m.l2EscrowComponent).status, 'Claimed');
});

test('atomicity, the honest limit: if no claim commits before expiry, the counterparty CAN take both legs', async () => {
  // Not a guarantee this protocol has. It is prevented only by some claim committing in time,
  // which is a liveness assumption about L2 and the secret holder's wallet — never cryptography.
  const chain = new Chain();
  const { user, maker, u: u0, m } = await bothFunded(chain);
  chain.failClaims = 1000; // every claim fails: an L2 outage, an unfunded fee account, a wallet that never signs
  let u = u0;
  for (let i = 0; i < 3; i += 1) {
    const r = await pc.executeAction(u, 'CLAIM_L2', user.ports);
    u = await refresh(user, r.record);
    chain.mine(0, 1);
  }
  while (chain.epoch < m.l2ExpiresAtEpoch) chain.mine(0, 1);
  u = await refresh(user, u);
  const v = pc.assessSwap(u, (await pc.refreshSwap(u, user.ports)).position);
  assert.notEqual(v.action, 'CLAIM_L2', 'expired: a claim can no longer commit');
  assert.match(v.reason, /disclosed/);

  // An ADVERSARIAL counterparty reads the preimage from the rejected transaction body ...
  const leaked = [...chain.disclosed][0];
  const out = chain.l1.get(u.l1OutputHashHex);
  // ... refunds its own L2 escrow, and claims the L1 output before the refund height.
  const m2 = await refresh(maker, m);
  const refund = await pc.executeAction(m2, 'REFUND_L2', maker.ports);
  assert.equal(refund.executed, true, refund.reason);
  assert.ok(chain.tip < out.refundHeight, 'the L1 refund is not yet open');
  const stolen = chain.claimL1(maker.l1Address, u.l1OutputHashHex, leaked);
  assert.equal(stolen.results.is_success, true, 'the loss is real: both legs went to the counterparty');
  assert.equal(chain.escrows.get(m.l2EscrowComponent).status, 'Refunded');
});

test('atomicity: an ambiguous claim is never frozen as UNKNOWN — the secret may be out and the deadline is running', async () => {
  const chain = new Chain();
  const { user, u } = await bothFunded(chain);
  const flaky = { ...user.ports, l2Wallet: { ...user.ports.l2Wallet, async submitEscrowCall() { chain.disclosed.add('maybe'); throw new Error('transport reset'); } } };
  const r = await pc.executeAction(u, 'CLAIM_L2', flaky);
  assert.equal(r.executed, false);
  assert.notEqual(r.record.stage, 'UNKNOWN');
  assert.equal(r.record.revealAttempt.attempts, 1, 'recorded as a disclosure before the wallet was asked');
  assert.match(r.reason, /claim again at once/);
  const again = await pc.executeAction(r.record, 'CLAIM_L2', user.ports);
  assert.equal(again.executed, true, again.reason);
  assert.equal((await refresh(user, again.record)).stage, 'SETTLED');

  // A FUNDING stays frozen: a second one would be a second escrow (see the UNKNOWN test above).
  // And a legacy record frozen as UNKNOWN by an older build, with a disclosure, is unfrozen too.
  const legacy = { ...r.record, stage: 'UNKNOWN', pending: undefined };
  assert.equal(pc.nextAction(legacy, { l2CurrentEpoch: chain.epoch, l1TipHeight: chain.tip }).action, 'CLAIM_L2');
});

test('atomicity: a claim the network never saw is resent only after the grace period, so a second click still resumes', async () => {
  const chain = new Chain();
  const { user, u: u0 } = await bothFunded(chain);
  // The wallet says SUBMITTED, but the transaction never reached the network (dropped).
  const dropping = { ...user.ports, l2Wallet: { async submitEscrowCall() { user.counters.created += 1; return { status: 'SUBMITTED', transactionId: 'l2tx-dropped', requestId: 'req-dropped' }; }, async resume() { return { status: 'SUBMITTED', transactionId: 'l2tx-dropped', requestId: 'req-dropped' }; } } };
  const first = await pc.executeAction(u0, 'CLAIM_L2', dropping);
  assert.equal(first.executed, true);
  const soon = await pc.executeAction(first.record, 'CLAIM_L2', dropping);
  assert.equal(soon.transactionId, 'l2tx-dropped', 'inside the grace period the same request is resumed');
  assert.equal(user.counters.created, 1);
  const before = NOW;
  NOW += pc.SPEND_RESUBMIT_AFTER_MS + 1;
  try {
    const later = await pc.executeAction(soon.record, 'CLAIM_L2', user.ports);
    assert.equal(later.executed, true, later.reason);
    assert.equal((await refresh(user, later.record)).stage, 'SETTLED', 'a dropped claim is replaced, not waited on forever');
  } finally {
    NOW = before;
  }
});

test('atomicity: a lagging indexer cannot make the FIRST disclosure look earlier than it is', async () => {
  const chain = new Chain();
  const { user, u, m } = await bothFunded(chain);
  chain.mine(0, m.l2ExpiresAtEpoch - chain.epoch - 1); // truly one epoch before expiry: too close
  chain.indexerLag = 2; // the indexer still reports two epochs ago: room to claim, apparently
  const fresh = await pc.refreshSwap(u, user.ports);
  assert.equal(fresh.position.l2CurrentEpoch, chain.epoch, 'the L1 tip sets the epoch validators are really in');
  assert.equal(fresh.position.l2IndexerEpoch, chain.epoch - 2);
  assert.ok(fresh.notes.some((n) => /indexer is behind/.test(n)));
  const r = await pc.executeAction(u, 'CLAIM_L2', user.ports);
  assert.equal(r.executed, false);
  assert.equal(chain.disclosed.size, 0, 'nothing was disclosed');
  assert.equal(user.counters.created, 0, 'the wallet was never asked');
});

test('estimator: blocks at 10x the target rate cannot make a stale extrapolation look safe — the L2 epoch bounds the tip', async () => {
  const chain = new Chain();
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  let { user: u, maker: m } = records('L2_TO_L1', user, maker);
  m = await step(maker, m, 'FUND_L1');
  u = shareL1Terms(m, u);
  chain.mine(10);
  u = await refresh(user, u);
  assert.equal(u.stage, 'L1_FUNDED');
  const { l1: _l1, l1Execute: _x, ...browser } = user.ports;
  // Four minutes pass (inside the 5-minute funding bound) while the chain runs at 10x: 80 blocks
  // where the target rate gives 8 and the estimator assumes 16.
  const at = 1_000 + 4 * 60_000;
  chain.mine(80);
  const estimate = pc.conservativeL1TipEstimate(u, at);
  assert.ok(estimate < chain.tip, `the extrapolation (${estimate}) is BELOW the true tip (${chain.tip}): the speed assumption was exceeded`);
  const ports = { ...browser, now: () => at, l1TipEstimate: (r) => pc.conservativeL1TipEstimate(r, at) };
  const fresh = await pc.refreshSwap(u, ports);
  assert.ok(fresh.position.l1TipHeight >= pc.l1HeightAtEpochStart(pc.CHAIN_TIMING.esmeralda, chain.epoch), 'raised to the height the fresh epoch proves');
  assert.ok(chain.tip - fresh.position.l1TipHeight < pc.CHAIN_TIMING.esmeralda.l1BlocksPerL2Epoch, 'the residual error is under one epoch, whatever the block rate');
  // Whatever residual remains is covered by the gap check, which uses no tip at all.
  assert.equal(pc.deadlineGapCheck(u, 'esmeralda').safe, true);
});

test('deadline gap: counted in blocks, independent of the tip and the epoch reading, and always met by derived deadlines', () => {
  for (const network of ['esmeralda', 'mainnet']) {
    const t = pc.CHAIN_TIMING[network];
    for (let epoch = 500; epoch < 520; epoch += 1) {
      for (const into of [0, 1, t.l1BlocksPerL2Epoch - 1]) {
        const tip = pc.l1HeightAtEpochStart(t, epoch) + into;
        const d = pc.deriveTimeouts({ network, l1TipHeight: tip, l2CurrentEpoch: epoch });
        const gap = pc.deadlineGapCheck(d, network);
        assert.equal(gap.safe, true, `${network} @${tip}/${epoch}`);
        assert.ok(gap.gapBlocks >= pc.minimumDeadlineGapBlocks(t));
      }
    }
    assert.equal(pc.L1_CLAIM_DEPTH_BLOCKS, pc.CROSS_LAYER_L1_CONFIRMATIONS[network], 'the gap buries the claim to the same depth settlement requires');
  }
  // A maker proposes an L1 refund only 50 blocks after the L2 window closes. A tip read LOW (stale,
  // or extrapolated past its speed assumption) makes the relative margin look ample — the gap check
  // refuses it anyway, because it never looks at the tip.
  const t = pc.CHAIN_TIMING.esmeralda;
  const proposed = { l2ExpiresAtEpoch: 1010, l1RefundHeight: pc.l1HeightAtEpochStart(t, 1010) + 50 };
  const lowTip = proposed.l1RefundHeight - 2000;
  const r = pc.checkProposedTimeouts(proposed, { network: 'esmeralda', l1TipHeight: lowTip, l2CurrentEpoch: 1000 });
  assert.equal(r.safe, false);
  assert.match(r.reason, /counted in blocks/);
  // A pair of readings that cannot both be true is refused rather than turned into deadlines:
  // mainnet validators lag L1 by 780 blocks, so epoch 0 at tip 0 would put the L2 deadline past the
  // L1 refund height.
  assert.throws(() => pc.deriveTimeouts({ network: 'mainnet', l1TipHeight: 0, l2CurrentEpoch: 0 }), /same moment/);
});

test('clocks: each reading only ever RAISES the other, so a bad reading can refuse a step but never permit one', () => {
  const t = pc.CHAIN_TIMING.esmeralda;
  const same = pc.reconcileClocks('esmeralda', { l2CurrentEpoch: 700, l1TipHeight: pc.l1HeightAtEpochStart(t, 700) + 5 });
  assert.deepEqual([same.l2CurrentEpoch, same.l1TipHeight, same.notes.length], [700, pc.l1HeightAtEpochStart(t, 700) + 5, 0]);
  const staleTip = pc.reconcileClocks('esmeralda', { l2CurrentEpoch: 700, l1TipHeight: 1000 });
  assert.equal(staleTip.l1TipHeight, pc.l1HeightAtEpochStart(t, 700));
  const staleEpoch = pc.reconcileClocks('esmeralda', { l2CurrentEpoch: 3, l1TipHeight: pc.l1HeightAtEpochStart(t, 700) });
  assert.equal(staleEpoch.l2CurrentEpoch, 700);
  assert.equal(staleEpoch.l2IndexerEpoch, 3, 'the raw indexer figure is kept for retrying a disclosed claim');
  // Nothing is invented: an unread clock stays unread.
  assert.deepEqual(pc.reconcileClocks('esmeralda', { l2CurrentEpoch: 700 }), { l2CurrentEpoch: 700, l2IndexerEpoch: 700, notes: [] });
  assert.deepEqual(pc.reconcileClocks('esmeralda', { l1TipHeight: 9000 }), { l1TipHeight: 9000, notes: [] });
  assert.deepEqual(pc.reconcileClocks(undefined, { l2CurrentEpoch: 1, l1TipHeight: 2 }), { l2CurrentEpoch: 1, l1TipHeight: 2, l2IndexerEpoch: 1, notes: [] });
  // An ESTIMATE is not evidence of the epoch: it raises nothing but itself (to the epoch floor).
  const est = pc.reconcileClocks('esmeralda', { l2CurrentEpoch: 700, l1TipHeight: pc.l1HeightAtEpochStart(t, 703), l1TipIsEstimate: true });
  assert.equal(est.l2CurrentEpoch, 700, 'an upward-biased guess does not move the epoch');
  const lowEst = pc.reconcileClocks('esmeralda', { l2CurrentEpoch: 700, l1TipHeight: 10, l1TipIsEstimate: true });
  assert.equal(lowEst.l1TipHeight, pc.l1HeightAtEpochStart(t, 700), 'but a low estimate is still raised to the floor');
});

test('a mistyped --l2-epoch (or a syncing node) is refused before L1 is funded', async () => {
  const chain = new Chain();
  const user = party(chain, 'user');
  const maker = party(chain, 'maker');
  const { user: u } = records('L1_TO_L2', user, maker);
  const typo = { ...user.ports, l2Chain: { ...user.ports.l2Chain, async currentEpoch() { return chain.epoch * 10; } } };
  const r = await pc.executeAction(u, 'FUND_L1', typo);
  assert.equal(r.executed, false);
  assert.match(r.reason, /check --l2-epoch/);
  assert.equal(user.counters.l1Sends, 0, 'the L1 wallet was never asked');
  assert.equal(user.custody.size, 0);
});

test('atomicity: a claim approved only after the escrow expired is never broadcast, and the L1 refund is not blocked by it', async () => {
  const chain = new Chain();
  const { user, maker, u: u0, m } = await bothFunded(chain, { user: { autoApprove: false, requestFlow: true } });
  const asked = await pc.executeAction(u0, 'CLAIM_L2', user.ports);
  assert.ok(asked.awaitingApproval, 'the request waits in the wallet');
  // The user leaves the approval sitting until the escrow has expired, then approves it.
  while (chain.epoch < m.l2ExpiresAtEpoch) chain.mine(0, 1);
  user.approveAll();
  const late = await pc.executeAction(asked.record, 'CLAIM_L2', user.ports);
  assert.equal(late.executed, false);
  assert.match(late.reason, /was not broadcast/);
  assert.equal(chain.disclosed.size, 0, 'the secret never reached the network');
  // The counterparty recovers its escrow; the user's stale claim request must not trap its L1 refund.
  const refunded = await pc.executeAction(await refresh(maker, m), 'REFUND_L2', maker.ports);
  assert.equal(refunded.executed, true, refunded.reason);
  let u = await refresh(user, late.record);
  assert.equal(u.pending, undefined, 'a claim of a refunded escrow can only fail, so its marker is cleared');
  while (chain.tip < u.l1RefundHeight) chain.mine(50);
  u = await refresh(user, u);
  const back = await pc.executeAction(u, 'REFUND_L1', user.ports);
  assert.equal(back.executed, true, back.reason);
  assert.equal(chain.l1.get(u.l1OutputHashHex).spent.by, 'REFUND');
});

test('clock agreement: the published Esmeralda activation point fits the constants, and disagreement is caught', () => {
  const t = pc.CHAIN_TIMING.esmeralda;
  // tari-ootle v0.50.0 release notes: "Esmeralda epoch 12951 (L1 height 1,036,080)" - the epoch's
  // boundary block, so the epoch length really is 80. Validators enter it 100 blocks later.
  assert.equal(12951 * t.l1BlocksPerL2Epoch, 1_036_080);
  assert.equal(pc.l1HeightAtEpochStart(t, 12951), 1_036_180);
  assert.equal(pc.clockAgreement(t, 12951, 1_036_180).ok, true);
  assert.equal(pc.clockAgreement(t, 12950, 1_036_180).ok, true, 'an indexer one epoch behind is tolerated');
  assert.equal(pc.clockAgreement(t, 12949, 1_036_180).ok, false, 'two epochs behind is not');
  assert.equal(pc.clockAgreement(t, 12952, 1_036_180).ok, false, 'an epoch AHEAD of the L1 tip means the node is behind or the constants are wrong');
});

// ---------------------------------------------------------------------------------------------
// The counterparty knows the secret AND actively prevents the claim from committing
// ---------------------------------------------------------------------------------------------
//
// Round 4 showed that a claim which discloses without committing loses the trade, and treated it as
// a liveness assumption. This models the adversary the review found: one who BOTH reads the secret
// from the gossiped body of a claim that never commits, AND makes every claim fail on demand by
// holding a write lock on the escrow. Both halves are verified against upstream source in
// docs/CROSS_LAYER_ATOMICITY_REVIEW.md §2-§4; what is modelled here is the consequence for a swap.

test('attack: the counterparty griefs the escrow, takes the secret from the first attempt, and ends with BOTH legs', async () => {
  const chain = new Chain();
  const { user: alice, maker: bob, u: u0, m } = await bothFunded(chain);
  // Bob pre-positions: he keeps a write lock on his own escrow from before Alice ever claims. He
  // must, because Alice's claim is gossiped before it is sequenced, so reacting to it would lose
  // the race -- holding the lock continuously does not.
  chain.griefedEscrow = m.l2EscrowComponent;

  let u = u0;
  // Attempt 1 discloses the secret and commits nothing.
  const first = await pc.executeAction(u, 'CLAIM_L2', alice.ports);
  assert.equal(first.executed, true, 'the client had every reason to claim: the escrow was funded and in time');
  assert.equal(chain.disclosed.size, 1, 'the secret is public from the FIRST attempt');
  assert.equal(chain.escrows.get(m.l2EscrowComponent).status, 'Funded', 'and nothing was claimed');
  u = await refresh(alice, first.record);
  assert.equal(u.revealAttempt.attempts, 1);

  // Round 4's repair does the right thing -- keep claiming while a claim can still land -- and it
  // cannot help, because the adversary controls whether a claim lands.
  while (chain.epoch < m.l2ExpiresAtEpoch) {
    const r = await pc.executeAction(u, 'CLAIM_L2', alice.ports);
    u = await refresh(alice, r.record);
    chain.mine(0, 1);
  }
  assert.ok(u.revealAttempt.attempts >= 3, 'the client kept trying for the whole window');
  assert.equal(chain.escrows.get(m.l2EscrowComponent).status, 'Funded');

  // Bob now takes both legs. His L1 claim cannot be blocked by anyone: Minotari has no equivalent
  // of a lock conflict, so the asymmetry is the whole attack.
  const leaked = [...chain.disclosed][0];
  const refund = await pc.executeAction(await refresh(bob, m), 'REFUND_L2', bob.ports);
  assert.equal(refund.executed, true, refund.reason);
  const stolen = chain.claimL1(bob.l1Address, u.l1OutputHashHex, leaked);
  assert.equal(stolen.results.is_success, true);
  assert.ok(chain.tip < chain.l1.get(u.l1OutputHashHex).refundHeight, 'and he did it before Alice could refund');

  // Alice ends with neither leg.
  u = await refresh(alice, u);
  while (chain.tip < u.l1RefundHeight) chain.mine(50);
  u = await refresh(alice, u);
  const back = await pc.executeAction(u, 'REFUND_L1', alice.ports);
  assert.equal(back.executed, false, 'her own L1 output is gone');
  assert.equal(chain.l1.get(u.l1OutputHashHex).spent.by, 'CLAIM');

  // What it cost him: one cheap transaction per claim attempt. Nothing in this client can change
  // that, which is why the fix cannot live here.
  assert.ok(chain.griefTxs >= u.revealAttempt.attempts);
});

test('attack: no client-side setting prevents it — the margin, a fresh read and the retry all behave correctly and still lose', async () => {
  const chain = new Chain();
  const { user: alice, u: u0, m } = await bothFunded(chain);
  chain.griefedEscrow = m.l2EscrowComponent;
  // Claim at the earliest possible moment, with the largest possible margin: 4 whole epochs.
  assert.ok(m.l2ExpiresAtEpoch - chain.epoch >= 4);
  const fresh = await pc.refreshSwap(u0, alice.ports);
  assert.equal(pc.assessSwap(u0, fresh.position).action, 'CLAIM_L2', 'every pre-condition is satisfied');
  const r = await pc.executeAction(u0, 'CLAIM_L2', alice.ports);
  assert.equal(r.executed, true);
  assert.equal(chain.disclosed.size, 1, 'the margin does not protect the secret: disclosure is at submission');
  // CLAIM_L2_SAFETY_EPOCHS bounds WHEN a first claim may be sent. It cannot bound whether it lands.
  assert.equal(pc.CLAIM_L2_SAFETY_EPOCHS, 1);
});

test('mitigation (specified, not implemented): a no-secret write-lock probe detects the griefing before anything is disclosed', async () => {
  // The canary of the review's §7: a transaction that conflicts with exactly what a claim conflicts
  // with, and carries no secret. It does not prevent the attack -- the adversary can start griefing
  // in the block after a probe commits -- so it is a risk reduction, not a guarantee. It is modelled
  // here rather than shipped, because adopting it is a decision for the operator.
  const chain = new Chain();
  const { user: alice, u: u0, m } = await bothFunded(chain);

  // Unattacked: the probe commits, so claiming is reasonable.
  assert.equal(chain.probeWriteLock(m.l2EscrowComponent), true);

  // Under attack: the probe fails for the same reason a claim would, and a client that refuses to
  // disclose on a failed probe discloses NOTHING.
  chain.griefedEscrow = m.l2EscrowComponent;
  assert.equal(chain.probeWriteLock(m.l2EscrowComponent), false);
  if (chain.probeWriteLock(m.l2EscrowComponent) === false) {
    assert.equal(chain.disclosed.size, 0, 'the secret never left the client');
  }
  // The trade then simply times out: both legs refund, which is the outcome a failed trade should
  // have. Compare the test above, where the same client lost both legs.
  while (chain.epoch < m.l2ExpiresAtEpoch) chain.mine(0, 1);
  const u = await refresh(alice, u0);
  const v = pc.assessSwap(u, (await pc.refreshSwap(u, alice.ports)).position);
  assert.notEqual(v.action, 'CLAIM_L2', 'expired, and nothing was ever disclosed');
  assert.equal(chain.disclosed.size, 0);
});
