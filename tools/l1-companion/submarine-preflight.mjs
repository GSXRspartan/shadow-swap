#!/usr/bin/env node
// READ-ONLY preflight for a hash-lock (sha256-stock-htlc) submarine swap qualification run, on the operator's own
// machine. Nothing is signed, built or sent: it reads the base node's tip, probes the local console wallet with
// malformed requests that the wallet refuses before touching any key or output (see probeHtlcCapabilities), and reads
// each Ootle indexer's GET /info and /network.
//
//   node tools/l1-companion/submarine-preflight.mjs --network esmeralda --role xtmSeller \
//        [--wallet-grpc 127.0.0.1:18143] [--base-node-grpc 127.0.0.1:18142] [--indexer URL ...] [--json]
//        [--known-amount-promising-version <released version>]
//        [--ootle-tool /path/to/ootle-submarine-esmeralda]   # checked when network=esmeralda
//
// PASS means every prerequisite this machine can check is met. It does NOT make a public-network swap available: the
// app keeps refusing it (CONSENSUS_UNSAFE) until the network enforces lock admission, and a locally patched wallet is
// never accepted as proof of anything on a public network.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createCompanion } from './companion.mjs';

const require = createRequire(import.meta.url);
const sub = require('../../packages/protocol-client/dist/submarine/index.js');

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(name);
  return i < 0 ? dflt : argv[i + 1];
};
const many = (name) => argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []));
const network = arg('--network', 'esmeralda');
const role = arg('--role', 'xtmSeller');
const asJson = argv.includes('--json');
if (!['esmeralda', 'localnet'].includes(network)) {
  console.error(`--network must be esmeralda or localnet (mainnet is refused by this build).`);
  process.exit(2);
}
if (!['xtmSeller', 'tariSeller'].includes(role)) {
  console.error('--role must be xtmSeller or tariSeller');
  process.exit(2);
}
const ootleTool = arg('--ootle-tool', process.env.OOTLE_TOOL ?? null);
const DEFAULT_INDEXERS = {
  esmeralda: ['https://esme-indexer-a.ootle.tari.com', 'https://esme-indexer-b.ootle.tari.com'],
  localnet: ['http://127.0.0.1:18300'],
};
const indexers = many('--indexer').length > 0 ? many('--indexer') : DEFAULT_INDEXERS[network];
const timing = sub.SUBMARINE_TIMING[network];

const checks = [];
const check = (id, ok, detail, blocking = true) => checks.push({ id, ok, blocking, detail });

// Check the ootle-submarine binary when running on esmeralda (or when explicitly given)
if (network === 'esmeralda' || ootleTool) {
  const tool = ootleTool;
  if (!tool) {
    check('l2.ootle-tool', false, 'OOTLE_TOOL not set; set it to the path of ootle-submarine-esmeralda');
  } else if (!existsSync(tool)) {
    check('l2.ootle-tool', false, `${tool}: file not found; build with: cargo build --features esmeralda --bin ootle-submarine-esmeralda --manifest-path tools/ootle-submarine/Cargo.toml --release`);
  } else {
    try {
      execFileSync(tool, [], { timeout: 5_000, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
      check('l2.ootle-tool', false, `${tool}: unexpected success exit (expected usage error)`);
    } catch (e) {
      const output = String(e.stderr ?? '') + String(e.stdout ?? '');
      if (e.status === 1 && output.includes('ootle-submarine-esmeralda')) {
        check('l2.ootle-tool', true, `${tool} present, responds with usage (Esmeralda binary confirmed)`);
      } else if (e.status === 1 && output.includes('usage:')) {
        check('l2.ootle-tool', true, `${tool} present and responsive`);
      } else {
        check('l2.ootle-tool', false, `${tool}: unexpected output (status ${e.status}): ${output.slice(0, 120)}`);
      }
    }
  }
}

const companion = createCompanion({ walletAddress: arg('--wallet-grpc', '127.0.0.1:18143'), baseNodeAddress: arg('--base-node-grpc', '127.0.0.1:18142') });
let tip = null;
try {
  tip = await companion.tipHeight();
  check('l1.base-node', true, `tip ${tip}`);
} catch (e) {
  check('l1.base-node', false, `base node unreachable: ${e.message}`);
}

try {
  const probe = await companion.probeHtlcCapabilities();
  const verdict = sub.assessL1WalletCapability(role, probe, { network, amountPromisingVersions: many('--known-amount-promising-version') });
  check('l1.wallet', verdict.ok, verdict.ok ? `${probe.version} on ${verdict.facts.network}, ${role} methods allowed, amount promise ${verdict.facts.amountPromise}` : verdict.reasons.join('; '));
} catch (e) {
  check('l1.wallet', false, `wallet gRPC unreachable: ${e.message}`);
}

const epochs = [];
for (const url of indexers) {
  const base = url.replace(/\/+$/, '');
  try {
    const info = await (await fetch(`${base}/info`, { signal: AbortSignal.timeout(15_000) })).json();
    const verdict = sub.assessWatcherIndexer(info, { l1BlocksPerEpoch: timing.l1BlocksPerEpoch, refundWindowBlocks: sub.STOCK_WALLET_HTLC_REFUND_BLOCKS, network });
    check(`l2.indexer ${base}`, verdict.ok, `${info.version} ${info.network}, retention ${info.transaction_retention_epochs ?? 'forever'} epochs (needs ${verdict.epochsNeeded}), gossip ${info.index_gossiped_transactions}, proofs ${info.verify_substate_proofs}${verdict.ok ? '' : `: ${verdict.reasons.join('; ')}`}`);
    if (Number.isSafeInteger(info.current_epoch)) epochs.push(info.current_epoch);
  } catch (e) {
    check(`l2.indexer ${base}`, false, `unreachable: ${e.message}`);
  }
}
if (epochs.length > 0) {
  const { epoch, spread } = sub.assessEpoch(epochs);
  check('l2.epoch-agreement', spread <= 1, `indexers report epochs ${epochs.join(', ')} (decision epoch ${epoch})`);
  if (tip !== null) {
    const expected = Math.floor((tip - timing.epochLagBlocks) / timing.l1BlocksPerEpoch);
    check('clock.l1-l2', Math.abs(expected - epoch) <= 1, `L1 tip ${tip} implies epoch ~${expected}; indexers say ${epoch}`);
  }
}

if (tip !== null) {
  // Could a swap started now still be completed inside the deadlines? (computed, nothing sent)
  const h1 = tip + sub.STOCK_WALLET_HTLC_REFUND_BLOCKS;
  const E = sub.shaEscrowEpoch(timing, h1);
  const fundAt = tip + timing.l1MineDelayBlocks + timing.l1FinalityConfirmations + timing.reactionBlocks;
  const ok = sub.shaFundingStillUseful(timing, fundAt, E);
  check('timing.feasible', ok, `an HTLC funded now refunds at ${h1}; escrow epoch E = ${E}; the escrow could be funded by height ${fundAt}: ${ok ? 'in time' : 'too late'}`);
}

// The app's gate, reported, never changed.
check(
  'gate.public-network',
  network === 'localnet',
  network === 'localnet'
    ? 'LocalNet: the gate does not apply'
    : 'the app refuses submarine swaps on this network (CONSENSUS_UNSAFE) until it enforces stealth input lock admission; this preflight does not change that',
  false,
);
companion.close();

const pass = checks.filter((c) => c.blocking).every((c) => c.ok);
if (asJson) {
  console.log(JSON.stringify({ network, role, pass, checks }, null, 2));
} else {
  for (const c of checks) console.log(`${c.ok ? 'PASS' : c.blocking ? 'FAIL' : 'NOTE'}  ${c.id.padEnd(44)} ${c.detail}`);
  console.log(`\n${pass ? 'PREFLIGHT PASS' : 'PREFLIGHT FAIL'} (${network}, ${role}). Read-only: nothing was signed or sent.`);
}
process.exit(pass ? 0 : 1);
