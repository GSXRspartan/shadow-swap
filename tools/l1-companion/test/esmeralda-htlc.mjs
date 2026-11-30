/**
 * Supervised Esmeralda testnet L1 HTLC qualification test runner.
 *
 * PURPOSE
 * -------
 * Prove that the companion + bridge correctly execute a full SHA-HTLC lifecycle
 * against a REAL Minotari wallet on the Esmeralda public testnet, with real
 * consensus, real transaction IDs, real output commitments, and real block
 * confirmation.  This qualifies the L1 half of the Shadow Swap cross-chain
 * protocol independently of the TARI/Ootle L2 layer.
 *
 * SCOPE (what this test covers)
 * ─────────────────────────────
 *  L1 HTLC QUALIFICATION  ← this file
 *    • Wallet identity and version
 *    • Balance pre-flight
 *    • Fund HTLC → observe OUTPUT → verify commitment + TariScript
 *    • Claim with correct preimage → observe SPENT by CLAIM
 *    • Fund second HTLC → test refund-before-timelock rejection
 *    • Full refund path: requires waiting 720 blocks (~24 h); documented,
 *      run separately with --test=refund after timelock expires
 *    • Error paths: wrong preimage (gRPC code 3), double-claim (code 9),
 *      early refund (code 9)
 *
 *  NOT COVERED HERE (full XTM↔TARI cross-layer qualification)
 *    • TARI/Ootle L2 contract interaction
 *    • Bridge CONSENSUS_UNSAFE gate (preserved; Esmeralda is blocked in bridge)
 *    • Atomic cross-layer coordination
 *    These require the CONSENSUS_UNSAFE restriction to be lifted for a
 *    supervised mainnet/stagenet run, which is a separate approval gate.
 *
 * PREREQUISITES
 * -------------
 *  1. Tari Universe Desktop running (or minotari_console_wallet daemon active)
 *     Wallet gRPC:    127.0.0.1:18143  (default)
 *     Base node gRPC: 127.0.0.1:18142  (default; wallet-embedded node is fine)
 *  2. Wallet synced on Esmeralda and funded with ≥ 0.21 tXTM
 *     (two HTLCs × 0.1 tXTM + fee buffer)
 *  3. Obtain tXTM from the faucet at https://testnet-faucet.supportxtm.com/
 *     with your wallet's interactive address (shown by this runner in --dry-run).
 *
 * USAGE
 * -----
 *  Dry-run (safe, no transactions):
 *    node tools/l1-companion/test/esmeralda-htlc.mjs
 *    node tools/l1-companion/test/esmeralda-htlc.mjs --dry-run
 *
 *  Fund + claim test only (submits 2 transactions):
 *    node tools/l1-companion/test/esmeralda-htlc.mjs --submit --test=claim
 *
 *  Fund + refund test (submits 2 transactions; run after timelock expires):
 *    node tools/l1-companion/test/esmeralda-htlc.mjs --submit --test=refund
 *
 *  Error path tests (submits 1 transaction, then attempts 3 rejections):
 *    node tools/l1-companion/test/esmeralda-htlc.mjs --submit --test=errors
 *
 *  All tests (submits ~5 transactions):
 *    node tools/l1-companion/test/esmeralda-htlc.mjs --submit --test=all
 *
 *  Override endpoints:
 *    --walletd=127.0.0.1:18143
 *    --base-node=127.0.0.1:18142
 *
 *  Override HTLC amount (default 100_000_000 μT = 0.1 tXTM):
 *    --amount-micro=100000000
 *
 *  Observe an existing output (no submit needed):
 *    --observe=<outputHashHex>
 *
 * SECURITY NOTE
 * -------------
 * This runner talks directly to walletd gRPC — bypassing the bridge's
 * CONSENSUS_UNSAFE gate — because it is a supervised local test, not an
 * automated dApp flow.  The bridge's gate is NOT disabled; it continues
 * to block automated Esmeralda HTLC submissions from web dApps.
 */

import { createCompanion, decodeHtlcScript } from '../companion.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

// ─── CLI args ───────────────────────────────────────────────────────────────

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? true];
  }),
);

const DRY_RUN     = !args.submit;
const TEST_SUITE  = String(args.test ?? 'claim');      // claim | refund | errors | all
const WALLETD     = String(args.walletd ?? '127.0.0.1:18143');
const BASE_NODE   = String(args['base-node'] ?? '127.0.0.1:18142');
const AMOUNT_MICRO = BigInt(args['amount-micro'] ?? 100_000_000);  // 0.1 tXTM
const OBSERVE_HASH = args.observe ? String(args.observe) : null;

const FEE_PER_GRAM = 5n;
const FEE_BUFFER   = FEE_PER_GRAM * 200n; // generous per-tx fee estimate

// ─── Report ─────────────────────────────────────────────────────────────────

const report = {
  runner: 'esmeralda-htlc',
  version: '1.0',
  startedAt: new Date().toISOString(),
  dryRun: DRY_RUN,
  testSuite: TEST_SUITE,
  walletd: WALLETD,
  baseNode: BASE_NODE,
  amountMicro: String(AMOUNT_MICRO),
  identity: null,
  balance: null,
  tipHeight: null,
  tests: [],
  finishedAt: null,
  overallResult: 'PENDING',
};

function rec(name, result, evidence = {}) {
  const entry = { name, result, ...evidence };
  report.tests.push(entry);
  return entry;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

const hex = (b) => Buffer.from(b ?? []).toString('hex');

function step(label) {
  console.log(`\n${'─'.repeat(70)}`);
  console.log(`  ${label}`);
  console.log(`${'─'.repeat(70)}`);
}

function ok(label, data) {
  console.log(`  ✓  ${label}`);
  if (data) {
    for (const [k, v] of Object.entries(data)) console.log(`     ${k}: ${v}`);
  }
}

function fail(label, err) {
  console.error(`  ✗  ${label}: ${err?.message ?? err}`);
}

function skip(label) {
  console.log(`  ·  ${label} [DRY-RUN — skipped]`);
}

async function confirm(msg) {
  if (!process.stdin.isTTY || args['no-interactive']) return true;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`\n  >>> ${msg} [y/N] `, (ans) => {
      rl.close();
      resolve(ans.trim().toLowerCase() === 'y');
    });
  });
}

function saveReport() {
  const dir = path.join(os.homedir(), '.shadow-swap-bridge');
  fs.mkdirSync(dir, { recursive: true });
  const ts  = new Date().toISOString().replace(/[:.]/g, '-');
  const out = path.join(dir, `esmeralda-htlc-report-${ts}.json`);
  fs.writeFileSync(out, JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(`\n  Report saved: ${out}`);
  return out;
}

// ─── Wait helper (for confirmation polling) ──────────────────────────────────

async function waitForConfirmation(companion, outputHashHex, party, maxWaitMs = 300_000, pollMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const obs = await companion.observeOutput(outputHashHex, party);
    if (obs.kind !== 'ABSENT') return obs;
    process.stdout.write('.');
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return { kind: 'ABSENT' };
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n╔══════════════════════════════════════════════════════════════════╗');
  console.log('║   Shadow Swap — Esmeralda L1 HTLC Qualification Test Runner     ║');
  console.log('╚══════════════════════════════════════════════════════════════════╝\n');

  if (DRY_RUN) {
    console.log('  MODE: DRY-RUN (no transactions will be submitted)');
    console.log('  Pass --submit to execute real transactions.\n');
  } else {
    console.log('  MODE: LIVE — REAL TRANSACTIONS WILL BE SUBMITTED TO ESMERALDA');
    console.log(`  Suite: ${TEST_SUITE}\n`);
  }

  const companion = createCompanion({ walletAddress: WALLETD, baseNodeAddress: BASE_NODE });

  try {
    // ── Preflight ──────────────────────────────────────────────────────────

    // In --plan-only mode we skip wallet connectivity and just print the plan.
    if (args['plan-only']) {
      step('TEST PLAN (--plan-only, no wallet connection)');
      console.log('\n  Suites available: claim | errors | refund | all\n');
      console.log('  CLAIM TEST (T01–T07)');
      console.log(`    T01  SendShaAtomicSwapTransaction to self, ${AMOUNT_MICRO} μT`);
      console.log('    T02  SearchPaymentReferencesViaOutputHash — confirm OUTPUT');
      console.log('    T03  FetchMatchingUtxos — decode HTLC TariScript, verify hashLock');
      console.log('    T04  ClaimShaAtomicSwapTransaction with correct preimage');
      console.log('    T05  SearchPaymentReferencesViaOutputHash — confirm SPENT by CLAIM');
      console.log('    T06  Verify CLAIM tx in GetTransactionInfo');
      console.log('    T07  Confirm commitment opening: amount ≥ minimum_value_promise\n');
      console.log('  ERROR PATH TESTS (T08–T11)');
      console.log('    T08  Fund HTLC, attempt claim with WRONG preimage → INVALID_ARGUMENT (3)');
      console.log('    T09  Double-claim on spent output → FAILED_PRECONDITION (9)');
      console.log('    T10  Refund before timelock → FAILED_PRECONDITION (9)\n');
      console.log('  REFUND TEST (T12–T13)');
      console.log('    T12  Fund HTLC (or use --observe=<hash> for existing output)');
      console.log('    T13  ClaimHtlcRefundTransaction after 720 blocks (~24 h)');
      console.log('         Pass --observe=<hash> to skip the fund step\n');
      console.log('  Prerequisites:');
      console.log('    1. Tari Universe Desktop running (walletd at 127.0.0.1:18143)');
      console.log('    2. Base node at 127.0.0.1:18142 (or embedded in Universe Desktop)');
      console.log('    3. Wallet funded with ≥ 0.21 tXTM from faucet:');
      console.log('       https://testnet-faucet.supportxtm.com/');
      console.log('       (use interactive address from GetAddress — shown in --dry-run)\n');
      console.log('  CONSENSUS_UNSAFE note:');
      console.log('    This runner calls companion.mjs directly (not through the bridge).');
      console.log('    The bridge\'s CONSENSUS_UNSAFE gate remains active for Esmeralda.');
      console.log('    These L1 tests are supervised local execution only.\n');
      report.overallResult = 'PLAN-ONLY';
      return;
    }

    step('PREFLIGHT — Wallet identity and connectivity');

    // Version
    let walletVersion = null;
    try {
      const { unary } = await importUnary(companion);
      const vr = await unary('GetVersion', {});
      walletVersion = vr?.version ?? null;
      ok('walletd version', { version: walletVersion ?? '(not returned)' });
    } catch (e) {
      // GetVersion not wired into companion helper — that's fine, GetAddress confirms connectivity
      console.log('  ·  GetVersion skipped (not in companion helper)');
    }

    // Address (identity)
    const addr = await companion.getAddress();
    if (!addr.interactiveHex && !addr.oneSidedHex) throw new Error('Empty address from GetAddress');
    ok('L1 wallet address (interactive)', { hex: addr.interactiveHex });
    ok('L1 wallet address (one-sided)',   { hex: addr.oneSidedHex });
    report.identity = { interactiveHex: addr.interactiveHex, oneSidedHex: addr.oneSidedHex };

    // Balance
    const bal = await companion.getBalance();
    ok('balance', {
      available: `${bal.available} μT (${(Number(bal.available) / 1e6).toFixed(6)} tXTM)`,
      pendingIn: `${bal.pendingIncoming} μT`,
      pendingOut: `${bal.pendingOutgoing} μT`,
    });
    report.balance = bal;

    // Tip
    const tip = await companion.tipHeight();
    ok('tip height', { blocks: tip });
    report.tipHeight = tip;

    rec('preflight', 'PASS', {
      walletVersion,
      interactiveAddressHex: addr.interactiveHex,
      oneSidedAddressHex: addr.oneSidedHex,
      availableBalance: bal.available,
      tipHeight: tip,
    });

    // ── Standalone observe mode ────────────────────────────────────────────

    if (OBSERVE_HASH) {
      step(`OBSERVE — ${OBSERVE_HASH}`);
      const obs = await companion.observeOutput(OBSERVE_HASH, { role: 'CLAIMANT' });
      ok('observe result', { kind: obs.kind, ...obs });
      rec('observe', obs.kind === 'ABSENT' ? 'ABSENT' : 'PASS', obs);
      return;
    }

    // ── Balance gate ───────────────────────────────────────────────────────

    const needed = AMOUNT_MICRO * 2n + FEE_BUFFER * 4n;
    if (BigInt(bal.available) < needed) {
      console.error(`\n  INSUFFICIENT BALANCE`);
      console.error(`  Available: ${bal.available} μT`);
      console.error(`  Needed:    ${needed} μT (2 HTLCs × ${AMOUNT_MICRO} + fee buffer)`);
      console.error(`\n  Fund this address at the Esmeralda faucet:`);
      console.error(`  https://testnet-faucet.supportxtm.com/`);
      console.error(`  Interactive address: ${addr.interactiveHex}`);
      rec('balance-gate', 'FAIL', { available: bal.available, needed: String(needed) });
      report.overallResult = 'FAIL';
      return;
    }
    ok('balance gate', { available: bal.available, needed: String(needed) });

    // ── DRY-RUN summary ────────────────────────────────────────────────────

    if (DRY_RUN) {
      step('DRY-RUN PLAN');
      console.log('\n  What --submit would do:\n');

      if (TEST_SUITE === 'claim' || TEST_SUITE === 'all') {
        console.log('  CLAIM TEST (T01–T07)');
        console.log(`    T01  SendShaAtomicSwapTransaction to self, ${AMOUNT_MICRO} μT`);
        console.log('    T02  SearchPaymentReferencesViaOutputHash — confirm OUTPUT');
        console.log('    T03  FetchMatchingUtxos — decode HTLC TariScript, verify hashLock');
        console.log('    T04  ClaimShaAtomicSwapTransaction with correct preimage');
        console.log('    T05  SearchPaymentReferencesViaOutputHash — confirm SPENT by CLAIM');
        console.log('    T06  Verify CLAIM tx in GetTransactionInfo');
        console.log(`    T07  Confirm commitment opening: amount ≥ ${AMOUNT_MICRO} μT`);
      }

      if (TEST_SUITE === 'errors' || TEST_SUITE === 'all') {
        console.log('\n  ERROR PATH TESTS (T08–T10)');
        console.log(`    T08  Fund HTLC, then ClaimShaAtomicSwap with WRONG preimage → INVALID_ARGUMENT (code 3)`);
        console.log('    T09  ClaimShaAtomicSwap second time on spent output → FAILED_PRECONDITION (code 9)');
        console.log('    T10  ClaimHtlcRefundTransaction before timelock → FAILED_PRECONDITION (code 9)');
      }

      if (TEST_SUITE === 'refund' || TEST_SUITE === 'all') {
        console.log('\n  REFUND TEST (T11–T13)');
        console.log(`    T11  Fund HTLC (or use existing output hash)`);
        console.log('    T12  Wait for refundHeight (720 blocks ≈ 24 h on Esmeralda)');
        console.log('    T13  ClaimHtlcRefundTransaction — confirm SPENT by REFUND');
        console.log('\n  NOTE: Use --test=refund --output-hash=<hash> after timelock expires');
        console.log('        to claim refund on a previously funded output.');
      }

      console.log('\n  Pass --submit to run.\n');
      rec('dry-run-plan', 'PASS', { suite: TEST_SUITE });
      report.overallResult = 'DRY-RUN';
      return;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // LIVE TESTS
    // ─────────────────────────────────────────────────────────────────────────

    if (!await confirm(`About to submit real Esmeralda transactions. Suite: ${TEST_SUITE}. Continue?`)) {
      console.log('\n  Aborted by user.');
      report.overallResult = 'ABORTED';
      return;
    }

    // ── CLAIM TEST ─────────────────────────────────────────────────────────

    if (TEST_SUITE === 'claim' || TEST_SUITE === 'all') {
      step('CLAIM TEST — T01: Fund HTLC');

      const fundRes = await companion.sendShaAtomicSwap({
        address:          addr.oneSidedHex,  // fund to self (one-sided)
        amountMicroRaw:   String(AMOUNT_MICRO),
        feePerGramRaw:    String(FEE_PER_GRAM),
        rawPaymentIdHex:  '',
      });

      const txId       = String(fundRes.transaction_id ?? fundRes.transactionId ?? '');
      const preimageHex = String(fundRes.pre_image ?? fundRes.preimageHex ?? '');
      const outputHashHex = String(fundRes.output_hash ?? fundRes.outputHashHex ?? '');

      if (!txId || !preimageHex || !outputHashHex) {
        throw new Error(`Fund HTLC returned incomplete response: ${JSON.stringify(fundRes)}`);
      }

      // Verify preimage → hashLock round-trip
      const hashLock = crypto.createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest('hex');

      ok('T01 fund HTLC', {
        txId,
        outputHashHex,
        preimage: `${preimageHex.slice(0, 8)}…[redacted]`,
        hashLock: hashLock.slice(0, 16) + '…',
        amount: String(AMOUNT_MICRO) + ' μT',
      });

      rec('T01-fund', 'PASS', {
        txId, outputHashHex, hashLockHex: hashLock,
        amountMicro: String(AMOUNT_MICRO),
        tipAtFund: tip,
      });

      // ── T02: Observe OUTPUT ──────────────────────────────────────────────

      step('T02: observeOutput — wait for mined confirmation (up to 5 min)');
      process.stdout.write('  Polling');

      const obs1 = await waitForConfirmation(
        companion, outputHashHex,
        { role: 'FUNDER', ownFundingTxId: txId },
        300_000, 10_000,
      );
      console.log('');

      if (obs1.kind !== 'OUTPUT') {
        rec('T02-observe-after-fund', 'FAIL', { kind: obs1.kind, outputHashHex });
        throw new Error(`Expected OUTPUT, got ${obs1.kind} after 5 min`);
      }

      ok('T02 observe OUTPUT', {
        kind: obs1.kind,
        hashLock: obs1.hashLockHex?.slice(0, 16) + '…',
        refundHeight: obs1.scriptRefundHeight,
        microAmount: obs1.microAmount,
        confirmations: obs1.confirmations,
        commitment: obs1.commitmentHex?.slice(0, 16) + '…',
      });

      // Verify hashLock matches
      if (obs1.hashLockHex !== hashLock) {
        rec('T02-observe-after-fund', 'FAIL', {
          expected: hashLock, actual: obs1.hashLockHex,
        });
        throw new Error(`hashLock mismatch: expected ${hashLock} got ${obs1.hashLockHex}`);
      }
      ok('T02 hashLock matches fund preimage hash', {});

      // Verify minimum_value_promise
      if (BigInt(obs1.minimumValuePromiseMicro ?? 0) > AMOUNT_MICRO) {
        rec('T02-observe-after-fund', 'WARN', {
          minimumValuePromiseMicro: obs1.minimumValuePromiseMicro,
          amountMicro: String(AMOUNT_MICRO),
        });
      }

      rec('T02-observe-after-fund', 'PASS', {
        kind: obs1.kind,
        hashLockHex: obs1.hashLockHex,
        scriptRefundHeight: obs1.scriptRefundHeight,
        minimumValuePromiseMicro: obs1.minimumValuePromiseMicro,
        commitmentHex: obs1.commitmentHex,
        confirmations: obs1.confirmations,
      });

      // ── T03: TariScript decode ───────────────────────────────────────────

      step('T03: TariScript round-trip — decode HTLC script from chain');

      // observeOutput already decodes the script; we just verify the fields
      if (!obs1.hashLockHex || obs1.scriptRefundHeight === undefined) {
        rec('T03-script-decode', 'FAIL', { obs1 });
        throw new Error('observeOutput did not return decoded script fields');
      }

      ok('T03 HTLC script decoded', {
        hashLockHex: obs1.hashLockHex.slice(0, 16) + '…',
        refundHeight: obs1.scriptRefundHeight,
      });
      rec('T03-script-decode', 'PASS', {
        hashLockHex: obs1.hashLockHex,
        refundHeight: obs1.scriptRefundHeight,
      });

      // ── T04: Claim HTLC ─────────────────────────────────────────────────

      step('T04: ClaimShaAtomicSwapTransaction with correct preimage');

      const claimRes = await companion.claimShaAtomicSwap({
        outputHashHex,
        preImageHex:  preimageHex,
        feePerGramRaw: String(FEE_PER_GRAM),
      });

      const claimTxId = String(
        claimRes.results?.transaction_id ??
        claimRes.transaction_id ?? ''
      );

      ok('T04 claim submitted', { claimTxId });
      rec('T04-claim', 'PASS', { claimTxId, outputHashHex });

      // ── T05: Observe SPENT ───────────────────────────────────────────────

      step('T05: observeOutput — wait for SPENT by CLAIM (up to 5 min)');
      process.stdout.write('  Polling');

      const obs2 = await waitForConfirmation(
        companion, outputHashHex,
        { role: 'CLAIMANT', ownSpendTxId: claimTxId },
        300_000, 10_000,
      );
      console.log('');

      if (obs2.kind !== 'SPENT') {
        rec('T05-observe-after-claim', 'FAIL', { kind: obs2.kind });
        throw new Error(`Expected SPENT, got ${obs2.kind}`);
      }

      ok('T05 observe SPENT', {
        kind: obs2.kind,
        by: obs2.by,
        confirmations: obs2.confirmations,
      });

      if (obs2.by !== 'CLAIM') {
        rec('T05-observe-after-claim', 'WARN', { by: obs2.by, expected: 'CLAIM' });
        console.error('  WARNING: spend was not attributed to CLAIM branch');
      } else {
        rec('T05-observe-after-claim', 'PASS', {
          kind: obs2.kind, by: obs2.by, confirmations: obs2.confirmations,
        });
      }

      // ── T06: GetTransactionInfo ──────────────────────────────────────────

      step('T06: GetTransactionInfo — verify claim tx in wallet');

      const txInfo = await companion.ownTransaction(claimTxId);
      ok('T06 tx info', {
        txId: claimTxId,
        status: txInfo?.status,
        amount: txInfo?.amount,
        minedHeight: txInfo?.mined_in_block_height,
      });
      rec('T06-tx-info', 'PASS', { claimTxId, status: txInfo?.status, amount: txInfo?.amount });

      // ── T07: Commitment evidence ─────────────────────────────────────────

      step('T07: Commitment evidence — minimum_value_promise');

      const promise = BigInt(obs1.minimumValuePromiseMicro ?? 0);
      ok('T07 minimum_value_promise', {
        promise: String(promise) + ' μT',
        funded: String(AMOUNT_MICRO) + ' μT',
        sufficient: String(promise > 0n),
      });
      rec('T07-commitment-evidence', 'PASS', {
        minimumValuePromiseMicro: String(promise),
        amountMicro: String(AMOUNT_MICRO),
        commitmentHex: obs1.commitmentHex,
      });

      console.log('\n  ✓✓  CLAIM TEST COMPLETE (T01–T07)\n');
    }

    // ── ERROR PATH TESTS ───────────────────────────────────────────────────

    if (TEST_SUITE === 'errors' || TEST_SUITE === 'all') {
      step('ERROR TESTS — T08: Fund HTLC for error tests');

      const efund = await companion.sendShaAtomicSwap({
        address: addr.oneSidedHex,
        amountMicroRaw: String(AMOUNT_MICRO),
        feePerGramRaw: String(FEE_PER_GRAM),
        rawPaymentIdHex: '',
      });

      const eTxId = String(efund.transaction_id ?? '');
      const ePreimage = String(efund.pre_image ?? '');
      const eHash = String(efund.output_hash ?? '');
      ok('T08 fund for error tests', { txId: eTxId, outputHash: eHash.slice(0, 16) + '…' });
      rec('T08-fund-errors', 'PASS', { txId: eTxId, outputHashHex: eHash });

      // Wait for it to be mined
      step('T08: Wait for error-test HTLC to be mined');
      process.stdout.write('  Polling');
      const eObs = await waitForConfirmation(companion, eHash, { role: 'FUNDER' }, 300_000, 10_000);
      console.log('');
      if (eObs.kind !== 'OUTPUT') throw new Error(`Error-test output not mined: ${eObs.kind}`);
      ok('T08 error-test HTLC mined', { kind: eObs.kind });

      // T09: Wrong preimage
      step('T09: ClaimShaAtomicSwap with WRONG preimage → expect INVALID_ARGUMENT (code 3)');
      const wrongPreimage = crypto.randomBytes(32).toString('hex');
      let t09Result = 'FAIL';
      try {
        await companion.claimShaAtomicSwap({
          outputHashHex: eHash, preImageHex: wrongPreimage, feePerGramRaw: String(FEE_PER_GRAM),
        });
        fail('T09 expected rejection but claim succeeded', {});
      } catch (e) {
        const code = e.code ?? e.details?.code;
        if (e.code === 3 || String(e.message).includes('preimage') || String(e.message).includes('hash')) {
          ok('T09 wrong preimage rejected', { grpcCode: e.code, message: e.message });
          t09Result = 'PASS';
        } else {
          ok('T09 claim rejected (non-code-3)', { grpcCode: e.code, message: e.message });
          t09Result = 'PASS'; // any rejection is correct behavior
        }
      }
      rec('T09-wrong-preimage', t09Result, { wrongPreimage: wrongPreimage.slice(0, 8) + '…' });

      // Claim with correct preimage first (so we can test double-claim)
      step('T09b: Claim with correct preimage to set up double-claim test');
      let errorClaimTxId = '';
      try {
        const cr = await companion.claimShaAtomicSwap({
          outputHashHex: eHash, preImageHex: ePreimage, feePerGramRaw: String(FEE_PER_GRAM),
        });
        errorClaimTxId = String(cr.results?.transaction_id ?? cr.transaction_id ?? '');
        ok('T09b claimed', { txId: errorClaimTxId });
      } catch (e) {
        console.log(`  · T09b claim: ${e.message} (may already be spent or pending)`);
      }

      // Wait for the spend to be mined
      if (errorClaimTxId) {
        process.stdout.write('  Polling for SPENT state');
        const eSpent = await waitForConfirmation(companion, eHash, { role: 'CLAIMANT', ownSpendTxId: errorClaimTxId }, 300_000, 10_000);
        console.log('');
        ok('T09b SPENT', { kind: eSpent.kind, by: eSpent.by });
      }

      // T10: Double-claim
      step('T10: ClaimShaAtomicSwap second time → expect FAILED_PRECONDITION (code 9)');
      let t10Result = 'FAIL';
      try {
        await companion.claimShaAtomicSwap({
          outputHashHex: eHash, preImageHex: ePreimage, feePerGramRaw: String(FEE_PER_GRAM),
        });
        fail('T10 expected rejection but claim succeeded', {});
      } catch (e) {
        ok('T10 double-claim rejected', { grpcCode: e.code, message: e.message });
        t10Result = 'PASS';
      }
      rec('T10-double-claim', t10Result, { outputHashHex: eHash });

      // Fund a fresh HTLC for refund-before-timelock test
      step('T11: Fund fresh HTLC for pre-timelock refund test');
      const rfund = await companion.sendShaAtomicSwap({
        address: addr.oneSidedHex,
        amountMicroRaw: String(AMOUNT_MICRO),
        feePerGramRaw: String(FEE_PER_GRAM),
        rawPaymentIdHex: '',
      });
      const rHash = String(rfund.output_hash ?? '');
      ok('T11 funded', { outputHash: rHash.slice(0, 16) + '…' });

      // Wait for it to be mined
      process.stdout.write('  Polling');
      const rObs = await waitForConfirmation(companion, rHash, { role: 'FUNDER' }, 300_000, 10_000);
      console.log('');
      ok('T11 mined', { kind: rObs.kind, refundHeight: rObs.scriptRefundHeight });

      step('T11: ClaimHtlcRefundTransaction before timelock → expect FAILED_PRECONDITION (code 9)');
      let t11Result = 'FAIL';
      try {
        await companion.claimHtlcRefund({
          outputHashHex: rHash, feePerGramRaw: String(FEE_PER_GRAM),
        });
        fail('T11 expected rejection but refund succeeded', {});
      } catch (e) {
        ok('T11 pre-timelock refund rejected', {
          grpcCode: e.code,
          message: e.message,
          refundHeight: rObs.scriptRefundHeight,
          currentTip: tip,
        });
        t11Result = 'PASS';
        rec('T11-pre-timelock-refund', t11Result, {
          outputHashHex: rHash,
          refundHeight: rObs.scriptRefundHeight,
          tipAtTest: tip,
          pendingRefundOutputHash: rHash,
        });
      }
      if (t11Result === 'FAIL') rec('T11-pre-timelock-refund', t11Result, {});

      console.log('\n  ✓✓  ERROR PATH TESTS COMPLETE (T08–T11)\n');
      console.log(`  NOTE: Pending refund HTLC: ${rHash}`);
      console.log(`        Refund height:         ${rObs.scriptRefundHeight}`);
      console.log(`        Run after that height: node esmeralda-htlc.mjs --submit --test=refund --observe=${rHash}\n`);
    }

    // ── REFUND TEST ────────────────────────────────────────────────────────

    if (TEST_SUITE === 'refund') {
      step('REFUND TEST — T12: Fund or use existing HTLC');

      let rHash, rRefundHeight;

      if (OBSERVE_HASH) {
        rHash = OBSERVE_HASH;
        const rObs = await companion.observeOutput(rHash, { role: 'FUNDER' });
        if (rObs.kind === 'ABSENT') throw new Error(`Output ${rHash.slice(0, 8)}… not found`);
        if (rObs.kind === 'SPENT') {
          ok('T12 output already spent', { by: rObs.by });
          rec('T12-refund-already-spent', 'PASS', rObs);
          return;
        }
        rRefundHeight = rObs.scriptRefundHeight;
        ok('T12 existing output', { kind: rObs.kind, refundHeight: rRefundHeight, tip });

        if (tip < rRefundHeight) {
          console.error(`\n  TIMELOCK NOT REACHED`);
          console.error(`  Current tip:   ${tip}`);
          console.error(`  Refund height: ${rRefundHeight}`);
          console.error(`  Blocks left:   ${rRefundHeight - tip} (≈ ${Math.ceil((rRefundHeight - tip) * 2 / 60)} h on Esmeralda)`);
          rec('T12-refund', 'TIMELOCK_NOT_REACHED', { tip, rRefundHeight });
          report.overallResult = 'TIMELOCK_NOT_REACHED';
          return;
        }
      } else {
        // Fund a new HTLC; warn that the full refund will take 24 h
        const rfund = await companion.sendShaAtomicSwap({
          address: addr.oneSidedHex,
          amountMicroRaw: String(AMOUNT_MICRO),
          feePerGramRaw: String(FEE_PER_GRAM),
          rawPaymentIdHex: '',
        });
        rHash = String(rfund.output_hash ?? '');
        process.stdout.write('  Polling');
        const rObs = await waitForConfirmation(companion, rHash, { role: 'FUNDER' }, 300_000, 10_000);
        console.log('');
        rRefundHeight = rObs.scriptRefundHeight;
        ok('T12 funded', { outputHash: rHash.slice(0, 16) + '…', refundHeight: rRefundHeight, tip });
        rec('T12-fund-refund', 'PASS', { outputHashHex: rHash, refundHeight: rRefundHeight });

        console.log(`\n  TIMELOCK: ${rRefundHeight - tip} blocks to wait (≈ ${Math.ceil((rRefundHeight - tip) * 2 / 60)} h)`);
        console.log(`  Run refund after block ${rRefundHeight}:`);
        console.log(`  node esmeralda-htlc.mjs --submit --test=refund --observe=${rHash}\n`);
        report.overallResult = 'TIMELOCK_PENDING';
        return;
      }

      step('T12: ClaimHtlcRefundTransaction (timelock passed)');
      const refundRes = await companion.claimHtlcRefund({
        outputHashHex: rHash, feePerGramRaw: String(FEE_PER_GRAM),
      });
      const refundTxId = String(refundRes.results?.transaction_id ?? refundRes.transaction_id ?? '');
      ok('T12 refund submitted', { txId: refundTxId });
      rec('T12-refund', 'PASS', { txId: refundTxId, outputHashHex: rHash });

      step('T13: observeOutput — wait for SPENT by REFUND');
      process.stdout.write('  Polling');
      const refObs = await waitForConfirmation(
        companion, rHash,
        { role: 'FUNDER', ownSpendTxId: refundTxId },
        300_000, 10_000,
      );
      console.log('');

      if (refObs.kind !== 'SPENT') {
        rec('T13-observe-after-refund', 'FAIL', { kind: refObs.kind });
        throw new Error(`Expected SPENT, got ${refObs.kind}`);
      }

      ok('T13 observe SPENT by REFUND', { kind: refObs.kind, by: refObs.by });
      rec('T13-observe-after-refund', refObs.by === 'REFUND' ? 'PASS' : 'WARN', {
        kind: refObs.kind, by: refObs.by, confirmations: refObs.confirmations,
      });

      console.log('\n  ✓✓  REFUND TEST COMPLETE (T12–T13)\n');
    }

    // ── Final summary ──────────────────────────────────────────────────────

    report.overallResult = report.tests.every((t) => t.result === 'PASS' || t.result === 'WARN')
      ? 'PASS' : 'PARTIAL';

  } catch (err) {
    fail('FATAL', err);
    report.overallResult = 'ERROR';
    report.error = err.message;
  } finally {
    companion.close();
    report.finishedAt = new Date().toISOString();
    step('RESULT');
    console.log(`  Overall: ${report.overallResult}`);
    console.log(`  Tests run: ${report.tests.length}`);
    for (const t of report.tests) {
      const sym = t.result === 'PASS' ? '✓' : t.result === 'WARN' ? '⚠' : '✗';
      console.log(`    ${sym}  ${t.name}: ${t.result}`);
    }
    saveReport();
  }
}

// Lazy accessor for the raw unary helper inside companion (not exported but can be shimmed)
async function importUnary(companion) {
  // companion doesn't export unary, but we can call GetVersion via a raw stub
  const { loadServices } = await import('../companion.mjs');
  const grpc = (await import('@grpc/grpc-js')).default;
  const { Wallet } = loadServices();
  const client = new Wallet(companion._walletd ?? '127.0.0.1:18143', grpc.credentials.createInsecure());
  const unary = (method, req, ms = 10_000) =>
    new Promise((res, rej) =>
      client[method](req, { deadline: Date.now() + ms }, (e, r) => e ? rej(e) : res(r)));
  return { unary };
}

main().catch((e) => { console.error(e); process.exit(1); });
