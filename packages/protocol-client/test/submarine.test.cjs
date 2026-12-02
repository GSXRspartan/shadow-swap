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

test('SHA: the escrow epoch leaves both parties their windows inside the stock 720-block HTLC (Esmeralda, mainnet)', () => {
  for (const [network, t] of Object.entries(sub.SUBMARINE_TIMING)) {
    for (const fundedAt of [100_000, 100_037, 2_000_011]) {
      const h1 = fundedAt + sub.STOCK_WALLET_HTLC_REFUND_BLOCKS;
      const E = sub.shaEscrowEpoch(t, h1);
      // tariSeller: a claim pinned before E but held prepared until the max_epoch grace runs out still commits early
      // enough for the L1 claim built on its preimage to be FINAL strictly before h1.
      const latestCommit = sub.shaLatestClaimCommitHeight(t, E);
      assert.equal(latestCommit, sub.latestEpochStart(t, E + sub.LOCAL_PREPARED_GRACE_EPOCHS) - 1 + t.l2CommitDelayBlocks);
      assert.ok(sub.finalAt(t, latestCommit + t.reactionBlocks + t.l1MineDelayBlocks) <= h1 - 1 - t.safetyMarginBlocks, network);
      // ... and E is the latest epoch for which that holds.
      assert.ok(sub.finalAt(t, sub.shaLatestClaimCommitHeight(t, E + 1) + t.reactionBlocks + t.l1MineDelayBlocks) > h1 - 1 - t.safetyMarginBlocks);
      assert.equal(sub.shaClaimMaxEpoch(E), E - 1);
      // xtmSeller: a reveal right after funding (+confirmations) is still safe.
      const escrowAt = fundedAt + t.l1FinalityConfirmations + t.l2CommitDelayBlocks;
      assert.ok(sub.shaFundingStillUseful(t, fundedAt + t.l1FinalityConfirmations, E), network);
      assert.ok(sub.shaRevealStillSafe(t, escrowAt + t.reactionBlocks, E), network);
      const revealWindow = sub.earliestEpochStart(t, E) - escrowAt;
      assert.ok(revealWindow > 200, `${network}: reveal window ${revealWindow} blocks`);
    }
  }
});

test('PTLC: the refund epoch cannot open before the xtmSeller can claim after the latest swap', () => {
  for (const t of Object.values(sub.SUBMARINE_TIMING)) {
    for (const h1 of [1_000, 54_321, 1_000_000]) {
      const Er = sub.ptlcRefundEpoch(t, h1);
      assert.ok(h1 - 1 + t.reactionBlocks + t.l2CommitDelayBlocks + t.safetyMarginBlocks < sub.earliestEpochStart(t, Er));
      // The swap must be FINAL (not just mined) before h1: a reorg could otherwise carry it past h1 with t public.
      const lastSafe = h1 - 1 - t.safetyMarginBlocks - t.l1MineDelayBlocks - (t.l1FinalityConfirmations - 1);
      assert.ok(sub.ptlcSwapStillSafe(t, lastSafe, h1));
      assert.ok(!sub.ptlcSwapStillSafe(t, lastSafe + 1, h1));
    }
  }
});

// ---- the decision function -----------------------------------------------------------------------------------------

const leg = (extra) => ({
  confirmations: 20,
  verified: true,
  spent: false,
  myClaimPending: false,
  myRefundPending: false,
  myClaimSeen: false,
  ...extra,
});
const obs = (extra) => ({
  now: 0,
  tipFresh: true,
  epoch: 0,
  l1: null,
  l2: null,
  secretKnown: false,
  presigVerified: false,
  preimageVerified: false,
  presigRequestVerified: false,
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
  // Once the claim may have left — the node acknowledged it, or the network knows its id — keep it in flight while the
  // leaf is open, even past the "safe to reveal" point: the preimage may be public.
  const late = obs({ ...base, now: lastSafe + 1, epoch: E - 1 });
  const acknowledged = { ...sub.EMPTY_JOURNAL, revealed: true, revealAcknowledged: true };
  assert.ok(decide('sha256-stock-htlc', 'xtmSeller', late, acknowledged).includes('BROADCAST_L2_CLAIM'));
  const seen = obs({ ...base, now: lastSafe + 1, epoch: E - 1, l2: leg({ escrowEpoch: E, myClaimSeen: true }) });
  assert.ok(decide('sha256-stock-htlc', 'xtmSeller', seen, { ...sub.EMPTY_JOURNAL, revealed: true }).includes('BROADCAST_L2_CLAIM'));
  // An intent alone proves nothing left (a crash may have come first): the safe-window gate still applies, so a late
  // restart does not make its first real reveal too late to commit (review finding 3).
  const intentOnly = { ...sub.EMPTY_JOURNAL, revealed: true };
  assert.ok(!decide('sha256-stock-htlc', 'xtmSeller', late, intentOnly).includes('BROADCAST_L2_CLAIM'));
  assert.ok(decide('sha256-stock-htlc', 'xtmSeller', obs({ ...base, now: lastSafe }), intentOnly).includes('BROADCAST_L2_CLAIM'));
  // A stale or uncorroborated tip under-states the time used: no first reveal on it.
  assert.ok(!decide('sha256-stock-htlc', 'xtmSeller', obs({ ...base, now: lastSafe, tipFresh: false })).includes('BROADCAST_L2_CLAIM'));
});

test('no funding and no secret-revealing step is taken on a stale L1 tip', () => {
  const l1 = leg({ closeHeight: 200, confirmations: 1 });
  assert.ok(!decide('sha256-stock-htlc', 'xtmSeller', obs({ tipFresh: false })).includes('FUND_L1'));
  assert.ok(!decide('sha256-stock-htlc', 'tariSeller', obs({ now: 2, l1, tipFresh: false })).includes('FUND_L2'));
  const ptlcL1 = leg({ closeHeight: 20 });
  assert.ok(!decide('rfc0310-ptlc', 'tariSeller', obs({ now: 1, l1: ptlcL1, preimageVerified: true, tipFresh: false })).includes('BROADCAST_L1_CLAIM'));
  // Refunds need no freshness: the chain itself refuses one that is early.
  assert.ok(decide('rfc0310-ptlc', 'xtmSeller', obs({ now: 30, l1: ptlcL1, tipFresh: false })).includes('BROADCAST_L1_REFUND'));
});

test('the L1 tip is the highest corroborated, recent report', () => {
  const policy = { minSources: 2, maxHeaderAgeSec: 600, maxSpreadBlocks: 3 };
  const now = 1_000_000;
  const fresh = sub.assessL1Tip([{ height: 100, headerTimestampSec: now - 60 }, { height: 98, headerTimestampSec: now - 120 }], now, policy);
  assert.deepEqual([fresh.tip, fresh.fresh], [100, true]);
  assert.equal(sub.assessL1Tip([{ height: 100, headerTimestampSec: now - 60 }], now, policy).fresh, false, 'one source');
  const eclipsed = sub.assessL1Tip([{ height: 100, headerTimestampSec: now - 60 }, { height: 80, headerTimestampSec: now - 60 }], now, policy);
  assert.deepEqual([eclipsed.tip, eclipsed.fresh], [100, false]);
  assert.equal(sub.assessL1Tip([{ height: 100, headerTimestampSec: now - 900 }, { height: 100, headerTimestampSec: now - 900 }], now, policy).fresh, false);
  assert.equal(sub.assessL1Tip([], now, policy).fresh, false);
});

test('tariSeller never funds against a stale or unverified L1 leg', () => {
  const l1 = leg({ closeHeight: 200, confirmations: 1 });
  assert.ok(decide('sha256-stock-htlc', 'tariSeller', obs({ now: 2, l1 })).includes('FUND_L2'));
  assert.ok(!decide('sha256-stock-htlc', 'tariSeller', obs({ now: 2, l1: { ...l1, verified: false } })).includes('FUND_L2'));
  // Mined at height 40, long after the quote's funding window: a stale quote.
  assert.ok(!decide('sha256-stock-htlc', 'tariSeller', obs({ now: 40, l1 })).includes('FUND_L2'));
});

test('ptlc tariSeller pre-signs only a claim it verified, and only once', () => {
  const l2 = leg({ escrowEpoch: 9 });
  const funded = { ...sub.EMPTY_JOURNAL, l2FundingBroadcast: true };
  assert.ok(!decide('rfc0310-ptlc', 'tariSeller', obs({ l2 }), funded).includes('SEND_PRESIG'));
  assert.ok(decide('rfc0310-ptlc', 'tariSeller', obs({ l2, presigRequestVerified: true }), funded).includes('SEND_PRESIG'));
  assert.ok(!decide('rfc0310-ptlc', 'tariSeller', obs({ l2, presigRequestVerified: true }), { ...funded, presigSent: true }).includes('SEND_PRESIG'));
  // The claimant builds the claim and asks for the pre-signature once the escrow verifies.
  assert.ok(decide('rfc0310-ptlc', 'xtmSeller', obs({ l2 })).includes('REQUEST_PRESIG'));
  assert.ok(!decide('rfc0310-ptlc', 'xtmSeller', obs({ l2: leg({ escrowEpoch: 9, verified: false }) })).includes('REQUEST_PRESIG'));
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
  assert.equal(r.journal.revealAcknowledged, false, 'an intent is not an acknowledgement');
  r = sub.recordAcknowledged(r, 'BROADCAST_L2_CLAIM', '2026-12-01T00:00:03Z');
  assert.equal(r.journal.revealAcknowledged, true);
  assert.deepEqual(r.events.slice(-2).map((e) => e.phase), ['intent', 'acknowledged']);
  assert.throws(() => sub.recordIntent(r, 'FUND_L2', 'x'), /never takes/);
  assert.throws(() => sub.recordAcknowledged(r, 'BROADCAST_L1_REFUND', 'x'), /without a recorded intent/);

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

test('sha with the stock wallet: the lock is bound once, to the funded HTLC, before any escrow exists', async () => {
  let r = await sub.newSwapRecord(terms({ lock: { kind: 'sha256', hash: sub.UNBOUND_SHA256_LOCK } }), 'xtmSeller', 't0');
  const before = r.transcriptHash;
  r = sub.recordIntent(r, 'FUND_L1', 't1');
  assert.throws(() => sub.recordIntent(r, 'BROADCAST_L2_CLAIM', 't2'), /bound/);
  assert.throws(() => sub.escrowSpec(r.terms, r.transcriptHash, 9), /not bound/);
  r = await sub.bindShaLock(r, hex('c'), 't2');
  assert.notEqual(r.transcriptHash, before, 'binding the lock changes the transcript');
  assert.equal(r.journal.l1FundingBroadcast, true, 'the journal carries over');
  assert.equal(r.events.at(-1).kind, 'LOCK_BOUND');
  await assert.rejects(sub.bindShaLock(r, hex('d'), 't3'), /already bound/);
  assert.deepEqual(await sub.parseSwapRecord(sub.serializeSwapRecord(r, [])), r);
  assert.equal(sub.escrowSpec(r.terms, r.transcriptHash, 9).leaves[0].hashHex, hex('c'));
});

test('the decision epoch is the highest reported; settlement state ignores unverified indexer answers', () => {
  assert.deepEqual(sub.assessEpoch([8, 9]), { epoch: 9, spread: 1 });
  assert.throws(() => sub.assessEpoch([]));
  // The measured case: a refunded escrow still served as Up by an indexer's cache.
  assert.equal(sub.settlementState([{ source: 'indexer', state: 'Up', verified: false }]), 'unknown');
  assert.equal(sub.settlementState([{ source: 'indexer', state: 'Up', verified: false }, { source: 'validator', state: 'Down' }]), 'spent');
  assert.equal(sub.settlementState([{ source: 'indexer', state: 'Down', verified: true }]), 'spent');
  assert.equal(sub.settlementState([{ source: 'validator', state: 'Up' }]), 'unspent');
  assert.equal(sub.settlementState([{ source: 'validator', state: 'DoesNotExist' }]), 'absent');
  assert.equal(sub.settlementState([{ source: 'validator', state: 'Up' }, { source: 'indexer', state: 'Down', verified: true }]), 'conflict');
});

test("review: the L1 HTLC is checked against the bound terms, so a lock that differs from the escrow's is refused", () => {
  assert.throws(() => sub.agreedShaL1Output(terms({ lock: { kind: 'sha256', hash: sub.UNBOUND_SHA256_LOCK } })), /not bound/);
  const t = terms({ lock: { kind: 'sha256', hash: hex('9') } });
  const agreed = sub.agreedShaL1Output(t);
  const htlc = { scriptHex: '', lockHex: hex('9'), claimKeyHex: t.tariSeller.l1ScriptKey, closeHeight: 1_719, provenMinimumValue: BigInt(t.xtmAmountMicro), minedHeight: 1_000 };
  assert.ok(sub.verifyObservedL1Output(agreed, htlc).ok);
  // The xtmSeller's HTLC locks on one hash while the terms (and so the escrow) carry another: refused.
  assert.equal(sub.verifyObservedL1Output(agreed, { ...htlc, lockHex: hex('e') }).ok, false);
  assert.equal(sub.verifyObservedL1Output(agreed, { ...htlc, claimKeyHex: hex('1') }).ok, false);
  assert.equal(sub.verifyObservedL1Output(agreed, { ...htlc, provenMinimumValue: 0n }).ok, false, 'a stock HTLC promising 0');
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

test('sha: an L1 refund height later than a stock wallet could set is refused (review finding 5)', () => {
  const agreed = { profile: 'sha256-stock-htlc', minimumValue: 100n, lockHex: hex('9'), claimKeyHex: hex('7'), minimumCloseHeight: 0, refundWindowBlocks: 720 };
  const observed = { scriptHex: 's', lockHex: hex('9'), claimKeyHex: hex('7'), closeHeight: 1_719, provenMinimumValue: 100n, minedHeight: 1_000 };
  assert.ok(sub.verifyObservedL1Output(agreed, observed).ok);
  assert.equal(sub.verifyObservedL1Output(agreed, { ...observed, closeHeight: 1_720 }).ok, false);
  assert.equal(sub.verifyObservedL1Output(agreed, { ...observed, closeHeight: 900_000 }).ok, false);
});

test('ptlc: the pre-signer accepts exactly the agreed claim and nothing else (review finding 2)', () => {
  const k = (c) => c.repeat(64);
  const agreed = {
    network: 0x10,
    currentFormatVersion: 2,
    tariResourceHex: k('7'),
    escrowCommitmentHex: k('e'),
    escrowSubstateId: 'utxo_' + k('7') + '_' + k('e'),
    tariResourceSubstateId: 'resource_' + k('7'),
    adaptorLeafHashHex: k('1'),
    claimantSealKeyHex: k('a'),
    claimKeysHex: [k('a'), k('b')],
    feeMicro: 2000n,
    maxEpochAtMost: 50,
  };
  const transfer = {
    kind: 'StealthTransfer',
    resourceHex: k('7'),
    inputs: [{ commitmentHex: k('e'), witness: { kind: 'ScriptPath', leafHashHex: k('1'), dataHex: '' } }],
    revealedInputMicro: 0n,
    revealedOutputMicro: 2000n,
    stealthOutputCount: 1,
    inputBucket: null,
  };
  const good = {
    network: 0x10,
    formatVersion: 2,
    sealSignerHex: k('a'),
    authorizerKeysHex: [k('b'), k('a')],
    minEpoch: null,
    maxEpoch: 40,
    declaredInputs: [agreed.tariResourceSubstateId, agreed.escrowSubstateId],
    feeInstructions: [transfer, { kind: 'PutLastInstructionOutputOnWorkspace', key: 'fees' }, { kind: 'PayFeeFromBucket', bucket: 'fees' }],
    instructions: [],
  };
  assert.ok(sub.verifyPtlcClaimForPresign(agreed, good).ok);
  const withTransfer = (over) => ({ ...good, feeInstructions: [{ ...transfer, ...over }, ...good.feeInstructions.slice(1)] });
  const bad = {
    'another network': { ...good, network: 0x11 },
    'an old format': { ...good, formatVersion: 1 },
    'sealed by someone else': { ...good, sealSignerHex: k('c') },
    'a third authorizer': { ...good, authorizerKeysHex: [k('a'), k('b'), k('c')] },
    'a long expiry': { ...good, maxEpoch: 51 },
    'an extra input': { ...good, declaredInputs: [...good.declaredInputs, 'component_' + k('d')] },
    'an extra instruction': { ...good, instructions: [{ kind: 'Other', name: 'CallMethod' }] },
    'an extra fee instruction': { ...good, feeInstructions: [...good.feeInstructions, { kind: 'Other', name: 'CallMethod' }] },
    'another fee': withTransfer({ revealedOutputMicro: 2001n }),
    'a second output': withTransfer({ stealthOutputCount: 2 }),
    'revealed funds in': withTransfer({ revealedInputMicro: 5n }),
    'a bucket input': withTransfer({ inputBucket: 'b' }),
    'another resource': withTransfer({ resourceHex: k('8') }),
    'another output spent': withTransfer({ inputs: [{ ...transfer.inputs[0], commitmentHex: k('f') }] }),
    'two outputs spent': withTransfer({ inputs: [transfer.inputs[0], { ...transfer.inputs[0], commitmentHex: k('f') }] }),
    'the refund leaf': withTransfer({ inputs: [{ commitmentHex: k('e'), witness: { kind: 'ScriptPath', leafHashHex: k('2'), dataHex: '' } }] }),
    'a key-path spend': withTransfer({ inputs: [{ commitmentHex: k('e'), witness: { kind: 'KeyPath' } }] }),
    'fee from another bucket': { ...good, feeInstructions: [transfer, good.feeInstructions[1], { kind: 'PayFeeFromBucket', bucket: 'other' }] },
  };
  for (const [name, tx] of Object.entries(bad)) assert.equal(sub.verifyPtlcClaimForPresign(agreed, tx).ok, false, name);
});

test('cross-language: the TypeScript client agrees with the Rust escrow tool on the same transactions', async () => {
  // Generated by tools/ootle-submarine (tests/engine.rs, write_cross_language_vectors) from transactions its builders
  // made and its engine tests execute; see that crate's README to regenerate.
  const v = require('./fixtures/submarine_presign_vectors.json');
  const input = await sub.unspendableKeyInput(v.transcriptHash);
  assert.equal(Buffer.from(input).toString('hex'), v.unspendableKeyInputHex, 'same unspendable-key input');
  const agreed = { ...v.agreed, feeMicro: BigInt(v.agreed.feeMicro), claimKeysHex: v.agreed.claimKeysHex };
  const toTs = (instructions) =>
    instructions.map((i) =>
      i.kind === 'StealthTransfer'
        ? { ...i, revealedInputMicro: BigInt(i.revealedInputMicro), revealedOutputMicro: BigInt(i.revealedOutputMicro) }
        : i,
    );
  assert.ok(v.cases.length >= 7);
  for (const c of v.cases) {
    const summary = { ...c.summary, feeInstructions: toTs(c.summary.feeInstructions), instructions: toTs(c.summary.instructions) };
    const ts = sub.verifyPtlcClaimForPresign(agreed, summary);
    assert.equal(ts.ok, c.rustAccepts, `${c.name}: TypeScript ${JSON.stringify(ts.reasons ?? [])} vs Rust ${JSON.stringify(c.rustReasons)}`);
  }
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

test('model: a claim pinned before E and held prepared beats a deadline derived without the max_epoch rule (review finding 1)', () => {
  const held = sub.exploreSubmarineSwap({ ...SHA, lockAdmission: true, honest: 'tariSeller', admissionBoundsDeadlineLeaves: false });
  assert.equal(held.safe, false);
  assert.match(held.violation, /tariSeller funded and lost/);
  assert.ok(held.counterexample.some((e) => e.includes('held off by a lock')), 'the honest refund is held off by the pinned claim');
  // With the rule (BeforeEpoch(E) admitted only from max_epoch < E) and E derived with the grace, it is safe.
  assert.equal(sub.exploreSubmarineSwap({ ...SHA, lockAdmission: true, honest: 'tariSeller' }).safe, true);
});

test('model: two honest parties always complete', () => {
  for (const p of [SHA, PTLC]) assert.equal(sub.exploreSubmarineSwap({ ...p, lockAdmission: true, honest: 'both' }).safe, true, p.profile);
});

test('model: skipping verification loses funds (escrow key path, refund deadline, L1 lock)', () => {
  const cases = [
    [{ ...SHA, honest: 'xtmSeller' }, 'ownKeyPath'],
    [{ ...PTLC, honest: 'xtmSeller' }, 'shortDeadline'],
    [{ ...PTLC, honest: 'tariSeller' }, 'pre-signed a claim it had not verified'],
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
    messages: { requestPresignature: act('presig-request'), sendPresignature: act('presig'), releasePreimage: act('preimage') },
    store: {
      saved: [],
      async save(record) {
        const last = record.events[record.events.length - 1];
        log.push(`save:${last.kind}${last.phase === 'acknowledged' ? ':ack' : ''}`);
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
  assert.deepEqual(log2, ['save:BROADCAST_L1_REFUND', 'act:l1.refund', 'save:BROADCAST_L1_REFUND:ack']);
  assert.equal(resumed.events.at(-1).kind, 'BROADCAST_L1_REFUND');
  assert.equal(resumed.events.at(-1).phase, 'acknowledged');
});

// ---- review regressions: funding retries and wallet capability ------------------------------------------------------

test('review: an escrow funding that provably did not land may be retried; an HTLC funding never is', async () => {
  const t = terms({ lock: { kind: 'sha256', hash: hex('c') } });
  let r = await sub.newSwapRecord(t, 'tariSeller', 't0');
  assert.throws(() => sub.recordFundL2NotLanded(r, { escrowState: 'DoesNotExist', why: 'submission-refused' }, 't1'), /no escrow funding/);
  r = sub.recordIntent(r, 'FUND_L2', 't1');
  assert.equal(r.journal.l2FundingBroadcast, true);
  // An unknown or existing escrow is not evidence; neither is an unexplained absence.
  assert.throws(() => sub.recordFundL2NotLanded(r, { escrowState: 'Up', why: 'submission-refused' }, 't2'), /exists or its state/);
  assert.throws(() => sub.recordFundL2NotLanded(r, { escrowState: 'DoesNotExist', why: 'indexer-said-so' }, 't2'), /not evidence/);
  r = sub.recordFundL2NotLanded(r, { escrowState: 'DoesNotExist', why: 'commit-window-passed' }, 't2');
  assert.equal(r.journal.l2FundingBroadcast, false);
  assert.equal(r.events.at(-1).kind, 'FUND_L2_NOT_LANDED');
  assert.deepEqual(await sub.parseSwapRecord(sub.serializeSwapRecord(r, [])), r);
  const x = sub.recordIntent(await sub.newSwapRecord(t, 'xtmSeller', 't0'), 'FUND_L1', 't1');
  assert.throws(() => sub.recordFundL2NotLanded(x, { escrowState: 'DoesNotExist', why: 'submission-refused' }, 't2'), /only the tariSeller/);
});

test('review: wallet capability is checked before funding (network, methods, amount promise)', () => {
  const probe = {
    version: '6.3.0-pre.6',
    networkByte: 0x10,
    methods: { SendShaAtomicSwapTransaction: 'allowed', ClaimShaAtomicSwapTransaction: 'allowed', ClaimHtlcRefundTransaction: 'allowed' },
  };
  const local = { network: 'localnet', amountPromisingVersions: [] };
  // A stock wallet: the tariSeller can claim with it, but an xtmSeller funding with it would only lock its XTM.
  assert.equal(sub.assessL1WalletCapability('tariSeller', probe, local).ok, true);
  const stock = sub.assessL1WalletCapability('xtmSeller', probe, local);
  assert.equal(stock.ok, false);
  assert.match(stock.reasons.join(), /not known to build an HTLC that proves its amount/);
  // A locally patched build may be attested on localnet only.
  const attested = sub.assessL1WalletCapability('xtmSeller', probe, { ...local, localBuildAttestedAmountPromise: true });
  assert.deepEqual([attested.ok, attested.facts.amountPromise], [true, 'attested-local-build']);
  const esme = sub.assessL1WalletCapability('xtmSeller', { ...probe, networkByte: 0x26 }, { network: 'esmeralda', amountPromisingVersions: [], localBuildAttestedAmountPromise: true });
  assert.equal(esme.ok, false);
  assert.match(esme.reasons.join(), /localnet only/);
  // A known release is accepted by version.
  assert.equal(sub.assessL1WalletCapability('xtmSeller', { ...probe, networkByte: 0x26 }, { network: 'esmeralda', amountPromisingVersions: ['6.3.0-pre.6'] }).ok, true);
  // Wrong network, and a method the wallet's configuration disables.
  assert.match(sub.assessL1WalletCapability('tariSeller', { ...probe, networkByte: 0x00 }, local).reasons.join(), /on mainnet, the swap is on localnet/);
  const disabled = { ...probe, methods: { ...probe.methods, ClaimShaAtomicSwapTransaction: 'disabled' } };
  assert.match(sub.assessL1WalletCapability('tariSeller', disabled, local).reasons.join(), /grpc_server_allow_methods/);
  const odd = { ...probe, methods: { ...probe.methods, ClaimHtlcRefundTransaction: 'unexpected-success' } };
  assert.equal(sub.assessL1WalletCapability('xtmSeller', odd, { ...local, amountPromisingVersions: ['6.3.0-pre.6'] }).ok, false);
});

test('review: the watcher indexer must keep the claim for the whole HTLC window and see other indexers\' claims', () => {
  const ok = { network: 'LocalNet', transaction_retention_epochs: null, index_gossiped_transactions: true, verify_substate_proofs: true };
  const localnet = { l1BlocksPerEpoch: 10, refundWindowBlocks: sub.STOCK_WALLET_HTLC_REFUND_BLOCKS, network: 'localnet' };
  assert.deepEqual(sub.assessWatcherIndexer(ok, localnet), { ok: true, reasons: [], epochsNeeded: 74 });
  // Upstream's default retention (50 epochs) is shorter than LocalNet's 720-block HTLC window.
  const dflt = sub.assessWatcherIndexer({ ...ok, transaction_retention_epochs: 50 }, localnet);
  assert.equal(dflt.ok, false);
  assert.match(dflt.reasons[0], /keeps transactions 50 epochs; the claim may be needed for 74/);
  // On Esmeralda (80 blocks per epoch) the same default covers the window.
  assert.equal(sub.assessWatcherIndexer({ ...ok, network: 'Esmeralda', transaction_retention_epochs: 50 }, { l1BlocksPerEpoch: 80, refundWindowBlocks: 720, network: 'esmeralda' }).ok, true);
  assert.match(sub.assessWatcherIndexer({ ...ok, index_gossiped_transactions: false }, localnet).reasons.join(), /another indexer/);
  assert.match(sub.assessWatcherIndexer({ ...ok, verify_substate_proofs: false }, localnet).reasons.join(), /proofs/);
  assert.match(sub.assessWatcherIndexer(ok, { ...localnet, network: 'esmeralda' }).reasons.join(), /on LocalNet, the swap is on esmeralda/);
});

// ---- the user-facing session view ----------------------------------------------------------------------------------

test('session view: the xtmSeller sees each stage, the next approval, deadlines, fees and refund availability', async () => {
  const L = sub.SUBMARINE_TIMING.localnet;
  const base = { timing: L, l1BlockSeconds: 120, l1FeePerGram: '5', l1AmountPublic: true };
  const t = terms({ fundL1By: 200, lock: { kind: 'sha256', hash: sub.UNBOUND_SHA256_LOCK } });
  let r = await sub.newSwapRecord(t, 'xtmSeller', 't0');
  let v = sub.describeSubmarineSession({ ...base, record: r, observation: obs({ now: 150 }) });
  assert.equal(v.stage, 'READY_TO_FUND_L1');
  assert.deepEqual([v.next.action, v.next.approval, v.next.irreversible], ['FUND_L1', 'required', true]);
  assert.ok(v.next.disclosures.some((d) => /XTM amount/.test(d)), 'the user is told the amount becomes public');
  assert.ok(v.warnings.some((w) => /becomes public/.test(w)));
  assert.equal(v.refund.status, 'not-applicable');
  assert.deepEqual(v.deadlines[0], { label: 'The XTM must be locked by', l1Height: 200, blocksLeft: 50, etaSeconds: 6000 });
  assert.ok(v.fees.some((f) => f.label === 'XTM you send' && f.value === '1 XTM'));
  assert.ok(v.fees.some((f) => /Ootle claim/.test(f.label) && f.value === '0.002 TARI'));
  assert.equal(v.steps[0].state, 'active');
  // Past the quote without funding: expired, nothing spent.
  assert.equal(sub.describeSubmarineSession({ ...base, record: r, observation: obs({ now: 201 }) }).stage, 'EXPIRED_UNFUNDED');

  r = await sub.bindShaLock(sub.recordIntent(r, 'FUND_L1', 't1'), hex('9'), 't2');
  const h1 = 870;
  const E = sub.shaEscrowEpoch(L, h1);
  const l1 = leg({ closeHeight: h1 });
  v = sub.describeSubmarineSession({ ...base, record: r, observation: obs({ now: 160, epoch: 5, l1 }) });
  assert.equal(v.stage, 'WAITING_FOR_ESCROW');
  assert.equal(v.next, null);
  assert.deepEqual(v.refund, { status: 'not-yet', explanation: `The XTM can be refunded from height ${h1} if it has not been claimed by then.`, availableAtL1Height: h1 });
  assert.ok(v.deadlines.some((d) => d.l2Epoch === E && /must be on Ootle/.test(d.label)));
  // The escrow verifies: the next approval is the claim, which reveals the secret.
  v = sub.describeSubmarineSession({ ...base, record: r, observation: obs({ now: 170, epoch: 6, l1, l2: leg({ escrowEpoch: E }), secretKnown: true }) });
  assert.equal(v.stage, 'READY_TO_CLAIM_L2');
  assert.deepEqual([v.next.action, v.next.disclosures], ['BROADCAST_L2_CLAIM', ['the secret (preimage)']]);
  // The counterparty never claimed: refund available from h1.
  v = sub.describeSubmarineSession({ ...base, record: r, observation: obs({ now: h1, epoch: 80, l1, l2: leg({ escrowEpoch: E, spent: true }) }) });
  assert.equal(v.stage, 'REFUND_AVAILABLE');
  assert.equal(v.next.action, 'BROADCAST_L1_REFUND');
  assert.equal(v.refund.status, 'available');
  // Settled.
  v = sub.describeSubmarineSession({ ...base, record: r, observation: obs({ now: 200, epoch: 9, l1: leg({ closeHeight: h1, spent: true }), l2: leg({ escrowEpoch: E, spent: true }), counterpartyLegClaimed: true }) });
  assert.equal(v.stage, 'SETTLED');
  assert.equal(v.refund.status, 'not-needed');
  assert.ok(v.steps.every((s) => s.state === 'done'));
  // Chains unreadable: nothing is decided.
  v = sub.describeSubmarineSession({ ...base, record: r, observation: null });
  assert.deepEqual([v.stage, v.next], ['CHAINS_UNREADABLE', null]);
});

test('session view: the tariSeller is never offered the escrow before the lock is bound from chain, and refunds after E', async () => {
  const L = sub.SUBMARINE_TIMING.localnet;
  const base = { timing: L, l1BlockSeconds: 120, l1FeePerGram: '5', l1AmountPublic: true };
  const t = terms({ fundL1By: 200, lock: { kind: 'sha256', hash: sub.UNBOUND_SHA256_LOCK } });
  let r = await sub.newSwapRecord(t, 'tariSeller', 't0');
  const h1 = 870;
  const l1 = leg({ closeHeight: h1, confirmations: 5 });
  assert.equal(sub.describeSubmarineSession({ ...base, record: r, observation: obs({ now: 160 }) }).stage, 'WAITING_FOR_L1_FUNDING');
  let v = sub.describeSubmarineSession({ ...base, record: r, observation: obs({ now: 160, l1 }) });
  assert.equal(v.next, null, 'unbound lock: no escrow offered');
  r = await sub.bindShaLock(r, hex('9'), 't1');
  v = sub.describeSubmarineSession({ ...base, record: r, observation: obs({ now: 160, l1 }) });
  assert.deepEqual([v.stage, v.next.action, v.next.irreversible], ['READY_TO_FUND_L2', 'FUND_L2', true]);
  assert.equal(sub.describeSubmarineSession({ ...base, record: r, observation: obs({ now: 160, l1: leg({ closeHeight: h1, verified: false }) }) }).stage, 'L1_REFUSED');
  r = sub.recordIntent(r, 'FUND_L2', 't2');
  const E = sub.shaEscrowEpoch(L, h1);
  v = sub.describeSubmarineSession({ ...base, record: r, observation: obs({ now: 170, epoch: 6, l1, l2: leg({ escrowEpoch: E }) }) });
  assert.equal(v.stage, 'WAITING_FOR_CLAIM');
  assert.equal(v.refund.status, 'not-yet');
  assert.equal(v.refund.availableAtL2Epoch, E);
  v = sub.describeSubmarineSession({ ...base, record: r, observation: obs({ now: 900, epoch: E, l1, l2: leg({ escrowEpoch: E }) }) });
  assert.deepEqual([v.stage, v.next.action, v.refund.status], ['REFUND_AVAILABLE', 'BROADCAST_L2_REFUND', 'available']);
  // The counterparty claimed and revealed the secret: claim the XTM.
  v = sub.describeSubmarineSession({ ...base, record: r, observation: obs({ now: 180, epoch: 7, l1, l2: leg({ escrowEpoch: E, spent: true }), secretKnown: true }) });
  assert.deepEqual([v.stage, v.next.action], ['READY_TO_CLAIM_L1', 'BROADCAST_L1_CLAIM']);
});

test('route explanation: network first, then the wallet, then services; offered only when nothing refuses', () => {
  const refused = sub.explainSubmarineRoute({
    availability: { available: false, kind: 'CONSENSUS_UNSAFE', reason: 'the network does not enforce lock admission' },
    l1Wallet: { ok: false, reasons: ['wallet x is not known to build an HTLC that proves its amount'] },
    watcherIndexer: { ok: false, reasons: ['keeps transactions 50 epochs'] },
  });
  assert.equal(refused.offered, false);
  assert.deepEqual(refused.reasons.map((r) => r.source), ['network (CONSENSUS_UNSAFE)', 'your Minotari wallet', 'the Ootle indexer']);
  assert.equal(sub.explainSubmarineRoute({ availability: { available: true } }).offered, false, 'an unchecked wallet is not assumed capable');
  assert.equal(sub.explainSubmarineRoute({ availability: { available: true }, l1Wallet: { ok: true, reasons: [] }, watcherIndexer: { ok: true, reasons: [] } }).offered, true);
});

test('review R13: LocalNet epochs follow L1 with devnet base_layer_confirmations = 3; a profile behind the chain fails safe', () => {
  const L = sub.SUBMARINE_TIMING.localnet;
  // Measured on the running pair (tari-ootle 36c5360 LocalNet, hybrid oracle): L1 height 751 ↔ Ootle epoch 74.
  assert.equal(sub.latestPossibleEpochAt(L, 751), 74);
  assert.ok(sub.clockConsistent(L, 751, 74));
  assert.ok(sub.clockConsistent(L, 751, 60), 'a lagging view (validator replaying epochs) is not refused');
  // The old profile (lag 100) put epoch 74 at height ≥ 840: the chain is ahead of it, so neither the first reveal nor
  // the escrow funding may be judged against it.
  const stale = { ...L, epochLagBlocks: 100 };
  assert.equal(sub.clockConsistent(stale, 751, 74), false);
  const E = sub.shaEscrowEpoch(stale, 751 + 720);
  const reveal = (t) => sub.decideSubmarineActions({ profile: 'sha256-stock-htlc', role: 'xtmSeller', timing: t, journal: sub.EMPTY_JOURNAL, fundL1By: 1,
    observation: obs({ now: 751, epoch: 74, secretKnown: true, l2: leg({ escrowEpoch: E }) }) });
  assert.ok(reveal({ ...stale, epochLagBlocks: 100 }).includes('BROADCAST_L2_CLAIM') === false);
  const fund = (t, epoch) => sub.decideSubmarineActions({ profile: 'sha256-stock-htlc', role: 'tariSeller', timing: t, journal: sub.EMPTY_JOURNAL, fundL1By: 760,
    observation: obs({ now: 751, epoch, l1: leg({ closeHeight: 751 + 700, confirmations: 10 }) }) });
  assert.ok(fund(L, 74).includes('FUND_L2'));
  assert.ok(!fund(stale, 74).includes('FUND_L2'));
  // Once a reveal may already be out, the claim keeps going while the leaf is open, whatever the profile says.
  const out = sub.decideSubmarineActions({ profile: 'sha256-stock-htlc', role: 'xtmSeller', timing: stale, journal: { ...sub.EMPTY_JOURNAL, l1FundingBroadcast: true, revealed: true, revealAcknowledged: true }, fundL1By: 1,
    observation: obs({ now: 751, epoch: 74, secretKnown: true, l2: leg({ escrowEpoch: 80 }) }) });
  assert.ok(out.includes('BROADCAST_L2_CLAIM'));
});
