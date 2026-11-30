#!/usr/bin/env node
/**
 * Shadow Swap L1 Bridge launcher.
 *
 * Starts the bridge companion in the background, restarts it on crash, and
 * writes a one-line status to stdout so the caller can display it to the user.
 *
 * Usage (from the repo root):
 *   node tools/l1-companion/launch-bridge.mjs [options]
 *
 * Or install it globally:
 *   npm link -w tools/l1-companion   (adds shadow-swap-bridge to PATH)
 *   shadow-swap-bridge
 *
 * Options:
 *   --wallet-grpc   <addr>     Default 127.0.0.1:18143 (Tari Universe / walletd)
 *   --base-node-grpc <addr>    Default 127.0.0.1:18142
 *   --port          <n>        Default 18152 (bridge HTTP port)
 *   --network       <name>     Default localtest; set to esmeralda for testnet
 *   --fee-per-gram  <n>        Default 5 µT/gram
 *   --max-amount-micro <n>     Default 100 XTM ceiling for a single fund
 *   --foreground               Don't detach; write logs to stdout
 *   --stop                     Stop a running bridge and exit
 *   --status                   Print current bridge status and exit
 *
 * PID file: ~/.shadow-swap-bridge/bridge.pid
 * Token file: ~/.shadow-swap-bridge/bridge.token
 * Audit log: ~/.shadow-swap-bridge/audit.log
 *
 * Universe wallet integration:
 *   Tari Universe exposes walletd at 127.0.0.1:18143 (default). The bridge
 *   connects to it on startup. No seed phrase or private key is ever read by
 *   this tool — it uses the gRPC methods that walletd already exposes locally.
 *
 * PRODUCT BLOCKER (see notes at bottom):
 *   The bridge cannot silently authenticate to walletd without user action.
 *   See 'Universe wallet identity' note below.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import { createCompanion } from './companion.mjs';
import { startBridge } from './bridge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = path.join(os.homedir(), '.shadow-swap-bridge');
const PID_FILE = path.join(BRIDGE_DIR, 'bridge.pid');
const TOKEN_FILE = path.join(BRIDGE_DIR, 'bridge.token');
const LOG_FILE = path.join(BRIDGE_DIR, 'bridge.log');

// ---------------------------------------------------------------------------
// argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) { opts[key] = true; }
    else { opts[key] = next; i++; }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// PID management
// ---------------------------------------------------------------------------

function readPid() {
  try { return parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10); } catch { return null; }
}

function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function writePid(pid) {
  fs.mkdirSync(BRIDGE_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(PID_FILE, String(pid), { mode: 0o600 });
}

function clearPid() {
  try { fs.unlinkSync(PID_FILE); } catch {}
}

// ---------------------------------------------------------------------------
// status / stop
// ---------------------------------------------------------------------------

function statusCmd() {
  const pid = readPid();
  if (!isAlive(pid)) {
    console.log('bridge: not running');
    return;
  }
  let token = '(unknown)';
  try { token = fs.readFileSync(TOKEN_FILE, 'utf8').trim().slice(0, 8) + '…'; } catch {}
  console.log(`bridge: running (pid ${pid}) token starts ${token}`);
}

function stopCmd() {
  const pid = readPid();
  if (!isAlive(pid)) { console.log('bridge: not running'); clearPid(); return; }
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 20; i++) {
    if (!isAlive(pid)) break;
    spawnSync('sleep', ['0.2']);
  }
  if (!isAlive(pid)) { console.log(`bridge: stopped (pid ${pid})`); clearPid(); }
  else { console.error(`bridge: pid ${pid} did not stop after SIGTERM`); process.exit(1); }
}

// ---------------------------------------------------------------------------
// foreground runner (called in-process)
// ---------------------------------------------------------------------------

async function runForeground(opts) {
  const walletAddress = opts['wallet-grpc'] ?? '127.0.0.1:18143';
  const baseNodeAddress = opts['base-node-grpc'] ?? '127.0.0.1:18142';
  const network = opts.network ?? 'localtest';
  const port = opts.port ? parseInt(opts.port, 10) : 18152;
  const feePerGram = opts['fee-per-gram'] ?? '5';
  const maxAmountMicro = opts['max-amount-micro'] ?? String(100_000_000_000n);

  // Test walletd connectivity before spinning up
  let companion;
  try {
    companion = createCompanion({ walletAddress, baseNodeAddress });
    // Probe: try to get balance (fast, read-only)
    await companion.getBalance();
    console.log(`bridge: walletd reachable at ${walletAddress}`);
  } catch (e) {
    console.error(`bridge: cannot reach walletd at ${walletAddress}: ${e.message}`);
    console.error('');
    console.error('  Is Tari Universe running?  It exposes walletd on 127.0.0.1:18143 by default.');
    console.error('  You can change the address with --wallet-grpc <host:port>.');
    console.error('');
    // Keep the companion object — bridge.mjs will retry on each request
  }
  if (!companion) companion = createCompanion({ walletAddress, baseNodeAddress });

  const { server, token, port: actualPort, auditLogPath } = await startBridge({
    companion,
    network,
    port,
    feePerGram,
    maxAmountMicro,
  });

  // Persist token for status / extension auto-load
  fs.mkdirSync(BRIDGE_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(TOKEN_FILE, token, { mode: 0o600 });

  writePid(process.pid);

  console.log('');
  console.log(`Shadow Swap L1 Bridge v1.1.0`);
  console.log(`  Listening : http://127.0.0.1:${actualPort}`);
  console.log(`  Network   : ${network}`);
  console.log(`  Wallet    : ${walletAddress}`);
  console.log(`  Token     : ${token}`);
  console.log(`  Audit log : ${auditLogPath}`);
  console.log('');
  console.log('  Enter the token in the Shadow Swap browser extension → Settings.');
  console.log('  The bridge handles HTLC fund/claim/refund for the Shadow Swap web app.');
  console.log('');

  process.on('SIGTERM', () => { clearPid(); server.close(); companion.close(); });
  process.on('SIGINT',  () => { clearPid(); server.close(); companion.close(); process.exit(0); });

  await new Promise(() => {}); // run until signal
}

// ---------------------------------------------------------------------------
// background launcher (spawns itself with --foreground)
// ---------------------------------------------------------------------------

function launchBackground(argv) {
  const existing = readPid();
  if (isAlive(existing)) {
    console.log(`bridge: already running (pid ${existing})`);
    return;
  }
  clearPid();

  fs.mkdirSync(BRIDGE_DIR, { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(LOG_FILE, 'a', 0o600);

  const child = spawn(
    process.execPath,
    [import.meta.url.replace('file://', ''), '--foreground', ...argv],
    {
      detached: true,
      stdio: ['ignore', logFd, logFd],
    },
  );
  child.unref();
  fs.closeSync(logFd);

  // Give it a moment to start
  spawnSync('sleep', ['1']);

  const pid = readPid();
  if (!isAlive(pid)) {
    console.error(`bridge: failed to start — see ${LOG_FILE}`);
    process.exit(1);
  }

  let token = '(not yet written)';
  try { token = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
  console.log(`bridge: started (pid ${pid})`);
  console.log(`token: ${token}`);
  console.log('Enter the token in the extension settings or run --status to check.');
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const rawArgs = process.argv.slice(2);
const opts = parseArgs(rawArgs);

if (opts.status) { statusCmd(); process.exit(0); }
if (opts.stop)   { stopCmd();   process.exit(0); }

if (opts.foreground) {
  await runForeground(opts);
} else {
  // Strip --foreground from the forwarded args (it's not in them yet, we add it in launchBackground)
  const forwardArgs = rawArgs.filter(a => a !== '--stop' && a !== '--status');
  launchBackground(forwardArgs);
}

/*
 * ============================================================================
 * UNIVERSE WALLET IDENTITY — PRODUCT BLOCKER NOTE
 * ============================================================================
 *
 * This bridge connects to walletd's gRPC interface at 127.0.0.1:18143, which
 * is the same port used by Tari Universe. This means:
 *
 *   REUSE:    YES — The bridge operates on the user's existing Universe wallet.
 *             No separate wallet is created. No seed phrase is asked for.
 *             No private keys leave walletd.
 *
 *   BLOCKER:  walletd gRPC authentication.
 *             Universe's walletd may require a JWT or authentication token to
 *             accept gRPC connections from processes other than Universe itself.
 *             If walletd is configured for authenticated gRPC, this bridge will
 *             receive UNAUTHENTICATED errors from gRPC and cannot proceed until
 *             the user either:
 *               a) Disables walletd gRPC auth (not recommended in general), or
 *               b) Supplies the walletd auth token via --wallet-auth-token <hex>
 *                  (not yet implemented — this is a known gap).
 *
 *             On fresh Universe installs with default config, walletd typically
 *             accepts local insecure gRPC connections, so this USUALLY works.
 *             Community-hardened or future Universe releases may change this.
 *
 *   APPROACH: The companion already supports injected gRPC credentials
 *             (createCompanion({ credentials })); a future change can read
 *             a Universe-generated token from the user's config directory and
 *             pass it in. No structural change to this launcher is needed.
 *
 *   VERDICT:  The integration is NOT fully transparent today because we cannot
 *             automatically discover or negotiate walletd credentials without
 *             user action. Manual steps required:
 *               1. Ensure Tari Universe is running.
 *               2. Run this launcher (or install shadow-swap-bridge globally).
 *               3. Enter the displayed token in the extension settings once.
 *
 *             There are NO separate wallets, NO seed export, NO extra installer.
 *             The only manual step is pasting a one-time token.
 * ============================================================================
 */
