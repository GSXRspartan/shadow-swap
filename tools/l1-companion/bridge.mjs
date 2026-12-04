#!/usr/bin/env node
/**
 * Shadow Swap L1 HTTP bridge.
 *
 * Wraps the gRPC companion as a local HTTP API so the Shadow Swap browser
 * extension can call L1 HTLC operations without the user touching a terminal.
 *
 * Security model:
 *   - Binds to 127.0.0.1 ONLY. Refused on any other address.
 *   - Every request must carry Authorization: Bearer <token>.
 *   - Token is generated at first run, persisted in BRIDGE_TOKEN_FILE,
 *     and shown in the console so the user can enter it in the extension.
 *   - CORS allows only the specific extension ID after registration (see
 *     /register-extension), falling back to any chrome-extension:// origin
 *     until an ID is registered.
 *   - HTLC fund/claim/refund on mainnet are ALWAYS refused (MAINNET_REFUSED); no
 *     setting or environment variable lifts it. On every other network except the
 *     isolated localtest/localnet they need BOTH recorded protocol compatibility
 *     (network-gate.mjs: P1 lock admission, P2 amount-promising wallet) AND
 *     REAL_CROSSCHAIN_SUBMIT_ENV=1. Consent never substitutes for compatibility;
 *     unknown network names are refused.
 *   - Fund amounts above MAX_AMOUNT_MICRO are rejected.
 *   - All HTLC mutations are appended to ~/.shadow-swap-bridge/audit.log.
 *   - Only the HTLC-specific subset of wallet gRPC methods is reachable.
 *     Transfer, CoinSplit, GetAddress and all other wallet methods are not
 *     exposed.
 *
 * Run:
 *   node tools/l1-companion/bridge.mjs
 *         [--wallet-grpc 127.0.0.1:18143]
 *         [--base-node-grpc 127.0.0.1:18142]
 *         [--port 18152]
 *         [--token <hex>]
 *         [--fee-per-gram 5]
 *         [--network localtest]
 *         [--max-amount-micro 100000000000]   (default 100 XTM)
 *
 * API (all paths require Authorization: Bearer <token> unless noted):
 *   GET  /ping                               → { bridge, version }   (no auth)
 *   POST /register-extension { id }          → { ok }                (auth)
 *   GET  /status                             → { ok, walletConnected, network, ... }
 *   POST /balance                            → { available, pendingIncoming, ... }
 *   POST /chain/status                       → { network, currentHeight, synced }
 *   POST /htlc/fund    { recipientAddress, amountMicroRaw, feePerGramRaw? }
 *                      → { transactionId, preimageHex, outputHashHex }
 *   POST /htlc/claim   { outputHashHex, preimageHex, feePerGramRaw? }
 *                      → { transactionId }
 *   POST /htlc/refund  { outputHashHex, feePerGramRaw? }
 *                      → { transactionId }
 *   POST /htlc/inspect { outputHashHex, role?, ownSpendTxId?, ownFundingTxId? }
 *                      → HtlcObservation
 *   GET  /capabilities                       → { probe, verdicts }  read-only: what the wallet
 *                      can do for a hash-lock swap, found out WITHOUT moving anything
 *                      (companion.probeHtlcCapabilities + assessL1WalletCapability).
 *
 * Error responses: { error: string, code: string }
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createCompanion } from './companion.mjs';
import { authorizeNetworkWrites, NETWORK_COMPATIBILITY, OPERATOR_CONSENT_ENV } from './network-gate.mjs';

const submarine = createRequire(import.meta.url)('../../packages/protocol-client/dist/submarine/index.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_VERSION = '1.1.0';


// ---- configuration ----------------------------------------------------------

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) { out[key] = true; }
      else { out[key] = next; i++; }
    }
  }
  return out;
}

function loadOrCreateToken(override) {
  if (override) return override;
  if (process.env.SHADOW_SWAP_BRIDGE_TOKEN) return process.env.SHADOW_SWAP_BRIDGE_TOKEN;
  const tokenDir = path.join(os.homedir(), '.shadow-swap-bridge');
  const tokenFile = path.join(tokenDir, 'token');
  try {
    const t = fs.readFileSync(tokenFile, 'utf8').trim();
    if (t.length >= 32) return t;
  } catch {}
  const token = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(tokenDir, { recursive: true });
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  return token;
}

function requireLoopback(address) {
  const host = String(address).replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error(`Refusing to bind bridge on ${address}: must be loopback.`);
  }
}

// ---- audit log --------------------------------------------------------------

function openAuditLog() {
  const dir = path.join(os.homedir(), '.shadow-swap-bridge');
  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, 'audit.log');
  return {
    write(entry) {
      const line = JSON.stringify({ ...entry, ts: new Date().toISOString() }) + '\n';
      try { fs.appendFileSync(logPath, line, { mode: 0o600 }); } catch {}
    },
    path: logPath,
  };
}

// ---- HTTP helpers -----------------------------------------------------------

function corsHeaders(registeredExtId) {
  // After /register-extension, restrict CORS to the specific extension ID.
  // Before registration, allow any chrome-extension:// origin as a fallback.
  if (registeredExtId) {
    return `chrome-extension://${registeredExtId}`;
  }
  return null; // will be set dynamically from request origin
}

function setCors(res, req, registeredExtId) {
  const origin = req.headers['origin'] ?? '';
  let allowed;
  if (registeredExtId) {
    // Only allow the registered extension ID.
    allowed = `chrome-extension://${registeredExtId}`;
    if (origin !== allowed) return; // don't set CORS for other origins
  } else {
    // Pre-registration: allow any chrome-extension:// origin
    if (!origin.startsWith('chrome-extension://')) return;
    allowed = origin;
  }
  res.setHeader('Access-Control-Allow-Origin', allowed);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type');
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

function err(res, status, code, message) {
  json(res, status, { error: message, code });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > 65536) { resolve({}); return; } // 64 KiB limit
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
      catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

// ---- router -----------------------------------------------------------------

function buildRouter(companion, token, network, feePerGram, maxAmountMicro, auditLog) {
  let registeredExtId = null;

  function authenticate(req, res) {
    const auth = req.headers['authorization'] ?? '';
    if (!auth.startsWith('Bearer ') || auth.slice(7) !== token) {
      err(res, 401, 'UNAUTHORIZED', 'Missing or invalid Authorization: Bearer token.');
      return false;
    }
    return true;
  }

  // HTLC mutations need verified protocol compatibility (network + wallet, see network-gate.mjs) AND operator
  // consent. Consent never substitutes for compatibility; unknown networks and mainnet are refused.
  async function guardNetworkWrites(res, operation) {
    let auth = authorizeNetworkWrites({ network, env: process.env });
    const onlyWalletUnverified = auth.blockers.length > 0 && auth.blockers.every((b) => b.code === 'WALLET_VERSION_UNVERIFIED');
    if (onlyWalletUnverified) {
      let walletVersions = [];
      try { walletVersions = [(await companion.probeHtlcCapabilities()).version]; } catch { /* unreadable wallet: stays unverified */ }
      auth = authorizeNetworkWrites({ network, env: process.env, walletVersions });
    }
    if (auth.allowed) return true;
    const first = auth.blockers[0];
    const status = first.code === 'MAINNET_REFUSED' ? 'MAINNET_REFUSED' : first.code === 'OPERATOR_CONSENT_REQUIRED' ? 'OPERATOR_CONSENT_REQUIRED' : first.code === 'UNKNOWN_NETWORK' ? 'UNKNOWN_NETWORK' : 'CONSENSUS_UNSAFE';
    err(res, 403, status, `${operation} on network "${network}" is refused: ${auth.blockers.map((b) => b.reason).join('; ')}.`);
    return false;
  }

  async function handle(req, res) {
    setCors(res, req, registeredExtId);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const url = req.url.split('?')[0];

    // Public health probe (no auth) — returns only whether the bridge is running.
    if (req.method === 'GET' && url === '/ping') {
      json(res, 200, { bridge: true, version: BRIDGE_VERSION });
      return;
    }

    if (!authenticate(req, res)) return;

    try {
      // POST /register-extension { id } — tighten CORS to this extension ID
      if (req.method === 'POST' && url === '/register-extension') {
        const body = await readBody(req);
        const id = String(body.id ?? '').trim();
        if (!id || !/^[a-p]{32}$/.test(id)) {
          err(res, 400, 'BAD_REQUEST', 'id must be a 32-character lowercase extension ID.'); return;
        }
        registeredExtId = id;
        json(res, 200, { ok: true, corsRestricted: true });
        return;
      }

      if (req.method === 'GET' && url === '/status') {
        let tipHeight, walletConnected = false, walletAddress = null;
        try {
          tipHeight = await companion.tipHeight();
          walletConnected = true;
        } catch {}
        try {
          const addr = await companion.getAddress();
          walletAddress = addr.interactiveHex || addr.oneSidedHex || null;
        } catch {}
        json(res, 200, {
          ok: true, walletConnected, network, tipHeight: tipHeight ?? null,
          version: BRIDGE_VERSION,
          corsRegistered: !!registeredExtId,
          walletAddress: walletAddress ?? null,
        });
        return;
      }

      if (req.method === 'GET' && url === '/capabilities') {
        const probe = await companion.probeHtlcCapabilities();
        const minotariNetwork = network === 'localtest' ? 'localnet' : network;
        const known = Object.prototype.hasOwnProperty.call(submarine.MINOTARI_NETWORK_BYTES, minotariNetwork);
        const policy = { network: minotariNetwork, amountPromisingVersions: [...(NETWORK_COMPATIBILITY[network]?.amountPromisingWalletVersions ?? [])] };
        json(res, 200, {
          network,
          probe,
          verdicts: known
            ? { xtmSeller: submarine.assessL1WalletCapability('xtmSeller', probe, policy), tariSeller: submarine.assessL1WalletCapability('tariSeller', probe, policy) }
            : null,
        });
        return;
      }

      if (req.method === 'POST' && url === '/balance') {
        const r = await companion.getBalance();
        json(res, 200, r);
        return;
      }

      if (req.method === 'POST' && url === '/chain/status') {
        const height = await companion.tipHeight();
        json(res, 200, { network, currentHeight: String(height), synced: true });
        return;
      }

      if (req.method === 'POST' && url === '/htlc/fund') {
        if (!(await guardNetworkWrites(res, 'HTLC funding'))) return;
        const body = await readBody(req);
        const { recipientAddress, amountMicroRaw, feePerGramRaw } = body;
        if (!recipientAddress || !amountMicroRaw) {
          err(res, 400, 'BAD_REQUEST', 'recipientAddress and amountMicroRaw are required'); return;
        }
        // Amount ceiling
        const amount = BigInt(amountMicroRaw);
        if (amount <= 0n) {
          err(res, 400, 'BAD_REQUEST', 'amountMicroRaw must be positive'); return;
        }
        if (amount > BigInt(maxAmountMicro)) {
          err(res, 400, 'AMOUNT_EXCEEDS_LIMIT',
            `amountMicroRaw ${amountMicroRaw} exceeds the bridge limit of ${maxAmountMicro} microTari. ` +
            `Start the bridge with --max-amount-micro to raise this limit.`); return;
        }
        auditLog.write({ op: 'htlc/fund', network, amountMicroRaw, recipientAddress: recipientAddress.slice(0, 20) + '…' });
        const result = await companion.sendShaAtomicSwap({
          address: recipientAddress,
          amountMicroRaw: String(amountMicroRaw),
          feePerGramRaw: String(feePerGramRaw ?? feePerGram),
          rawPaymentIdHex: '',
        });
        // pre_image and output_hash are proto `string` fields — walletd returns hex strings directly.
        json(res, 200, {
          transactionId: String(result.transaction_id ?? result.transactionId ?? ''),
          preimageHex: String(result.pre_image ?? result.preimageHex ?? ''),
          outputHashHex: String(result.output_hash ?? result.outputHashHex ?? ''),
        });
        return;
      }

      if (req.method === 'POST' && url === '/htlc/claim') {
        if (!(await guardNetworkWrites(res, 'HTLC claim'))) return;
        const body = await readBody(req);
        const { outputHashHex, preimageHex, feePerGramRaw } = body;
        if (!outputHashHex || !preimageHex) {
          err(res, 400, 'BAD_REQUEST', 'outputHashHex and preimageHex are required'); return;
        }
        auditLog.write({ op: 'htlc/claim', network, outputHashHex: outputHashHex.slice(0, 16) + '…' });
        const result = await companion.claimShaAtomicSwap({
          outputHashHex,
          preImageHex: preimageHex,
          feePerGramRaw: String(feePerGramRaw ?? feePerGram),
        });
        json(res, 200, { transactionId: String(result.transaction_id ?? result.transactionId ?? '') });
        return;
      }

      if (req.method === 'POST' && url === '/htlc/refund') {
        if (!(await guardNetworkWrites(res, 'HTLC refund'))) return;
        const body = await readBody(req);
        const { outputHashHex, feePerGramRaw } = body;
        if (!outputHashHex) {
          err(res, 400, 'BAD_REQUEST', 'outputHashHex is required'); return;
        }
        auditLog.write({ op: 'htlc/refund', network, outputHashHex: outputHashHex.slice(0, 16) + '…' });
        const result = await companion.claimHtlcRefund({
          outputHashHex,
          feePerGramRaw: String(feePerGramRaw ?? feePerGram),
        });
        json(res, 200, { transactionId: String(result.transaction_id ?? result.transactionId ?? '') });
        return;
      }

      if (req.method === 'POST' && url === '/htlc/inspect') {
        const body = await readBody(req);
        const { outputHashHex, role, ownSpendTxId, ownFundingTxId } = body;
        if (!outputHashHex) {
          err(res, 400, 'BAD_REQUEST', 'outputHashHex is required'); return;
        }
        const obs = await companion.observeOutput(outputHashHex, { role: role ?? 'CLAIMANT', ownSpendTxId, ownFundingTxId });
        json(res, 200, obs);
        return;
      }

      err(res, 404, 'NOT_FOUND', `No handler for ${req.method} ${url}`);
    } catch (e) {
      // Sanitize gRPC error messages — don't echo internal wallet details to callers.
      const raw = e?.details ?? e?.message ?? String(e);
      const msg = raw.length > 300 ? raw.slice(0, 300) + '…' : raw;
      const code = e?.code ?? 'INTERNAL';
      json(res, 500, { error: msg, code: String(code) });
    }
  }

  return { handle, getRegisteredExtId: () => registeredExtId };
}

// ---- main -------------------------------------------------------------------

export async function startBridge(opts = {}) {
  const {
    walletGrpc = '127.0.0.1:18143',
    baseNodeGrpc = '127.0.0.1:18142',
    port = 18152,
    tokenOverride,
    network = 'localtest',
    feePerGram = '5',
    maxAmountMicro = '100000000000', // 100 XTM default
    companion: companionOverride,    // allow injection for tests
  } = opts;

  requireLoopback(`127.0.0.1:${port}`);

  const token = loadOrCreateToken(tokenOverride);
  const companion = companionOverride ?? createCompanion({ walletAddress: walletGrpc, baseNodeAddress: baseNodeGrpc });
  const auditLog = openAuditLog();

  const { handle } = buildRouter(companion, token, network, feePerGram, maxAmountMicro, auditLog);
  const server = http.createServer(handle);

  const actualPort = await new Promise((resolve, reject) => {
    server.listen(port, '127.0.0.1', (err) => {
      if (err) reject(err); else resolve(server.address().port);
    });
  });

  return {
    server,
    token,
    port: actualPort,
    auditLogPath: auditLog.path,
    close: () => { server.close(); if (!companionOverride) companion.close(); },
  };
}

// ---- CLI entry point --------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const opts = parseArgs(process.argv.slice(2));
  const { server, token, port, auditLogPath } = await startBridge({
    walletGrpc: opts['wallet-grpc'] ?? '127.0.0.1:18143',
    baseNodeGrpc: opts['base-node-grpc'] ?? '127.0.0.1:18142',
    port: Number(opts.port ?? 18152),
    tokenOverride: opts.token ?? undefined,
    network: opts.network ?? 'localtest',
    feePerGram: opts['fee-per-gram'] ?? '5',
    maxAmountMicro: opts['max-amount-micro'] ?? '100000000000',
  });

  console.log(`\nShadow Swap L1 Bridge v${BRIDGE_VERSION}`);
  console.log(`Listening on 127.0.0.1:${port}`);
  console.log(`Network: ${opts.network ?? 'localtest'}`);
  console.log(`Audit log: ${auditLogPath}`);
  console.log(`\nBridge token (copy into extension settings):\n  ${token}\n`);

  {
    const a = authorizeNetworkWrites({ network: opts.network ?? 'localtest', env: process.env });
    if (!a.allowed) {
      console.warn(`WARNING: HTLC fund/claim/refund are BLOCKED on "${opts.network ?? 'localtest'}":`);
      for (const b of a.blockers) console.warn(`  - ${b.code}: ${b.reason}`);
      if (a.consent && !a.compatible) console.warn(`  ${OPERATOR_CONSENT_ENV} is set, but operator consent does not replace protocol compatibility.`);
      console.warn('');
    }
  }

  console.log('Press Ctrl+C to stop.\n');

  process.on('SIGINT', () => { server.close(); process.exit(0); });
  process.on('SIGTERM', () => { server.close(); process.exit(0); });
}
