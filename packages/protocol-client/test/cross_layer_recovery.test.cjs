/**
 * Cross-layer recovery: no route may trap a user's funds.
 *
 * These tests pin the behaviours that decide whether someone gets their money back:
 *   - every party that has committed a leg has a refund or claim path in some reachable future
 *     (the "Hotel California" property, checked exhaustively over stages, roles and directions);
 *   - chain observations advance a record idempotently and monotonically, follow an L1
 *     reorganisation backwards, and accept a revealed preimage only if it hashes to the lock;
 *   - an unknown chain position never becomes a guessed one;
 *   - a fee or price change between review and signing is caught.
 *
 * Deterministic: no clock, no network, no randomness.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const pc = require('../dist/index.js');

const PREIMAGE = 'a1'.repeat(32);
const HASH = crypto.createHash('sha256').update(Buffer.from(PREIMAGE, 'hex')).digest('hex');
const ESCROW = 'component_' + 'ee'.repeat(32);

const BASE = {
  swapId: 'swap-r',
  direction: 'L1_TO_L2',
  network: 'esmeralda@v049',
  stage: 'QUOTED',
  role: 'USER',
  l2Account: 'component_' + 'aa'.repeat(32),
  l1Address: 'tari1user',
  counterpartyL2PublicKey: 'bb'.repeat(32),
  counterpartyL1Address: 'tari1maker',
  hashLockHex: HASH,
  l2ResourceAddress: 'resource_' + 'dd'.repeat(32),
  l2RawAmount: '1000000',
  l1MicroAmount: '1000000',
  // Esmeralda: 30s blocks, 2400s epochs. From tip 100000 / epoch 50 this is the derived pair.
  l2ExpiresAtEpoch: 54,
  l1RefundHeight: 100720,
  updatedAtUnixMs: 1,
};
const rec = (over = {}) => ({ ...BASE, ...over });
const at = (epoch, height) => ({ l2CurrentEpoch: epoch, l1TipHeight: height });
const LIVE = at(50, 100000);
const L2_EXPIRED = at(54, 100100);
const ALL_EXPIRED = at(60, 100720);

const escrow = (over = {}) => ({
  component: ESCROW,
  templateAddress: 'template_' + '01'.repeat(32),
  resourceAddress: BASE.l2ResourceAddress,
  amountRaw: '1000000',
  balanceRaw: '1000000',
  hashLockHex: HASH,
  claimantPublicKeyHex: 'cc'.repeat(32),
  funderPublicKeyHex: 'bb'.repeat(32),
  expiresAtEpoch: 54,
  counterpartyLeg: 'l1-output',
  status: 'Funded',
  ...over,
});

// ---------------------------------------------------------------------------------------------
// The L1 funder's refund path — previously unreachable
// ---------------------------------------------------------------------------------------------

test('XTM -> TARI: a user whose maker never funds L2 is told to refund L1, not to wait forever', () => {
  // In L1_TO_L2 the USER funds L1 (the wallet generates the preimage), so the user is exposed first.
  const funded = rec({ stage: 'L1_FUNDED', l1OutputHashHex: '11'.repeat(32) });
  const before = pc.nextAction(funded, LIVE);
  assert.equal(before.action, 'WAIT');
  assert.match(before.reason, /refundable at height 100720/);
  const after = pc.nextAction(funded, at(60, 100720));
  assert.equal(after.action, 'REFUND_L1');
  assert.match(after.reason, /recover it now/);
});

test('TARI -> XTM: the maker gets its L1 back once the L2 leg expired unclaimed', () => {
  const maker = rec({ direction: 'L2_TO_L1', role: 'MAKER', stage: 'BOTH_FUNDED', l1OutputHashHex: '11'.repeat(32) });
  assert.equal(pc.nextAction(maker, LIVE).action, 'CLAIM_L2');
  assert.equal(pc.nextAction(maker, L2_EXPIRED).action, 'WAIT');
  assert.equal(pc.nextAction(maker, ALL_EXPIRED).action, 'REFUND_L1');
});

test('after the secret holder has taken the L2 funds it is never offered an L1 refund as well', () => {
  const maker = rec({ direction: 'L2_TO_L1', role: 'MAKER', stage: 'PREIMAGE_REVEALED', l1OutputHashHex: '11'.repeat(32) });
  for (const pos of [LIVE, L2_EXPIRED, ALL_EXPIRED, at(999, 999999)]) {
    assert.equal(pc.nextAction(maker, pos).action, 'WAIT');
  }
});

test('a BLOCKED trade still returns this client its own committed funds', () => {
  const blocked = rec({ stage: 'BLOCKED', blockers: ['The counterparty escrow is wrong.'], l1OutputHashHex: '11'.repeat(32) });
  assert.equal(pc.nextAction(blocked, LIVE).action, 'WAIT');
  assert.match(pc.nextAction(blocked, LIVE).reason, /counterparty escrow is wrong/);
  assert.equal(pc.nextAction(blocked, ALL_EXPIRED).action, 'REFUND_L1');

  const l2Funder = rec({ direction: 'L2_TO_L1', role: 'USER', stage: 'BLOCKED', blockers: ['x'], l2FundingTxId: 'tx-l2' });
  assert.equal(pc.nextAction(l2Funder, LIVE).action, 'WAIT');
  assert.equal(pc.nextAction(l2Funder, L2_EXPIRED).action, 'REFUND_L2');

  // Nothing committed: blocking simply ends the trade.
  assert.equal(pc.nextAction(rec({ stage: 'BLOCKED', blockers: ['x'] }), ALL_EXPIRED).action, 'NOTHING');
});

test('one leg refunded does not mark the trade finished for the party whose leg is still out', () => {
  const l1Funder = rec({ stage: 'L2_REFUNDED', l1OutputHashHex: '11'.repeat(32) });
  assert.equal(pc.nextAction(l1Funder, LIVE).action, 'WAIT');
  assert.equal(pc.nextAction(l1Funder, ALL_EXPIRED).action, 'REFUND_L1');
  // The L2 funder's leg came home: finished.
  assert.equal(pc.nextAction(rec({ role: 'MAKER', stage: 'L2_REFUNDED', l2FundingTxId: 't' }), ALL_EXPIRED).action, 'NOTHING');

  const l2Funder = rec({ role: 'MAKER', stage: 'L1_REFUNDED', l2EscrowComponent: ESCROW });
  assert.equal(pc.nextAction(l2Funder, LIVE).action, 'WAIT');
  assert.equal(pc.nextAction(l2Funder, L2_EXPIRED).action, 'REFUND_L2');
});

test('an unconfirmed submission past its deadline asks for a chain read, never a blind retry', () => {
  const l1 = pc.nextAction(rec({ stage: 'L1_FUNDING_SUBMITTED', l1FundingTxId: 't' }), ALL_EXPIRED);
  assert.equal(l1.action, 'RESOLVE_UNKNOWN');
  assert.match(l1.reason, /refundable now/);
  const l2 = pc.nextAction(rec({ role: 'MAKER', stage: 'L2_FUNDING_SUBMITTED', l2FundingTxId: 't' }), L2_EXPIRED);
  assert.equal(l2.action, 'RESOLVE_UNKNOWN');
  assert.match(l2.reason, /never committed and nothing is locked/);
});

test('FUND_L2 is re-checked against the live position: no funding into a squeezed or unknown window', () => {
  const taker = rec({ direction: 'L2_TO_L1', role: 'USER', stage: 'L1_FUNDED' });
  assert.equal(pc.nextAction(taker, LIVE).action, 'FUND_L2');
  // The L1 funder waited until its refund height is almost here: the L2 leg would outlive it.
  const squeezed = pc.nextAction(taker, at(50, 100700));
  assert.equal(squeezed.action, 'NOTHING');
  assert.match(squeezed.reason, /not earlier than the L1 one/);
  // A network this protocol has no timing for is refused outright.
  assert.equal(pc.nextAction(rec({ direction: 'L2_TO_L1', role: 'USER', stage: 'L1_FUNDED', network: 'localnet' }), LIVE).action, 'NOTHING');
});

// ---------------------------------------------------------------------------------------------
// The exhaustive no-trap property
// ---------------------------------------------------------------------------------------------

test('no trap: every committed leg has a refund or claim path at some reachable future position', () => {
  const stages = pc.SWAP_STAGES.filter((s) => s !== 'SETTLED' && s !== 'UNKNOWN');
  const escapes = new Set(['REFUND_L1', 'REFUND_L2', 'CLAIM_L1', 'CLAIM_L2', 'RESOLVE_UNKNOWN']);
  const futures = [LIVE, L2_EXPIRED, ALL_EXPIRED, at(10_000, 10_000_000)];
  let checked = 0;
  for (const direction of ['L1_TO_L2', 'L2_TO_L1']) {
    for (const role of ['USER', 'MAKER']) {
      const isL1Funder = role === (direction === 'L2_TO_L1' ? 'MAKER' : 'USER');
      for (const stage of stages) {
        // This client committed its leg (where the stage allows it to have done so).
        const committed = isL1Funder
          ? { l1OutputHashHex: '11'.repeat(32), l1FundingTxId: 'tx1' }
          : { l2FundingTxId: 'tx2', l2EscrowComponent: ESCROW };
        if (stage === 'QUOTED') continue; // nothing is committed at QUOTED by definition
        if (!isL1Funder && (stage === 'L1_FUNDING_SUBMITTED' || stage === 'L1_FUNDED')) continue; // L2 funder has not funded yet
        if (isL1Funder && stage === 'PREIMAGE_REVEALED') continue; // already holds the L2 funds
        if (isL1Funder && stage === 'L1_REFUNDED') continue;
        if (!isL1Funder && stage === 'L2_REFUNDED') continue;
        const r = rec({ direction, role, stage, blockers: stage === 'BLOCKED' ? ['b'] : undefined, ...committed });
        const actions = futures.map((p) => pc.nextAction(r, p).action);
        assert.ok(
          actions.some((a) => escapes.has(a)),
          `${direction} ${role} at ${stage} has no way out: ${actions.join(', ')}`,
        );
        checked += 1;
      }
    }
  }
  assert.ok(checked >= 20, `expected a broad sweep, checked ${checked}`);
});

// ---------------------------------------------------------------------------------------------
// Partial chain positions
// ---------------------------------------------------------------------------------------------

test('an unread chain position is never treated as zero', () => {
  const taker = rec({ direction: 'L2_TO_L1', role: 'USER', stage: 'L1_FUNDED' });
  // The old UI passed {0,0}; that would say FUND_L2 even after the deadline.
  const none = pc.assessSwap(taker, {});
  assert.equal(none.action, 'NEEDS_CHAIN_READ');
  assert.deepEqual([...none.missing].sort(), ['L1_TIP', 'L2_EPOCH']);
  assert.match(none.reason, /has not been read/);

  // With the epoch read but no L1 tip, funding still depends on the tip.
  const epochOnly = pc.assessSwap(taker, { l2CurrentEpoch: 50 });
  assert.equal(epochOnly.action, 'NEEDS_CHAIN_READ');
  assert.deepEqual(epochOnly.missing, ['L1_TIP']);

  // An expired L2 deadline answers the question without the L1 tip.
  assert.equal(pc.assessSwap(taker, { l2CurrentEpoch: 54 }).action, 'NOTHING');
  // Fully read, the answer is the plain one.
  assert.equal(pc.assessSwap(taker, { l2CurrentEpoch: 50, l1TipHeight: 100000 }).action, 'FUND_L2');

  // Where no position matters, no read is demanded.
  const idle = pc.assessSwap(rec({ role: 'MAKER' }), {});
  assert.equal(idle.action, 'WAIT');
  assert.deepEqual(idle.missing, []);
});

test('the assessment states what this client has at stake and when it can recover it', () => {
  const l1 = pc.assessSwap(rec({ stage: 'L1_FUNDED', l1OutputHashHex: '11'.repeat(32) }), { l2CurrentEpoch: 50 });
  assert.equal(l1.action, 'NEEDS_CHAIN_READ');
  assert.deepEqual(l1.missing, ['L1_TIP']);
  assert.deepEqual(l1.recovery, { leg: 'L1', opensAt: { unit: 'L1_HEIGHT', value: 100720 }, openNow: undefined });

  const l2 = pc.assessSwap(rec({ role: 'MAKER', stage: 'BOTH_FUNDED', l2FundingTxId: 't' }), { l2CurrentEpoch: 55 });
  assert.equal(l2.action, 'REFUND_L2');
  assert.deepEqual(l2.recovery, { leg: 'L2', opensAt: { unit: 'L2_EPOCH', value: 54 }, openNow: true });

  assert.equal(pc.assessSwap(rec(), {}).recovery, undefined, 'nothing is at stake before funding');
});

// ---------------------------------------------------------------------------------------------
// L2 escrow observations
// ---------------------------------------------------------------------------------------------

test('L2 observation: funded escrow advances the trade, and a duplicate read changes nothing', async () => {
  const r = rec({ direction: 'L2_TO_L1', role: 'USER', stage: 'L2_FUNDING_SUBMITTED', l1OutputHashHex: '11'.repeat(32) });
  const first = await pc.applyL2EscrowObservation(r, escrow(), 10);
  assert.equal(first.outcome, 'UPDATED');
  assert.equal(first.record.stage, 'BOTH_FUNDED');
  assert.equal(first.record.l2EscrowComponent, ESCROW);
  const dup = await pc.applyL2EscrowObservation(first.record, escrow(), 11);
  assert.equal(dup.outcome, 'UNCHANGED');
  assert.strictEqual(dup.record, first.record, 'a duplicate observation returns the identical record');
});

test('L2 observation: an L2 escrow before the L1 leg is confirmed does not advance the trade', async () => {
  const r = rec({ stage: 'L1_FUNDING_SUBMITTED' });
  const out = await pc.applyL2EscrowObservation(r, escrow(), 10);
  assert.equal(out.record.stage, 'L1_FUNDING_SUBMITTED');
  assert.match(out.note, /not yet confirmed/);
});

test('L2 observation: a revealed preimage is verified, accepted, and never stored', async () => {
  const r = rec({ direction: 'L2_TO_L1', role: 'USER', stage: 'BOTH_FUNDED', l2EscrowComponent: ESCROW, l1OutputHashHex: '11'.repeat(32) });
  const out = await pc.applyL2EscrowObservation(r, escrow({ status: 'Claimed', revealedPreimageHex: PREIMAGE, balanceRaw: '0' }), 10);
  assert.equal(out.outcome, 'UPDATED');
  assert.equal(out.record.stage, 'PREIMAGE_REVEALED');
  const json = pc.serializeSwap(out.record);
  assert.ok(!json.includes(PREIMAGE), 'the preimage must not be persisted');
  assert.equal(pc.nextAction(out.record, at(55, 100100)).action, 'CLAIM_L1');

  // A stale "Funded" read after the claim is ignored: stages never go backwards on old data.
  const stale = await pc.applyL2EscrowObservation(out.record, escrow(), 11);
  assert.equal(stale.outcome, 'UNCHANGED');
  assert.equal(stale.record.stage, 'PREIMAGE_REVEALED');
});

test('L2 observation: an incorrect or malformed secret is rejected and does not advance the trade', async () => {
  const r = rec({ direction: 'L2_TO_L1', role: 'USER', stage: 'BOTH_FUNDED', l2EscrowComponent: ESCROW, l1OutputHashHex: '11'.repeat(32) });
  const wrong = await pc.applyL2EscrowObservation(r, escrow({ status: 'Claimed', revealedPreimageHex: 'b2'.repeat(32) }), 10);
  assert.equal(wrong.outcome, 'REJECTED');
  assert.strictEqual(wrong.record, r);
  assert.match(wrong.note, /cannot open the L1 output/);
  for (const bad of [undefined, '', 'zz', 'abc']) {
    const m = await pc.applyL2EscrowObservation(r, escrow({ status: 'Claimed', revealedPreimageHex: bad }), 10);
    assert.equal(m.outcome, 'REJECTED', String(bad));
    assert.equal(m.record.stage, 'BOTH_FUNDED');
  }
});

test('L2 observation: a read of some other escrow, or of wrong terms, is not applied as this trade', async () => {
  const r = rec({ direction: 'L2_TO_L1', role: 'USER', stage: 'L2_FUNDING_SUBMITTED', l2EscrowComponent: ESCROW, l1OutputHashHex: '11'.repeat(32) });
  const other = await pc.applyL2EscrowObservation(r, escrow({ component: 'component_' + '99'.repeat(32) }), 10);
  assert.equal(other.outcome, 'REJECTED');

  // Before both legs are committed, wrong terms stop the trade.
  const pre = rec({ stage: 'L1_FUNDED', l1OutputHashHex: '11'.repeat(32) });
  const badHash = await pc.applyL2EscrowObservation(pre, escrow({ hashLockHex: '77'.repeat(32) }), 10);
  assert.equal(badHash.record.stage, 'BLOCKED');
  const short = await pc.applyL2EscrowObservation(pre, escrow({ amountRaw: '999999' }), 10);
  assert.equal(short.record.stage, 'BLOCKED');
  // The blocked L1 funder still has its refund path.
  assert.equal(pc.nextAction(short.record, ALL_EXPIRED).action, 'REFUND_L1');
});

test('L2 observation: a refunded L2 escrow leaves the L1 funder its own refund', async () => {
  const r = rec({ stage: 'BOTH_FUNDED', l2EscrowComponent: ESCROW, l1OutputHashHex: '11'.repeat(32) });
  const out = await pc.applyL2EscrowObservation(r, escrow({ status: 'Refunded', balanceRaw: '0' }), 10);
  assert.equal(out.record.stage, 'L2_REFUNDED');
  assert.equal(pc.nextAction(out.record, ALL_EXPIRED).action, 'REFUND_L1');
});

// ---------------------------------------------------------------------------------------------
// L1 observations, confirmations and reorganisations
// ---------------------------------------------------------------------------------------------

// The amount carries a covering minimum value promise, so these tests exercise confirmation
// depth and reorganisation rather than the amount proof (which has its own suite in
// cross_layer_execution.test.cjs). A promise is what the one-line upstream wallet patch sets.
const output = (confirmations, over = {}) => ({
  kind: 'OUTPUT', outputHashHex: '11'.repeat(32), microAmount: '1000000', hashLockHex: HASH, confirmations,
  commitmentHex: 'cc'.repeat(32), minimumValuePromiseMicro: '1000000', ...over,
});

test('L1 observation: the trade advances only at the required confirmation depth', () => {
  const required = pc.requiredL1Confirmations('esmeralda@v049');
  assert.equal(required, 10);
  const r = rec({ direction: 'L2_TO_L1', role: 'USER', stage: 'L1_FUNDING_SUBMITTED' });
  const shallow = pc.applyL1Observation(r, output(required - 1), 10);
  assert.equal(shallow.record.stage, 'L1_FUNDING_SUBMITTED');
  assert.equal(shallow.record.l1OutputHashHex, '11'.repeat(32));
  assert.equal(pc.nextAction(shallow.record, LIVE).action, 'WAIT');

  const deep = pc.applyL1Observation(shallow.record, output(required), 11);
  assert.equal(deep.record.stage, 'L1_FUNDED');
  // A duplicate read at the same depth changes nothing about the trade. The ONE thing it does
  // refresh is when the amount was last proven, because a proof is evidence about a reading and
  // `settlementExecutor` refuses a stale one at funding time.
  const again = pc.applyL1Observation(deep.record, output(required), 12).record;
  const withoutProof = ({ l1AmountProof, updatedAtUnixMs, ...rest }) => rest;
  assert.deepEqual(withoutProof(again), withoutProof(deep.record));
  assert.equal(again.l1AmountProof.observedAtUnixMs, 12, 'a fresh reading re-dates the proof');
  assert.equal(again.l1AmountProof.basis, 'MINIMUM_VALUE_PROMISE');
  assert.deepEqual(withoutProof(pc.applyL1Observation(deep.record, output(required + 5), 12).record), withoutProof(deep.record));
});

test('L1 observation: a reorganisation before L2 funding takes the trade back to waiting', () => {
  const funded = rec({ direction: 'L2_TO_L1', role: 'USER', stage: 'L1_FUNDED', l1OutputHashHex: '11'.repeat(32) });
  const shallower = pc.applyL1Observation(funded, output(3), 10);
  assert.equal(shallower.outcome, 'REORGANISED');
  assert.equal(shallower.record.stage, 'L1_FUNDING_SUBMITTED');
  assert.equal(pc.nextAction(shallower.record, LIVE).action, 'WAIT', 'no L2 funding against a reorganised L1 leg');

  const gone = pc.applyL1Observation(funded, { kind: 'ABSENT' }, 10);
  assert.equal(gone.outcome, 'REORGANISED');
  assert.equal(gone.record.stage, 'L1_FUNDING_SUBMITTED');
});

test('L1 observation: a reorganisation after L2 funding is recorded, and the L2 refund path survives', () => {
  const both = rec({ direction: 'L2_TO_L1', role: 'USER', stage: 'BOTH_FUNDED', l1OutputHashHex: '11'.repeat(32), l2FundingTxId: 't', l2EscrowComponent: ESCROW });
  const gone = pc.applyL1Observation(both, { kind: 'ABSENT' }, 10);
  assert.equal(gone.outcome, 'REORGANISED');
  assert.equal(gone.record.stage, 'BOTH_FUNDED');
  assert.equal(gone.record.warnings.length, 1);
  assert.equal(pc.nextAction(gone.record, L2_EXPIRED).action, 'REFUND_L2');
  // Reported once, not once per poll.
  assert.strictEqual(pc.applyL1Observation(gone.record, { kind: 'ABSENT' }, 11).record, gone.record);
  assert.deepEqual(pc.assessSwap(gone.record, { l2CurrentEpoch: 50 }).warnings, gone.record.warnings);
});

test('L1 observation: refunds are recorded; spends of another output are ignored', () => {
  const r = rec({ stage: 'BOTH_FUNDED', l1OutputHashHex: '11'.repeat(32) });
  const refunded = pc.applyL1Observation(r, { kind: 'SPENT', outputHashHex: '11'.repeat(32), by: 'REFUND' }, 10);
  assert.equal(refunded.record.stage, 'L1_REFUNDED');
  const other = pc.applyL1Observation(r, { kind: 'SPENT', outputHashHex: '22'.repeat(32), by: 'REFUND' }, 10);
  assert.equal(other.outcome, 'REJECTED');
  assert.equal(pc.applyL1Observation(rec({ network: 'localnet' }), output(50), 10).outcome, 'REJECTED');
});

test('the L1 confirmation policy is a small fraction of the claim margin on every network', () => {
  for (const network of ['esmeralda', 'mainnet']) {
    const { confirmationSeconds, marginSeconds } = pc.assertConfirmationPolicyFitsMargin(network);
    assert.ok(confirmationSeconds * 4 <= marginSeconds, network);
    assert.ok(pc.CROSS_LAYER_L1_CONFIRMATIONS[network] > 3, 'stricter than the wallet display default');
  }
  assert.equal(pc.timingNetworkFor('MAINNET'), 'mainnet');
  assert.equal(pc.timingNetworkFor('igor'), undefined);
});

// ---------------------------------------------------------------------------------------------
// Fee and price changes between review and signing
// ---------------------------------------------------------------------------------------------

const fresh = (netOutRaw) => ({ ok: true, effectiveRateBps: '0', breakdown: { grossOutRaw: netOutRaw, spreadRaw: '0', variableCostRaw: '0', fixedCostRaw: '0', bonusRaw: '0', netOutRaw, makerProceedsRaw: '0', steps: [] } });

test('re-quote: a fee rise within tolerance proceeds and says by how much; beyond it requires review', () => {
  const min = pc.minimumReceivedRaw('1000000', 50); // 0.5%
  assert.equal(min, '995000');
  const reviewed = { netOutRaw: '1000000', minimumReceivedRaw: min };
  assert.deepEqual(pc.checkRequote(reviewed, fresh('1000000')), { proceed: true, netOutRaw: '1000000', worseByRaw: '0' });
  assert.deepEqual(pc.checkRequote(reviewed, fresh('996000')), { proceed: true, netOutRaw: '996000', worseByRaw: '4000' });
  const moved = pc.checkRequote(reviewed, fresh('994999'));
  assert.equal(moved.proceed, false);
  assert.match(moved.reason, /below your minimum of 995000/);
  const gone = pc.checkRequote(reviewed, { ok: false, refusal: 'inventory exhausted' });
  assert.equal(gone.proceed, false);
  assert.match(gone.reason, /inventory exhausted/);
});

test('re-quote: malformed inputs are refused, and the minimum always rounds down', () => {
  assert.equal(pc.minimumReceivedRaw('999', 1), '998');
  assert.equal(pc.minimumReceivedRaw('0', 100), '0');
  for (const bad of [-1, 5001, 1.5, NaN]) assert.throws(() => pc.minimumReceivedRaw('1000', bad), pc.SlippageError);
  for (const bad of ['-1', '1.5', '', '1e6']) assert.throws(() => pc.minimumReceivedRaw(bad, 50), pc.SlippageError);
});
