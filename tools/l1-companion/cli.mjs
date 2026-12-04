#!/usr/bin/env node
// Shadow Swap L1 companion CLI. Runs ONE approved L1 step of a cross-layer trade through the
// same executor the browser uses, against your local Minotari console wallet.
//
//   node tools/l1-companion/cli.mjs status --record shadowswap-<id>.json [--l2-epoch N | --indexer URL]
//                                       [--opening opening-<id>.json]   an offered commitment opening
//   node tools/l1-companion/cli.mjs fund   --record ... --l2-epoch N --yes
//   node tools/l1-companion/cli.mjs claim  --record ... --escrow-state escrow-<id>.json --yes
//                                       (or --revealed-preimage <hex>; either way it is SHA-256-checked)
//   node tools/l1-companion/cli.mjs refund --record ... --yes
//
// Common flags: --wallet-grpc 127.0.0.1:18143  --base-node-grpc 127.0.0.1:18142
//               --fee-per-gram 5  --network esmeralda
// Secret custody: SHADOWSWAP_SECRET_PASSPHRASE (>= 12 chars), SHADOWSWAP_CUSTODY_DIR (optional).
//
// The record file is the one the web app exports. It holds no secret; the CLI writes the updated
// record back to the same file for the browser to import. Testnets only: a mainnet record or
// network is refused (protocol-client L1_APPROVED_NETWORKS).
import fs from 'node:fs';
import { createCompanion, openCommitment, pc } from './companion.mjs';
import { fileCustody } from './custody.mjs';
import { authorizeWithWalletProbe } from './network-gate.mjs';

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else {
        out[key] = next;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

const VERBS = { fund: 'FUND_L1', claim: 'CLAIM_L1', refund: 'REFUND_L1' };

async function l2Epoch(opts) {
  if (opts['l2-epoch'] !== undefined) return Number(opts['l2-epoch']);
  if (opts.indexer !== undefined) {
    const res = await fetch(new URL('/info', opts.indexer));
    if (!res.ok) throw new Error(`indexer /info ${res.status}`);
    const info = await res.json();
    return Number(info.current_epoch);
  }
  return undefined;
}

export async function run(argv, env = process.env, deps = {}) {
  const opts = args(argv);
  const verb = opts._[0];
  if (!['status', 'fund', 'claim', 'refund'].includes(verb)) throw new Error('usage: cli.mjs <status|fund|claim|refund> --record <file> [...]');
  if (typeof opts.record !== 'string') throw new Error('--record <file> is required');
  const raw = fs.readFileSync(opts.record, 'utf8');
  const parsed = JSON.parse(raw);
  let record = pc.restoreSwap(raw, { network: parsed.network, l2Account: parsed.l2Account });
  if (record === undefined) throw new Error('That file is not a valid Shadow Swap cross-layer record.');
  const network = pc.timingNetworkFor(record.network);
  const cliNetwork = typeof opts.network === 'string' ? opts.network : network;
  if (network === undefined || cliNetwork !== network || !pc.L1_APPROVED_NETWORKS.includes(network)) {
    throw new Error(`${pc.L1_MAINNET_REFUSAL} (record network ${record.network}, --network ${String(opts.network)})`);
  }

  const companion = deps.companion ?? createCompanion({ walletAddress: opts['wallet-grpc'] ?? '127.0.0.1:18143', baseNodeAddress: opts['base-node-grpc'] ?? '127.0.0.1:18142' });
  if (verb !== 'status') {
    // Compatibility and consent are separate: --yes approves THIS step, it never makes the network compatible.
    const auth = await authorizeWithWalletProbe({ network, env, authorize: deps.authorize, probeVersion: async () => (await companion.probeHtlcCapabilities()).version });
    if (!auth.allowed) {
      if (deps.companion === undefined) companion.close();
      throw new Error(`${auth.blockers[0].code}: ${verb} on ${network} is refused: ${auth.blockers.map((b) => b.reason).join('; ')}`);
    }
  }
  const isL1Funder = record.role === (record.direction === 'L2_TO_L1' ? 'MAKER' : 'USER');
  const epoch = await l2Epoch(opts);
  const save = async (r) => {
    record = r;
    fs.writeFileSync(opts.record, pc.serializeSwap(r));
  };
  const revealed = typeof opts['revealed-preimage'] === 'string' ? opts['revealed-preimage'].toLowerCase() : undefined;
  // An opening offered for the funder's output. Its source does not matter: it is checked
  // against the commitment THIS companion read from the base node, so a false one cannot pass.
  const amountEvidence = typeof opts.opening === 'string' ? JSON.parse(fs.readFileSync(opts.opening, 'utf8')) : undefined;
  const verifyOpening = deps.verifyOpening ?? (await openCommitment());
  const ports = {
    l2Chain: {
      currentEpoch: async () => epoch,
      // The escrow's CURRENT state, exported by the web app through the user's own wallet
      // ("Export escrow state"), decoded fail-closed by the same decoder the browser uses.
      readEscrow: async (component) => {
        if (typeof opts['escrow-state'] !== 'string') throw new Error('no --escrow-state file given (export it from the web app)');
        const states = JSON.parse(fs.readFileSync(opts['escrow-state'], 'utf8'));
        if (states.component !== component) throw new Error('that escrow-state file is for a different escrow');
        return pc.decodeCrossLayerEscrow({ read: async (id) => states.substates[id] }, component);
      },
      escrowCreatedBy: async () => undefined,
      transactionStatus: async () => 'UNKNOWN',
    },
    l1: {
      sendShaAtomicSwap: (r) => companion.sendShaAtomicSwap(r),
      claimShaAtomicSwap: (r) => companion.claimShaAtomicSwap(r),
      claimHtlcRefund: (r) => companion.claimHtlcRefund(r),
      tipHeight: () => companion.tipHeight(),
      observeOutput: (h) =>
        companion.observeOutput(h, {
          role: isL1Funder ? 'FUNDER' : 'CLAIMANT',
          ...(isL1Funder ? (record.refundTxId ? { ownSpendTxId: record.refundTxId } : {}) : record.l1ClaimTxId ? { ownSpendTxId: record.l1ClaimTxId } : {}),
          ...(isL1Funder && record.l1FundingTxId ? { ownFundingTxId: record.l1FundingTxId } : {}),
          expectedMicroAmount: record.l1MicroAmount,
          ...(amountEvidence === undefined ? {} : { amountEvidence }),
        }),
    },
    custody: isL1Funder ? fileCustody({ dir: env.SHADOWSWAP_CUSTODY_DIR, passphrase: env.SHADOWSWAP_SECRET_PASSPHRASE, network: record.network, account: record.l2Account }) : undefined,
    witnesses: revealed === undefined ? undefined : { provider: () => ({ source: 'LOCAL_REVEALED_CACHE', candidate: async () => revealed }), remember: async () => false },
    store: { save },
    l2Account: record.l2Account,
    l2PublicKeyHex: record.ownL2PublicKey ?? '00'.repeat(32),
    l1FeePerGramRaw: String(opts['fee-per-gram'] ?? '5'),
    l1Execute: pc.executeL1Step,
    ...(verifyOpening === undefined ? {} : { verifyOpening }),
  };

  try {
    if (verb === 'status') {
      const r = await pc.refreshSwap(record, ports);
      await save(r.record);
      const a = pc.assessSwap(r.record, r.position);
      return {
        stage: r.record.stage, next: a.action, reason: a.reason, notes: r.notes, position: r.position,
        amountProof: r.record.l1AmountProof ?? null,
        openingVerifier: verifyOpening === undefined ? 'unavailable (install @chironbuilder/tari-l1-wasm)' : 'available',
      };
    }
    if (opts.yes !== true) throw new Error(`Re-run with --yes to approve ${VERBS[verb]}. Your Minotari wallet signs it; nothing else does.`);
    const result = await pc.executeAction(record, VERBS[verb], ports);
    if (result.executed) await save(result.record);
    return result.executed ? { executed: VERBS[verb], transactionId: result.transactionId, stage: result.record.stage, review: result.review } : { executed: false, reason: result.reason, needs: result.needs };
  } finally {
    if (deps.companion === undefined) companion.close();
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  run(process.argv.slice(2)).then(
    (out) => console.log(JSON.stringify(out, null, 2)),
    (err) => {
      console.error(`error: ${err.message}`);
      process.exit(1);
    },
  );
}
