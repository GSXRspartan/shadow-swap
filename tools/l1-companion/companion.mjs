// Shadow Swap L1 companion: the gRPC boundary to a LOCAL Minotari console wallet and base node.
//
// What it does, and nothing else:
//   wallet gRPC (Wallet service, default 127.0.0.1:18143)
//     SendShaAtomicSwapTransaction   fund an L1 HTLC (the wallet generates the preimage)
//     ClaimShaAtomicSwapTransaction  claim an L1 HTLC with a revealed preimage
//     ClaimHtlcRefundTransaction     refund our own L1 HTLC at/after its height
//     GetTransactionInfo             the status of OUR OWN transactions
//   base node gRPC (BaseNode service, default 127.0.0.1:18142), read-only
//     GetTipInfo                           the tip
//     SearchPaymentReferencesViaOutputHash existence, mined height, spent, spent height
//     FetchMatchingUtxos                   the unspent output's script: hash lock + refund height
//
// Loopback only. The wallet gRPC can spend everything in the wallet; it is never reached over a
// network by this tool, and a non-loopback address is refused.
//
// Which branch spent an output is not reported by a base node, and does not need to be: only the
// claimant can claim and only the funder can refund, so a PARTY to the trade knows. If our own
// claim (or refund) transaction is mined, that is the spend; otherwise the spend was the other
// branch. `observeOutput` therefore takes the caller's role and own transaction ids.
//
// The HTLC output's amount is a Pedersen commitment, so the counterparty's amount is never
// read off the chain. This module reports the two things that CAN prove it — the output's
// `minimum_value_promise` and its `commitment` — and `openCommitment` below performs Tari's own
// Pedersen check on any opening offered for that commitment. `verifyL1FundedAmount` in
// protocol-client decides; anything short of a proof leaves the leg unfunded.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import grpc from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
export const pc = require(path.join(ROOT, 'packages', 'protocol-client', 'dist', 'index.js'));

export const PROTO_DIR = path.join(HERE, 'proto');
/** tari-project/tari development at the commit the protos were copied from. */
export const PROTO_SOURCE = 'tari-project/tari@57766e700cd1784d73e2e7dd25fcfeb6a850f150 applications/minotari_app_grpc/proto';

let cached;
export function loadServices() {
  if (cached) return cached;
  const def = protoLoader.loadSync(['wallet.proto', 'base_node.proto'], {
    keepCase: true, longs: String, enums: String, defaults: true, oneofs: true, includeDirs: [PROTO_DIR],
  });
  const pkg = grpc.loadPackageDefinition(def).tari.rpc;
  cached = { Wallet: pkg.Wallet, BaseNode: pkg.BaseNode };
  return cached;
}

export function requireLoopback(address) {
  const host = String(address).replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error(`Refusing ${address}: the wallet gRPC can spend the whole wallet, so this companion only talks to it on loopback.`);
  }
  return address;
}

function unary(client, method, request, deadlineMs = 30_000) {
  return new Promise((resolve, reject) => {
    client[method](request, { deadline: Date.now() + deadlineMs }, (err, res) => (err ? reject(err) : resolve(res)));
  });
}

function stream(client, method, request, deadlineMs = 30_000) {
  return new Promise((resolve, reject) => {
    const out = [];
    const call = client[method](request, { deadline: Date.now() + deadlineMs });
    call.on('data', (d) => out.push(d));
    call.on('error', reject);
    call.on('end', () => resolve(out));
  });
}

const hex = (b) => Buffer.from(b ?? []).toString('hex');

/** Decodes the HTLC script, tolerating a length prefix around the opcode bytes. */
export function decodeHtlcScript(bytes) {
  const raw = Uint8Array.from(bytes ?? []);
  try {
    return pc.decodeShaHtlcScript(raw);
  } catch (first) {
    // A LEB128 length prefix (serialized Vec<u8>), if present, is stripped once and retried.
    let len = 0;
    let shift = 0;
    let i = 0;
    for (; i < raw.length && i < 5; i++) {
      len |= (raw[i] & 0x7f) << shift;
      shift += 7;
      if ((raw[i] & 0x80) === 0) break;
    }
    if (len === raw.length - i - 1) return pc.decodeShaHtlcScript(raw.slice(i + 1));
    throw first;
  }
}

/**
 * Builds the companion. `credentials` defaults to insecure-on-loopback, which is how the console
 * wallet serves gRPC locally; pass TLS credentials if the wallet is configured for them.
 */
export function createCompanion({ walletAddress = '127.0.0.1:18143', baseNodeAddress = '127.0.0.1:18142', credentials } = {}) {
  const { Wallet, BaseNode } = loadServices();
  const creds = credentials ?? grpc.credentials.createInsecure();
  const wallet = new Wallet(requireLoopback(walletAddress), creds);
  const node = new BaseNode(requireLoopback(baseNodeAddress), creds);

  const companion = {
    // ---- L1AtomicSwapTransport (shapes parsed by protocol-client's l1Adapter) ----
    async sendShaAtomicSwap(req) {
      return unary(wallet, 'SendShaAtomicSwapTransaction', {
        recipient: { address: req.address, amount: req.amountMicroRaw, fee_per_gram: req.feePerGramRaw, payment_type: 'ONE_SIDED_TO_STEALTH_ADDRESS', raw_payment_id: req.rawPaymentIdHex ? Buffer.from(req.rawPaymentIdHex, 'hex') : Buffer.alloc(0) },
      });
    },
    async claimShaAtomicSwap(req) {
      return unary(wallet, 'ClaimShaAtomicSwapTransaction', { output: req.outputHashHex, pre_image: req.preImageHex, fee_per_gram: req.feePerGramRaw });
    },
    async claimHtlcRefund(req) {
      return unary(wallet, 'ClaimHtlcRefundTransaction', { output_hash: req.outputHashHex, fee_per_gram: req.feePerGramRaw });
    },
    // ---- reads ----
    async tipHeight() {
      const r = await unary(node, 'GetTipInfo', {});
      const h = Number(r?.metadata?.best_block_height ?? NaN);
      if (!Number.isSafeInteger(h) || h <= 0) throw new Error('the base node reported no tip height');
      return h;
    },
    /** Read-only base node identity for diagnostics: tip, sync state, version and network byte (null where not served). */
    async baseNodeInfo() {
      const tip = await unary(node, 'GetTipInfo', {});
      const height = Number(tip?.metadata?.best_block_height ?? NaN);
      const out = { tipHeight: Number.isSafeInteger(height) && height > 0 ? height : null, synced: tip?.initial_sync_achieved === true, version: null, networkByte: null };
      try {
        const v = await unary(node, 'GetVersion', {}, 15_000);
        out.version = v?.version ? String(v.version) : null;
        const n = Number(v?.network);
        out.networkByte = Number.isInteger(n) ? n : null;
      } catch { /* an older node without GetVersion: version and network stay unverified */ }
      return out;
    },
    async ownTransaction(txId) {
      const r = await unary(wallet, 'GetTransactionInfo', { transaction_ids: [String(txId)] });
      return r?.transactions?.[0];
    },
    /**
     * Observes an HTLC output for a party to the trade.
     * @param outputHashHex the output
     * @param party { role: 'FUNDER' | 'CLAIMANT', ownSpendTxId?: string, expectedMicroAmount?: string }
     */
    async observeOutput(outputHashHex, party = { role: 'CLAIMANT' }) {
      const tip = await companion.tipHeight();
      const refs = await stream(node, 'SearchPaymentReferencesViaOutputHash', { hashes: [Buffer.from(outputHashHex, 'hex')] });
      const ref = refs.find((r) => hex(r.output_hash) === outputHashHex.toLowerCase()) ?? refs[0];
      if (ref === undefined) return { kind: 'ABSENT' };
      const minedAt = Number(ref.block_height);
      if (ref.is_spent) {
        const spentAt = Number(ref.spent_height);
        let ours = false;
        let spendingTxId;
        if (party.ownSpendTxId !== undefined) {
          const tx = await companion.ownTransaction(party.ownSpendTxId);
          ours = tx !== undefined && ['TRANSACTION_STATUS_MINED_CONFIRMED', 'TRANSACTION_STATUS_MINED_UNCONFIRMED'].includes(tx.status) && Number(tx.mined_in_block_height) === spentAt;
          if (ours) spendingTxId = String(party.ownSpendTxId);
        }
        // Only the claimant claims and only the funder refunds: a spend that is not ours is the other branch.
        const by = party.role === 'FUNDER' ? (ours ? 'REFUND' : 'CLAIM') : ours ? 'CLAIM' : 'REFUND';
        return { kind: 'SPENT', outputHashHex: outputHashHex.toLowerCase(), by, ...(spendingTxId ? { spendingTxId } : {}), confirmations: tip - spentAt + 1 };
      }
      const utxos = await stream(node, 'FetchMatchingUtxos', { hashes: [Buffer.from(outputHashHex, 'hex')] });
      const output = utxos[0]?.output;
      if (output === undefined) return { kind: 'ABSENT' };
      const script = decodeHtlcScript(output.script);
      const promise = BigInt(output.minimum_value_promise ?? 0);
      const commitmentHex = hex(output.commitment);
      // The funder knows its own amount from its own transaction and needs no proof of it.
      let microAmount = promise.toString();
      if (party.role === 'FUNDER' && party.ownFundingTxId !== undefined) {
        const tx = await companion.ownTransaction(party.ownFundingTxId);
        if (tx?.amount !== undefined) microAmount = String(tx.amount);
      }
      return {
        kind: 'OUTPUT',
        outputHashHex: outputHashHex.toLowerCase(),
        microAmount,
        hashLockHex: script.hashHex,
        claimPubKeyHex: script.claimPubKeyHex,
        refundPubKeyHex: script.refundPubKeyHex,
        minedHeight: minedAt,
        confirmations: tip - minedAt + 1,
        scriptRefundHeight: Number(script.refundHeight),
        ...(commitmentHex === '' ? {} : { commitmentHex }),
        minimumValuePromiseMicro: promise.toString(),
        ...(party.amountEvidence === undefined ? {} : { amountEvidence: party.amountEvidence }),
      };
    },
    async getBalance() {
      const r = await unary(wallet, 'GetBalance', {});
      return {
        available: String(r?.available_balance ?? '0'),
        pendingIncoming: String(r?.pending_incoming_balance ?? '0'),
        pendingOutgoing: String(r?.pending_outgoing_balance ?? '0'),
        timelocked: String(r?.timelocked_balance ?? '0'),
      };
    },
    async getAddress() {
      const r = await unary(wallet, 'GetAddress', {});
      return {
        interactiveHex: Buffer.from(r?.interactive_address ?? []).toString('hex'),
        oneSidedHex: Buffer.from(r?.one_sided_address ?? []).toString('hex'),
      };
    },
    /**
     * What the wallet can do for a hash-lock swap, found out WITHOUT moving anything, before any funding is offered.
     *
     * - `version` (GetVersion) and `network` (the network byte of the wallet's own address: 0x00 mainnet, 0x10
     *   localnet, 0x26 esmeralda, …).
     * - Each HTLC method, probed with a deliberately malformed request: the console wallet checks its
     *   `grpc_server_allow_methods` first (PermissionDenied "… method not allowed by configuration") and only then parses
     *   the request, which fails ("… is malformed") before it touches a key, an output or the network. So "allowed"
     *   means the call would reach the wallet's HTLC code, and nothing was built.
     * - Whether the wallet's HTLC promises its amount (`tools/minotari-mvp-patch`) is NOT visible through the API; the
     *   caller decides that from the version (see `assessL1WalletCapability` in protocol-client).
     */
    async probeHtlcCapabilities() {
      const methodState = async (method, request) => {
        try {
          await unary(wallet, method, request, 15_000);
          return 'unexpected-success'; // never expected with a malformed request; the caller refuses it
        } catch (e) {
          if (e?.code === grpc.status.PERMISSION_DENIED) return 'disabled';
          if (e?.code === grpc.status.UNIMPLEMENTED) return 'missing';
          if (/malformed/i.test(String(e?.details ?? e?.message ?? ''))) return 'allowed';
          return `unknown: ${String(e?.details ?? e?.message ?? e).slice(0, 120)}`;
        }
      };
      const version = String((await unary(wallet, 'GetVersion', {}))?.version ?? '');
      const address = Buffer.from((await unary(wallet, 'GetAddress', {}))?.one_sided_address ?? []);
      return {
        version,
        networkByte: address.length > 0 ? address[0] : null,
        methods: {
          SendShaAtomicSwapTransaction: await methodState('SendShaAtomicSwapTransaction', { recipient: { address: '', amount: 0, fee_per_gram: 1 } }),
          ClaimShaAtomicSwapTransaction: await methodState('ClaimShaAtomicSwapTransaction', { output: 'zz', pre_image: 'zz', fee_per_gram: 1 }),
          ClaimHtlcRefundTransaction: await methodState('ClaimHtlcRefundTransaction', { output_hash: 'zz', fee_per_gram: 1 }),
        },
      };
    },
    close() {
      wallet.close();
      node.close();
    },
  };
  return companion;
}

/**
 * Tari's own Pedersen check: `openValue(mask, value, commitment)` from
 * `@chironbuilder/tari-l1-wasm` (BSD-3-Clause, built from the monorepo's `base_layer/tari_l1_wasm`),
 * so the generators are upstream's and not a reimplementation. Optional: without it, an opening
 * cannot be checked and `verifyL1FundedAmount` refuses it rather than assuming.
 */
export async function openCommitment() {
  try {
    const wasm = await import('@chironbuilder/tari-l1-wasm');
    return (maskHex, valueMicro, commitmentHex) => {
      try {
        return wasm.openValue(maskHex, BigInt(valueMicro), commitmentHex) === true;
      } catch {
        return false;
      }
    };
  } catch {
    return undefined;
  }
}
