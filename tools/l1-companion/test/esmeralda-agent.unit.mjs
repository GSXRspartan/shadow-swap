/**
 * Esmeralda agent regression tests: fail-closed gate (real agent run as an isolated subprocess), HTLC registry (R9),
 * and pins on the Ootle binary's source. No live wallet, indexer or Ootle binary is used or contacted.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, chmodSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGENT = path.join(HERE, '..', 'esmeralda-agent.mjs');
const { createHtlcRegistry } = await import('../htlc-registry.mjs');

// Isolated temp directory for each test run
const TEST_ROOT = mkdtempSync(path.join(os.tmpdir(), 'esmeralda-agent-unit-'));

// ─── write gate: the real agent, isolated ─────────────────────────────────────
// The stub OOTLE_TOOL records every invocation. The agent is pointed at unreachable loopback endpoints, an empty
// HOME and a temp run dir, so a regression that lets it act would show up as a stub invocation or persisted swap
// state, never as a request to a public network.

function runAgent(extraEnv) {
  const dir = mkdtempSync(path.join(TEST_ROOT, 'agent-'));
  const marker = path.join(dir, 'tool-invoked');
  const stub = path.join(dir, 'ootle-stub.sh');
  writeFileSync(stub, `#!/bin/sh\necho "$@" >> "${marker}"\nexit 1\n`);
  chmodSync(stub, 0o755);
  const runDir = path.join(dir, 'run');
  const home = path.join(dir, 'home');
  mkdirSync(home);
  const r = spawnSync(process.execPath, [AGENT, runDir, '--wallet-grpc', '127.0.0.1:1', '--indexer', 'http://127.0.0.1:1'], {
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, OOTLE_TOOL: stub, ...extraEnv },
    encoding: 'utf8', timeout: 30_000,
  });
  const files = existsSync(runDir) ? readdirSync(runDir, { recursive: true }).map(String) : [];
  return { r, out: `${r.stdout}${r.stderr}`, toolInvoked: existsSync(marker), files };
}

const skipWin = process.platform === 'win32' ? { skip: 'shell stub is POSIX-only' } : {};

for (const consent of [undefined, '', '0', 'false', 'true', '1']) {
  test(`gate: esmeralda agent stays read-only with REAL_CROSSCHAIN_SUBMIT_ENV=${JSON.stringify(consent)} (P1/P2 unrecorded)`, skipWin, () => {
    const { r, out, toolInvoked, files } = runAgent(consent === undefined ? {} : { REAL_CROSSCHAIN_SUBMIT_ENV: consent });
    assert.equal(r.status, 0, out);
    assert.match(out, /WRITES BLOCKED/);
    assert.match(out, /CONSENSUS_UNSAFE/);
    assert.match(out, /WALLET_AMOUNT_PROMISE_UNAVAILABLE/);
    assert.match(out, /Exiting: read-only; nothing was submitted/);
    assert.equal(toolInvoked, false, 'the Ootle tool must never be invoked');
    assert.equal(files.some((f) => /terms\.json|secrets\.json|record\.json/.test(f)), false, `no swap state may be created: ${files}`);
    if (consent === '1') assert.match(out, /operator consent does not replace protocol compatibility/);
  });
}

// ─── HTLC registry (R9) ──────────────────────────────────────────────────────

// ─── HTLC registry (R9) ──────────────────────────────────────────────────────

test('R9: first reservation succeeds', () => {
  const reg = createHtlcRegistry(path.join(TEST_ROOT, 'r9-first'));
  const hash = 'a'.repeat(64);
  const nonce = 'swap-001';
  assert.ok(reg.reserve(hash, nonce), 'first reservation must succeed');
});

test('R9: same hash + same nonce → idempotent, returns true (retry allowed)', () => {
  const reg = createHtlcRegistry(path.join(TEST_ROOT, 'r9-same'));
  const hash = 'b'.repeat(64);
  const nonce = 'swap-002';
  assert.ok(reg.reserve(hash, nonce), 'first');
  assert.ok(reg.reserve(hash, nonce), 'second call with same nonce must return true (idempotent)');
  assert.ok(reg.reserve(hash, nonce), 'third call must also return true');
});

test('R9: same hash + different nonce → returns false (blocked)', () => {
  const reg = createHtlcRegistry(path.join(TEST_ROOT, 'r9-block'));
  const hash = 'c'.repeat(64);
  assert.ok(reg.reserve(hash, 'swap-003a'), 'first swap reserves successfully');
  assert.ok(!reg.reserve(hash, 'swap-003b'), 'second swap with different nonce must be blocked');
});

test('R9: different hashes → independent, both succeed', () => {
  const reg = createHtlcRegistry(path.join(TEST_ROOT, 'r9-indep'));
  assert.ok(reg.reserve('1'.repeat(64), 'swap-004'));
  assert.ok(reg.reserve('2'.repeat(64), 'swap-004'), 'different hash can be reserved even with the same nonce');
});

test('R9: hash is lowercased in the registry file', () => {
  const reg = createHtlcRegistry(path.join(TEST_ROOT, 'r9-lower'));
  const hash = 'DEADBEEF' + '0'.repeat(56);
  const nonce = 'swap-005';
  assert.ok(reg.reserve(hash, nonce));
  const file = path.join(TEST_ROOT, 'r9-lower', hash.toLowerCase());
  assert.ok(existsSync(file), 'registry file must use lowercase hash');
  assert.strictEqual(readFileSync(file, 'utf8'), nonce, 'file content must be the swap nonce');
});

test('R9: second registry instance with same directory is consistent', () => {
  const dir = path.join(TEST_ROOT, 'r9-persist');
  const reg1 = createHtlcRegistry(dir);
  const hash = 'd'.repeat(64);
  const nonce = 'swap-006';
  assert.ok(reg1.reserve(hash, nonce));

  // Simulate a restart: new instance, same dir
  const reg2 = createHtlcRegistry(dir);
  assert.ok(reg2.reserve(hash, nonce), 'same nonce after restart must still return true');
  assert.ok(!reg2.reserve(hash, 'swap-006-other'), 'different nonce after restart must still return false');
});

test('R9: registry file is 0o600 (owner-read-write only)', async () => {
  if (process.platform === 'win32') return; // Windows doesn't have POSIX modes
  const reg = createHtlcRegistry(path.join(TEST_ROOT, 'r9-mode'));
  const hash = 'e'.repeat(64);
  reg.reserve(hash, 'swap-007');
  const { mode } = await import('node:fs/promises').then((m) => m.stat(path.join(TEST_ROOT, 'r9-mode', hash)));
  assert.strictEqual(mode & 0o777, 0o600, 'registry file must be 0o600');
});

// ─── pins on the Ootle binary's source (profile sha256-stock-htlc) ──────────────────────────────────────────

const RS = readFileSync(path.join(HERE, '..', '..', 'ootle-submarine', 'src', 'bin', 'esmeralda.rs'), 'utf8');

test('binary: network is hardcoded to Esmeralda', () => {
  assert.match(RS, /const NETWORK: Network = Network::Esmeralda;/);
});

test('binary: verify-claim (PTLC pre-sign path) is absent; settlement verification steps remain', () => {
  assert.doesNotMatch(RS, /"verify-claim"/);
  for (const step of ['"find-spend"', '"escrow-state"', '"read-witness"']) assert.ok(RS.includes(step), step);
});

test('binary: fund step uses the genesis faucet (its availability on Esmeralda is an on-machine precondition)', () => {
  assert.match(RS, /\.take_faucet_funds\(\)/);
});

// ─── cleanup ─────────────────────────────────────────────────────────────────

process.on('exit', () => {
  try { rmSync(TEST_ROOT, { recursive: true, force: true }); } catch {}
});
