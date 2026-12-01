// Submarine swap protocol core: scripts, deadlines, decisions, transcript, journal, verification and the model.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const sub = require('../dist/submarine/index.js');

const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'submarine_l1_script_vectors.json'), 'utf8'));

// ---- L1 scripts, against Minotari's real interpreter (fixture produced by tari_script's own Opcode encoder) --------

test('the stock HTLC builder reproduces the wallet script byte for byte', () => {
  const k = vectors.keys;
  const hex = sub.buildStockShaHtlc({
    hashHex: vectors.preimage_sha256,
    claimKeyHex: k.claim_K_B,
    refundHeight: vectors.stock.refund_height,
    refundKeyHex: k.refund_K_A,
  });
  assert.equal(hex, vectors.stock.script_hex);
  assert.deepEqual(sub.parseStockShaHtlc(hex), {
    hashHex: vectors.preimage_sha256,
    claimKeyHex: k.claim_K_B,
    refundHeight: vectors.stock.refund_height,
    refundKeyHex: k.refund_K_A,
  });
});

test('the PTLC builder (RFC-0310 without the lapse) matches the interpreter-verified script', () => {
  const k = vectors.keys;
  assert.equal(
    sub.buildPtlcScript({
      adaptorPointHex: k.adaptor_T,
      preimageHashHex: vectors.preimage_sha256,
      swapKeyHex: k.swap_K_Sb,
      refundKeyHex: k.refund_K_Sa,
      closeHeight: vectors.ptlc.close_height,
    }),
    vectors.ptlc.script_hex,
  );
  assert.equal(
    sub.buildRfc0310AsWritten({
      adaptorPointHex: k.adaptor_T,
      preimageHashHex: vectors.preimage_sha256,
      swapKeyHex: k.swap_K_Sb,
      refundKeyHex: k.refund_K_Sa,
      refundPointHex: k.refund_point_T_a,
      closeHeight: vectors.rfc_as_written.close_height,
      lapseHeight: vectors.rfc_as_written.lapse_height,
    }),
    vectors.rfc_as_written.script_hex,
  );
});

test('the interpreter cases the fixture records all passed, including the live-forever claim and lapse branches', () => {
  const byName = Object.fromEntries(vectors.cases.map((c) => [c.case, c.pass]));
  assert.ok(vectors.cases.length >= 18);
  assert.ok(vectors.cases.every((c) => c.pass));
  assert.equal(byName['stock: claim with preimage at 101000'], true, 'stock claim stays live after the refund height');
  assert.equal(byName['ptlc: refund long after h1'], true, 'no-lapse refund has no deadline');
  assert.equal(byName['rfc: lapse long after h2'], true, 'RFC lapse is live forever after h2');
});

test('the stock HTLC parser refuses anything that is not exactly the wallet script', () => {
  const good = vectors.stock.script_hex;
  assert.throws(() => sub.parseStockShaHtlc(good + '00'), sub.L1ScriptError);
  assert.throws(() => sub.parseStockShaHtlc(good.slice(0, -2)), sub.L1ScriptError);
  assert.throws(() => sub.parseStockShaHtlc('b2' + good.slice(2)), sub.L1ScriptError);
  assert.throws(() => sub.parseStockShaHtlc('zz'), sub.L1ScriptError);
});

test('heights encode as unsigned LEB128', () => {
  assert.deepEqual([...sub.encodeVarU64(0)], [0]);
  assert.deepEqual([...sub.encodeVarU64(127)], [0x7f]);
  assert.deepEqual([...sub.encodeVarU64(128)], [0x80, 0x01]);
  assert.deepEqual([...sub.encodeVarU64(2000)], [0xd0, 0x0f]);
});

// ---- deadlines on real network constants -----------------------------------------------------------------------------

test('Esmeralda: the SHA escrow epoch leaves both parties their windows inside the stock 720-block HTLC', () => {
  const t = sub.SUBMARINE_TIMING.esmeralda;
  const fundedAt = 100_000;
  const h1 = fundedAt + sub.STOCK_WALLET_HTLC_REFUND_BLOCKS;
  const E = sub.shaEscrowEpoch(t, h1);
  // tariSeller: the latest successful reveal plus reaction and mining lands strictly before h1.
  assert.ok(sub.latestEpochStart(t, E) - 1 + t.reactionBlocks + t.l1MineDelayBlocks <= h1 - 1 - t.safetyMarginBlocks);
  // xtmSeller: a reveal right after funding (+confirmations) is still safe.
  const escrowAt = fundedAt + t.l1FinalityConfirmations + t.l2CommitDelayBlocks;
  assert.ok(sub.shaFundingStillUseful(t, fundedAt + t.l1FinalityConfirmations, E));
  assert.ok(sub.shaRevealStillSafe(t, escrowAt + t.reactionBlocks, E));
  const revealWindow = sub.earliestEpochStart(t, E) - escrowAt;
  assert.ok(revealWindow > 300, `reveal window ${revealWindow} blocks`);
});

test('PTLC: the refund epoch cannot open before the xtmSeller can claim after the latest swap', () => {
  for (const t of Object.values(sub.SUBMARINE_TIMING)) {
    for (const h1 of [1_000, 54_321, 1_000_000]) {
      const Er = sub.ptlcRefundEpoch(t, h1);
      assert.ok(h1 - 1 + t.reactionBlocks + t.l2CommitDelayBlocks + t.safetyMarginBlocks < sub.earliestEpochStart(t, Er));
      assert.ok(sub.ptlcSwapStillSafe(t, h1 - 1 - t.l1MineDelayBlocks - t.safetyMarginBlocks, h1));
      assert.ok(!sub.ptlcSwapStillSafe(t, h1 - t.l1MineDelayBlocks - t.safetyMarginBlocks, h1));
    }
  }
});

// ---- the decision function -----------------------------------------------------------------------------------------

const leg = (extra) => ({ confirmations: 20, verified: true, spent: false, myClaimPending: false, myRefundPending: false, ...extra });
const obs = (extra) => ({
  now: 0,
  epoch: 0,
  l1: null,
  l2: null,
  secretKnown: false,
  presigVerified: false,
  preimageVerified: false,
  counterpartyLegClaimed: false,
  ...extra,
});
const decide = (profile, role, observation, journal = sub.EMPTY_JOURNAL) =>
  sub.decideSubmarineActions({ profile, role, timing: sub.MODEL_TIMING, journal, observation, fundL1By: 1 });

test('sha xtmSeller reveals only against a verified escrow, and only while the claim can still commit', () => {
  const T = sub.MODEL_TIMING;
  const E = 4;
  const lastSafe = sub.earliestEpochStart(T, E) - T.safetyMarginBlocks - T.l2CommitDelayBlocks - 1;
  const base = { secretKnown: true, l2: leg({ escrowEpoch: E }) };
  assert.ok(decide('sha256-stock-htlc', 'xtmSeller', obs({ ...base, now: lastSafe })).includes('BROADCAST_L2_CLAIM'));
  assert.ok(!decide('sha256-stock-htlc', 'xtmSeller', obs({ ...base, now: lastSafe + 1 })).includes('BROADCAST_L2_CLAIM'));
  assert.ok(!decide('sha256-stock-htlc', 'xtmSeller', obs({ ...base, now: 0, l2: leg({ escrowEpoch: E, verified: false }) })).includes('BROADCAST_L2_CLAIM'));
  // Once revealed, keep the claim in flight while the leaf is open, even past the "safe to reveal" point.
  const revealed = { ...sub.EMPTY_JOURNAL, revealed: true };
  assert.ok(decide('sha256-stock-htlc', 'xtmSeller', obs({ ...base, now: lastSafe + 1, epoch: E - 1 }), revealed).includes('BROADCAST_L2_CLAIM'));
});

test('tariSeller never funds against a stale or unverified L1 leg', () => {
  const l1 = leg({ closeHeight: 200, confirmations: 1 });
  assert.ok(decide('sha256-stock-htlc', 'tariSeller', obs({ now: 2, l1 })).includes('FUND_L2'));
  assert.ok(!decide('sha256-stock-htlc', 'tariSeller', obs({ now: 2, l1: { ...l1, verified: false } })).includes('FUND_L2'));
  // Mined at height 40, long after the quote's funding window: a stale quote.
  assert.ok(!decide('sha256-stock-htlc', 'tariSeller', obs({ now: 40, l1 })).includes('FUND_L2'));
});

test('ptlc tariSeller reveals t only while the swap is certain to be mined before h1', () => {
  const T = sub.MODEL_TIMING;
  const l1 = leg({ closeHeight: 20 });
  const ok = obs({ now: 20 - 1 - T.l1MineDelayBlocks, l1, preimageVerified: true });
  assert.ok(decide('rfc0310-ptlc', 'tariSeller', ok).includes('BROADCAST_L1_CLAIM'));
  assert.ok(!decide('rfc0310-ptlc', 'tariSeller', { ...ok, now: ok.now + 1 }).includes('BROADCAST_L1_CLAIM'));
  assert.ok(!decide('rfc0310-ptlc', 'tariSeller', { ...ok, preimageVerified: false }).includes('BROADCAST_L1_CLAIM'));
});

test('the xtmSeller refund has no deadline and is skipped once the TARI was claimed', () => {
  const l1 = leg({ closeHeight: 20 });
  assert.ok(decide('rfc0310-ptlc', 'xtmSeller', obs({ now: 1_000_000, l1 })).includes('BROADCAST_L1_REFUND'));
  assert.ok(!decide('rfc0310-ptlc', 'xtmSeller', obs({ now: 19, l1 })).includes('BROADCAST_L1_REFUND'));
  assert.ok(!decide('rfc0310-ptlc', 'xtmSeller', obs({ now: 30, l1, counterpartyLegClaimed: true })).includes('BROADCAST_L1_REFUND'));
});

// ---- transcript binding (P7) ---------------------------------------------------------------------------------------

const hex = (c) => c.repeat(64);
const terms = (over = {}) => ({
  version: 1,
  profile: 'sha256-stock-htlc',
  networks: { l1: 'esmeralda', l2: 'esmeralda-ootle-v0.57' },
  swapNonce: hex('a'),
  xtmSeller: { l1WalletId: hex('1'), l2AccountId: hex('2'), l1ScriptKey: hex('3'), l2Key: hex('4') },
  tariSeller: { l1WalletId: hex('5'), l2AccountId: hex('6'), l1ScriptKey: hex('7'), l2Key: hex('8') },
  xtmAmountMicro: '1000000',
  tariAmountMicro: '2500000',
  lock: { kind: 'sha256', hash: hex('9') },
  l1: { kind: 'stock-htlc', refundWindowBlocks: 720 },
  fundL1By: 100,
  l2ClaimFeeMicro: '2000',
  ...over,
});

test('every agreed term — network, wallet, amount, lock, deadline, fee — changes the transcript hash', async () => {
  const base = await sub.transcriptHash(terms());
  const variants = [
    { networks: { l1: 'mainnet', l2: 'esmeralda-ootle-v0.57' } },
    { networks: { l1: 'esmeralda', l2: 'other-ootle' } },
    { swapNonce: hex('b') },
    { xtmSeller: { ...terms().xtmSeller, l1WalletId: hex('c') } },
    { tariSeller: { ...terms().tariSeller, l2AccountId: hex('d') } },
    { xtmAmountMicro: '1000001' },
    { tariAmountMicro: '2500001' },
    { lock: { kind: 'sha256', hash: hex('e') } },
    { l1: { kind: 'stock-htlc', refundWindowBlocks: 721 } },
    { fundL1By: 101 },
    { l2ClaimFeeMicro: '2001' },
    // Swapping the two parties' identities is a different swap.
    { xtmSeller: terms().tariSeller, tariSeller: terms().xtmSeller },
  ];
  const seen = new Set([base]);
  for (const v of variants) {
    const h = await sub.transcriptHash(terms(v));
    assert.ok(!seen.has(h), JSON.stringify(v));
    seen.add(h);
  }
  // Key order does not matter: the encoding is canonical.
  const reordered = Object.fromEntries(Object.entries(terms()).reverse());
  assert.equal(await sub.transcriptHash(reordered), base);
});

test('terms that defeat the construction are refused', async () => {
  await assert.rejects(sub.transcriptHash(terms({ tariSeller: { ...terms().tariSeller, l2Key: hex('4') } })), /Ootle keys must differ/);
  await assert.rejects(sub.transcriptHash(terms({ tariSeller: { ...terms().tariSeller, l1ScriptKey: hex('3') } })), /script keys must differ/);
  await assert.rejects(sub.transcriptHash(terms({ l2ClaimFeeMicro: '2500000' })), /claim fee/);
  await assert.rejects(sub.transcriptHash(terms({ profile: 'rfc0310-ptlc' })), /adaptor point/);
  await assert.rejects(sub.transcriptHash(terms({ xtmAmountMicro: '-1' })), /integer string/);
  await assert.rejects(sub.transcriptHash(terms({ swapNonce: 'A'.repeat(64) })), /lower-case hex/);
});

test('a message from another swap is refused, and the unspendable key is swap-specific', async () => {
  const h1 = await sub.transcriptHash(terms());
  const h2 = await sub.transcriptHash(terms({ swapNonce: hex('b') }));
  assert.throws(() => sub.acceptSubmarineMessage(h1, { transcriptHash: h2, kind: 'pre-image', payload: {} }), /another swap/);
  sub.acceptSubmarineMessage(h1, { transcriptHash: h1, kind: 'pre-image', payload: {} });
  const k1 = Buffer.from(await sub.unspendableKeyInput(h1)).toString('hex');
  const k2 = Buffer.from(await sub.unspendableKeyInput(h2)).toString('hex');
  assert.equal(k1.length, 128);
  assert.notEqual(k1, k2);
  assert.equal(await sub.jointSwapNonce(hex('1'), hex('2')), await sub.jointSwapNonce(hex('1'), hex('2')));
  assert.notEqual(await sub.jointSwapNonce(hex('1'), hex('2')), await sub.jointSwapNonce(hex('2'), hex('1')));
});

// ---- durable record ------------------------------------------------------------------------------------------------

test('the journal is write-ahead, role-checked, secret-free and tamper-evident', async () => {
  let r = await sub.newSwapRecord(terms(), 'xtmSeller', '2026-12-01T00:00:00Z');
  r = sub.recordIntent(r, 'FUND_L1', '2026-12-01T00:00:01Z');
  assert.equal(r.journal.l1FundingBroadcast, true);
  r = sub.recordIntent(r, 'BROADCAST_L2_CLAIM', '2026-12-01T00:00:02Z');
  assert.equal(r.journal.revealed, true, 'the sha xtmSeller claim reveals the preimage');
  assert.throws(() => sub.recordIntent(r, 'FUND_L2', 'x'), /never takes/);

  const preimage = hex('f');
  const json = sub.serializeSwapRecord(r, [preimage]);
  assert.deepEqual(await sub.parseSwapRecord(json), r);
  const leaking = { ...r, terms: { ...r.terms, xtmSeller: { ...r.terms.xtmSeller, l2AccountId: preimage } } };
  assert.throws(() => sub.serializeSwapRecord(leaking, [preimage]));
  const tampered = JSON.parse(json);
  tampered.terms.tariAmountMicro = '2500001';
  await assert.rejects(sub.parseSwapRecord(JSON.stringify(tampered)), /does not match its terms/);
  const gap = JSON.parse(json);
  gap.events.splice(1, 1);
  await assert.rejects(sub.parseSwapRecord(JSON.stringify(gap)), /append-only/);
});

// ---- escrow verification -------------------------------------------------------------------------------------------

test('only the agreed KeyAndScript escrow with the unspendable key, agreed root and full value is accepted', () => {
  const agreed = {
    profile: 'sha256-stock-htlc',
    resource: 'stealth-tari',
    minimumValue: 100n,
    unspendableSpendKeyHex: hex('a'),
    conditionRootHex: hex('b'),
    escrowEpoch: 10,
  };
  const good = { resource: 'stealth-tari', auth: { kind: 'KeyAndScript', spendKeyHex: hex('a'), conditionRootHex: hex('b') }, provenMinimumValue: 100n, committedEpoch: 3 };
  assert.ok(sub.verifyObservedEscrow(agreed, good).ok);
  const bad = [
    { ...good, resource: 'other' },
    { ...good, auth: { kind: 'Script', conditionRootHex: hex('b') } },
    { ...good, auth: { kind: 'Key', spendKeyHex: hex('a') } },
    { ...good, auth: { ...good.auth, spendKeyHex: hex('c') } },
    { ...good, auth: { ...good.auth, conditionRootHex: hex('c') } },
    { ...good, provenMinimumValue: 99n },
    { ...good, committedEpoch: 10 },
  ];
  for (const b of bad) assert.equal(sub.verifyObservedEscrow(agreed, b).ok, false, JSON.stringify(b, (_, v) => (typeof v === 'bigint' ? `${v}` : v)));
});

// ---- the executable model ------------------------------------------------------------------------------------------

const T = sub.MODEL_TIMING;
const base = { timing: T, claimLeafDeadline: true, lapseWindow: 6, epochSlacks: [0, T.epochStartSlackBlocks], offline: null, honestVerifies: true };
const SHA = { ...base, profile: 'sha256-stock-htlc', l1Window: 24, horizon: 30 };
const PTLC = { ...base, profile: 'rfc0310-ptlc', l1Window: 16, horizon: 26 };
const RFC = { ...base, profile: 'rfc0310-as-written', l1Window: 16, horizon: 32 };

test('model: without lock admission the counterparty takes both assets (sha and ptlc)', () => {
  for (const p of [SHA, PTLC]) {
    const r = sub.exploreSubmarineSwap({ ...p, lockAdmission: false, honest: 'xtmSeller' });
    assert.equal(r.safe, false, p.profile);
    assert.ok(r.counterexample.some((e) => e.includes('held off by a lock')), 'the loss goes through holding the escrow locked');
  }
});

test('model: with lock admission neither party can lose, in either role, under every interleaving', () => {
  for (const p of [SHA, PTLC]) {
    for (const honest of ['xtmSeller', 'tariSeller']) {
      const r = sub.exploreSubmarineSwap({ ...p, lockAdmission: true, honest });
      assert.equal(r.safe, true, `${p.profile} honest=${honest}: ${r.violation}\n${(r.counterexample || []).join('\n')}`);
      assert.ok(r.statesExplored > 1000);
    }
  }
});

test('model: two honest parties always complete', () => {
  for (const p of [SHA, PTLC]) assert.equal(sub.exploreSubmarineSwap({ ...p, lockAdmission: true, honest: 'both' }).safe, true, p.profile);
});

test('model: skipping verification loses funds (escrow key path, refund deadline, L1 lock)', () => {
  const cases = [
    [{ ...SHA, honest: 'xtmSeller' }, 'ownKeyPath'],
    [{ ...PTLC, honest: 'xtmSeller' }, 'shortDeadline'],
    [{ ...PTLC, honest: 'tariSeller' }, 'wrongLock'],
  ];
  for (const [cfg, variant] of cases) {
    const r = sub.exploreSubmarineSwap({ ...cfg, lockAdmission: true, honestVerifies: false });
    assert.equal(r.safe, false, cfg.profile);
    assert.ok(r.violation.includes(variant) || r.counterexample.some((e) => e.includes(variant)), r.violation);
  }
});

test('model: RFC-0310 as written loses for an xtmSeller offline across [h1, h2); without the lapse it does not', () => {
  const h1 = RFC.l1Window;
  const offline = { from: h1, to: RFC.horizon };
  const asWritten = sub.exploreSubmarineSwap({ ...RFC, lockAdmission: true, honest: 'xtmSeller', offline });
  assert.equal(asWritten.safe, false);
  // The shortest loss: the tariSeller never funds at all, and lapse-claims the XTM once the refund window closes.
  assert.match(asWritten.violation, /XTM went to tariSeller/);
  const noLapse = sub.exploreSubmarineSwap({ ...PTLC, horizon: RFC.horizon, lockAdmission: true, honest: 'xtmSeller', offline: { from: h1, to: RFC.horizon } });
  assert.equal(noLapse.safe, true, (noLapse.counterexample || []).join('\n'));
});

// ---- driver: both directions, write-ahead step runner (in-memory ports: simulated, not chain evidence) -------------

test('both commercial directions map onto the protocol roles, and each prefers the profile that burdens the provider', () => {
  assert.equal(sub.userRole('XTM_TO_TARI'), 'xtmSeller');
  assert.equal(sub.providerRole('XTM_TO_TARI'), 'tariSeller');
  assert.equal(sub.userRole('TARI_TO_XTM'), 'tariSeller');
  assert.equal(sub.providerRole('TARI_TO_XTM'), 'xtmSeller');
  assert.equal(sub.livenessBearer('sha256-stock-htlc'), 'tariSeller');
  assert.equal(sub.livenessBearer('rfc0310-ptlc'), 'xtmSeller');
  assert.equal(sub.preferredProfile('XTM_TO_TARI'), 'sha256-stock-htlc');
  assert.equal(sub.preferredProfile('TARI_TO_XTM'), 'rfc0310-ptlc');
});

function fakePorts(log, { failOn } = {}) {
  const act = (name) => async () => {
    log.push(`act:${name}`);
    if (failOn === name) throw new Error(`${name} failed`);
  };
  return {
    l1: { fund: act('l1.fund'), claim: act('l1.claim'), refund: act('l1.refund') },
    l2: { fundEscrow: act('l2.fund'), claimEscrow: act('l2.claim'), refundEscrow: act('l2.refund') },
    messages: { sendPresignature: act('presig'), releasePreimage: act('preimage') },
    store: {
      saved: [],
      async save(record) {
        log.push(`save:${record.events[record.events.length - 1].kind}`);
        this.saved.push(record);
      },
    },
  };
}

test('every action is persisted before it is taken, and a failed action is retried from the record', async () => {
  const log = [];
  const ports = fakePorts(log, { failOn: 'l1.fund' });
  const record = await sub.newSwapRecord(terms(), 'xtmSeller', 't0');
  const observation = obs({ now: 0 });
  await assert.rejects(sub.runSubmarineStep({ record, observation, timing: sub.MODEL_TIMING, now: () => 't1' }, ports), /l1.fund failed/);
  assert.deepEqual(log, ['save:FUND_L1', 'act:l1.fund']);
  // The intent was durable before the attempt: after a crash, the persisted record shows the funding as attempted,
  // and the funding is re-derived from the chain (no funded output yet) by re-running FUND through the port.
  const persisted = ports.store.saved.at(-1);
  assert.equal(persisted.journal.l1FundingBroadcast, true);
  const log2 = [];
  const resumed = await sub.runSubmarineStep(
    { record: persisted, observation: obs({ now: 30, l1: leg({ closeHeight: 20 }) }), timing: sub.MODEL_TIMING, now: () => 't2' },
    fakePorts(log2),
  );
  // Funding is not repeated once journaled; the next obligation (the refund, past h1) is persisted then taken.
  assert.deepEqual(log2, ['save:BROADCAST_L1_REFUND', 'act:l1.refund']);
  assert.equal(resumed.events.at(-1).kind, 'BROADCAST_L1_REFUND');
});
