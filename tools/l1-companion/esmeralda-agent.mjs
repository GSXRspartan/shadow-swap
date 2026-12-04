// Cross-layer submarine swap qualification agent for the Esmeralda public testnet.
//
// Runs BOTH sides of a sha256-stock-htlc submarine swap (xtmSeller + tariSeller) against the real
// Esmeralda infrastructure: a local Minotari console wallet (loopback gRPC, via the companion), and
// the ootle-submarine-esmeralda binary against a public Ootle indexer.
//
// GATE: writes need BOTH (1) verified protocol compatibility and (2) operator consent; see network-gate.mjs.
//   (1) is recorded, not configured: P1 (Esmeralda enforces stealth input lock admission) and P2 (a Minotari
//       wallet release that promises the HTLC amount, and that release is the one in use). Today neither is
//       recorded, so this agent is read-only on Esmeralda whatever the environment says.
//   (2) REAL_CROSSCHAIN_SUBMIT_ENV=1 authorizes submissions once (1) holds. It can never stand in for (1).
// SUBMARINE_ESMERALDA_RUNBOOK.md describes the preconditions.
//
// Usage:
//   OOTLE_TOOL=/path/to/ootle-submarine-esmeralda \
//   REAL_CROSSCHAIN_SUBMIT_ENV=1 \            # operator consent; necessary, never sufficient (see gate above)
//   node tools/l1-companion/esmeralda-agent.mjs <run-dir> \
//        [--direction XTM_TO_TARI|TARI_TO_XTM]
//        [--wallet-grpc 127.0.0.1:18143]        # xtmSeller wallet gRPC
//        [--wallet-b-grpc 127.0.0.1:18153]      # tariSeller wallet gRPC (defaults to --wallet-grpc)
//        [--indexer URL]                         # Ootle indexer (repeatable; defaults to both Esme public indexers)
//        [--vn-rpc URL]                          # validator-node JSON-RPC (for authoritative epoch)
//        [--stop-after <ACTION>]                 # stop after this action (resume by re-running)
//        [--max-ticks N]                         # max polling iterations (default 2000)
//
// Both wallets must be on the Esmeralda network; the companion's loopback rule applies.
// Re-running with the same <run-dir> resumes from the durable journals.
// Without recorded compatibility and consent the agent reads chain state without acting.
//
// Environment: OOTLE_TOOL (required), REAL_CROSSCHAIN_SUBMIT_ENV (required for writes),
//              INDEXER (single URL shorthand), VN_RPC

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { promisify } from 'node:util';
import { createCompanion, loadServices, requireLoopback } from './companion.mjs';
import { createStore } from '../submarine-localnet/store.mjs';
import { assessProtocolCompatibility, authorizeNetworkWrites, hasOperatorConsent, NETWORK_COMPATIBILITY, OPERATOR_CONSENT_ENV } from './network-gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const sub = require('../../packages/protocol-client/dist/submarine/index.js');
const { fundL1Htlc, claimL1Htlc, refundL1Htlc } = require('../../packages/protocol-client/dist/index.js');
const grpc = createRequire(new URL('./package.json', import.meta.url))('@grpc/grpc-js');
const run = promisify(execFile);

// ---- configuration ------------------------------------------------------------------------------------------

const TOOL = process.env.OOTLE_TOOL;
if (!TOOL) throw new Error('set OOTLE_TOOL to the path of the ootle-submarine-esmeralda binary');


const DEFAULT_INDEXERS = ['https://esme-indexer-a.ootle.tari.com', 'https://esme-indexer-b.ootle.tari.com'];
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args[i + 1]; };
const many = (n) => args.flatMap((a, i) => (a === n ? [args[i + 1]] : []));
const flag = (n) => args.includes(n);

const runDir = path.resolve(args[0] ?? 'esmeralda-run');
const direction = opt('--direction', 'XTM_TO_TARI');
const walletGrpcA = opt('--wallet-grpc', '127.0.0.1:18143');
const walletGrpcB = opt('--wallet-b-grpc', walletGrpcA);
const indexerUrls = many('--indexer').length > 0 ? many('--indexer') : (process.env.INDEXER ? [process.env.INDEXER] : DEFAULT_INDEXERS);
const INDEXER = indexerUrls[0];
const VN_RPC = process.env.VN_RPC ?? opt('--vn-rpc', null);
const stopAfter = opt('--stop-after', null);
const maxTicks = Number(opt('--max-ticks', '2000'));

if (!['XTM_TO_TARI', 'TARI_TO_XTM'].includes(direction)) throw new Error('--direction must be XTM_TO_TARI or TARI_TO_XTM');

const TIMING = sub.SUBMARINE_TIMING.esmeralda;
const FEE_PER_GRAM = '5';
const XTM_MICRO = '2000000';
const TARI_MICRO = '10000000';
const L2_CLAIM_FEE = '20000';
const NETWORK = 'esmeralda';

// Writes are blocked unless the network is recorded as compatible AND the operator consented. Evaluated once here
// and re-checked (with the live wallet versions) before every write in perform().
const COMPATIBILITY = assessProtocolCompatibility(NETWORK);
const WRITES_BLOCKED = !COMPATIBILITY.compatible || !hasOperatorConsent(process.env);

const wallets = direction === 'XTM_TO_TARI' ? { xtmSeller: walletGrpcA, tariSeller: walletGrpcB } : { xtmSeller: walletGrpcB, tariSeller: walletGrpcA };

const log = (...m) => console.log(new Date().toISOString(), `[esmeralda]`, ...m);
const sha256 = (hex) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- state --------------------------------------------------------------------------------------------------

const ROLES = ['xtmSeller', 'tariSeller'];
const stores = { xtmSeller: createStore(path.join(runDir, 'xtmSeller')), tariSeller: createStore(path.join(runDir, 'tariSeller')) };
const board = createStore(path.join(runDir, 'board'));
const shared = createStore(runDir);

const facts = (role) => stores[role].read('facts.json', {});
const setFacts = (role, patch) => stores[role].write('facts.json', { ...facts(role), ...patch });
const secrets = (role) => stores[role].read('secrets.json', {});
const loadRecord = (role) => sub.parseSwapRecord(JSON.stringify(stores[role].read('record.json')));
async function saveRecord(role, record) {
  stores[role].write('record.json', JSON.parse(sub.serializeSwapRecord(record, Object.values(secrets(role)))));
}
const post = (patch) => board.write('board.json', { ...board.read('board.json', {}), ...patch });
const readBoard = () => board.read('board.json', {});

// ---- ports --------------------------------------------------------------------------------------------------

async function tool(...a) {
  const { stdout } = await run(TOOL, [INDEXER, 'step', ...a], { maxBuffer: 1 << 24 });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

async function vnRpc(method, params = {}) {
  if (!VN_RPC) throw new Error('VN_RPC not set; pass --vn-rpc or set VN_RPC');
  const r = await fetch(VN_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

async function epochView() {
  const indexerEpochs = [];
  for (const url of indexerUrls) {
    try {
      const info = await (await fetch(`${url.replace(/\/+$/, '')}/network`, { signal: AbortSignal.timeout(10_000) })).json();
      if (Number.isSafeInteger(Number(info.epoch))) indexerEpochs.push(Number(info.epoch));
    } catch {}
  }
  let consensus = null, manager = null;
  if (VN_RPC) {
    try { consensus = Number((await vnRpc('get_consensus_status')).epoch); } catch {}
    try { manager = Number((await vnRpc('get_epoch_manager_stats')).current_epoch); } catch {}
  }
  const all = [...(Number.isFinite(consensus) ? [consensus] : []), ...indexerEpochs];
  if (all.length === 0) throw new Error('no epoch source available: indexers unreachable and no VN_RPC configured');
  const { epoch } = sub.assessEpoch(all);
  const c = Number.isFinite(consensus) ? consensus : epoch;
  const ready = !Number.isFinite(manager) || c >= manager - 1;
  return { epoch, consensus: c, manager, indexerEpochs, ready };
}

async function completeAddress(grpcAddr) {
  const { Wallet } = loadServices();
  const w = new Wallet(requireLoopback(grpcAddr), grpc.credentials.createInsecure());
  return new Promise((res, rej) =>
    w.GetCompleteAddress({}, { deadline: Date.now() + 30_000 }, (e, r) => (w.close(), e ? rej(e) : res(r))),
  );
}

const l1 = { xtmSeller: createCompanion({ walletAddress: wallets.xtmSeller }), tariSeller: createCompanion({ walletAddress: wallets.tariSeller }) };

// ---- gate check ---------------------------------------------------------------------------------------------

function checkGate() {
  if (!WRITES_BLOCKED) return;
  log('');
  log('WRITES BLOCKED: this run is READ-ONLY. It checks chain state and prints what each party would do,');
  log('  but no HTLC, escrow, claim or refund will be submitted.');
  for (const b of COMPATIBILITY.blockers) log(`  ${b.code}: ${b.reason}`);
  if (COMPATIBILITY.compatible) {
    log(`  OPERATOR_CONSENT_REQUIRED: set ${OPERATOR_CONSENT_ENV}=1 to authorize submissions.`);
  } else {
    if (hasOperatorConsent(process.env)) log(`  ${OPERATOR_CONSENT_ENV} is set, but operator consent does not replace protocol compatibility; it has no effect here.`);
    log('  Compatibility is recorded in network-gate.mjs by a reviewed code change once P1 and P2 are met upstream.');
  }
  log('');
}

// Re-checked before every write: the recorded compatibility, the consent, and the wallet versions actually running.
async function assertWritesAuthorized(action) {
  if (WRITES_BLOCKED) throw new Error(`writes are blocked on ${NETWORK}: cannot perform ${action}`);
  const walletVersions = [];
  for (const role of ROLES) walletVersions.push((await l1[role].probeHtlcCapabilities()).version);
  const auth = authorizeNetworkWrites({ network: NETWORK, env: process.env, walletVersions });
  if (!auth.allowed) throw new Error(`${auth.blockers[0].code}: cannot perform ${action} on ${NETWORK}: ${auth.blockers.map((b) => b.reason).join('; ')}`);
}

// ---- setup --------------------------------------------------------------------------------------------------

async function capabilityCheck() {
  const policy = { network: NETWORK, amountPromisingVersions: [...NETWORK_COMPATIBILITY[NETWORK].amountPromisingWalletVersions] };
  const out = {};
  for (const role of ROLES) {
    const probe = await l1[role].probeHtlcCapabilities();
    out[role] = { wallet: wallets[role], probe, verdict: sub.assessL1WalletCapability(role, probe, policy) };
    const v = out[role].verdict;
    log(`capability ${role} (${wallets[role]}, ${probe.version}): ${v.ok ? 'OK' : `REFUSED: ${v.reasons.join('; ')}`}`);
  }
  return out;
}

async function setup() {
  if (shared.exists('terms.json')) return shared.read('terms.json');
  checkGate();
  if (WRITES_BLOCKED) {
    log('READ-ONLY: setup skipped (writes blocked, see above).');
    return null;
  }

  const capability = await capabilityCheck();
  shared.write('capability.json', capability);
  for (const url of indexerUrls) {
    try {
      const info = await (await fetch(`${url.replace(/\/+$/, '')}/info`, { signal: AbortSignal.timeout(10_000) })).json();
      const verdict = sub.assessWatcherIndexer(info, { l1BlocksPerEpoch: TIMING.l1BlocksPerEpoch, refundWindowBlocks: sub.STOCK_WALLET_HTLC_REFUND_BLOCKS, network: NETWORK });
      capability[`watcherIndexer_${url}`] = { info: { version: info.version, network: info.network, transaction_retention_epochs: info.transaction_retention_epochs, index_gossiped_transactions: info.index_gossiped_transactions, verify_substate_proofs: info.verify_substate_proofs }, verdict };
      log(`watcher indexer ${url}: ${verdict.ok ? 'OK' : `REFUSED: ${verdict.reasons.join('; ')}`}`);
    } catch (e) {
      capability[`watcherIndexer_${url}`] = { verdict: { ok: false, reasons: [`${url} /info unreadable: ${e.message}`] } };
      log(`watcher indexer ${url}: unreachable (${e.message})`);
    }
  }
  shared.write('capability.json', capability);

  const anyIndexerOk = Object.entries(capability).some(([k, v]) => k.startsWith('watcherIndexer_') && v.verdict?.ok);
  if (!anyIndexerOk) throw new Error('no watcher indexer can serve this swap; nothing was funded');
  if (!capability.xtmSeller.verdict.ok || !capability.tariSeller.verdict.ok) {
    throw new Error('a wallet cannot finish its side of the swap (see capability.json)');
  }

  const xtmKey = await tool('new-key', stores.xtmSeller.path('l2-claim-key.json'));
  const tariKey = await tool('new-key', stores.tariSeller.path('l2-refund-key.json'));
  const tariWallet = await tool('new-wallet', stores.tariSeller.path('l2-wallet.json'));
  const xtmAddr = await completeAddress(wallets.xtmSeller);
  const tariAddr = await completeAddress(wallets.tariSeller);
  const tariOneSided = Buffer.from(tariAddr.one_sided_address);
  const tip = await l1.xtmSeller.tipHeight();
  const terms = {
    version: 1,
    profile: 'sha256-stock-htlc',
    networks: { l1: 'esmeralda', l2: 'esmeralda-ootle-36c5360' },
    swapNonce: randomBytes(32).toString('hex'),
    xtmSeller: {
      l1WalletId: sha256(Buffer.from(xtmAddr.one_sided_address).toString('hex')),
      l2AccountId: xtmKey.public,
      l1ScriptKey: sha256(Buffer.from(xtmAddr.one_sided_address).toString('hex')),
      l2Key: xtmKey.public,
    },
    tariSeller: {
      l1WalletId: sha256(tariOneSided.toString('hex')),
      l2AccountId: tariWallet.account,
      l1ScriptKey: tariOneSided.subarray(34, 66).toString('hex'),
      l2Key: tariKey.public,
    },
    xtmAmountMicro: XTM_MICRO,
    tariAmountMicro: TARI_MICRO,
    lock: { kind: 'sha256', hash: sub.UNBOUND_SHA256_LOCK },
    l1: { kind: 'stock-htlc', refundWindowBlocks: sub.STOCK_WALLET_HTLC_REFUND_BLOCKS },
    fundL1By: tip + 20,
    l2ClaimFeeMicro: L2_CLAIM_FEE,
  };
  sub.validateTerms(terms);
  shared.write('terms.json', terms);
  post({ tariSellerAddress: tariAddr.one_sided_address_base58 });
  for (const role of ROLES) await saveRecord(role, await sub.newSwapRecord(terms, role, new Date().toISOString()));
  log(`swap set up: ${direction}, xtmSeller = ${wallets.xtmSeller}, tariSeller = ${wallets.tariSeller}`);
  return terms;
}

// ---- HTLC registry (R9) -------------------------------------------------------------------------------------

import { createHtlcRegistry } from './htlc-registry.mjs';
const _htlcRegistry = createHtlcRegistry(path.join(runDir, 'htlc-registry'));
function reserveHtlc(outputHashHex, swapNonce) {
  return _htlcRegistry.reserve(outputHashHex, swapNonce);
}

// ---- observation --------------------------------------------------------------------------------------------

async function l1Output(role) {
  const b = readBoard();
  if (!b.outputHashHex) return null;
  const f = facts(role);
  const party = role === 'xtmSeller' ? { role: 'FUNDER', ownFundingTxId: f.l1FundTx, ownSpendTxId: f.l1RefundTx?.id } : { role: 'CLAIMANT', ownSpendTxId: f.l1ClaimTx?.id };
  return l1[role].observeOutput(b.outputHashHex, party);
}

function ownSpecFile(role) {
  return stores[role].exists('escrow-spec.json') ? stores[role].path('escrow-spec.json') : null;
}

async function escrowState(role) {
  const specFile = ownSpecFile(role);
  if (!specFile) return { state: 'absent' };
  const spec = stores[role].read('escrow-spec.json');
  const summary = await tool('spec', specFile);
  const id = `utxo_${'01'.repeat(32)}_${summary.commitmentHex}`;
  const answers = [];
  let validator = null;
  if (VN_RPC) {
    try {
      validator = (await vnRpc('get_substate', { address: id, version: 0 })).status;
      answers.push({ source: 'validator', state: validator });
    } catch (e) {
      validator = `unreachable: ${String(e.message).slice(0, 80)}`;
    }
  }
  let indexer = null;
  try {
    indexer = await tool('escrow-state', specFile);
    answers.push({ source: 'indexer', state: indexer.state === 'Up' || indexer.state === 'Down' ? indexer.state : 'Unknown', verified: Boolean(indexer.verified) });
  } catch (e) {
    indexer = { unreachable: String(e.message).split('\n')[0].slice(0, 80) };
  }
  const state = answers.length === 0 ? 'unknown' : sub.settlementState(answers);
  return { state, validator, indexer, spec, summary, specFile };
}

async function escrowObserved(role, esc) {
  if (!esc.specFile) return null;
  try { return await tool('escrow-observe', esc.specFile); } catch { return null; }
}

const inFlight = (attempt, now, window) => attempt !== undefined && attempt !== null && now < attempt.at + window;
const L1_WINDOW = TIMING.l1MineDelayBlocks + TIMING.reactionBlocks;
const L2_WINDOW = TIMING.l2CommitDelayBlocks + TIMING.reactionBlocks;

async function observe(role, record, tip, epoch, out, esc, obsEscrow) {
  let terms = record.terms;
  const f = facts(role);
  let l1Leg = null;
  if (out && out.kind !== 'ABSENT') {
    const spent = out.kind === 'SPENT';
    if (!spent && !f.lastL1Output) setFacts(role, { lastL1Output: out });
    const seen = spent ? f.lastL1Output : out;
    let v = { ok: false, reasons: ['never observed unspent'] };
    if (seen) {
      if (role === 'tariSeller' && !sub.shaLockIsBound(terms)) {
        const announced = readBoard().announcedHashLockHex;
        if (announced && announced !== seen.hashLockHex) {
          log(`tariSeller: board lock ${announced.slice(0, 12)}… ≠ chain lock ${seen.hashLockHex.slice(0, 12)}…: binding to chain (R1)`);
          setFacts(role, { announcedLockIgnored: announced });
        }
        record = await sub.bindShaLock(record, seen.hashLockHex, new Date().toISOString());
        await saveRecord(role, record);
        terms = record.terms;
      }
      if (sub.shaLockIsBound(terms)) {
        v = sub.verifyObservedL1Output(sub.agreedShaL1Output(terms), {
          scriptHex: '', lockHex: seen.hashLockHex, claimKeyHex: seen.claimPubKeyHex, closeHeight: seen.scriptRefundHeight,
          provenMinimumValue: BigInt(seen.minimumValuePromiseMicro), minedHeight: seen.minedHeight,
        });
      }
      if (v.ok && role === 'tariSeller' && !reserveHtlc(seen.outputHashHex, terms.swapNonce)) {
        v = { ok: false, reasons: ['the HTLC verifies, but it already backs another of this wallet\'s swaps (R9)'] };
      }
    }
    if (!v.ok && role === 'tariSeller' && !f.reportedL1) {
      log(`tariSeller: L1 HTLC does not verify: ${v.reasons.join('; ')}`);
      setFacts(role, { reportedL1: v.reasons });
    }
    l1Leg = {
      confirmations: seen ? tip - seen.minedHeight + 1 : 0,
      verified: v.ok,
      closeHeight: seen?.scriptRefundHeight ?? 0,
      spent,
      myClaimPending: role === 'tariSeller' && !spent && inFlight(f.l1ClaimTx, tip, L1_WINDOW),
      myRefundPending: role === 'xtmSeller' && !spent && inFlight(f.l1RefundTx, tip, L1_WINDOW),
    };
    if (role === 'xtmSeller' && seen && sub.shaLockIsBound(terms) && !stores[role].exists('escrow-spec.json')) {
      stores[role].write('escrow-spec.json', sub.escrowSpec(terms, record.transcriptHash, sub.shaEscrowEpoch(TIMING, seen.scriptRefundHeight)));
    }
  }
  let l2Leg = null;
  if (esc.state !== 'absent' && esc.spec) {
    const agreed = {
      profile: 'sha256-stock-htlc', resource: 'stealth-tari', minimumValue: BigInt(terms.tariAmountMicro),
      unspendableSpendKeyHex: esc.summary.unspendableSpendKeyHex, conditionRootHex: esc.summary.conditionRootHex, escrowEpoch: esc.spec.escrowEpoch,
    };
    if (obsEscrow?.exists && f.escrowFirstSeenEpoch === undefined) setFacts(role, { escrowFirstSeenEpoch: epoch });
    const committedEpoch = facts(role).escrowFirstSeenEpoch ?? Number.MAX_SAFE_INTEGER;
    const verified =
      obsEscrow?.exists && obsEscrow.authKind === 'KeyAndScript'
        ? sub.verifyObservedEscrow(agreed, {
            resource: 'stealth-tari',
            auth: { kind: 'KeyAndScript', spendKeyHex: obsEscrow.spendKeyHex, conditionRootHex: obsEscrow.conditionRootHex },
            provenMinimumValue: BigInt(obsEscrow.amountMicro),
            committedEpoch,
          }).ok
        : esc.state === 'spent';
    l2Leg = {
      confirmations: 1,
      verified: verified && esc.state === 'unspent' ? true : esc.state === 'spent',
      escrowEpoch: esc.spec.escrowEpoch,
      spent: esc.state === 'spent',
      myClaimPending: role === 'xtmSeller' && esc.state !== 'spent' && inFlight(f.l2ClaimTx, tip, L2_WINDOW),
      myRefundPending: role === 'tariSeller' && esc.state !== 'spent' && inFlight(f.l2RefundTx, tip, L2_WINDOW),
      myClaimSeen: role === 'xtmSeller' && Boolean(f.l2ClaimAttempted),
    };
  }
  let secretKnown = role === 'xtmSeller';
  if (role === 'tariSeller' && esc.state === 'spent' && esc.spec) {
    if (!secrets(role).preimage) {
      const stopAt = facts(role).findSpendCheckpoint ?? facts(role).l2FundTx;
      try {
        const spend = await tool('find-spend', esc.summary.commitmentHex, stopAt);
        if (spend.txId && spend.witnessDataHex && sha256(spend.witnessDataHex) === terms.lock.hash) {
          stores[role].write('secrets.json', { preimage: spend.witnessDataHex });
          setFacts(role, { l2ClaimSeenTx: spend.txId });
          log(`tariSeller: read the preimage from the committed escrow claim ${spend.txId.slice(0, 16)}…`);
        } else if (!spend.txId && spend.checkpoint) {
          setFacts(role, { findSpendCheckpoint: spend.checkpoint });
        }
      } catch (e) {
        log(`tariSeller: watcher could not read the indexer this tick (${String(e.message).split('\n')[0].slice(0, 100)})`);
      }
    }
    secretKnown = Boolean(secrets(role).preimage);
  }
  const counterpartyLegClaimed =
    role === 'xtmSeller' ? esc.state === 'spent' && Boolean(f.l2ClaimTx?.id) : out?.kind === 'SPENT' && out.by === 'CLAIM';
  return {
    record,
    observation: {
      now: tip, tipFresh: true, epoch,
      l1: l1Leg, l2: l2Leg,
      secretKnown, presigVerified: false, preimageVerified: false, presigRequestVerified: false,
      counterpartyLegClaimed,
    },
  };
}

// ---- actions ------------------------------------------------------------------------------------------------

async function perform(role, action, record, tip, epoch) {
  const terms = record.terms;
  await assertWritesAuthorized(action);
  switch (action) {
    case 'FUND_L1': {
      const r = await fundL1Htlc(l1.xtmSeller, { address: readBoard().tariSellerAddress, amountMicroRaw: terms.xtmAmountMicro, feePerGramRaw: FEE_PER_GRAM });
      stores[role].write('secrets.json', { preimage: r.preImageHex });
      setFacts(role, { l1FundTx: r.transactionId, outputHashHex: r.outputHashHex });
      post({ outputHashHex: r.outputHashHex, announcedHashLockHex: sha256(r.preImageHex) });
      return `HTLC funded: output ${r.outputHashHex.slice(0, 16)}…, tx ${r.transactionId}`;
    }
    case 'FUND_L2': {
      const seen = facts(role).lastL1Output;
      const E = sub.shaEscrowEpoch(TIMING, seen.scriptRefundHeight);
      if (!stores[role].exists('escrow-spec.json')) stores[role].write('escrow-spec.json', sub.escrowSpec(terms, record.transcriptHash, E));
      setFacts(role, { l2FundAttempt: { at: tip } });
      const r = await tool('fund', stores[role].path('escrow-spec.json'), stores[role].path('l2-wallet.json'), String(E + 10));
      setFacts(role, { l2FundTx: r.txId });
      post({ escrowFundTx: r.txId });
      return `escrow funded at E=${E}: tx ${r.txId.slice(0, 16)}…`;
    }
    case 'BROADCAST_L2_CLAIM': {
      const spec = stores[role].read('escrow-spec.json');
      setFacts(role, { l2ClaimAttempted: true, l2ClaimTx: { id: null, at: tip } });
      const r = await tool('claim-sha', stores[role].path('escrow-spec.json'), secrets(role).preimage, stores[role].path('l2-claim-key.json'), String(sub.shaClaimMaxEpoch(spec.escrowEpoch)), terms.l2ClaimFeeMicro);
      setFacts(role, { l2ClaimTx: { id: r.txId, at: tip } });
      return `escrow claimed (preimage revealed): tx ${r.txId.slice(0, 16)}…`;
    }
    case 'BROADCAST_L1_CLAIM': {
      setFacts(role, { l1ClaimTx: { id: null, at: tip } });
      const r = await claimL1Htlc(l1.tariSeller, { outputHashHex: facts(role).lastL1Output.outputHashHex, preImageHex: secrets(role).preimage, feePerGramRaw: FEE_PER_GRAM });
      setFacts(role, { l1ClaimTx: { id: r.transactionId, at: tip } });
      return `L1 HTLC claimed with the preimage: tx ${r.transactionId}`;
    }
    case 'BROADCAST_L2_REFUND': {
      const spec = stores[role].read('escrow-spec.json');
      setFacts(role, { l2RefundTx: { id: null, at: tip } });
      const maxEpoch = Math.max(spec.escrowEpoch, epoch.consensus, epoch.epoch) + 20;
      const r = await tool('refund', stores[role].path('escrow-spec.json'), stores[role].path('l2-refund-key.json'), String(maxEpoch), terms.l2ClaimFeeMicro);
      setFacts(role, { l2RefundTx: { id: r.txId, at: tip } });
      return `escrow refunded: tx ${r.txId.slice(0, 16)}…`;
    }
    case 'BROADCAST_L1_REFUND': {
      setFacts(role, { l1RefundTx: { id: null, at: tip } });
      const out = facts(role).lastL1Output?.outputHashHex ?? facts(role).outputHashHex;
      const r = await refundL1Htlc(l1.xtmSeller, { outputHashHex: out, feePerGramRaw: FEE_PER_GRAM });
      setFacts(role, { l1RefundTx: { id: r.transactionId, at: tip } });
      return `L1 HTLC refunded: tx ${r.transactionId}`;
    }
    default:
      throw new Error(`unexpected action ${action}`);
  }
}

function writeSession(role, record, observation) {
  const view = sub.describeSubmarineSession({ record, observation, timing: TIMING, l1BlockSeconds: 120, l1FeePerGram: FEE_PER_GRAM, l1AmountPublic: false });
  stores[role].write('session.json', { schema: 'shadow-swap/submarine-session-view/v1', writtenAt: new Date().toISOString(), network: NETWORK, transcriptHash: record.transcriptHash, view });
  return view;
}

async function approved(role, action, view) {
  const next = view.next?.action === action ? view.next : { label: action, explanation: '', disclosures: [], irreversible: false };
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(`\n${role}: ${next.label}${next.irreversible ? ' (cannot be undone once broadcast)' : ''}\n  ${next.explanation}`);
    if (next.disclosures.length) console.log(`  Becomes public: ${next.disclosures.join('; ')}`);
    for (const f of view.fees ?? []) console.log(`  ${f.label}: ${f.value}`);
    return (await rl.question('Approve? Type "yes" to approve: ')).trim() === 'yes';
  } finally {
    rl.close();
  }
}

// ---- tick ---------------------------------------------------------------------------------------------------

async function tick() {
  const epoch = await epochView();
  if (!epoch.ready) {
    log(`Ootle consensus at epoch ${epoch.consensus}, epoch manager at ${epoch.manager}: waiting before acting`);
    await sleep(30_000);
    return { acted: false, waited: true };
  }
  let acted = false;
  for (const role of ROLES) {
    const tip = await l1[role].tipHeight();
    const out = await l1Output(role);
    const esc = await escrowState(role);
    const obs = await escrowObserved(role, esc);
    let record = await loadRecord(role);
    const o = await observe(role, record, tip, epoch.epoch, out, esc, obs);
    record = o.record;
    const fa = facts(role).l2FundAttempt;
    if (role === 'tariSeller' && record.journal.l2FundingBroadcast && !facts(role).l2FundTx && fa && tip >= fa.at + L2_WINDOW && esc.validator === 'DoesNotExist') {
      record = sub.recordFundL2NotLanded(record, { escrowState: 'DoesNotExist', why: 'commit-window-passed' }, new Date().toISOString());
      await saveRecord(role, record);
      setFacts(role, { l2FundAttempt: null, l2FundRetries: (facts(role).l2FundRetries ?? 0) + 1 });
      log(`tariSeller: the escrow funding did not land; funding may be retried`);
    }
    const view = writeSession(role, record, o.observation);
    if (WRITES_BLOCKED) {
      const actions = sub.decideSubmarineActions({ profile: record.profile, role, timing: TIMING, journal: record.journal, observation: o.observation, fundL1By: record.terms.fundL1By });
      if (actions.length > 0) log(`${role} [h${tip} e${epoch.epoch}] would act: ${actions.join(', ')} (writes blocked — read-only)`);
      continue;
    }
    const actions = sub.decideSubmarineActions({ profile: record.profile, role, timing: TIMING, journal: record.journal, observation: o.observation, fundL1By: record.terms.fundL1By });
    for (const action of actions) {
      if (action === 'BROADCAST_L2_REFUND' && epoch.consensus < (stores[role].read('escrow-spec.json')?.escrowEpoch ?? 0)) {
        log(`${role}: refund allowed from epoch ${stores[role].read('escrow-spec.json').escrowEpoch}; waiting for consensus (at ${epoch.consensus})`);
        continue;
      }
      if (!(await approved(role, action, view))) continue;
      record = sub.recordIntent(record, action, new Date().toISOString());
      await saveRecord(role, record);
      try {
        const what = await perform(role, action, record, tip, epoch);
        record = sub.recordAcknowledged(record, action, new Date().toISOString());
        if (action === 'FUND_L1') record = await sub.bindShaLock(record, sha256(secrets(role).preimage), new Date().toISOString());
        await saveRecord(role, record);
        log(`[h${tip} e${epoch.epoch}] ${role} ${action}: ${what}`);
        acted = true;
      } catch (e) {
        log(`[h${tip} e${epoch.epoch}] ${role} ${action} failed: ${(String(e.stderr ?? '').split('\n').find((l) => l.startsWith('FAILED')) ?? String(e.message ?? e).split('\n')[0]).slice(0, 400)}`);
      }
      if (stopAfter === action) return { acted, stop: true };
    }
  }
  return { acted };
}

async function settled() {
  const out = await l1Output('tariSeller');
  const esc = await escrowState('tariSeller');
  const l1Done = out?.kind === 'SPENT' && out.confirmations >= TIMING.l1FinalityConfirmations;
  if (l1Done && (esc.state === 'spent' || (esc.state === 'absent' && !stores.tariSeller.exists('escrow-spec.json')))) return 'settled';
  return null;
}

async function finish(done, outcome) {
  const out = await l1Output('tariSeller').catch(() => null);
  const esc = await escrowState('tariSeller').catch((e) => ({ state: `unreadable: ${e.message}` }));
  const fx = facts('xtmSeller'), ft = facts('tariSeller');
  const terms = shared.read('terms.json', null);
  const summary = {
    direction, network: NETWORK, outcome, settled: done && outcome === 'settled',
    capability: Object.fromEntries(Object.entries(shared.read('capability.json', {})).map(([k, v]) => [k, { wallet: v.wallet, version: v.probe?.version ?? v.info?.version, ok: v.verdict?.ok, reasons: v.verdict?.reasons }])),
    lock: terms ? { xtmSellerBound: (await loadRecord('xtmSeller').catch(() => null))?.terms.lock.hash ?? null, tariSellerBound: (await loadRecord('tariSeller').catch(() => null))?.terms.lock.hash ?? null, announcedOnBoard: readBoard().announcedHashLockHex ?? null } : null,
    l1: out ? { output: readBoard().outputHashHex, state: out.kind, spentBy: out.by ?? null } : null,
    l2: { escrow: esc.state, validator: esc.validator ?? null, indexerProof: esc.indexer ?? null, escrowEpoch: esc.spec?.escrowEpoch ?? null },
    l1Txs: { fund: fx.l1FundTx ?? null, claim: ft.l1ClaimTx?.id ?? null, refund: fx.l1RefundTx?.id ?? null },
    l2Txs: { fund: ft.l2FundTx ?? null, claim: fx.l2ClaimTx?.id ?? null, refund: ft.l2RefundTx?.id ?? null, fundRetries: ft.l2FundRetries ?? 0 },
    writesWereBlocked: WRITES_BLOCKED,
  };
  shared.write('summary.json', summary);
  log('summary', JSON.stringify(summary, null, 2));
  l1.xtmSeller.close();
  l1.tariSeller.close();
}

async function main() {
  checkGate();
  const terms = await setup();
  if (terms === null && WRITES_BLOCKED) {
    log('Exiting: read-only; nothing was submitted.');
    l1.xtmSeller.close(); l1.tariSeller.close();
    return;
  }
  for (let n = 0; n < maxTicks; n++) {
    let t;
    try { t = await tick(); } catch (e) {
      log(`tick failed (${String(e.message ?? e).split('\n')[0].slice(0, 160)}); retrying in 30s`);
      await sleep(30_000); continue;
    }
    if (t.stop) { log(`stopping after ${stopAfter}; run again to resume`); return finish(false, 'stopped'); }
    const s = await settled();
    if (s) return finish(true, s);
    if (t.waited) continue;
    // Esmeralda: ~120s / block. Poll every 60s to stay responsive without hammering the network.
    await sleep(60_000);
  }
  return finish(false, 'max-ticks');
}

main().catch((e) => { log(`fatal: ${e.message ?? e}`); process.exit(1); });
