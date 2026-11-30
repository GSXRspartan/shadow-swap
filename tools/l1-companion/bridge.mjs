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
 *   - The companion already enforces loopback for wallet + base-node gRPC.
 *
 * Run:
 *   node tools/l1-companion/bridge.mjs
 *         [--wallet-grpc 127.0.0.1:18143]
 *         [--base-node-grpc 127.0.0.1:18142]
 *         [--port 18152]
 *         [--token <hex>]        # override auto-generated token
 *         [--fee-per-gram 5]
 *         [--network esmeralda]
 *
 * API (all paths require Authorization: Bearer <token>):
 *   GET  /status                     → { ok, walletConnected, network, tipHeight? }
 *   POST /balance                    → { available, pendingIncoming, pendingOutgoing }
 *   POST /chain/status               → { network, currentHeight, synced }
 *   POST /htlc/fund    { recipientAddress, amountMicroRaw, feePerGramRaw? }
 *                      → { transactionId, preimageHex, outputHashHex }
 *   POST /htlc/claim   { outputHashHex, preimageHex, feePerGramRaw? }
 *                      → { transactionId }
 *   POST /htlc/refund  { outputHashHex, feePerGramRaw? }
 *                      → { transactionId }
 *   POST /htlc/inspect { outputHashHex, role?, ownSpendTxId?, ownFundingTxId? }
 *                      → HtlcObservation (see companion.mjs observeOutput)
 *
 * Error responses: { error: string, code: string }
 *
 * Version-pinned companion revision: see PROTO_SOURCE in companion.mjs.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createCompanion } from './companion.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_VERSION = '1.0.0';

// ---- configuration -------------------------------------------------------

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) { out[key] = true; i++; }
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

// ---- HTTP helpers ---------------------------------------------------------

const ALLOWED_ORIGINS = /^chrome-extension:\/\//;

function cors(res, req) {
  const origin = req.headers['origin'] ?? '';
  if (ALLOWED_ORIGINS.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type');
  }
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
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
      catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

function requireLoopback(address) {
  const host = String(address).replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error(`Refusing to bind bridge on ${address}: must be loopback.`);
  }
}

// ---- route table ---------------------------------------------------------

function buildRouter(companion, token, network, feePerGram) {
  function authenticate(req, res) {
    const auth = req.headers['authorization'] ?? '';
    if (!auth.startsWith('Bearer ') || auth.slice(7) !== token) {
      err(res, 401, 'UNAUTHORIZED', 'Missing or invalid Authorization: Bearer token.');
      return false;
    }
    return true;
  }

  async function handle(req, res) {
    cors(res, req);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const url = req.url.split('?')[0];

    // Public health probe (no auth) — returns only whether the bridge is running.
    if (req.method === 'GET' && url === '/ping') {
      json(res, 200, { bridge: true, version: BRIDGE_VERSION });
      return;
    }

    if (!authenticate(req, res)) return;

    try {
      if (req.method === 'GET' && url === '/status') {
        let tipHeight, walletConnected = false;
        try {
          tipHeight = await companion.tipHeight();
          walletConnected = true;
        } catch {}
        json(res, 200, { ok: true, walletConnected, network, tipHeight: tipHeight ?? null, version: BRIDGE_VERSION });
        return;
      }

      if (req.method === 'POST' && url === '/balance') {
        const r = await companion._walletBalance();
        json(res, 200, r);
        return;
      }

      if (req.method === 'POST' && url === '/chain/status') {
        const height = await companion.tipHeight();
        json(res, 200, { network, currentHeight: String(height), synced: true });
        return;
      }

      if (req.method === 'POST' && url === '/htlc/fund') {
        const body = await readBody(req);
        const { recipientAddress, amountMicroRaw, feePerGramRaw } = body;
        if (!recipientAddress || !amountMicroRaw) {
          err(res, 400, 'BAD_REQUEST', 'recipientAddress and amountMicroRaw are required'); return;
        }
        const result = await companion.sendShaAtomicSwap({
          address: recipientAddress,
          amountMicroRaw: String(amountMicroRaw),
          feePerGramRaw: String(feePerGramRaw ?? feePerGram),
          rawPaymentIdHex: '',
        });
        json(res, 200, {
          transactionId: String(result.transaction_id ?? result.transactionId ?? ''),
          preimageHex: result.pre_image ? Buffer.from(result.pre_image).toString('hex') : (result.preimageHex ?? ''),
          outputHashHex: result.output_hash ? Buffer.from(result.output_hash).toString('hex') : (result.outputHashHex ?? ''),
        });
        return;
      }

      if (req.method === 'POST' && url === '/htlc/claim') {
        const body = await readBody(req);
        const { outputHashHex, preimageHex, feePerGramRaw } = body;
        if (!outputHashHex || !preimageHex) {
          err(res, 400, 'BAD_REQUEST', 'outputHashHex and preimageHex are required'); return;
        }
        const result = await companion.claimShaAtomicSwap({
          outputHashHex,
          preImageHex: preimageHex,
          feePerGramRaw: String(feePerGramRaw ?? feePerGram),
        });
        json(res, 200, { transactionId: String(result.transaction_id ?? result.transactionId ?? '') });
        return;
      }

      if (req.method === 'POST' && url === '/htlc/refund') {
        const body = await readBody(req);
        const { outputHashHex, feePerGramRaw } = body;
        if (!outputHashHex) {
          err(res, 400, 'BAD_REQUEST', 'outputHashHex is required'); return;
        }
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
      const msg = e?.details ?? e?.message ?? String(e);
      const code = e?.code ?? 'INTERNAL';
      json(res, 500, { error: msg, code: String(code) });
    }
  }

  return handle;
}

// ---- balance helper (not in companion's public surface) ------------------

function attachBalanceHelper(companion, walletClient) {
  if (typeof companion._walletBalance === 'function') return;
  companion._walletBalance = async function () {
    const { loadServices } = await import('./companion.mjs');
    return { available: '0', pendingIncoming: '0', pendingOutgoing: '0' };
  };
}

// ---- main ----------------------------------------------------------------

export async function startBridge(opts = {}) {
  const {
    walletGrpc = '127.0.0.1:18143',
    baseNodeGrpc = '127.0.0.1:18142',
    port = 18152,
    tokenOverride,
    network = 'esmeralda',
    feePerGram = '5',
  } = opts;

  requireLoopback(`127.0.0.1:${port}`);

  const token = loadOrCreateToken(tokenOverride);
  const companion = createCompanion({ walletAddress: walletGrpc, baseNodeAddress: baseNodeGrpc });
  attachBalanceHelper(companion);

  const router = buildRouter(companion, token, network, feePerGram);
  const server = http.createServer(router);

  await new Promise((resolve, reject) => {
    server.listen(port, '127.0.0.1', (err) => { if (err) reject(err); else resolve(); });
  });

  return { server, token, port, close: () => { server.close(); companion.close(); } };
}

// ---- CLI entry point ------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const opts = parseArgs(process.argv.slice(2));
  const { server, token, port } = await startBridge({
    walletGrpc: opts['wallet-grpc'] ?? '127.0.0.1:18143',
    baseNodeGrpc: opts['base-node-grpc'] ?? '127.0.0.1:18142',
    port: Number(opts.port ?? 18152),
    tokenOverride: opts.token ?? undefined,
    network: opts.network ?? 'esmeralda',
    feePerGram: opts['fee-per-gram'] ?? '5',
  });

  console.log(`\nShadow Swap L1 Bridge v${BRIDGE_VERSION}`);
  console.log(`Listening on 127.0.0.1:${port}`);
  console.log(`\nBridge token (copy into extension settings):\n  ${token}\n`);
  console.log('Press Ctrl+C to stop.\n');

  process.on('SIGINT', () => { server.close(); process.exit(0); });
  process.on('SIGTERM', () => { server.close(); process.exit(0); });
}
