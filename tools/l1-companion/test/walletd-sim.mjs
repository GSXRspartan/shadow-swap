/**
 * Minotari walletd + base node gRPC simulation server.
 *
 * This is NOT a mock in the test-double sense. It is a real gRPC server that:
 *   - Binds to a random loopback port
 *   - Uses the SAME proto files and the SAME loadServices() function as companion.mjs
 *   - Accepts real @grpc/grpc-js connections over TCP
 *   - Serializes and deserializes proto messages with the real grpc-js stack
 *   - Maintains a consistent state machine for outputs and transactions
 *
 * What is NOT real: internal walletd consensus (UTXO signing, kernel construction,
 * fee estimation, block confirmation from a real chain). The simulation advances time
 * and state deterministically so the companion's full code path can be verified.
 *
 * Run context: `companion.mjs → gRPC (TCP socket) → this server`
 * The gRPC transport layer, proto serialization, and companion code paths are real.
 */

import grpc from '@grpc/grpc-js';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..');
const require = createRequire(import.meta.url);
// Use the same loadServices as companion.mjs
const { loadServices } = await import('../companion.mjs');
// Use the same pc as companion.mjs for HTLC script serialization
const pc = require(path.join(ROOT, 'packages', 'protocol-client', 'dist', 'index.js'));

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function hex(n) { return Buffer.alloc(n, 0).toString('hex'); }
function randHex(n) { return crypto.randomBytes(n).toString('hex'); }
function hexBuf(h) { return Buffer.from(h, 'hex'); }
function u64(n) { return String(n); }

// Build a realistic HTLC TariScript using the same serializer as the protocol-client
function buildHtlcScript(hashHex, claimPubKeyHex, refundPubKeyHex, refundHeight) {
  return Buffer.from(pc.serializeShaHtlcScript({ hashHex, claimPubKeyHex, refundPubKeyHex, refundHeight: String(refundHeight) }));
}

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

export class WalletdSim {
  constructor(opts = {}) {
    this.walletAddress = opts.walletAddress ?? '14efa4c5a3e8' + randHex(20); // fake Minotari address
    this.walletAddressBytes = Buffer.from(this.walletAddress, 'utf8').slice(0, 32).toString('hex');
    this.tipHeight = opts.startHeight ?? 1000;
    this.initialBalance = opts.initialBalance ?? 500_000_000_000n; // 500 XTM
    this.usedBalance = 0n;

    // outputHash → { amount, hashLockHex, refundHeight, minedHeight, is_spent, spentHeight, commitmentHex, claimPubKeyHex, refundPubKeyHex }
    this.outputs = new Map();
    // txId → { status: int, minedHeight, amount, type: 'FUND'|'CLAIM'|'REFUND' }
    this.transactions = new Map();
    this._nextTxId = 1000000n;
  }

  // ---- state helpers ----

  advanceTip(blocks = 1) { this.tipHeight += blocks; }

  confirmTransaction(txId) {
    const tx = this.transactions.get(String(txId));
    if (tx) { tx.status = 6; tx.minedHeight = this.tipHeight; } // MINED_CONFIRMED
  }

  spendOutput(outputHashHex, spentByType) {
    const out = this.outputs.get(outputHashHex.toLowerCase());
    if (out) { out.is_spent = true; out.spentHeight = this.tipHeight; out.spentBy = spentByType; }
  }

  _newTxId() { return String(this._nextTxId++); }

  // ---- Wallet service handlers ----

  GetBalance(call, cb) {
    cb(null, {
      available_balance: u64(this.initialBalance - this.usedBalance),
      pending_incoming_balance: u64(0),
      pending_outgoing_balance: u64(this.usedBalance > 0n ? this.usedBalance : 0n),
      timelocked_balance: u64(0),
    });
  }

  GetAddress(call, cb) {
    // Return fake but realistic-looking address bytes
    const addrBytes = Buffer.alloc(32);
    Buffer.from('sim-wallet-' + this.walletAddress.slice(0, 20)).copy(addrBytes);
    cb(null, { interactive_address: addrBytes, one_sided_address: addrBytes });
  }

  SendShaAtomicSwapTransaction(call, cb) {
    const req = call.request;
    const recipient = req.recipient ?? {};
    const amountMicro = BigInt(recipient.amount ?? 0);
    const feePerGram = BigInt(recipient.fee_per_gram ?? 5);
    const fee = feePerGram * 100n; // flat estimate

    if (amountMicro > this.initialBalance - this.usedBalance) {
      return cb({ code: grpc.status.FAILED_PRECONDITION, message: 'Insufficient funds' });
    }

    // Generate realistic values
    const preimageHex = randHex(32);
    const hashLockHex = crypto.createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest('hex');
    const outputHashHex = randHex(32);
    const claimPubKeyHex = randHex(32);
    const refundPubKeyHex = randHex(32);
    const refundHeight = this.tipHeight + 720;
    const txId = this._newTxId();

    // Mine the output immediately (simulation)
    this.outputs.set(outputHashHex, {
      amount: amountMicro,
      hashLockHex,
      preimageHex,
      refundHeight,
      minedHeight: this.tipHeight,
      is_spent: false,
      spentHeight: 0,
      spentBy: null,
      commitmentHex: randHex(32),
      claimPubKeyHex,
      refundPubKeyHex,
      txId,
    });

    this.usedBalance += amountMicro + fee;
    this.transactions.set(txId, { status: 6, minedHeight: this.tipHeight, amount: amountMicro, type: 'FUND' }); // MINED_CONFIRMED

    cb(null, {
      transaction_id: txId,
      pre_image: preimageHex,
      output_hash: outputHashHex,
      is_success: true,
      failure_message: '',
    });
  }

  ClaimShaAtomicSwapTransaction(call, cb) {
    const req = call.request;
    const outputHashHex = (req.output ?? '').toLowerCase();
    const preimageHex = (req.pre_image ?? '').toLowerCase();

    const out = this.outputs.get(outputHashHex);
    if (!out) return cb({ code: grpc.status.NOT_FOUND, message: `Output ${outputHashHex.slice(0,8)}… not found` });
    if (out.is_spent) return cb({ code: grpc.status.FAILED_PRECONDITION, message: 'Output already spent' });

    // Verify preimage
    const computedHash = crypto.createHash('sha256').update(Buffer.from(preimageHex, 'hex')).digest('hex');
    if (computedHash !== out.hashLockHex) {
      return cb({ code: grpc.status.INVALID_ARGUMENT, message: 'Preimage does not match hash lock' });
    }

    const txId = this._newTxId();
    this.spendOutput(outputHashHex, 'CLAIM');
    this.usedBalance -= out.amount; // returned to usable
    this.transactions.set(txId, { status: 6, minedHeight: this.tipHeight, amount: out.amount, type: 'CLAIM' });

    cb(null, {
      results: {
        address: this.walletAddress,
        transaction_id: txId,
        is_success: true,
        failure_message: '',
        transaction_info: { tx_id: txId, status: 6, amount: u64(out.amount), mined_in_block_height: u64(this.tipHeight) },
      },
    });
  }

  ClaimHtlcRefundTransaction(call, cb) {
    const req = call.request;
    const outputHashHex = (req.output_hash ?? '').toLowerCase();

    const out = this.outputs.get(outputHashHex);
    if (!out) return cb({ code: grpc.status.NOT_FOUND, message: `Output ${outputHashHex.slice(0,8)}… not found` });
    if (out.is_spent) return cb({ code: grpc.status.FAILED_PRECONDITION, message: 'Output already spent' });
    if (this.tipHeight < out.refundHeight) {
      return cb({ code: grpc.status.FAILED_PRECONDITION, message: `Refund timelock not reached: tip=${this.tipHeight} < refundHeight=${out.refundHeight}` });
    }

    const txId = this._newTxId();
    this.spendOutput(outputHashHex, 'REFUND');
    this.usedBalance -= out.amount;
    this.transactions.set(txId, { status: 6, minedHeight: this.tipHeight, amount: out.amount, type: 'REFUND' });

    cb(null, {
      results: {
        address: this.walletAddress,
        transaction_id: txId,
        is_success: true,
        failure_message: '',
        transaction_info: { tx_id: txId, status: 6, amount: u64(out.amount), mined_in_block_height: u64(this.tipHeight) },
      },
    });
  }

  GetTransactionInfo(call, cb) {
    const ids = call.request.transaction_ids ?? [];
    const txs = ids.map((id) => {
      const tx = this.transactions.get(String(id));
      if (!tx) return null;
      return {
        tx_id: String(id),
        status: tx.status,
        amount: u64(tx.amount ?? 0),
        mined_in_block_height: u64(tx.minedHeight ?? 0),
        is_cancelled: false,
      };
    }).filter(Boolean);
    cb(null, { transactions: txs });
  }

  // ---- BaseNode service handlers ----

  GetTipInfo(call, cb) {
    cb(null, {
      metadata: {
        best_block_height: u64(this.tipHeight),
        best_block_hash: crypto.randomBytes(32),
        accumulated_difficulty: crypto.randomBytes(32),
        pruned_height: u64(0),
        timestamp: u64(Math.floor(Date.now() / 1000)),
      },
      initial_sync_achieved: true,
      base_node_state: 7, // LISTENING
      failed_checkpoints: false,
    });
  }

  SearchPaymentReferencesViaOutputHash(call, cb) {
    const hashes = call.request.hashes ?? [];
    for (const hashBuf of hashes) {
      const outputHashHex = Buffer.from(hashBuf).toString('hex');
      const out = this.outputs.get(outputHashHex);
      if (!out) continue;
      const response = {
        payment_reference_hex: outputHashHex,
        block_height: u64(out.minedHeight),
        block_hash: crypto.randomBytes(32),
        mined_timestamp: u64(Math.floor(Date.now() / 1000) - 60),
        commitment: hexBuf(out.commitmentHex),
        is_spent: out.is_spent,
        spent_height: u64(out.spentHeight ?? 0),
        spent_block_hash: out.is_spent ? crypto.randomBytes(32) : Buffer.alloc(0),
        spent_timestamp: u64(out.is_spent ? Math.floor(Date.now() / 1000) : 0),
        output_hash: hexBuf(outputHashHex),
        min_value_promise: u64(out.amount),
      };
      call.write(response);
    }
    call.end();
  }

  FetchMatchingUtxos(call, cb) {
    const hashes = call.request.hashes ?? [];
    for (const hashBuf of hashes) {
      const outputHashHex = Buffer.from(hashBuf).toString('hex');
      const out = this.outputs.get(outputHashHex);
      if (!out || out.is_spent) continue;

      // Build a real HTLC TariScript that decodeShaHtlcScript can parse
      const scriptBytes = buildHtlcScript(out.hashLockHex, out.claimPubKeyHex, out.refundPubKeyHex, out.refundHeight);

      call.write({
        output: {
          commitment: hexBuf(out.commitmentHex),
          script: scriptBytes,
          minimum_value_promise: u64(out.amount),
        },
      });
    }
    call.end();
  }
}

// ---------------------------------------------------------------------------
// gRPC server factory
// ---------------------------------------------------------------------------

export async function startWalletdSim(opts = {}) {
  const sim = new WalletdSim(opts);
  const { Wallet, BaseNode } = loadServices();

  const walletImpl = {
    GetBalance: (c, cb) => sim.GetBalance(c, cb),
    GetAddress: (c, cb) => sim.GetAddress(c, cb),
    SendShaAtomicSwapTransaction: (c, cb) => sim.SendShaAtomicSwapTransaction(c, cb),
    ClaimShaAtomicSwapTransaction: (c, cb) => sim.ClaimShaAtomicSwapTransaction(c, cb),
    ClaimHtlcRefundTransaction: (c, cb) => sim.ClaimHtlcRefundTransaction(c, cb),
    GetTransactionInfo: (c, cb) => sim.GetTransactionInfo(c, cb),
  };

  const nodeImpl = {
    GetTipInfo: (c, cb) => sim.GetTipInfo(c, cb),
    SearchPaymentReferencesViaOutputHash: (c) => sim.SearchPaymentReferencesViaOutputHash(c),
    FetchMatchingUtxos: (c) => sim.FetchMatchingUtxos(c),
  };

  const server = new grpc.Server();
  server.addService(Wallet.service, walletImpl);
  server.addService(BaseNode.service, nodeImpl);

  const port = await new Promise((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, port) => {
      if (err) reject(err); else resolve(port);
    });
  });

  return {
    sim,
    port,
    address: `127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.tryShutdown(resolve)),
  };
}
