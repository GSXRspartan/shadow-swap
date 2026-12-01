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
 *    • Wallet identity and version verification (fail-closed network gate)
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
 *     using your wallet's address in base58 or emoji ID format
 *     (copy from Tari Universe Desktop — NOT the raw hex bytes shown here)
 *
 * USAGE
 * -----
 *  Print plan only (no wallet connection):
 *    node tools/l1-companion/test/esmeralda-htlc.mjs --plan-only
 *
 *  Dry-run (safe, no transactions — connects to wallet):
 *    node tools/l1-companion/test/esmeralda-htlc.mjs
 *    node tools/l1-companion/test/esmeralda-htlc.mjs --dry-run
 *
 *  Fund + claim test only (submits 2 transactions):
 *    node tools/l1-companion/test/esmeralda-htlc.mjs --submit --test=claim
 *
 *  Fund + refund test (submits 1 transaction; run after timelock expires):
 *    node tools/l1-companion/test/esmeralda-htlc.mjs --submit --test=refund --observe=<outputHashHex>
 *
 *  Error path tests (submits transactions, then attempts rejections):
 *    node tools/l1-companion/test/esmeralda-htlc.mjs --submit --test=errors
 *
 *  All tests (submits ~5 transactions; leaves pending refund HTLC):
 *    node tools/l1-companion/test/esmeralda-htlc.mjs --submit --test=all
 *
 *  Show and check pending journal entries:
 *    node tools/l1-companion/test/esmeralda-htlc.mjs --recover
 *
 *  Override endpoints:
 *    --walletd=127.0.0.1:18143
 *    --base-node=127.0.0.1:18142
 *
 *  Override HTLC amount (default 100_000 μT = 0.1 tXTM):
 *    --amount-micro=100000
 *
 *  Observe an existing output (no submit needed):
 *    --test=observe --observe=<outputHashHex>
 *
 *  Non-interactive (CI/scripted): requires explicit --yes flag
 *    --submit --test=claim --yes
 *
 * DENOMINATION
 * ------------
 *  1 XTM = 1,000,000 μT (micro-XTM)
 *  0.1 tXTM = 100,000 μT
 *
 * SECURITY NOTE
 * -------------
 * This runner talks directly to walletd gRPC — bypassing the bridge's
 * CONSENSUS_UNSAFE gate — because it is a supervised local test, not an
 * automated dApp flow.  The bridge's gate is NOT disabled; it continues
 * to block automated Esmeralda HTLC submissions from web dApps.
 * The network gate here independently verifies the wallet is on Esmeralda
 * before any submission.
 */

import { createCompanion, loadServices, pc } from '../companion.mjs';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync as _execFileSync } from 'node:child_process';
import grpc from '@grpc/grpc-js';

// Pinned Esmeralda genesis block hash — verify against:
// https://github.com/tari-project/tari/blob/esmeralda/base_layer/core/src/blocks/genesis_block.rs
// Update this value after first verified run against a known Esmeralda node.
// Format: 64 lowercase hex characters (block header hash).
const ESMERALDA_GENESIS_BLOCK_HASH = null; // TODO: populate from verified run

// ─── CLI args ───────────────────────────────────────────────────────────────

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? true];
  }),
);

export const AMOUNT_MICRO_DEFAULT = 100_000n;  // 0.1 tXTM = 100,000 μT

const DRY_RUN      = !args.submit;
const TEST_SUITE   = String(args.test ?? 'claim');  // claim | errors | refund | all | observe
const WALLETD      = String(args.walletd ?? '127.0.0.1:18143');
const BASE_NODE    = String(args['base-node'] ?? '127.0.0.1:18142');
const AMOUNT_MICRO = BigInt(args['amount-micro'] ?? AMOUNT_MICRO_DEFAULT);
const OBSERVE_HASH = args.observe ? String(args.observe) : null;
const TRUST_GENESIS = args['trust-genesis'] ? String(args['trust-genesis']) : null;

if (TRUST_GENESIS !== null && !/^[0-9a-f]{64}$/.test(TRUST_GENESIS)) {
  console.error('  --trust-genesis must be a 64 lowercase hex character block hash');
  process.exit(1);
}

// Module-level chain qualification state — set by runNetworkGate before any transaction RPC
const chainQualState = {
  qualified: false,
  genesisHash: null,
  genesisVerified: false,
  peerCount: 0,
  reason: 'Network gate not yet run',
};

const FEE_PER_GRAM = 5n;
const FEE_BUFFER   = FEE_PER_GRAM * 200n; // generous per-tx fee estimate

// Non-interactive mode: --yes is NOT supported for live transaction submissions.
// Every transaction-producing RPC requires explicit interactive TTY approval.

// ─── Error types ────────────────────────────────────────────────────────────

export class AbortError extends Error {
  constructor(msg) { super(msg); this.name = 'AbortError'; }
}

// ─── Intent ID ───────────────────────────────────────────────────────────────

export function generateIntentId() {
  return crypto.randomBytes(8).toString('hex');
}

// ─── Denomination helper ─────────────────────────────────────────────────────

export function formatMicro(microT) {
  return (Number(BigInt(microT)) / 1_000_000).toFixed(6) + ' tXTM';
}

// ─── ID validation ───────────────────────────────────────────────────────────

export function validateOutputHash(h) {
  if (typeof h !== 'string' || !/^[0-9a-f]{64}$/.test(h)) {
    throw new Error(`Invalid output hash: "${String(h).slice(0, 16)}…" (expected 64 lowercase hex chars)`);
  }
  return h;
}

export function validatePreimage(p) {
  if (typeof p !== 'string' || !/^[0-9a-f]{64}$/.test(p)) {
    throw new Error('Invalid preimage: expected 64 lowercase hex chars');
  }
  return p;
}

export function validateTxId(id) {
  const str = String(id ?? '');
  if (!str) throw new Error('Invalid txId: empty string');
  const n = BigInt(str);
  if (n <= 0n) throw new Error(`Invalid txId: ${id}`);
  return str;
}

// ─── Exit code mapping ───────────────────────────────────────────────────────

export function exitCode(result) {
  switch (result) {
    case 'PASS':      return 0;
    case 'DRY-RUN':   return 0;
    case 'PLAN-ONLY': return 0;
    case 'FAIL':      return 1;
    case 'ERROR':     return 1;
    case 'ABORTED':   return 3;
    default:          return 2; // QUALIFICATION_INCOMPLETE, PARTIAL, INCONCLUSIVE, PENDING, TIMELOCK_NOT_REACHED
  }
}

// ─── Recovery journal ────────────────────────────────────────────────────────

function journalDir() { return path.join(os.homedir(), '.shadow-swap-bridge'); }
export function journalPath() { return path.join(journalDir(), 'htlc-journal.ndjson'); }
export function preimageStorePath(outputHashHex) {
  // Use full 64-char hash to avoid collisions between hashes sharing the same prefix.
  return path.join(journalDir(), `htlc-preimage-${outputHashHex}.bin`);
}

// WINDOWS NOTE: File mode 0o600 is not enforced on Windows (NTFS uses ACLs).
// On Windows, manually restrict access with:
//   icacls %USERPROFILE%\.shadow-swap-bridge /inheritance:r /grant:r %USERNAME%:F
// The preimage .bin files contain cryptographic secrets — protect them accordingly.

let _aclAttempted = false;
function ensureJournalDirAcl(dir) {
  if (_aclAttempted || process.platform !== 'win32') return;
  _aclAttempted = true;
  try {
    _execFileSync('icacls', [dir, '/inheritance:r', `/grant:r`, `${process.env.USERNAME || process.env.USER || 'user'}:F`], { stdio: 'pipe' });
  } catch {
    // Non-fatal — Windows ACL restriction failed; restrict manually.
  }
}

export function appendJournal(entry) {
  pc.assertNoPreimage(entry); // throws if any key matches /pre.?image|secret|spend.?key|seed/i
  const dir = journalDir();
  fs.mkdirSync(dir, { recursive: true });
  ensureJournalDirAcl(dir);
  const line = JSON.stringify({ ...entry, ts: new Date().toISOString() }) + '\n';
  const jPath = journalPath();
  const fd = fs.openSync(jPath, 'a', 0o600);
  try {
    fs.writeSync(fd, line);
    fs.fsyncSync(fd); // durable write
  } finally {
    fs.closeSync(fd);
    try { fs.chmodSync(jPath, 0o600); } catch {}
  }
}

export function savePreimage(outputHashHex, preimageHex) {
  const dir = journalDir();
  fs.mkdirSync(dir, { recursive: true });
  const p = preimageStorePath(outputHashHex);
  fs.writeFileSync(p, Buffer.from(preimageHex, 'hex'), { mode: 0o600 });
}

export function loadPreimage(outputHashHex) {
  const p = preimageStorePath(outputHashHex);
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p).toString('hex');
}

export function readJournal() {
  if (!fs.existsSync(journalPath())) return [];
  const raw = fs.readFileSync(journalPath(), 'utf8');
  const lines = raw.split('\n').filter(Boolean);
  const entries = [];
  let malformedCount = 0;
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (e) {
      malformedCount++;
      console.error(`  ⚠  Journal: malformed JSON line (${e.message}): ${line.slice(0, 80)}`);
      continue;
    }
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      malformedCount++;
      console.error(`  ⚠  Journal: entry is not an object: ${line.slice(0, 80)}`);
      continue;
    }
    if (!entry.status || typeof entry.status !== 'string') {
      malformedCount++;
      console.error(`  ⚠  Journal: entry missing required "status" field: ${line.slice(0, 80)}`);
      continue;
    }
    entries.push(entry);
  }
  if (malformedCount > 0) {
    console.error(`  ⚠  Journal: ${malformedCount} malformed line(s) skipped. Review ${journalPath()}`);
  }
  return entries;
}

// ─── Journal helpers ──────────────────────────────────────────────────────────

export function journalEntry(base, identity) {
  return {
    ...base,
    network: identity?.networkName ?? 'unknown',
    walletHex: identity?.interactiveHex ?? null,
  };
}

export function writeFundingIntent(intentId, params) {
  if (typeof intentId !== 'string' || !/^[0-9a-f]{16}$/.test(intentId)) {
    throw new Error(`writeFundingIntent: intentId must be a 16-char hex string, got: ${intentId}`);
  }
  pc.assertNoPreimage(params);
  appendJournal({ intentId, ...params, status: 'FUNDING_INTENT' });
}

export function checkUnresolvedIntents() {
  const entries = readJournal();
  const intents = entries.filter(e => e.status === 'FUNDING_INTENT');
  if (!intents.length) return [];
  // An intent is resolved only if a FUNDED entry exists with the same intentId.
  const resolvedIntentIds = new Set(
    entries.filter(e => e.status === 'FUNDED' && e.intentId).map(e => e.intentId)
  );
  return intents.filter(e => {
    if (!e.intentId) return true; // legacy entry without intentId — always unresolved
    return !resolvedIntentIds.has(e.intentId);
  });
}

// ─── Exclusive execution locking ─────────────────────────────────────────────

export function lockFilePath() {
  return path.join(journalDir(), 'esmeralda-htlc.lock');
}

export function acquireLock() {
  const dir = journalDir();
  fs.mkdirSync(dir, { recursive: true });
  const lPath = lockFilePath();
  if (fs.existsSync(lPath)) {
    const content = fs.readFileSync(lPath, 'utf8').trim();
    const pid = parseInt(content, 10);
    if (!isNaN(pid) && pid !== process.pid) {
      let pidAlive = false;
      try { process.kill(pid, 0); pidAlive = true; } catch {}
      if (pidAlive) {
        throw new Error(
          `Another instance of esmeralda-htlc.mjs is running (PID ${pid}). ` +
          `Only one instance may run at a time to prevent duplicate funding. ` +
          `If this is stale, delete: ${lPath}`
        );
      }
      console.log(`  ·  Removing stale lock file from PID ${pid}`);
      fs.unlinkSync(lPath);
    }
  }
  fs.writeFileSync(lPath, String(process.pid), { mode: 0o600 });
}

export function releaseLock() {
  try { fs.unlinkSync(lockFilePath()); } catch {}
}

// ─── Confirmation polling ─────────────────────────────────────────────────────

export async function pollUntil(companion, outputHashHex, party, {
  targetKind,
  minConfirmations = 1,
  expectedBy,
  maxWaitMs = 300_000,
  pollMs = 10_000,
} = {}) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const obs = await companion.observeOutput(outputHashHex, party);
    if (obs.kind === targetKind) {
      const confs = obs.confirmations ?? 0;
      if (confs >= minConfirmations) {
        if (!expectedBy || obs.by === expectedBy) return { ok: true, obs };
        if (obs.kind === 'SPENT') {
          return { ok: false, obs, reason: `Spent by ${obs.by}, expected ${expectedBy}` };
        }
      }
    } else if (obs.kind !== 'ABSENT' && targetKind === 'OUTPUT') {
      return { ok: false, obs, reason: `Unexpected kind ${obs.kind}, expected ${targetKind}` };
    }
    process.stdout.write('.');
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return { ok: false, obs: { kind: 'ABSENT' }, reason: 'timeout' };
}

// ─── Negative test helper ────────────────────────────────────────────────────

export async function expectGrpcCode(label, fn, expectedCode) {
  try {
    await fn();
    return { result: 'FAIL', reason: `Expected gRPC ${expectedCode} but call succeeded` };
  } catch (e) {
    const code = typeof e.code === 'number' ? e.code : null;
    if (code === expectedCode) {
      return { result: 'PASS', grpcCode: code, message: e.message };
    }
    // Connection errors, timeouts, cancelled → INCONCLUSIVE (not a valid protocol rejection)
    if (code === 14 || code === 4 || code === 1 || code === null) {
      return {
        result: 'INCONCLUSIVE',
        grpcCode: code,
        message: e.message,
        reason: 'Network/timeout/connection error — cannot determine if rejection is correct protocol behaviour',
      };
    }
    return {
      result: 'FAIL',
      grpcCode: code,
      message: e.message,
      reason: `Wrong gRPC code: expected ${expectedCode}, got ${code}`,
    };
  }
}

// ─── Report ──────────────────────────────────────────────────────────────────

const report = {
  runner: 'esmeralda-htlc',
  version: '2.0',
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
  pc.assertNoPreimage(evidence); // hard-stop if preimage leaks into any report entry
  const entry = { name, result, ...evidence };
  report.tests.push(entry);
  return entry;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function step(label) {
  console.log(`\n${'─'.repeat(70)}`);
  console.log(`  ${label}`);
  console.log(`${'─'.repeat(70)}`);
}
function ok(label, data) {
  console.log(`  ✓  ${label}`);
  if (data) for (const [k, v] of Object.entries(data)) console.log(`     ${k}: ${v}`);
}
function fail(label, err) {
  console.error(`  ✗  ${label}: ${err?.message ?? err}`);
}

function saveReport() {
  const dir = journalDir();
  fs.mkdirSync(dir, { recursive: true });
  const ts  = new Date().toISOString().replace(/[:.]/g, '-');
  const out = path.join(dir, `esmeralda-htlc-report-${ts}.json`);
  const redacted = { ...report };
  pc.assertNoPreimage(redacted); // ensure no preimage in report
  fs.writeFileSync(out, JSON.stringify(redacted, null, 2), { mode: 0o600 });
  console.log(`\n  Report saved: ${out}`);
  return out;
}

// ─── Chain qualification gate ─────────────────────────────────────────────────

export function requireChainQualified() {
  if (!chainQualState.qualified) {
    throw new Error(
      `Transaction blocked: network chain identity not qualified. Reason: ${chainQualState.reason}\n` +
      `To qualify:\n` +
      `  1. Obtain the Esmeralda genesis block hash from https://github.com/tari-project/tari (genesis_block.rs)\n` +
      `  2. Run with: --trust-genesis=<64-hex-hash> after out-of-band verification\n` +
      `  3. OR set ESMERALDA_GENESIS_BLOCK_HASH in esmeralda-htlc.mjs to the verified hash\n` +
      `\nDiscovered hash (unverified): ${chainQualState.genesisHash ?? '(not yet queried)'}`
    );
  }
}

// ─── Interactive auth ─────────────────────────────────────────────────────────

async function requireApproval(label) {
  if (DRY_RUN) {
    console.log(`  ·  DRY-RUN: would submit "${label}"`);
    return;
  }
  requireChainQualified();
  if (!process.stdin.isTTY) {
    throw new AbortError(
      `Transaction submission requires interactive TTY approval. ` +
      `Non-interactive execution is not permitted for live L1 transactions. ` +
      `Aborting before: ${label}`
    );
  }
  const ans = await new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`\n  >>> Submit "${label}"? [y/N] `, (a) => { rl.close(); resolve(a); });
  });
  if (ans.trim().toLowerCase() !== 'y') {
    throw new AbortError(`User declined: ${label}`);
  }
}

// ─── Raw gRPC helpers (for GetState + GetNetworkStatus) ──────────────────────

function makeRawClients() {
  const { Wallet, BaseNode } = loadServices();
  const creds = grpc.credentials.createInsecure();
  return {
    wallet: new Wallet(WALLETD, creds),
    node: new BaseNode(BASE_NODE, creds),
  };
}

function rawUnary(client, method, req, ms = 15_000) {
  return new Promise((res, rej) => {
    client[method](req, { deadline: Date.now() + ms }, (e, r) => (e ? rej(e) : res(r)));
  });
}

function rawStreamFirst(client, method, req, ms = 15_000) {
  return new Promise((res, rej) => {
    const call = client[method](req, { deadline: Date.now() + ms });
    let resolved = false;
    call.on('data', (item) => {
      if (!resolved) { resolved = true; call.cancel(); res(item); }
    });
    call.on('error', (e) => { if (!resolved) { resolved = true; rej(e); } });
    call.on('end', () => { if (!resolved) { resolved = true; rej(new Error(`${method}: stream ended without data`)); } });
  });
}

// ─── Base node chain identity verification ────────────────────────────────────

async function verifyBaseNodeChainIdentity(raw, effectiveGenesisHash) {
  // Fetch genesis block header (height 0) using ListHeaders SORTING_ASC.
  // The genesis header hash provides an authoritative network identity proof
  // independent of the wallet's address byte.
  let genesisHeaderResp;
  try {
    genesisHeaderResp = await rawStreamFirst(raw.node, 'ListHeaders', {
      from_height: 0,
      num_headers: 1,
      sorting: 1, // SORTING_ASC = 1
    });
  } catch (e) {
    throw new Error(
      `Cannot verify base node network identity: ListHeaders failed — ${e.message}. ` +
      `A reachable base node with accessible block history is required.`
    );
  }

  // Extract header hash from the response. BlockHeader may carry a 'hash' bytes field.
  const header = genesisHeaderResp?.header;
  const hashBytes = header?.hash ?? null;
  const genesisHash = hashBytes && hashBytes.length
    ? Buffer.from(hashBytes).toString('hex')
    : null;

  if (effectiveGenesisHash !== null) {
    if (!genesisHash) {
      throw new Error(
        `Genesis block header returned no hash field — cannot verify chain identity. ` +
        `The node may be on a different version or the proto field differs.`
      );
    }
    if (genesisHash !== effectiveGenesisHash) {
      throw new Error(
        `Base node genesis hash mismatch. ` +
        `Expected: ${effectiveGenesisHash}. ` +
        `Got: ${genesisHash}. ` +
        `The base node is on a DIFFERENT chain than expected Esmeralda. Refusing to proceed.`
      );
    }
    console.log(`  ✓  Genesis hash verified: ${genesisHash.slice(0, 16)}…`);
  }
  // No warning here when effectiveGenesisHash is null — handled in runNetworkGate chainQualState

  return { genesisHash: genesisHash ?? '(unavailable)', genesisHeight: 0 };
}

// ─── Network qualification gate ───────────────────────────────────────────────

async function runNetworkGate(companion, raw) {
  step('NETWORK QUALIFICATION GATE — fail-closed');

  // 1. Get wallet address — network byte[0] is the ONLY authoritative network source
  const addrResp = await rawUnary(raw.wallet, 'GetAddress', {});
  const interactive = Buffer.from(addrResp.interactive_address ?? []);
  if (!interactive.length) throw new Error('GetAddress returned empty interactive_address');

  const networkByte = interactive[0];
  const networkName = pc.networkForByte(networkByte);
  const interactiveHex = interactive.toString('hex');
  const oneSidedHex = Buffer.from(addrResp.one_sided_address ?? []).toString('hex');

  console.log(`\n  Wallet address bytes (hex): ${interactiveHex}`);
  console.log(`  Network byte:               0x${networkByte.toString(16).padStart(2, '0')} → ${networkName ?? '(unknown)'}`);
  console.log(`\n  IMPORTANT: The faucet at https://testnet-faucet.supportxtm.com/ requires`);
  console.log(`  your Tari address in base58 or emoji ID format, NOT the raw hex above.`);
  console.log(`  Copy your address from your dedicated test wallet (use interactive mode or wallet startup logs — do NOT use a Tari Universe Desktop address).\n`);

  // Hard stop: mainnet wallet
  if (networkName === 'mainnet') {
    throw new Error(pc.L1_MAINNET_REFUSAL);
  }
  // Hard stop: unknown network
  if (!networkName || !pc.L1_APPROVED_NETWORKS.includes(networkName)) {
    throw new Error(
      `Network byte 0x${networkByte.toString(16)} is not a recognised testnet. ` +
      `Known approved networks: ${pc.L1_APPROVED_NETWORKS.join(', ')}. ` +
      `Cannot proceed safely on an unknown or unapproved network.`
    );
  }
  // Hard stop: non-esmeralda — this runner only qualifies on esmeralda, no override allowed
  if (networkName !== 'esmeralda') {
    throw new AbortError(
      `This runner only qualifies on esmeralda. Wallet is on "${networkName}". ` +
      `Use a dedicated Esmeralda wallet. Cannot proceed on "${networkName}".`
    );
  }

  // 2. Independent base node chain identity verification (genesis block hash)
  //    Effective hash: pinned constant OR --trust-genesis CLI arg (user-verified out-of-band)
  const effectiveGenesisHash = ESMERALDA_GENESIS_BLOCK_HASH ?? TRUST_GENESIS;
  const chainId = await verifyBaseNodeChainIdentity(raw, effectiveGenesisHash);

  // 4. Get node tip height
  const nodeHeight = await companion.tipHeight();
  if (nodeHeight <= 0) {
    throw new Error('Base node tip height is 0 — no blocks, not connected to any network');
  }

  // 5. Get wallet scanned height from GetState
  const stateResp = await rawUnary(raw.wallet, 'GetState', {});
  const scannedHeight = Number(stateResp.scanned_height ?? 0);

  // 6. Sync check
  const sync = pc.assessSync({ tipHeight: nodeHeight, scannedHeight });
  if (!sync.ok) {
    throw new Error(`Wallet sync check failed: ${sync.reason}`);
  }

  // 7. Peer connectivity check — fail-closed
  let numPeers = 0;
  let netStatusError = null;
  try {
    const netStatus = await rawUnary(raw.node, 'GetNetworkStatus', {});
    numPeers = Number(netStatus.num_node_connections ?? 0);
  } catch (e) {
    netStatusError = e;
  }

  if (netStatusError) {
    throw new Error(
      `Cannot verify base node network connectivity: GetNetworkStatus failed — ${netStatusError.message}. ` +
      `Authoritative network verification requires a reachable base node.`
    );
  }

  if (numPeers === 0 && nodeHeight === 0) {
    throw new Error('Base node has 0 peers and 0 blocks — not connected to Esmeralda');
  }

  // Set chain qualification state — must pass before any transaction RPC
  chainQualState.genesisHash = chainId.genesisHash === '(unavailable)' ? null : chainId.genesisHash;
  chainQualState.peerCount = numPeers;

  if (numPeers === 0) {
    chainQualState.qualified = false;
    chainQualState.reason = `Base node reports 0 peers — cannot confirm Esmeralda network connectivity`;
    console.error(`\n  ⚠  TRANSACTION QUALIFICATION BLOCKED: 0 peers connected.`);
    console.error(`  Dry-run allowed; live transactions blocked until peers are connected.\n`);
  } else if (effectiveGenesisHash === null) {
    chainQualState.qualified = false;
    chainQualState.reason =
      `Genesis block hash not pinned and --trust-genesis not provided. ` +
      `Discovered hash: ${chainQualState.genesisHash ?? '(unavailable)'}. ` +
      `Provide --trust-genesis=<hash> after out-of-band verification, or set ESMERALDA_GENESIS_BLOCK_HASH.`;
    console.error(`\n  ⚠  TRANSACTION QUALIFICATION BLOCKED: genesis hash not verified.`);
    console.error(`     Discovered genesis (unverified): ${chainQualState.genesisHash ?? '(unavailable)'}`);
    if (chainQualState.genesisHash) {
      console.error(`     To qualify: --trust-genesis=${chainQualState.genesisHash}`);
    } else {
      console.error(`     To qualify: --trust-genesis=<64-hex-hash>`);
    }
    console.error(`     Obtain the authoritative hash from: github.com/tari-project/tari genesis_block.rs\n`);
  } else if (chainId.genesisHash !== '(unavailable)' && chainId.genesisHash !== effectiveGenesisHash) {
    chainQualState.qualified = false;
    chainQualState.reason = `Genesis hash mismatch — base node is NOT on the expected Esmeralda chain`;
  } else if (!chainId.genesisHash || chainId.genesisHash === '(unavailable)') {
    chainQualState.qualified = false;
    chainQualState.reason = `Genesis block hash could not be retrieved from base node`;
  } else {
    chainQualState.qualified = true;
    chainQualState.genesisVerified = true;
    chainQualState.reason = `Qualified: genesis hash verified, peers connected`;
    if (TRUST_GENESIS !== null) {
      console.log(`  ✓  Chain qualified via --trust-genesis (user-provided out-of-band verification)`);
    }
  }

  ok('Network gate PASSED', {
    network: networkName,
    networkByte: `0x${networkByte.toString(16).padStart(2, '0')}`,
    genesisHash: chainId.genesisHash.slice(0, 16) + '…',
    genesisHashPinned: ESMERALDA_GENESIS_BLOCK_HASH !== null ? 'YES' : TRUST_GENESIS !== null ? 'via --trust-genesis' : 'NO (limitation)',
    transactionQualified: chainQualState.qualified ? 'YES' : `NO — ${chainQualState.reason}`,
    nodeTip: nodeHeight,
    walletScanned: scannedHeight,
    syncGapBlocks: sync.gapBlocks,
    peers: numPeers,
  });

  return { networkByte, networkName, interactiveHex, oneSidedHex, nodeHeight, scannedHeight, numPeers, chainId };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n╔══════════════════════════════════════════════════════════════════╗');
  console.log('║   Shadow Swap — Esmeralda L1 HTLC Qualification Test Runner     ║');
  console.log('╚══════════════════════════════════════════════════════════════════╝\n');

  if (DRY_RUN && !args['plan-only']) {
    console.log('  MODE: DRY-RUN (no transactions will be submitted)');
    console.log('  Pass --submit to execute real transactions.\n');
  } else if (!args['plan-only']) {
    console.log('  MODE: LIVE — REAL TRANSACTIONS WILL BE SUBMITTED TO ESMERALDA');
    console.log(`  Suite: ${TEST_SUITE}\n`);
  }

  // ── Plan-only: no wallet connection ───────────────────────────────────────

  if (args['plan-only']) {
    step('TEST PLAN (--plan-only, no wallet connection)');
    console.log(`\n  Default HTLC amount: ${AMOUNT_MICRO} μT = ${formatMicro(AMOUNT_MICRO)}`);
    console.log('  Suites available: claim | errors | refund | all | observe\n');
    console.log('  CLAIM TEST (T01–T07)');
    console.log(`    T01  SendShaAtomicSwapTransaction to self, ${AMOUNT_MICRO} μT`);
    console.log('    T02  SearchPaymentReferencesViaOutputHash — confirm OUTPUT');
    console.log('    T03  FetchMatchingUtxos — decode HTLC TariScript, verify hashLock');
    console.log('    T04  ClaimShaAtomicSwapTransaction with correct preimage');
    console.log('    T05  SearchPaymentReferencesViaOutputHash — confirm SPENT by CLAIM');
    console.log('    T06  Verify CLAIM tx in GetTransactionInfo');
    console.log('    T07  Confirm commitment opening: minimumValuePromise >= amountMicro\n');
    console.log('  ERROR PATH TESTS (T08–T11)');
    console.log('    T08  Fund HTLC, attempt claim with WRONG preimage → INVALID_ARGUMENT (3)');
    console.log('    T09  Double-claim on spent output → FAILED_PRECONDITION (9)');
    console.log('    T10  Refund before timelock → FAILED_PRECONDITION (9)');
    console.log('    T11  Fund HTLC — leaves pending refund (requires 720 blocks ≈ 24 h)\n');
    console.log('  REFUND TEST (T12–T13)');
    console.log('    T12  Use --observe=<hash> for existing output; check timelock');
    console.log('    T13  ClaimHtlcRefundTransaction after 720 blocks (~24 h)\n');
    console.log('  Prerequisites:');
    console.log('    1. Dedicated test wallet (minotari_console_wallet) running (walletd at 127.0.0.1:18143)');
    console.log('    2. Base node at 127.0.0.1:18142');
    console.log('    3. Wallet funded with ≥ 0.21 tXTM from faucet:');
    console.log('       https://testnet-faucet.supportxtm.com/');
    console.log('       Copy address from dedicated test wallet (see windows-setup.ps1 Step 8 or --dry-run output)\n');
    console.log('  CONSENSUS_UNSAFE note:');
    console.log('    This runner calls companion.mjs directly (not through the bridge).');
    console.log("    The bridge's CONSENSUS_UNSAFE gate remains active for Esmeralda.");
    console.log('    These L1 tests are supervised local execution only.\n');
    report.overallResult = 'PLAN-ONLY';
    return 0;
  }

  const companion = createCompanion({ walletAddress: WALLETD, baseNodeAddress: BASE_NODE });
  const raw = makeRawClients();

  // Acquire exclusive lock before any live operations (released in finally)
  if (!DRY_RUN) acquireLock();

  try {
    // ── Network qualification gate (always, even in dry-run) ───────────────

    let identity;
    try {
      identity = await runNetworkGate(companion, raw);
    } catch (e) {
      if (e instanceof AbortError) {
        console.error(`\n  ABORTED: ${e.message}`);
        report.overallResult = 'ABORTED';
        rec('network-gate', 'FAIL', { reason: e.message });
        return exitCode('ABORTED');
      }
      throw e;
    }

    report.identity = {
      networkByte: `0x${identity.networkByte.toString(16).padStart(2, '0')}`,
      networkName: identity.networkName,
      interactiveHex: identity.interactiveHex,
      oneSidedHex: identity.oneSidedHex,
    };

    rec('network-gate', 'PASS', {
      networkByte: `0x${identity.networkByte.toString(16).padStart(2, '0')}`,
      networkName: identity.networkName,
      nodeTip: identity.nodeHeight,
      walletScanned: identity.scannedHeight,
      genesisHash: identity.chainId?.genesisHash ?? '(unavailable)',
      genesisPinned: ESMERALDA_GENESIS_BLOCK_HASH !== null || TRUST_GENESIS !== null,
      transactionQualified: chainQualState.qualified,
      numPeers: identity.numPeers,
    });

    // ── Balance ────────────────────────────────────────────────────────────

    step('PREFLIGHT — Balance and version');

    const bal = await companion.getBalance();
    ok('balance', {
      available: `${bal.available} μT (${formatMicro(BigInt(bal.available))})`,
      pendingIn: `${bal.pendingIncoming} μT`,
      pendingOut: `${bal.pendingOutgoing} μT`,
    });
    report.balance = bal;
    report.tipHeight = identity.nodeHeight;

    rec('preflight', 'PASS', {
      networkName: identity.networkName,
      availableBalance: bal.available,
      tipHeight: identity.nodeHeight,
    });

    // ── Recover mode ───────────────────────────────────────────────────────

    if (args.recover) {
      step('RECOVERY — Pending journal entries');
      const allEntries = readJournal();

      // Show unresolved FUNDING_INTENTs (pre-RPC crash guard)
      const unresolved = checkUnresolvedIntents();
      if (unresolved.length > 0) {
        console.log(`\n  UNRESOLVED FUNDING_INTENTs (${unresolved.length}):`);
        for (const e of unresolved) {
          console.log(`    suite: ${e.suite ?? '(unknown)'}  ts: ${e.ts}  network: ${e.network ?? '(unknown)'}`);
          console.log(`    These intents have no matching FUNDED entry — a crash may have occurred before the RPC completed.`);
          console.log(`    Use --force-new-funding to override, or investigate wallet state manually.`);
        }
        console.log('');
      }

      const entries = allEntries.filter((e) => e.status === 'FUNDED');
      if (!entries.length) {
        console.log('  No FUNDED entries in journal.');
      } else {
        for (const e of entries) {
          console.log(`\n  outputHash: ${e.outputHashHex?.slice(0, 16)}…`);
          console.log(`  funded at:  ${e.ts}`);
          console.log(`  suite:      ${e.suite}`);
          try {
            const obs = await companion.observeOutput(e.outputHashHex, { role: 'FUNDER' });
            console.log(`  on-chain:   ${obs.kind}${obs.by ? ' by ' + obs.by : ''}`);
            if (obs.kind === 'OUTPUT' && obs.scriptRefundHeight) {
              const tip = identity.nodeHeight;
              const blocksLeft = obs.scriptRefundHeight - tip;
              if (blocksLeft > 0) {
                console.log(`  timelock:   ${blocksLeft} blocks left (≈ ${Math.ceil(blocksLeft * 2 / 60)} h)`);
                console.log(`  resume:     node esmeralda-htlc.mjs --submit --test=refund --observe=${e.outputHashHex}`);
              } else {
                console.log(`  TIMELOCK EXPIRED — ready to refund`);
                console.log(`  refund:     node esmeralda-htlc.mjs --submit --test=refund --observe=${e.outputHashHex}`);
              }
            }
          } catch (re) {
            console.log(`  on-chain:   ERROR: ${re.message}`);
          }
        }
      }
      return 0;
    }

    // ── Balance gate ───────────────────────────────────────────────────────

    const needed = AMOUNT_MICRO * 2n + FEE_BUFFER * 4n;
    if (BigInt(bal.available) < needed) {
      console.error(`\n  INSUFFICIENT BALANCE`);
      console.error(`  Available: ${bal.available} μT (${formatMicro(BigInt(bal.available))})`);
      console.error(`  Needed:    ${needed} μT (${formatMicro(needed)})`);
      console.error(`\n  Fund this address at the Esmeralda faucet:`);
      console.error(`  https://testnet-faucet.supportxtm.com/`);
      console.error(`  Copy address from dedicated test wallet (see windows-setup.ps1 Step 8 or --dry-run output).`);
      rec('balance-gate', 'FAIL', { available: bal.available, needed: String(needed) });
      report.overallResult = 'FAIL';
      return exitCode('FAIL');
    }
    ok('balance gate', { available: bal.available, needed: String(needed) });

    // ── DRY-RUN summary ────────────────────────────────────────────────────

    if (DRY_RUN) {
      step('DRY-RUN PLAN');
      console.log('\n  What --submit would do:\n');
      if (TEST_SUITE === 'claim' || TEST_SUITE === 'all') {
        console.log(`  CLAIM TEST (T01–T07): ${AMOUNT_MICRO} μT = ${formatMicro(AMOUNT_MICRO)}`);
      }
      if (TEST_SUITE === 'errors' || TEST_SUITE === 'all') {
        console.log('  ERROR PATH TESTS (T08–T11): wrong preimage, double-claim, pre-timelock refund');
      }
      if (TEST_SUITE === 'refund') {
        const obs = OBSERVE_HASH
          ? `resume existing HTLC ${OBSERVE_HASH.slice(0, 8)}…`
          : `fund new HTLC (${formatMicro(AMOUNT_MICRO)})`;
        console.log(`  REFUND TEST (T12–T13): ${obs}`);
      }
      if (TEST_SUITE === 'observe') {
        console.log(`  OBSERVE: ${OBSERVE_HASH ?? '(no --observe= hash provided)'}`);
      }
      console.log('\n  Pass --submit to run.\n');
      rec('dry-run-plan', 'PASS', { suite: TEST_SUITE });
      report.overallResult = 'DRY-RUN';
      return 0;
    }

    // ─────────────────────────────────────────────────────────────────────
    // LIVE TESTS
    // ─────────────────────────────────────────────────────────────────────

    // ── Standalone observe mode ────────────────────────────────────────────

    if (TEST_SUITE === 'observe') {
      if (!OBSERVE_HASH) {
        throw new Error('--test=observe requires --observe=<outputHashHex>');
      }
      step(`OBSERVE — ${OBSERVE_HASH}`);
      const obs = await companion.observeOutput(OBSERVE_HASH, { role: 'CLAIMANT' });
      ok('observe result', { kind: obs.kind, ...(obs.by ? { by: obs.by } : {}), confirmations: obs.confirmations });
      rec('observe', obs.kind === 'ABSENT' ? 'ABSENT' : 'PASS', obs);
      report.overallResult = 'PASS';
      return 0;
    }

    // ── Check for unresolved funding intents before any submission ────────────

    const unresolved = checkUnresolvedIntents();
    if (unresolved.length > 0 && !args['force-new-funding']) {
      console.error(`\n  UNRESOLVED FUNDING INTENTS DETECTED`);
      console.error(`  A previous run may have crashed before completing a funding RPC.`);
      for (const e of unresolved) {
        console.error(`    suite: ${e.suite ?? '?'}, ts: ${e.ts ?? '?'}`);
      }
      console.error(`  Run --recover to check wallet state before submitting new transactions.`);
      console.error(`  Use --force-new-funding to override (only if you have confirmed no double-fund risk).\n`);
      report.overallResult = 'ABORTED';
      return exitCode('ABORTED');
    }

    // ── CLAIM TEST ─────────────────────────────────────────────────────────

    if (TEST_SUITE === 'claim' || TEST_SUITE === 'all') {
      step('CLAIM TEST — T01: Fund HTLC');

      await requireApproval(`SendShaAtomicSwapTransaction — ${AMOUNT_MICRO} μT HTLC`);
      const intentId = generateIntentId();
      writeFundingIntent(intentId, journalEntry({ suite: TEST_SUITE, amountMicro: String(AMOUNT_MICRO) }, identity));

      const fundRes = await companion.sendShaAtomicSwap({
        address:         identity.oneSidedHex,
        amountMicroRaw:  String(AMOUNT_MICRO),
        feePerGramRaw:   String(FEE_PER_GRAM),
        rawPaymentIdHex: '',
      });

      // Extract and validate all returned fields immediately
      const rawTxId        = String(fundRes.transaction_id ?? fundRes.transactionId ?? '');
      const rawPreimage    = String(fundRes.pre_image ?? fundRes.preimageHex ?? '');
      const rawOutputHash  = String(fundRes.output_hash ?? fundRes.outputHashHex ?? '').toLowerCase();

      let txId, preimageHex, outputHashHex;
      try {
        txId         = validateTxId(rawTxId);
        preimageHex  = validatePreimage(rawPreimage);
        outputHashHex = validateOutputHash(rawOutputHash);
      } catch (e) {
        rec('T01-fund', 'FAIL', { reason: e.message });
        throw new Error(`T01: SendShaAtomicSwap returned invalid fields — ${e.message}`);
      }

      // Verify preimage → hashLock round-trip
      const hashLock = crypto.createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest('hex');

      // Persist preimage to private 0600 file immediately
      savePreimage(outputHashHex, preimageHex);

      // Write journal entry (no preimage)
      const redacted = pc.redactSendResult({ transactionId: txId, outputHashHex, pre_image: preimageHex });
      appendJournal(journalEntry({
        intentId,
        outputHashHex: redacted.outputHashHex,
        hashLockHex: hashLock,
        refundHeight: null,
        amountMicro: String(AMOUNT_MICRO),
        fundTxId: redacted.transactionId,
        suite: TEST_SUITE,
        status: 'FUNDED',
      }, identity));

      ok('T01 fund HTLC', {
        txId,
        outputHashHex: outputHashHex.slice(0, 16) + '…',
        hashLock: hashLock.slice(0, 16) + '…',
        amount: `${AMOUNT_MICRO} μT = ${formatMicro(AMOUNT_MICRO)}`,
      });

      rec('T01-fund', 'PASS', {
        txId,
        outputHashHex,
        hashLockHex: hashLock,
        amountMicro: String(AMOUNT_MICRO),
        tipAtFund: identity.nodeHeight,
      });

      // ── T02: Observe OUTPUT ────────────────────────────────────────────

      step('T02: observeOutput — wait for mined confirmation (up to 5 min)');
      process.stdout.write('  Polling');

      const poll2 = await pollUntil(
        companion, outputHashHex,
        { role: 'FUNDER', ownFundingTxId: txId },
        { targetKind: 'OUTPUT', minConfirmations: 1, maxWaitMs: 300_000, pollMs: 10_000 },
      );
      console.log('');

      if (!poll2.ok) {
        rec('T02-observe-after-fund', 'FAIL', { kind: poll2.obs?.kind, reason: poll2.reason, outputHashHex });
        throw new Error(`T02: Expected OUTPUT, got ${poll2.obs?.kind} — ${poll2.reason}`);
      }
      const obs1 = poll2.obs;

      // Update journal with refundHeight now that we have the script
      appendJournal({
        outputHashHex,
        refundHeight: obs1.scriptRefundHeight ?? null,
        status: 'FUNDED',
        updateType: 'refundHeight',
      });

      ok('T02 observe OUTPUT', {
        kind: obs1.kind,
        hashLock: obs1.hashLockHex?.slice(0, 16) + '…',
        refundHeight: obs1.scriptRefundHeight,
        confirmations: obs1.confirmations,
        commitment: obs1.commitmentHex?.slice(0, 16) + '…',
      });

      // Verify hashLock matches
      if (obs1.hashLockHex !== hashLock) {
        rec('T02-observe-after-fund', 'FAIL', { expected: hashLock.slice(0, 16) + '…', actual: obs1.hashLockHex?.slice(0, 16) + '…' });
        throw new Error(`T02: hashLock mismatch`);
      }

      rec('T02-observe-after-fund', 'PASS', {
        kind: obs1.kind,
        hashLockHex: obs1.hashLockHex,
        scriptRefundHeight: obs1.scriptRefundHeight,
        commitmentHex: obs1.commitmentHex,
        confirmations: obs1.confirmations,
      });

      // ── T03: TariScript decode ─────────────────────────────────────────

      step('T03: TariScript round-trip — decode HTLC script from chain');
      if (!obs1.hashLockHex || obs1.scriptRefundHeight === undefined) {
        rec('T03-script-decode', 'FAIL', { reason: 'observeOutput did not return decoded script fields' });
        throw new Error('T03: observeOutput did not return decoded script fields');
      }
      ok('T03 HTLC script decoded', {
        hashLockHex: obs1.hashLockHex.slice(0, 16) + '…',
        refundHeight: obs1.scriptRefundHeight,
      });
      rec('T03-script-decode', 'PASS', {
        hashLockHex: obs1.hashLockHex,
        refundHeight: obs1.scriptRefundHeight,
      });

      // ── T04: Claim HTLC ───────────────────────────────────────────────

      step('T04: ClaimShaAtomicSwapTransaction with correct preimage');
      await requireApproval('ClaimShaAtomicSwapTransaction');

      const claimRes = await companion.claimShaAtomicSwap({
        outputHashHex,
        preImageHex:   preimageHex,
        feePerGramRaw: String(FEE_PER_GRAM),
      });

      const claimTxId = validateTxId(
        String(claimRes.results?.transaction_id ?? claimRes.transaction_id ?? '')
      );

      ok('T04 claim submitted', { claimTxId });
      rec('T04-claim', 'PASS', { claimTxId, outputHashHex });

      // ── T05: Observe SPENT ─────────────────────────────────────────────

      step('T05: observeOutput — wait for SPENT by CLAIM (up to 5 min)');
      process.stdout.write('  Polling');

      const poll5 = await pollUntil(
        companion, outputHashHex,
        { role: 'CLAIMANT', ownSpendTxId: claimTxId },
        { targetKind: 'SPENT', minConfirmations: 1, expectedBy: 'CLAIM', maxWaitMs: 300_000, pollMs: 10_000 },
      );
      console.log('');

      if (!poll5.ok) {
        rec('T05-observe-after-claim', 'FAIL', { kind: poll5.obs?.kind, by: poll5.obs?.by, reason: poll5.reason });
        throw new Error(`T05: Expected SPENT by CLAIM — ${poll5.reason}`);
      }
      const obs2 = poll5.obs;
      if (obs2.by !== 'CLAIM') {
        rec('T05-observe-after-claim', 'FAIL', { kind: obs2.kind, by: obs2.by, reason: 'Output spent by unexpected party' });
        throw new Error(`T05: output spent by ${obs2.by ?? '(unknown)'}, expected CLAIM`);
      }
      ok('T05 observe SPENT by CLAIM', { kind: obs2.kind, by: obs2.by, confirmations: obs2.confirmations });
      rec('T05-observe-after-claim', 'PASS', {
        kind: obs2.kind, by: obs2.by, confirmations: obs2.confirmations,
      });

      appendJournal(journalEntry({ outputHashHex, status: 'CLAIMED', updateType: 'status-update', spentBy: obs2.by }, identity));

      // ── T06: GetTransactionInfo ────────────────────────────────────────

      step('T06: GetTransactionInfo — verify claim tx is mined in wallet records');
      const txInfo = await companion.ownTransaction(claimTxId);
      if (!txInfo) {
        rec('T06-tx-info', 'FAIL', { reason: 'GetTransactionInfo returned null — tx not in wallet records', claimTxId });
        throw new Error('T06: claim tx not found in wallet records');
      }
      // Accept any non-zero mined_in_block_height as evidence of mining.
      // Status values vary by walletd version; height is the authoritative mined indicator.
      const minedHeight = Number(txInfo.mined_in_block_height ?? 0);
      const txStatus = txInfo.status;
      if (minedHeight <= 0) {
        rec('T06-tx-info', 'FAIL', {
          reason: `Transaction not yet mined — mined_in_block_height=${minedHeight}, status=${txStatus}`,
          claimTxId,
        });
        throw new Error(`T06: claim tx mined_in_block_height=${minedHeight} — not confirmed in wallet`);
      }
      ok('T06 tx mined', { txId: claimTxId, status: txStatus, amount: txInfo.amount, minedHeight });
      rec('T06-tx-info', 'PASS', {
        claimTxId,
        walletStatus: txStatus,
        minedInBlockHeight: minedHeight,
        amount: txInfo.amount,
        note: 'Wallet-level confirmation. Consensus-level confirmation verified via pollUntil (T05).',
      });

      // ── T07: Commitment evidence ───────────────────────────────────────

      step('T07: Commitment evidence — minimum_value_promise >= amountMicro');
      const promise = BigInt(obs1.minimumValuePromiseMicro ?? 0);
      if (promise < AMOUNT_MICRO) {
        rec('T07-commitment-evidence', 'FAIL', {
          minimumValuePromiseMicro: String(promise),
          amountMicro: String(AMOUNT_MICRO),
          reason: `minimum_value_promise ${promise} μT < funded amount ${AMOUNT_MICRO} μT`,
        });
        throw new Error(`T07: minimum_value_promise ${promise} < amountMicro ${AMOUNT_MICRO}`);
      }
      ok('T07 minimum_value_promise', {
        promise: `${promise} μT`,
        funded: `${AMOUNT_MICRO} μT`,
        sufficient: 'YES',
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
      await requireApproval('SendShaAtomicSwapTransaction — error-test HTLC');
      const eIntentId = generateIntentId();
      writeFundingIntent(eIntentId, journalEntry({ suite: 'errors', amountMicro: String(AMOUNT_MICRO) }, identity));

      const efund = await companion.sendShaAtomicSwap({
        address: identity.oneSidedHex,
        amountMicroRaw: String(AMOUNT_MICRO),
        feePerGramRaw: String(FEE_PER_GRAM),
        rawPaymentIdHex: '',
      });

      const eTxId     = validateTxId(String(efund.transaction_id ?? ''));
      const ePreimage = validatePreimage(String(efund.pre_image ?? ''));
      const eHash     = validateOutputHash(String(efund.output_hash ?? '').toLowerCase());
      const eHashLock = crypto.createHash('sha256').update(Buffer.from(ePreimage, 'hex')).digest('hex');

      savePreimage(eHash, ePreimage);
      appendJournal(journalEntry({
        intentId: eIntentId,
        outputHashHex: eHash, hashLockHex: eHashLock, refundHeight: null,
        amountMicro: String(AMOUNT_MICRO), fundTxId: eTxId, suite: 'errors', status: 'FUNDED',
      }, identity));
      ok('T08 fund for error tests', { txId: eTxId, outputHash: eHash.slice(0, 16) + '…' });
      rec('T08-fund-errors', 'PASS', { txId: eTxId, outputHashHex: eHash });

      step('T08: Wait for error-test HTLC to be mined');
      process.stdout.write('  Polling');
      const ePoll = await pollUntil(
        companion, eHash, { role: 'FUNDER', ownFundingTxId: eTxId },
        { targetKind: 'OUTPUT', minConfirmations: 1, maxWaitMs: 300_000, pollMs: 10_000 },
      );
      console.log('');
      if (!ePoll.ok) throw new Error(`Error-test output not mined: ${ePoll.reason}`);
      const eObs = ePoll.obs;
      ok('T08 error-test HTLC mined', { kind: eObs.kind });

      // T09: Wrong preimage → expect INVALID_ARGUMENT (3)
      step('T09: ClaimShaAtomicSwap with WRONG preimage → expect INVALID_ARGUMENT (code 3)');
      const wrongPreimage = crypto.randomBytes(32).toString('hex');
      const t09 = await expectGrpcCode(
        'T09-wrong-preimage',
        () => companion.claimShaAtomicSwap({
          outputHashHex: eHash, preImageHex: wrongPreimage, feePerGramRaw: String(FEE_PER_GRAM),
        }),
        3,
      );
      ok(`T09 ${t09.result}`, { grpcCode: t09.grpcCode, reason: t09.reason ?? t09.message?.slice(0, 60) });
      rec('T09-wrong-preimage', t09.result, {
        grpcCode: t09.grpcCode,
        reason: t09.reason,
        note: 'Wallet-level rejection (walletd refused before submission). Consensus-level enforcement requires on-chain evidence.',
      });

      // Claim with correct preimage to enable double-claim test
      step('T09b: Claim with correct preimage to set up double-claim test');
      await requireApproval('ClaimShaAtomicSwapTransaction — setup for double-claim test');
      let errorClaimTxId = '';
      try {
        const cr = await companion.claimShaAtomicSwap({
          outputHashHex: eHash, preImageHex: ePreimage, feePerGramRaw: String(FEE_PER_GRAM),
        });
        errorClaimTxId = validateTxId(String(cr.results?.transaction_id ?? cr.transaction_id ?? ''));
        ok('T09b claimed', { txId: errorClaimTxId });
      } catch (e) {
        console.log(`  · T09b claim: ${e.message} (may already be claimed or pending)`);
      }

      if (errorClaimTxId) {
        process.stdout.write('  Polling for SPENT by CLAIM');
        const eSpentPoll = await pollUntil(
          companion, eHash,
          { role: 'CLAIMANT', ownSpendTxId: errorClaimTxId },
          { targetKind: 'SPENT', minConfirmations: 1, expectedBy: 'CLAIM', maxWaitMs: 300_000, pollMs: 10_000 },
        );
        console.log('');
        if (!eSpentPoll.ok) {
          rec('T09b-claim-confirmation', 'FAIL', {
            reason: `Cannot confirm original claim as SPENT by CLAIM before double-claim test: ${eSpentPoll.reason}`,
            outputHashHex: eHash,
          });
          throw new Error(`T09b: original claim not confirmed SPENT by CLAIM — ${eSpentPoll.reason}. Cannot safely run double-claim test.`);
        }
        ok('T09b SPENT by CLAIM', { kind: eSpentPoll.obs?.kind, by: eSpentPoll.obs?.by });
        appendJournal(journalEntry({ outputHashHex: eHash, status: 'CLAIMED', updateType: 'status-update', spentBy: 'CLAIM' }, identity));
      }

      // T10: Double-claim → expect FAILED_PRECONDITION (9)
      // Precondition: T09b confirmed SPENT by CLAIM above.
      step('T10: ClaimShaAtomicSwap second time → expect FAILED_PRECONDITION (code 9)');
      const t10 = await expectGrpcCode(
        'T10-double-claim',
        () => companion.claimShaAtomicSwap({
          outputHashHex: eHash, preImageHex: ePreimage, feePerGramRaw: String(FEE_PER_GRAM),
        }),
        9,
      );
      // Verify output state didn't change unexpectedly after the double-claim attempt
      let afterT10Kind = '(unchecked)';
      try {
        const afterT10 = await companion.observeOutput(eHash, { role: 'CLAIMANT' });
        afterT10Kind = afterT10.kind;
      } catch { /* non-critical */ }
      ok(`T10 ${t10.result}`, { grpcCode: t10.grpcCode, reason: t10.reason ?? t10.message?.slice(0, 60) });
      rec('T10-double-claim', t10.result, {
        grpcCode: t10.grpcCode,
        reason: t10.reason,
        outputHashHex: eHash,
        outputStateAfterAttempt: afterT10Kind,
        note: 'Wallet-level rejection (walletd refused before submission). Output state verified post-attempt.',
      });

      // T11: Fund fresh HTLC for pre-timelock refund test → leaves pending
      step('T11: Fund fresh HTLC for pre-timelock refund test');
      await requireApproval('SendShaAtomicSwapTransaction — pre-timelock refund test HTLC');

      const rIntentId = generateIntentId();
      writeFundingIntent(rIntentId, journalEntry({ suite: 'errors-refund', amountMicro: String(AMOUNT_MICRO) }, identity));
      const rfund = await companion.sendShaAtomicSwap({
        address: identity.oneSidedHex,
        amountMicroRaw: String(AMOUNT_MICRO),
        feePerGramRaw: String(FEE_PER_GRAM),
        rawPaymentIdHex: '',
      });
      const rTxId     = validateTxId(String(rfund.transaction_id ?? ''));
      const rPreimage = validatePreimage(String(rfund.pre_image ?? ''));
      const rHash     = validateOutputHash(String(rfund.output_hash ?? '').toLowerCase());
      const rHashLock = crypto.createHash('sha256').update(Buffer.from(rPreimage, 'hex')).digest('hex');

      savePreimage(rHash, rPreimage);
      appendJournal(journalEntry({
        intentId: rIntentId,
        outputHashHex: rHash, hashLockHex: rHashLock, refundHeight: null,
        amountMicro: String(AMOUNT_MICRO), fundTxId: rTxId, suite: 'errors-refund', status: 'FUNDED',
      }, identity));
      ok('T11 funded', { outputHash: rHash.slice(0, 16) + '…' });

      process.stdout.write('  Polling');
      const rPoll = await pollUntil(
        companion, rHash, { role: 'FUNDER', ownFundingTxId: rTxId },
        { targetKind: 'OUTPUT', minConfirmations: 1, maxWaitMs: 300_000, pollMs: 10_000 },
      );
      console.log('');
      if (!rPoll.ok) throw new Error(`T11: HTLC not mined — ${rPoll.reason}`);
      const rObs = rPoll.obs;
      ok('T11 mined', { kind: rObs.kind, refundHeight: rObs.scriptRefundHeight });

      appendJournal(journalEntry({
        outputHashHex: rHash, refundHeight: rObs.scriptRefundHeight,
        status: 'FUNDED', updateType: 'refundHeight',
      }, identity));

      step('T11: ClaimHtlcRefundTransaction before timelock → expect FAILED_PRECONDITION (code 9)');
      const t11 = await expectGrpcCode(
        'T11-pre-timelock-refund',
        () => companion.claimHtlcRefund({ outputHashHex: rHash, feePerGramRaw: String(FEE_PER_GRAM) }),
        9,
      );
      ok(`T11 ${t11.result}`, {
        grpcCode: t11.grpcCode,
        refundHeight: rObs.scriptRefundHeight,
        reason: t11.reason ?? t11.message?.slice(0, 60),
      });
      rec('T11-pre-timelock-refund', t11.result, {
        grpcCode: t11.grpcCode,
        reason: t11.reason,
        outputHashHex: rHash,
        refundHeight: rObs.scriptRefundHeight,
        tipAtTest: identity.nodeHeight,
        note: 'Wallet-level rejection (walletd refused before submission). Consensus-level enforcement requires on-chain evidence.',
      });

      console.log('\n  ✓✓  ERROR PATH TESTS COMPLETE (T08–T11)\n');
      console.log(`  PENDING REFUND HTLC`);
      console.log(`  outputHash:   ${rHash}`);
      console.log(`  refundHeight: ${rObs.scriptRefundHeight}`);
      console.log(`  Resume after block ${rObs.scriptRefundHeight}:`);
      console.log(`  node esmeralda-htlc.mjs --submit --test=refund --observe=${rHash}\n`);

      if (TEST_SUITE === 'all') {
        rec('all-suite-pending-refund', 'PENDING_REFUND', {
          outputHashHex: rHash,
          refundHeight: rObs.scriptRefundHeight,
          resumeCommand: `node esmeralda-htlc.mjs --submit --test=refund --observe=${rHash}`,
        });
        report.overallResult = 'QUALIFICATION_INCOMPLETE';
        return exitCode('QUALIFICATION_INCOMPLETE');
      }
    }

    // ── REFUND TEST ────────────────────────────────────────────────────────

    if (TEST_SUITE === 'refund') {
      step('REFUND TEST — T12: Resume or fund HTLC');

      let rHash, rRefundHeight;

      if (OBSERVE_HASH) {
        // Resume path: use existing HTLC — do NOT fund a new one
        rHash = validateOutputHash(OBSERVE_HASH.toLowerCase());
        const rObs = await companion.observeOutput(rHash, { role: 'FUNDER' });
        if (rObs.kind === 'ABSENT') throw new Error(`T12: Output ${rHash.slice(0, 8)}… not found on chain`);
        if (rObs.kind === 'SPENT') {
          ok('T12 output already spent', { by: rObs.by });
          if (rObs.by === 'REFUND') {
            rec('T12-refund-already-spent', 'PASS', { by: rObs.by, outputHashHex: rHash, note: 'Output confirmed spent by REFUND.' });
          } else {
            rec('T12-refund-already-spent', 'FAIL', { by: rObs.by, outputHashHex: rHash, reason: `Output spent by ${rObs.by ?? '(unknown)'}, expected REFUND` });
          }
          report.overallResult = 'PASS';
          return 0;
        }
        rRefundHeight = rObs.scriptRefundHeight;
        ok('T12 existing output', { kind: rObs.kind, refundHeight: rRefundHeight, tip: identity.nodeHeight });

        if (identity.nodeHeight < rRefundHeight) {
          const left = rRefundHeight - identity.nodeHeight;
          console.error(`\n  TIMELOCK NOT REACHED`);
          console.error(`  Current tip:   ${identity.nodeHeight}`);
          console.error(`  Refund height: ${rRefundHeight}`);
          console.error(`  Blocks left:   ${left} (≈ ${Math.ceil(left * 2 / 60)} h on Esmeralda)`);
          rec('T12-refund', 'TIMELOCK_NOT_REACHED', { tip: identity.nodeHeight, refundHeight: rRefundHeight });
          report.overallResult = 'TIMELOCK_NOT_REACHED';
          return exitCode('TIMELOCK_NOT_REACHED');
        }
        rec('T12-observe-existing', 'PASS', { kind: rObs.kind, outputHashHex: rHash, refundHeight: rRefundHeight });
      } else {
        // No OBSERVE_HASH: fund a new HTLC, record it, then exit — timelock requires 24 h
        await requireApproval(`SendShaAtomicSwapTransaction — ${AMOUNT_MICRO} μT refund-test HTLC`);

        const r12IntentId = generateIntentId();
        writeFundingIntent(r12IntentId, journalEntry({ suite: 'refund', amountMicro: String(AMOUNT_MICRO) }, identity));
        const rfund = await companion.sendShaAtomicSwap({
          address: identity.oneSidedHex,
          amountMicroRaw: String(AMOUNT_MICRO),
          feePerGramRaw: String(FEE_PER_GRAM),
          rawPaymentIdHex: '',
        });
        const rTxId     = validateTxId(String(rfund.transaction_id ?? ''));
        const rPreimage = validatePreimage(String(rfund.pre_image ?? ''));
        rHash           = validateOutputHash(String(rfund.output_hash ?? '').toLowerCase());
        const rHashLock = crypto.createHash('sha256').update(Buffer.from(rPreimage, 'hex')).digest('hex');

        savePreimage(rHash, rPreimage);
        process.stdout.write('  Polling');
        const rPoll = await pollUntil(
          companion, rHash, { role: 'FUNDER', ownFundingTxId: rTxId },
          { targetKind: 'OUTPUT', minConfirmations: 1, maxWaitMs: 300_000, pollMs: 10_000 },
        );
        console.log('');
        if (!rPoll.ok) throw new Error(`T12: HTLC not mined — ${rPoll.reason}`);
        rRefundHeight = rPoll.obs.scriptRefundHeight;

        appendJournal(journalEntry({
          intentId: r12IntentId,
          outputHashHex: rHash, hashLockHex: rHashLock,
          refundHeight: rRefundHeight,
          amountMicro: String(AMOUNT_MICRO), fundTxId: rTxId, suite: 'refund', status: 'FUNDED',
        }, identity));

        const left = rRefundHeight - identity.nodeHeight;
        ok('T12 funded', { outputHash: rHash.slice(0, 16) + '…', refundHeight: rRefundHeight });
        rec('T12-fund-refund', 'QUALIFICATION_INCOMPLETE', { outputHashHex: rHash, refundHeight: rRefundHeight });
        console.log(`\n  TIMELOCK: ${left} blocks to wait (≈ ${Math.ceil(left * 2 / 60)} h)`);
        console.log(`  Run refund after block ${rRefundHeight}:`);
        console.log(`  node esmeralda-htlc.mjs --submit --test=refund --observe=${rHash}\n`);
        report.overallResult = 'QUALIFICATION_INCOMPLETE';
        return exitCode('QUALIFICATION_INCOMPLETE');
      }

      step('T12: ClaimHtlcRefundTransaction (timelock passed)');
      await requireApproval('ClaimHtlcRefundTransaction');

      const refundRes = await companion.claimHtlcRefund({
        outputHashHex: rHash, feePerGramRaw: String(FEE_PER_GRAM),
      });
      const refundTxId = validateTxId(
        String(refundRes.results?.transaction_id ?? refundRes.transaction_id ?? '')
      );
      ok('T12 refund submitted', { txId: refundTxId });
      rec('T12-refund', 'PASS', { txId: refundTxId, outputHashHex: rHash });

      step('T13: observeOutput — wait for SPENT by REFUND');
      process.stdout.write('  Polling');
      const refPoll = await pollUntil(
        companion, rHash,
        { role: 'FUNDER', ownSpendTxId: refundTxId },
        { targetKind: 'SPENT', minConfirmations: 1, expectedBy: 'REFUND', maxWaitMs: 300_000, pollMs: 10_000 },
      );
      console.log('');

      if (!refPoll.ok) {
        rec('T13-observe-after-refund', 'FAIL', { kind: refPoll.obs?.kind, reason: refPoll.reason });
        throw new Error(`T13: Expected SPENT by REFUND — ${refPoll.reason}`);
      }
      const refObs = refPoll.obs;
      ok('T13 observe SPENT by REFUND', { kind: refObs.kind, by: refObs.by, confirmations: refObs.confirmations });
      rec('T13-observe-after-refund', 'PASS', {
        kind: refObs.kind, by: refObs.by, confirmations: refObs.confirmations,
      });

      appendJournal(journalEntry({ outputHashHex: rHash, status: 'REFUNDED', updateType: 'status-update' }, identity));
      console.log('\n  ✓✓  REFUND TEST COMPLETE (T12–T13)\n');
    }

    // ── Final summary ──────────────────────────────────────────────────────

    const allPassed = report.tests.every((t) => ['PASS', 'WARN'].includes(t.result));
    const anyFailed = report.tests.some((t) => ['FAIL', 'ERROR'].includes(t.result));
    const anyInconclusive = report.tests.some((t) => ['INCONCLUSIVE', 'PENDING_REFUND'].includes(t.result));

    if (anyFailed) {
      report.overallResult = 'FAIL';
    } else if (anyInconclusive) {
      report.overallResult = 'QUALIFICATION_INCOMPLETE';
    } else if (allPassed) {
      report.overallResult = 'PASS';
    } else {
      report.overallResult = 'PARTIAL';
    }

    return exitCode(report.overallResult);

  } catch (err) {
    if (err instanceof AbortError) {
      fail('ABORTED', err);
      report.overallResult = 'ABORTED';
      report.error = err.message;
      return exitCode('ABORTED');
    }
    fail('FATAL', err);
    report.overallResult = 'ERROR';
    report.error = err.message;
    return exitCode('ERROR');
  } finally {
    if (!DRY_RUN) releaseLock();
    companion.close();
    raw.wallet.close();
    raw.node.close();
    report.finishedAt = new Date().toISOString();
    step('RESULT');
    console.log(`  Overall: ${report.overallResult}`);
    console.log(`  Tests run: ${report.tests.length}`);
    for (const t of report.tests) {
      const sym = { PASS: '✓', WARN: '⚠', FAIL: '✗', INCONCLUSIVE: '?', PENDING_REFUND: '⏳' }[t.result] ?? '·';
      console.log(`    ${sym}  ${t.name}: ${t.result}`);
    }
    saveReport();
  }
}

// Guard: only run when this file is the entry point
const IS_MAIN = process.argv[1] === fileURLToPath(import.meta.url);
if (IS_MAIN) {
  main().then((code) => process.exit(code ?? 0)).catch((e) => { console.error(e); process.exit(1); });
}
