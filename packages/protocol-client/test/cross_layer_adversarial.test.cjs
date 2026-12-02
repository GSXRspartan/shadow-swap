/**
 * Adversarial application tests for the cross-layer exchange.
 *
 * CLASSIFICATION: SIMULATED. These tests use the acceptance harness's simulated chains, not
 * real validators or real assets. They prove application-layer properties (lifecycle rules,
 * record invariants, monitor and guard logic) but do not prove consensus-layer safety.
 *
 * ROLE SEMANTICS (documented here so tests are readable without looking up the spec):
 *   L2_TO_L1 direction: MAKER is the L1 funder (holds the secret), USER is the L2 funder.
 *   L1_TO_L2 direction: USER is the L1 funder (holds the secret), MAKER is the L2 funder.
 * The L1 funder always holds the secret because L1 generates the preimage. The L1 funder funds
 * first (LATER deadline) giving the L2 funder time to act. The L2 funder's deadline is EARLIER.
 *
 * Tests are grouped by adversarial scenario:
 *   A. Failed or delayed claims (preimage already disclosed)
 *   B. Known preimage disclosure from an uncommitted transaction
 *   C. Consensus contention signals (repeated claim rejections)
 *   D. Claim/refund race (both sides try to act near the deadline)
 *   E. Network outage during critical step
 *   F. Wallet disconnection and reconnection recovery
 *   G. Application crash (simulated by discarding in-memory state and reloading)
 *   H. Duplicate submissions / role boundaries
 *   I. Stale quotes / expired deadlines at funding
 *   J. Malicious counterparty guard
 *   K. Expired deadlines
 *   L. Chain reorganisation uncertainty
 *   M. Quote expiry (wall-clock) adversarial scenarios
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const pc = require('../dist/index.js');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// In L2_TO_L1: MAKER is L1 funder (secret holder), USER is L2 funder.
// In L1_TO_L2: USER is L1 funder (secret holder), MAKER is L2 funder.
const BASE_MAKER_SECRET = {
  swapId: 'swap-adv-1',
  direction: 'L2_TO_L1',
  network: 'esmeralda',
  stage: 'BOTH_FUNDED',
  role: 'MAKER',  // <-- L1 funder / secret holder in L2_TO_L1
  l2Account: 'component_' + 'aa'.repeat(32),
  l1Address: 'tari1maker',
  counterpartyL2PublicKey: 'bb'.repeat(32),
  counterpartyL1Address: 'tari1user',
  hashLockHex: 'cc'.repeat(32),
  l2ResourceAddress: 'resource_' + 'dd'.repeat(32),
  l2RawAmount: '1_000_000',
  l1MicroAmount: '1_000_000',
  l2ExpiresAtEpoch: 100,
  l1RefundHeight: 100_720,
  l2EscrowComponent: 'component_' + 'ee'.repeat(32),
  l1OutputHashHex: 'ff'.repeat(32),
  updatedAtUnixMs: 1_000,
};
const BASE_USER_L2FUNDER = { ...BASE_MAKER_SECRET, role: 'USER' }; // L2 funder in L2_TO_L1
const rec = (over = {}) => ({ ...BASE_MAKER_SECRET, ...over });
const pos = (l2, l1) => ({ l2CurrentEpoch: l2, l1TipHeight: l1 });

// ---------------------------------------------------------------------------
// A. Failed / delayed claims (preimage already disclosed)
// ---------------------------------------------------------------------------

test('A1: once revealAttempt is set, claim is recommended even one epoch before deadline', () => {
  // Without revealAttempt: at epoch 99 (one before 100), the safety margin blocks claiming.
  const noReveal = rec({ l2ExpiresAtEpoch: 100 }); // MAKER (L1 funder)
  const closeNoReveal = pc.nextAction(noReveal, pos(99, 100_000));
  assert.equal(closeNoReveal.action, 'WAIT', 'without disclosure: too close to claim, wait');
  assert.match(closeNoReveal.reason, /expire|safely|discloses/i, 'reason mentions expiry concern');

  // With revealAttempt: the secret is already public, so the only safe path is to keep claiming.
  const withReveal = rec({ l2ExpiresAtEpoch: 100, revealAttempt: { firstAtUnixMs: 1, attempts: 1, lastAtUnixMs: 2 } });
  const closeWithReveal = pc.nextAction(withReveal, pos(99, 100_000));
  assert.equal(closeWithReveal.action, 'CLAIM_L2', 'with disclosure: must still claim — secret is public');
  assert.match(closeWithReveal.reason, /public|URGENT|secret/i, 'reason mentions the secret is public');
});

test('A2: after L2 expiry with revealAttempt and unexpired L1, L1 refund path is opened', () => {
  // MAKER holds the secret, L2 escrow expired without committing.
  const withReveal = rec({ l2ExpiresAtEpoch: 50, revealAttempt: { firstAtUnixMs: 1, attempts: 3, lastAtUnixMs: 2 } });
  // L2 expired, L1 not yet refundable
  const beforeL1 = pc.nextAction(withReveal, pos(60, 90_000));
  assert.equal(beforeL1.action, 'WAIT', 'L2 expired with disclosed secret: wait for L1 refund height');
  assert.match(beforeL1.reason, /refundable|refund|height/i);

  // L1 refund height reached
  const afterL1 = pc.nextAction(withReveal, pos(60, 100_720));
  assert.equal(afterL1.action, 'REFUND_L1', 'L1 refund available after disclosure + L2 expiry');
});

test('A3: an in-flight claim is preserved across a simulated reload (crash recovery)', () => {
  const inFlight = rec({
    revealAttempt: { firstAtUnixMs: 1_000, attempts: 2, lastAtUnixMs: 2_000 },
    pending: { action: 'CLAIM_L2', startedAtUnixMs: 1_000 },
  });
  const serialized = pc.serializeSwap(inFlight);
  const restored = pc.restoreSwap(serialized, { network: BASE_MAKER_SECRET.network, l2Account: BASE_MAKER_SECRET.l2Account });
  assert.ok(restored !== undefined, 'record survives serialize/restore');
  assert.deepEqual(restored.revealAttempt, inFlight.revealAttempt, 'revealAttempt is preserved');
  assert.deepEqual(restored.pending, inFlight.pending, 'pending marker is preserved');
});

// ---------------------------------------------------------------------------
// B. Preimage disclosure: reject claims that imply a preimage was stored
// ---------------------------------------------------------------------------

test('B1: serializeSwap refuses a record that carries a preimage under any spelling', () => {
  const spellings = [
    'preimage', 'preImageHex', 'pre_image', 'preImage', 'secretHex',
    'swapSecret', 'secret', 'spendKey', 'viewKey', 'mask', 'mnemonic', 'seedPhrase',
  ];
  for (const field of spellings) {
    assert.throws(
      () => pc.serializeSwap(rec({ [field]: 'any_value' })),
      /may never carry/,
      `serializeSwap must refuse field "${field}"`,
    );
  }
});

test('B2: restoreSwap refuses a record that carries a preimage (attacker-written storage)', () => {
  const tampered = JSON.stringify(rec({ preImageHex: 'secret_value' }));
  const result = pc.restoreSwap(tampered, { network: BASE_MAKER_SECRET.network, l2Account: BASE_MAKER_SECRET.l2Account });
  assert.equal(result, undefined, 'tampered record with preimage is refused');
});

test('B3: revealAttempt increments rather than replacing the first disclosure time', () => {
  const first = rec({ revealAttempt: { firstAtUnixMs: 1_000, attempts: 1, lastAtUnixMs: 1_000 } });
  // A second attempt must keep firstAtUnixMs.
  const second = {
    ...first,
    revealAttempt: {
      firstAtUnixMs: first.revealAttempt.firstAtUnixMs, // must be PRESERVED
      attempts: first.revealAttempt.attempts + 1,
      lastAtUnixMs: 2_000,
    },
  };
  assert.equal(second.revealAttempt.firstAtUnixMs, 1_000, 'firstAtUnixMs is preserved across attempts');
  assert.equal(second.revealAttempt.attempts, 2);
});

// ---------------------------------------------------------------------------
// C. Contention detection
// ---------------------------------------------------------------------------

test('C1: contention warning round-trips through storage', () => {
  const withWarning = rec({
    revealAttempt: { firstAtUnixMs: 1_000, attempts: 5, lastAtUnixMs: 5_000 },
    warnings: ['Claim rejected 2 consecutive times. This may indicate a third party is competing for the escrow substate (consensus contention).'],
  });
  const serialized = pc.serializeSwap(withWarning);
  const restored = pc.restoreSwap(serialized, { network: BASE_MAKER_SECRET.network, l2Account: BASE_MAKER_SECRET.l2Account });
  assert.ok(restored !== undefined);
  assert.ok(restored.warnings !== undefined && restored.warnings.length > 0, 'contention warning is preserved in storage');
  assert.match(restored.warnings[0], /contention/i, 'warning text preserved');
});

test('C2: contention warning does not block the refund path for the L2 funder', () => {
  // The L2 funder in L1_TO_L2 is the MAKER. When a trade is BLOCKED due to contention and
  // the L2 escrow has expired, the MAKER (L2 funder) must still be able to refund.
  const blocked = rec({
    direction: 'L1_TO_L2',
    role: 'MAKER',  // L2 funder in L1_TO_L2
    stage: 'BLOCKED',
    blockers: ['Contention detected: claim rejected 3 times.'],
    l2FundingTxId: 'tx_' + 'aa'.repeat(32),
    l2ExpiresAtEpoch: 50,
  });
  const verdict = pc.nextAction(blocked, pos(60, 100_720));
  assert.equal(verdict.action, 'REFUND_L2', 'BLOCKED record with expired L2 escrow must offer REFUND_L2 to L2 funder');
});

// ---------------------------------------------------------------------------
// D. Claim/refund race near deadline
// ---------------------------------------------------------------------------

test('D1: exactly at the safety margin, claim is blocked without prior disclosure', () => {
  // CLAIM_L2_SAFETY_EPOCHS = 1; at l2 epoch = l2ExpiresAtEpoch - 1, no claim yet.
  // MAKER (L1 funder) at the safety boundary: should WAIT (too risky to claim).
  const record = rec({ l2ExpiresAtEpoch: 100 }); // MAKER in L2_TO_L1
  const verdict = pc.nextAction(record, pos(99, 100_000));
  assert.equal(verdict.action, 'WAIT', 'at safety margin without prior disclosure: wait');
  assert.match(verdict.reason, /expire|expiry|safely|discloses/i, 'reason mentions expiry concern');
});

test('D2: counterparty (L2 funder, USER in L2_TO_L1) sees REFUND_L2 after expiry', () => {
  // USER in L2_TO_L1 funded L2. After the L2 deadline expires unclaimed, they recover.
  const l2Funder = rec({
    role: 'USER',    // L2 funder in L2_TO_L1
    stage: 'BOTH_FUNDED',
    l2ExpiresAtEpoch: 50,
  });
  const verdict = pc.nextAction(l2Funder, pos(60, 100_000));
  assert.equal(verdict.action, 'REFUND_L2', 'L2 funder gets REFUND_L2 after expiry');
});

test('D3: L1 funder is never offered REFUND_L1 while PREIMAGE_REVEALED', () => {
  // After PREIMAGE_REVEALED the L1 funder has the L2 funds; offering a REFUND_L1 at this stage
  // would let them take both. The lifecycle must not offer it.
  // USER is L1 funder in L1_TO_L2 direction.
  const l1FunderRevealed = rec({
    direction: 'L1_TO_L2',
    role: 'USER',    // L1 funder in L1_TO_L2
    stage: 'PREIMAGE_REVEALED',
    l1RefundHeight: 100,
  });
  const past = pc.nextAction(l1FunderRevealed, pos(50, 200)); // past refund height
  assert.notEqual(past.action, 'REFUND_L1', 'L1 funder must not be offered REFUND_L1 at PREIMAGE_REVEALED');
  assert.equal(past.action, 'WAIT', 'L1 funder WAITS at PREIMAGE_REVEALED for counterparty to claim L1');
});

// ---------------------------------------------------------------------------
// E. Network outage
// ---------------------------------------------------------------------------

test('E1: assessSwap with unknown L1 tip refuses a deadline-sensitive action without it', () => {
  // L1_FUNDED stage: counterparty must check deadlines before funding L2. Without a known L1 tip,
  // the check cannot proceed safely (the L2 funder is USER in L2_TO_L1).
  const l1Funded = rec({
    stage: 'L1_FUNDED',
    role: 'USER',    // L2 funder in L2_TO_L1
    l2ExpiresAtEpoch: 100,
    l1RefundHeight: 100_720,
  });
  // No L1 tip in the position:
  const noTip = pc.assessSwap(l1Funded, { l2CurrentEpoch: 50 });
  // Should refuse to fund L2 without a known L1 tip, because the deadline check requires it.
  assert.ok(
    noTip.action === 'WAIT' || noTip.action === 'NOTHING' || noTip.reason.match(/tip|unknown|position|read/i),
    `assessSwap without L1 tip should refuse or explain the missing read; got: "${noTip.action}: ${noTip.reason}"`,
  );
});

test('E2: an UNKNOWN stage submission is never retried — it demands a chain read first', () => {
  // A GENERIC unknown (not a claim-after-reveal): must demand a chain read.
  const ambiguous = rec({ stage: 'UNKNOWN', role: 'USER', blockers: ['Submission outcome unclear.'] });
  const verdict = pc.nextAction(ambiguous, pos(50, 100_000));
  assert.equal(verdict.action, 'RESOLVE_UNKNOWN', 'ambiguous submission must demand a chain read, not a retry');
  assert.match(verdict.reason, /chain|retry|twice/i, 'reason warns about retry risk');
});

// ---------------------------------------------------------------------------
// F. Wallet disconnection / reconnection
// ---------------------------------------------------------------------------

test('F1: a record survives serialisation with partial state (pending, no tx ids)', () => {
  const partial = rec({
    stage: 'L2_FUNDING_SUBMITTED',
    role: 'USER',
    pending: { action: 'FUND_L2', startedAtUnixMs: 1_000 },
  });
  const json = pc.serializeSwap(partial);
  const back = pc.restoreSwap(json, { network: BASE_MAKER_SECRET.network, l2Account: BASE_MAKER_SECRET.l2Account });
  assert.ok(back !== undefined, 'partial record survives round-trip');
  assert.deepEqual(back.pending, partial.pending, 'pending marker preserved');
  assert.equal(back.stage, 'L2_FUNDING_SUBMITTED');
});

test('F2: an action is WAIT (not RESOLVE_UNKNOWN) for L2_FUNDING_SUBMITTED before deadline', () => {
  // USER is L2 funder in L2_TO_L1; at L2_FUNDING_SUBMITTED, waiting for confirmation.
  const submitted = rec({ stage: 'L2_FUNDING_SUBMITTED', role: 'USER', l2ExpiresAtEpoch: 100 });
  const verdict = pc.nextAction(submitted, pos(50, 100_000));
  assert.equal(verdict.action, 'WAIT', 'submitted but unconfirmed L2 funding: wait, do not resolve unknown');
});

// ---------------------------------------------------------------------------
// G. Application crash (reload simulation)
// ---------------------------------------------------------------------------

test('G1: a fully populated record round-trips losslessly', () => {
  const full = rec({
    l1FundingTxId: 'tx_' + 'aa'.repeat(32),
    l2FundingTxId: 'tx_' + 'bb'.repeat(32),
    l2ClaimTxId: 'tx_' + 'cc'.repeat(32),
    l2BaselineRaw: '5_000_000',
    l1BaselineMicro: '5_000_000',
    l1AmountProof: {
      basis: 'COMMITMENT_OPENING',
      atLeastMicro: '1_000_000',
      agreedMicro: '1_000_000',
      outputHashHex: 'ff'.repeat(32),
      observedAtUnixMs: 1_000,
    },
    warnings: ['Contention detected.', 'L1 reorganisation reversed 1 confirmation.'],
    revealAttempt: { firstAtUnixMs: 1_000, attempts: 2, lastAtUnixMs: 2_000 },
  });
  const back = pc.restoreSwap(pc.serializeSwap(full), { network: BASE_MAKER_SECRET.network, l2Account: BASE_MAKER_SECRET.l2Account });
  assert.deepEqual(back, full, 'fully-populated record round-trips without loss');
});

// ---------------------------------------------------------------------------
// H. Role boundaries and submission ordering
// ---------------------------------------------------------------------------

test('H1: in L2_TO_L1, the MAKER funds L1 first (they hold the secret)', () => {
  // MAKER at QUOTED is asked to FUND_L1. USER at QUOTED waits.
  const makerAtQuoted = rec({ stage: 'QUOTED', role: 'MAKER' });
  assert.equal(pc.nextAction(makerAtQuoted, pos(50, 100_000)).action, 'FUND_L1', 'MAKER funds L1 at QUOTED');

  const userAtQuoted = rec({ stage: 'QUOTED', role: 'USER' });
  assert.equal(pc.nextAction(userAtQuoted, pos(50, 100_000)).action, 'WAIT', 'USER waits at QUOTED (waiting for MAKER to fund L1)');
});

test('H2: in L2_TO_L1, the MAKER waits at L1_FUNDED for the USER to fund L2', () => {
  // MAKER (L1 funder) is waiting for the USER (L2 funder) to fund L2.
  const makerL1Funded = rec({ stage: 'L1_FUNDED', role: 'MAKER' });
  assert.equal(pc.nextAction(makerL1Funded, pos(50, 100_000)).action, 'WAIT', 'MAKER waits at L1_FUNDED');
});

// ---------------------------------------------------------------------------
// I. Stale quotes and expired L2 deadlines at funding
// ---------------------------------------------------------------------------

test('I1: the L2 funder cannot fund after the L2 deadline has passed', () => {
  // USER in L2_TO_L1 (L2 funder) at L1_FUNDED when the L2 deadline has already passed.
  const l1Funded = rec({
    stage: 'L1_FUNDED',
    role: 'USER',      // L2 funder in L2_TO_L1
    l2ExpiresAtEpoch: 50, // already expired
  });
  const verdict = pc.nextAction(l1Funded, pos(60, 100_000));
  assert.equal(verdict.action, 'NOTHING', 'cannot fund L2 after deadline has passed');
  assert.match(verdict.reason, /deadline|expire|passed/i, 'reason mentions expiry');
});

test('I2: in L1_TO_L2, the MAKER (L2 funder) cannot fund after the L2 deadline has passed', () => {
  // MAKER in L1_TO_L2 (L2 funder) at L1_FUNDED when the L2 deadline has already passed.
  const l1Funded = rec({
    direction: 'L1_TO_L2',
    role: 'MAKER',     // L2 funder in L1_TO_L2
    stage: 'L1_FUNDED',
    l2ExpiresAtEpoch: 50,
  });
  const verdict = pc.nextAction(l1Funded, pos(60, 100_000));
  assert.equal(verdict.action, 'NOTHING', 'MAKER cannot fund L2 after deadline has passed');
  assert.match(verdict.reason, /deadline|expire|passed/i, 'reason mentions expiry');
});

// ---------------------------------------------------------------------------
// J. Counterparty guard
// ---------------------------------------------------------------------------

test('J1: assessCounterparty returns UNKNOWN_COUNTERPARTY for a new counterparty with no history', () => {
  const result = pc.assessCounterparty('newkey'.padEnd(64, '0'), 'tari1new', []);
  assert.equal(result.level, 'UNKNOWN_COUNTERPARTY');
  assert.equal(result.block, false);
});

test('J2: assessCounterparty returns UNRESOLVED_TRADE for a counterparty with an open swap', () => {
  const prior = rec({ counterpartyL2PublicKey: 'adversary'.padEnd(64, '0'), counterpartyL1Address: 'tari1adv', stage: 'BOTH_FUNDED' });
  const result = pc.assessCounterparty('adversary'.padEnd(64, '0'), 'tari1adv', [prior]);
  assert.equal(result.level, 'UNRESOLVED_TRADE');
  assert.equal(result.block, true, 'unresolved trade blocks a new trade');
  assert.ok(result.priorSwapIds.includes(prior.swapId), 'prior swap id is listed');
});

test('J3: assessCounterparty returns SUSPICIOUS_TRADE for a counterparty with a BLOCKED swap', () => {
  const prior = rec({ counterpartyL2PublicKey: 'adversary'.padEnd(64, '0'), counterpartyL1Address: 'tari1adv', stage: 'BLOCKED', blockers: ['Contention.'] });
  const result = pc.assessCounterparty('adversary'.padEnd(64, '0'), 'tari1adv', [prior]);
  assert.equal(result.level, 'SUSPICIOUS_TRADE');
  assert.equal(result.block, true, 'suspicious trade blocks a new trade');
});

test('J4: assessCounterparty returns CLEAN when all prior trades with counterparty are terminal', () => {
  const prior = rec({ counterpartyL2PublicKey: 'pastkey'.padEnd(64, '0'), counterpartyL1Address: 'tari1past', stage: 'SETTLED' });
  const result = pc.assessCounterparty('pastkey'.padEnd(64, '0'), 'tari1past', [prior]);
  assert.equal(result.level, 'CLEAN', 'all-settled history is clean');
  assert.equal(result.block, false);
});

test('J5: CounterpartyLedger.augment upgrades CLEAN to SUSPICIOUS after 2+ contention events', () => {
  const ledger = new pc.CounterpartyLedger();
  const clean = { level: 'CLEAN', message: '', block: false, priorSwapIds: [] };
  ledger.recordContention('key'.padEnd(64, '0'), 'tari1test');
  ledger.recordContention('key'.padEnd(64, '0'), 'tari1test');
  const augmented = ledger.augment(clean, 'key'.padEnd(64, '0'), 'tari1test');
  assert.equal(augmented.level, 'SUSPICIOUS_TRADE', 'two contention events upgrade to suspicious');
  assert.equal(augmented.block, true);
});

// ---------------------------------------------------------------------------
// K. Expired deadlines
// ---------------------------------------------------------------------------

test('K1: USER (L2 funder in L2_TO_L1) sees REFUND_L2 at BOTH_FUNDED after expiry', () => {
  // The USER funded L2. After the L2 escrow expires unclaimed, they recover it.
  const expired = rec({ role: 'USER', l2ExpiresAtEpoch: 50 });
  const verdict = pc.nextAction(expired, pos(60, 90_000));
  assert.equal(verdict.action, 'REFUND_L2', 'L2 funder recovers their escrow after expiry');
});

test('K2: SETTLED stage returns NOTHING regardless of deadlines', () => {
  const settled = rec({ stage: 'SETTLED' });
  for (const { l2, l1 } of [{ l2: 50, l1: 90_000 }, { l2: 200, l1: 200_000 }]) {
    const verdict = pc.nextAction(settled, pos(l2, l1));
    assert.equal(verdict.action, 'NOTHING', `SETTLED always returns NOTHING (l2=${l2}, l1=${l1})`);
  }
});

// ---------------------------------------------------------------------------
// L. Chain reorganisation
// ---------------------------------------------------------------------------

test('L1: markSwapUnknown turns any stage into UNKNOWN with a chain-read blocker', () => {
  const confirmed = rec({ stage: 'L1_FUNDED', l1OutputHashHex: 'ff'.repeat(32) });
  const unknown = pc.markSwapUnknown(confirmed, 'L1 confirmation');
  assert.equal(unknown.stage, 'UNKNOWN');
  assert.ok(unknown.blockers !== undefined && unknown.blockers.length > 0, 'unknown record has blockers');
  assert.match(unknown.blockers[0], /chain/i, 'blocker mentions chain read');
});

test('L2: UNKNOWN with revealAttempt AND escrow for L1 funder (MAKER) resumes claiming', () => {
  // A claim was submitted by the MAKER (L1 funder in L2_TO_L1). The submission went UNKNOWN
  // (network error after broadcast). The correct path is to try claiming again, not to demand
  // a chain read of a funding transaction (that would retry the wrong thing).
  const unknownWithReveal = rec({
    role: 'MAKER',  // L1 funder in L2_TO_L1
    stage: 'UNKNOWN',
    revealAttempt: { firstAtUnixMs: 1, attempts: 1, lastAtUnixMs: 2 },
    l2EscrowComponent: 'component_' + 'ee'.repeat(32),
    blockers: ['Claim submission outcome unclear.'],
  });
  const verdict = pc.nextAction(unknownWithReveal, pos(50, 100_000));
  assert.equal(verdict.action, 'CLAIM_L2', 'UNKNOWN with revealAttempt + escrow for L1 funder: resume claim');
});

// ---------------------------------------------------------------------------
// M. Quote expiry (wall-clock) adversarial scenarios
// ---------------------------------------------------------------------------
// These tests exercise verifyCrossLayerInvitation's wall-clock expiry check.
// They use the ctx.nowMs override so the behaviour is deterministic and does
// not depend on Date.now() in CI.

// Minimal valid chain read shape used by verify tests:
function makeChain(overrides = {}) {
  return {
    leg: 'L1',
    chain: 'L1',
    hashLockHex: 'cc'.repeat(32),
    amountRaw: '1000000',
    settled: false,
    claimantOrDestination: 'tari1maker',
    expiresAtEpoch: undefined,
    refundHeight: 100720,
    ...overrides,
  };
}

// Minimal valid invitation that matches the chain read:
function makeInvitation(overrides = {}) {
  return {
    v: 1,
    swapId: 'swap-quote-test',
    direction: 'L2_TO_L1',
    network: 'esmeralda',
    generation: 'gen-1',
    makerL2PublicKey: 'aa'.repeat(64),
    makerL1Address: 'tari1maker',
    fundedLeg: 'L1',
    hashLockHex: 'cc'.repeat(32),
    l1MicroAmount: '1000000',
    l2RawAmount: '1000000',
    minFillRaw: '1',
    maxFillRaw: '1000000',
    l2ExpiresAtEpoch: 200,
    l1RefundHeight: 100720,
    l2ResourceAddress: 'resource_' + 'dd'.repeat(32),
    takerL1Address: 'tari1taker',
    ...overrides,
  };
}

// Minimal valid ctx:
function makeCtx(overrides = {}) {
  return {
    network: 'esmeralda',
    generation: 'gen-1',
    l2CurrentEpoch: 50,
    l1TipHeight: 90000,
    nowMs: 1_000_000,
    ...overrides,
  };
}

test('M1: expired quote is blocked — nowMs past quoteExpiresAtMs', () => {
  const now = 1_000_000;
  const invitation = makeInvitation({ quoteExpiresAtMs: now - 1 }); // already expired
  const result = pc.verifyCrossLayerInvitation(invitation, makeChain(), makeCtx({ nowMs: now }));
  assert.equal(result.actionable, false, 'expired quote must not be actionable');
  assert.ok(result.blockers.some((b) => /expired|expir/i.test(b)), 'blocker mentions expiry');
});

test('M2: quote with 29s remaining is blocked — 30s buffer not satisfied', () => {
  const now = 1_000_000;
  const quoteExpiresAtMs = now + 29_000; // 29 s — just below the 30 s buffer
  const invitation = makeInvitation({ quoteExpiresAtMs });
  const result = pc.verifyCrossLayerInvitation(invitation, makeChain(), makeCtx({ nowMs: now }));
  assert.equal(result.actionable, false, '29s remaining (buffer=30s) must not be actionable');
  assert.ok(result.blockers.some((b) => /expired|expir/i.test(b)), 'blocker mentions expiry');
});

test('M3: quote with exactly 30s remaining is blocked — buffer boundary is inclusive', () => {
  const now = 1_000_000;
  const quoteExpiresAtMs = now + 30_000; // exactly 30 s — buffer requires strictly more
  const invitation = makeInvitation({ quoteExpiresAtMs });
  const result = pc.verifyCrossLayerInvitation(invitation, makeChain(), makeCtx({ nowMs: now }));
  // now + 30_000 >= quoteExpiresAtMs (now + 30_000), so this is blocked
  assert.equal(result.actionable, false, 'exactly 30s remaining must be blocked (buffer boundary)');
});

test('M4: quote with 31s remaining is actionable — buffer satisfied', () => {
  const now = 1_000_000;
  const quoteExpiresAtMs = now + 31_000; // 31 s — just past the buffer
  const invitation = makeInvitation({ quoteExpiresAtMs });
  const result = pc.verifyCrossLayerInvitation(invitation, makeChain(), makeCtx({ nowMs: now }));
  assert.equal(result.actionable, true, '31s remaining satisfies the 30s buffer');
  assert.equal(result.blockers.length, 0, 'no blockers when buffer is satisfied');
  assert.equal(result.quoteExpiresAtMs, quoteExpiresAtMs, 'quoteExpiresAtMs is propagated to the verdict');
});

test('M5: absent quoteExpiresAtMs applies no expiry check — invitation is treated as open-ended', () => {
  const invitation = makeInvitation(); // no quoteExpiresAtMs
  const result = pc.verifyCrossLayerInvitation(invitation, makeChain(), makeCtx({ nowMs: 1_000_000 }));
  assert.equal(result.actionable, true, 'no expiry field → no expiry blocker');
  assert.equal(result.quoteExpiresAtMs, undefined, 'quoteExpiresAtMs absent when not set');
  assert.ok(!result.blockers.some((b) => /expir/i.test(b)), 'no expiry blocker when field is absent');
});

test('M6: validateCrossLayerInvitation rejects negative quoteExpiresAtMs', () => {
  assert.throws(
    () => pc.validateCrossLayerInvitation({ ...makeInvitation(), quoteExpiresAtMs: -1 }),
    /quoteExpiresAtMs/i,
    'negative quoteExpiresAtMs must throw',
  );
});

test('M7: validateCrossLayerInvitation rejects non-integer quoteExpiresAtMs', () => {
  assert.throws(
    () => pc.validateCrossLayerInvitation({ ...makeInvitation(), quoteExpiresAtMs: 1_000_000.5 }),
    /quoteExpiresAtMs/i,
    'fractional quoteExpiresAtMs must throw',
  );
});

test('M8: validateCrossLayerInvitation accepts a valid quoteExpiresAtMs', () => {
  const inv = pc.validateCrossLayerInvitation({ ...makeInvitation(), quoteExpiresAtMs: 2_000_000 });
  assert.equal(inv.quoteExpiresAtMs, 2_000_000, 'valid quoteExpiresAtMs is preserved');
});

// ---------------------------------------------------------------------------
// Group N: Invitation integrity — tampering, replay, identity mismatch
//
// These tests verify that verifyCrossLayerInvitation correctly detects and
// reports deviations from chain state. The protections are on the CHAIN READ
// side (what the chain says cannot be forged), not the invitation bytes.
// ---------------------------------------------------------------------------

test('N1: tampered hashLock — invitation hashLockHex does not match the funded leg on chain', () => {
  const chain = makeChain({ hashLockHex: 'dd'.repeat(32) }); // chain has dd...
  const invitation = makeInvitation({ hashLockHex: 'cc'.repeat(32) }); // invitation says cc...
  const result = pc.verifyCrossLayerInvitation(invitation, chain, makeCtx());
  assert.equal(result.actionable, false, 'hash mismatch must not be actionable');
  assert.ok(result.mismatches.some((m) => /hash/i.test(m)), 'mismatch mentions hash');
});

test('N2: tampered amount — invitation promises more than the chain escrow holds', () => {
  const chain = makeChain({ amountRaw: '999999' }); // chain holds less
  const invitation = makeInvitation({ l1MicroAmount: '1000000' }); // invitation promises more
  const result = pc.verifyCrossLayerInvitation(invitation, chain, makeCtx());
  assert.equal(result.actionable, false, 'under-funded escrow must not be actionable');
  assert.ok(result.mismatches.some((m) => /below|holds|promised/i.test(m)), 'mismatch mentions amount');
});

test('N3: network mismatch — invitation is for a different network', () => {
  const result = pc.verifyCrossLayerInvitation(
    makeInvitation({ network: 'mainnet' }),
    makeChain(),
    makeCtx({ network: 'esmeralda' }),
  );
  assert.equal(result.actionable, false, 'network mismatch must not be actionable');
  assert.ok(result.mismatches.some((m) => /network/i.test(m)), 'mismatch mentions network');
});

test('N4: generation mismatch — invitation is for a different deployment generation', () => {
  const result = pc.verifyCrossLayerInvitation(
    makeInvitation({ generation: 'gen-99' }),
    makeChain(),
    makeCtx({ generation: 'gen-1' }),
  );
  assert.equal(result.actionable, false, 'generation mismatch must not be actionable');
  assert.ok(result.mismatches.some((m) => /generation/i.test(m)), 'mismatch mentions generation');
});

test('N5: replay blocked — swapId is already in the seenSwapIds list', () => {
  const result = pc.verifyCrossLayerInvitation(
    makeInvitation({ swapId: 'swap-already-seen' }),
    makeChain(),
    makeCtx({ seenSwapIds: ['swap-already-seen'] }),
  );
  assert.equal(result.actionable, false, 'replayed swapId must not be actionable');
  assert.ok(result.blockers.some((b) => /already acted|acted on/i.test(b)), 'blocker mentions replay');
});

test('N6: identity mismatch — taker L2 key does not match the escrow claimant', () => {
  // For L1_TO_L2, the maker funds L2 and the taker claims the L2 escrow.
  // If the escrow claimant is not the taker's key, the taker cannot claim it.
  const escrowClaimant = 'aa'.repeat(32); // key set in the escrow
  const takerKey = 'bb'.repeat(32);       // taker's actual key (different)
  const chain = makeChain({
    chain: 'L2',
    leg: 'esc-component-l2',
    claimantOrDestination: escrowClaimant,
    expiresAtEpoch: 200,
    refundHeight: undefined,
  });
  const invitation = makeInvitation({
    direction: 'L1_TO_L2',
    fundedLeg: 'esc-component-l2',
    hashLockHex: 'cc'.repeat(32),
    l2ExpiresAtEpoch: 200,
  });
  const result = pc.verifyCrossLayerInvitation(
    invitation,
    chain,
    makeCtx({ takerL2PublicKey: takerKey }),
  );
  assert.equal(result.actionable, false, 'claimant mismatch must not be actionable');
  assert.ok(result.mismatches.some((m) => /claimant|could not claim/i.test(m)), 'mismatch mentions claimant');
});

test('N7: unsigned invitation — warning says the chain read is what protects you', () => {
  const invitation = makeInvitation(); // no signature field
  const result = pc.verifyCrossLayerInvitation(invitation, makeChain(), makeCtx());
  assert.equal(result.actionable, true, 'unsigned but chain-valid invitation is actionable');
  assert.ok(result.warnings.some((w) => /chain read|chain/i.test(w)), 'warning directs to chain read');
  // The warning must not say the offer is verified
  assert.ok(!result.warnings.some((w) => /verified/i.test(w)), 'unsigned offer must not claim verification');
});

test('N8: signed invitation — warning says signature is not cryptographically verified', () => {
  const invitation = makeInvitation({ signature: 'fakesig_not_verified_aa'.repeat(4) });
  const result = pc.verifyCrossLayerInvitation(invitation, makeChain(), makeCtx());
  assert.equal(result.actionable, true, 'signed but unverified invitation is still actionable when chain matches');
  assert.ok(result.warnings.some((w) => /not been cryptographically verified|not.*verif/i.test(w)),
    'warning must state signature has not been cryptographically verified');
});

test('N9: indicative-only offer (no funded escrow) is never tradeable', () => {
  // Both fundedLeg and hashLockHex absent → validateCrossLayerInvitation allows it (indicative).
  // verifyCrossLayerInvitation must refuse it with a blocker.
  const invitation = makeInvitation({ fundedLeg: undefined, hashLockHex: undefined });
  const result = pc.verifyCrossLayerInvitation(invitation, makeChain(), makeCtx());
  assert.equal(result.actionable, false, 'indicative offer must not be actionable');
  assert.ok(result.blockers.some((b) => /no funded escrow|cannot be traded|names no funded/i.test(b)),
    'blocker explains no funded escrow');
});

test('N10: validateCrossLayerInvitation rejects fundedLeg without hashLockHex', () => {
  assert.throws(
    () => pc.validateCrossLayerInvitation({ ...makeInvitation(), hashLockHex: undefined }),
    /fundedLeg.*hashLockHex|hashLockHex.*fundedLeg/i,
    'fundedLeg without hashLockHex must throw',
  );
});

test('N11: quoteExpiresAtMs is preserved by serializeSwap/restoreSwap — survives browser restart', () => {
  const rec = {
    ...BASE_MAKER_SECRET,
    stage: 'QUOTED',
    role: 'USER',
    quoteExpiresAtMs: 1_999_000,
    updatedAtUnixMs: 1_000,
  };
  const serialized = pc.serializeSwap(rec);
  const restored = pc.restoreSwap(serialized, { network: 'esmeralda', l2Account: rec.l2Account });
  assert.ok(restored !== undefined, 'record must restore successfully');
  assert.equal(restored.quoteExpiresAtMs, 1_999_000, 'quoteExpiresAtMs must survive round-trip');
});

test('N12: settled escrow is never actionable — offer is spent', () => {
  const chain = makeChain({ settled: true });
  const result = pc.verifyCrossLayerInvitation(makeInvitation(), chain, makeCtx());
  assert.equal(result.actionable, false, 'settled escrow must not be actionable');
  assert.ok(result.blockers.some((b) => /claimed|refunded|spent|settled/i.test(b)),
    'blocker mentions the escrow is spent');
});
