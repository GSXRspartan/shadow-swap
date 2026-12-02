// Cross-layer submarine swaps between a running Minotari LocalNet and a running Ootle LocalNet, driven by Shadow Swap's
// own protocol implementation (@tari-ootle/protocol-client/submarine): both parties run `decideSubmarineActions` over a
// write-ahead journal, verify the counterparty's leg with `verifyObservedL1Output` / `verifyObservedEscrow`, and act
// through real ports — Minotari console wallets over loopback gRPC (the L1 companion) and the Ootle leg through
// `ootle-submarine-localnet step …` (upstream crates). Every outcome is confirmed on each network separately.
//
// The two parties share NOTHING but the agreed terms and a public "board" of unauthenticated messages (the HTLC's output
// hash, an announced lock, the escrow funding transaction). Each keeps its own durable state (store.mjs) in its own
// directory, derives everything it relies on from its own terms and its own reads of the two chains, and treats the
// board as a hint: a party that believed the board could be cheated (review finding R1, regression scenario
// `xtm-lies-lock`).
//
// Disposable keys and coins on isolated local networks only. Nothing here can reach a public network: the companion
// refuses non-loopback addresses, the Ootle tool refuses any network but LocalNet, and the wallet capability check
// requires the wallets to be on localnet.
//
//   node cross-layer.mjs <run-dir> [--direction XTM_TO_TARI|TARI_TO_XTM] [--pair A,B]
//        [--scenario complete|xtm-abandons|xtm-lies-lock|xtm-reuses-htlc] [--reuse-from <run-dir>]
//        [--stop-after <ACTION>] [--idle-step <n>] [--external-miner] [--max-ticks <n>]
//        [--ignore-capability] [--capability-only] [--approve prompt|auto-localnet]
// Every action that moves funds or reveals the secret is shown and approved first (--approve prompt, the default,
// asks on the terminal); the scripted local qualification passes --approve auto-localnet, which is refused unless both
// wallets report the LocalNet network. Each party's view (`describeSubmarineSession`) is written to
// <run-dir>/<role>/session.json after every look at the chains; the app's submarine panel opens it.
// Re-running with the same <run-dir> resumes from the journals and the chains.
//
// Environment: L1_WORK (minotari-localnet.sh's WORK), OOTLE_TOOL (path to ootle-submarine-localnet),
// INDEXER (default http://127.0.0.1:18300), VN_RPC (default http://127.0.0.1:18200/json_rpc),
// ATTEST_LOCAL_AMOUNT_PROMISE=1 when the console wallets carry tools/minotari-mvp-patch (localnet only).

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { promisify } from 'node:util';
import { createCompanion, loadServices, requireLoopback } from '../l1-companion/companion.mjs';
import { createStore } from './store.mjs';

const require = createRequire(import.meta.url);
const sub = require('../../packages/protocol-client/dist/submarine/index.js');
const { fundL1Htlc, claimL1Htlc, refundL1Htlc } = require('../../packages/protocol-client/dist/index.js');
const grpc = createRequire(new URL('../l1-companion/package.json', import.meta.url))('@grpc/grpc-js');
const run = promisify(execFile);
const HERE = path.dirname(new URL(import.meta.url).pathname);

const INDEXER = process.env.INDEXER ?? 'http://127.0.0.1:18300';
const VN_RPC = process.env.VN_RPC ?? 'http://127.0.0.1:18200/json_rpc';
const TOOL = process.env.OOTLE_TOOL;
const L1_WORK = process.env.L1_WORK;
if (!TOOL || !L1_WORK) throw new Error('set OOTLE_TOOL and L1_WORK');

// LocalNet timing (L1 blocks). Ootle epochs come from Minotari (hybrid oracle): vn_epoch_length 10, devnet
// base_layer_confirmations 3 (LocalNet uses the devnet constants). Every other bound is what this orchestrator guarantees: with its own miner it mines one
// block per tick and every party acts every tick; with --external-miner the block interval is longer than a tick.
const TIMING = sub.SUBMARINE_TIMING.localnet;
const FEE_PER_GRAM = '5';
const XTM_MICRO = '2000000';
const TARI_MICRO = '10000000';
const L2_CLAIM_FEE = '20000';

const args = process.argv.slice(2);
const runDir = path.resolve(args[0] ?? 'run');
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i === -1 ? dflt : args[i + 1];
};
const flag = (name) => args.includes(name);
const direction = opt('--direction', 'XTM_TO_TARI');
const scenario = opt('--scenario', 'complete');
const stopAfter = opt('--stop-after', null);
// Blocks mined on a tick where nobody acted. 2 keeps every party inside its reaction bound. Larger steps are only for
// stretches where no deadline-bound action can be pending (the abandon scenarios once only refunds remain).
const idleStep = Number(opt('--idle-step', '2'));
const externalMiner = flag('--external-miner');
const maxTicks = Number(opt('--max-ticks', '2000'));
const [first, second] = opt('--pair', 'A,B').split(',');
const approveMode = opt('--approve', 'prompt');
if (!['prompt', 'auto-localnet'].includes(approveMode)) throw new Error('--approve is prompt or auto-localnet');

const log = (...m) => console.log(new Date().toISOString().slice(11, 19), `[${path.basename(runDir)}]`, ...m);
const sha256 = (hex) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- state: one store per party, and the public board ------------------------------------------------------------------

const ROLES = ['xtmSeller', 'tariSeller'];
const stores = { xtmSeller: createStore(path.join(runDir, 'xtmSeller')), tariSeller: createStore(path.join(runDir, 'tariSeller')) };
const board = createStore(path.join(runDir, 'board')); // unauthenticated messages between the parties
const shared = createStore(runDir); // the agreed terms and the run's summary

const facts = (role) => stores[role].read('facts.json', {});
const setFacts = (role, patch) => stores[role].write('facts.json', { ...facts(role), ...patch });
const secrets = (role) => stores[role].read('secrets.json', {}); // never part of a record
const loadRecord = (role) => sub.parseSwapRecord(JSON.stringify(stores[role].read('record.json')));
async function saveRecord(role, record) {
  stores[role].write('record.json', JSON.parse(sub.serializeSwapRecord(record, Object.values(secrets(role)))));
}
const post = (patch) => board.write('board.json', { ...board.read('board.json', {}), ...patch });
const readBoard = () => board.read('board.json', {});

// ---- ports --------------------------------------------------------------------------------------------------------------

async function tool(...a) {
  const { stdout } = await run(TOOL, [INDEXER, 'step', ...a], { maxBuffer: 1 << 24 });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}
async function mine(n = 1, who = 'A') {
  await run(path.join(HERE, 'minotari-localnet.sh'), ['mine', String(n), who], { env: { ...process.env, WORK: L1_WORK } });
}
async function vnRpc(method, params = {}) {
  const r = await fetch(VN_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}
/**
 * The epoch views that matter, measured on this network: the validator's epoch MANAGER follows L1 at once, but its
 * CONSENSUS worker can lag it by many epochs (after a restart it replays them one at a time), and an indexer can lead
 * consensus. Decisions take the highest (`assessEpoch`); transactions are only submitted once consensus has caught up.
 * The indexer is optional here: an unreachable one never stops a decision the validator can answer (finding R4).
 */
async function epochView() {
  const consensus = Number((await vnRpc('get_consensus_status')).epoch);
  const manager = Number((await vnRpc('get_epoch_manager_stats')).current_epoch);
  let indexer = null;
  try {
    indexer = Number((await (await fetch(`${INDEXER}/network`, { signal: AbortSignal.timeout(10_000) })).json()).epoch);
  } catch {
    indexer = null;
  }
  const views = [consensus, manager, ...(Number.isSafeInteger(indexer) ? [indexer] : [])];
  return { ...sub.assessEpoch(views), consensus, manager, indexer, ready: consensus >= manager - 1 };
}
async function completeAddress(grpcAddr) {
  const { Wallet } = loadServices();
  const w = new Wallet(requireLoopback(grpcAddr), grpc.credentials.createInsecure());
  return new Promise((res, rej) =>
    w.GetCompleteAddress({}, { deadline: Date.now() + 30_000 }, (e, r) => (w.close(), e ? rej(e) : res(r))),
  );
}

// ---- parties ---------------------------------------------------------------------------------------------------------

const WALLETS = { A: '127.0.0.1:18143', B: '127.0.0.1:18153', C: '127.0.0.1:18163', D: '127.0.0.1:18173' };
const roles = direction === 'XTM_TO_TARI' ? { xtmSeller: first, tariSeller: second } : { xtmSeller: second, tariSeller: first };
const l1 = { xtmSeller: createCompanion({ walletAddress: WALLETS[roles.xtmSeller] }), tariSeller: createCompanion({ walletAddress: WALLETS[roles.tariSeller] }) };

/** Before any funding step is offered: can each party's wallet finish its side? (Phase 2: capability detection.) */
async function capabilityCheck() {
  const policy = { network: 'localnet', amountPromisingVersions: [], localBuildAttestedAmountPromise: process.env.ATTEST_LOCAL_AMOUNT_PROMISE === '1' };
  const out = {};
  for (const role of ROLES) {
    const probe = await l1[role].probeHtlcCapabilities();
    out[role] = { wallet: roles[role], probe, verdict: sub.assessL1WalletCapability(role, probe, policy) };
    log(`capability ${role} (wallet ${roles[role]} ${probe.version}): ${out[role].verdict.ok ? 'OK' : `REFUSED: ${out[role].verdict.reasons.join('; ')}`}`);
  }
  return out;
}

async function setup() {
  if (shared.exists('terms.json')) return shared.read('terms.json');
  const capability = await capabilityCheck();
  shared.write('capability.json', capability);
  // The tariSeller's watcher reads the preimage from the indexer: it must keep the claim for the whole HTLC window.
  try {
    const info = await (await fetch(`${INDEXER}/info`, { signal: AbortSignal.timeout(10_000) })).json();
    const verdict = sub.assessWatcherIndexer(info, { l1BlocksPerEpoch: TIMING.l1BlocksPerEpoch, refundWindowBlocks: sub.STOCK_WALLET_HTLC_REFUND_BLOCKS, network: 'localnet' });
    capability.watcherIndexer = { info: { version: info.version, network: info.network, transaction_retention_epochs: info.transaction_retention_epochs, index_gossiped_transactions: info.index_gossiped_transactions, verify_substate_proofs: info.verify_substate_proofs }, verdict };
    log(`watcher indexer: ${verdict.ok ? 'OK' : `REFUSED: ${verdict.reasons.join('; ')}`}`);
  } catch (e) {
    capability.watcherIndexer = { verdict: { ok: false, reasons: [`indexer /info unreadable: ${e.message}`] } };
  }
  shared.write('capability.json', capability);
  if (flag('--capability-only')) return null;
  if (!capability.watcherIndexer.verdict.ok && !flag('--ignore-capability')) throw new Error('the watcher indexer cannot serve this swap; nothing was funded');
  if (!capability.xtmSeller.verdict.ok || !capability.tariSeller.verdict.ok) {
    if (!flag('--ignore-capability')) throw new Error('a wallet cannot finish its side of the swap; nothing was funded (see capability.json)');
    log('--ignore-capability: continuing although the check refused (a negative test of what the counterparty then does)');
  }
  const xtmKey = await tool('new-key', stores.xtmSeller.path('l2-claim-key.json'));
  const tariKey = await tool('new-key', stores.tariSeller.path('l2-refund-key.json'));
  const tariWallet = await tool('new-wallet', stores.tariSeller.path('l2-wallet.json'));
  const xtmAddr = await completeAddress(WALLETS[roles.xtmSeller]);
  const tariAddr = await completeAddress(WALLETS[roles.tariSeller]);
  const tariOneSided = Buffer.from(tariAddr.one_sided_address);
  const tip = await l1.xtmSeller.tipHeight();
  const terms = {
    version: 1,
    profile: 'sha256-stock-htlc',
    networks: { l1: 'localnet', l2: 'localnet-ootle-36c5360' },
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
      // The stock HTLC's claim branch pays the recipient address's public spend key.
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
  log(`swap set up: ${direction}, xtmSeller = wallet ${roles.xtmSeller}, tariSeller = wallet ${roles.tariSeller}, scenario ${scenario}`);
  return terms;
}

// ---- the tariSeller's HTLC registry: one HTLC backs one swap -----------------------------------------------------------
// Review finding R9: verification alone checks an HTLC's amount, claim key, lock and refund window — all of which an
// earlier HTLC between the same parties for the same amounts also satisfies. A dishonest xtmSeller could point two
// swaps at one HTLC and collect two escrows against one claimable output. The tariSeller therefore reserves every HTLC
// it relies on, across all of its swaps, by exclusive creation (atomic: two concurrent swaps cannot both win).
function reserveHtlc(outputHashHex, swapNonce) {
  const dir = path.join(L1_WORK, 'htlc-registry', roles.tariSeller);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, outputHashHex.toLowerCase());
  try {
    fs.writeFileSync(file, swapNonce, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    return fs.readFileSync(file, 'utf8') === swapNonce;
  }
}

// ---- observation -------------------------------------------------------------------------------------------------------

async function l1Output(role) {
  const b = readBoard();
  if (!b.outputHashHex) return null;
  const f = facts(role);
  const party = role === 'xtmSeller' ? { role: 'FUNDER', ownFundingTxId: f.l1FundTx, ownSpendTxId: f.l1RefundTx?.id } : { role: 'CLAIMANT', ownSpendTxId: f.l1ClaimTx?.id };
  return l1[role].observeOutput(b.outputHashHex, party);
}

/** The escrow THIS party expects: its own spec, from its own terms and the HTLC refund height it read itself. */
function ownSpecFile(role) {
  return stores[role].exists('escrow-spec.json') ? stores[role].path('escrow-spec.json') : null;
}

/** Validator first (committed state, authoritative); the indexer's proof-verified answer when it can be had. */
async function escrowState(role) {
  const specFile = ownSpecFile(role);
  if (!specFile) return { state: 'absent' };
  const spec = stores[role].read('escrow-spec.json');
  const summary = await tool('spec', specFile);
  const id = `utxo_${'01'.repeat(32)}_${summary.commitmentHex}`;
  const answers = [];
  let validator = null;
  try {
    validator = (await vnRpc('get_substate', { address: id, version: 0 })).status;
    answers.push({ source: 'validator', state: validator });
  } catch (e) {
    validator = `unreachable: ${String(e.message).slice(0, 80)}`;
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
  try {
    return await tool('escrow-observe', esc.specFile);
  } catch {
    return null; // indexer unreachable: the escrow stays unverified this tick, nothing is decided on it
  }
}

/** Is an attempt still within the window the timing model gives it to land? */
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
      // R1: the tariSeller binds its lock to the hash the HTLC ON CHAIN carries, never to what the board announces.
      if (role === 'tariSeller' && !sub.shaLockIsBound(terms)) {
        const announced = readBoard().announcedHashLockHex;
        if (announced && announced !== seen.hashLockHex) {
          log(`tariSeller: the board announces lock ${announced.slice(0, 12)}…, the HTLC on chain locks on ${seen.hashLockHex.slice(0, 12)}…: binding to the chain`);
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
      // R9: an HTLC this tariSeller already relies on for another swap is not this swap's HTLC.
      if (v.ok && role === 'tariSeller' && !reserveHtlc(seen.outputHashHex, terms.swapNonce)) {
        v = { ok: false, reasons: ['the HTLC verifies, but it already backs another of this wallet\'s swaps'] };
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
    // The xtmSeller derives the escrow it expects itself, as soon as its own HTLC is on chain (R8).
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
    // R7: the epoch the escrow was committed in is bounded by this party's OWN first sight of it, never by a message.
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
      // Once a claim was ATTEMPTED the preimage may be public, whether or not the attempt reported back.
      myClaimSeen: role === 'xtmSeller' && Boolean(f.l2ClaimAttempted),
    };
  }
  let secretKnown = role === 'xtmSeller';
  if (role === 'tariSeller' && esc.state === 'spent' && esc.spec) {
    if (!secrets(role).preimage) {
      // R5: page back from the newest transaction to a persisted checkpoint (initially the escrow's own funding).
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
      now: tip,
      tipFresh: true, // one local node: the only source, and authoritative for its own chain
      epoch,
      l1: l1Leg,
      l2: l2Leg,
      secretKnown,
      presigVerified: false,
      preimageVerified: false,
      presigRequestVerified: false,
      counterpartyLegClaimed,
    },
  };
}

// ---- actions ------------------------------------------------------------------------------------------------------------

async function perform(role, action, record, tip, epoch) {
  const terms = record.terms;
  switch (action) {
    case 'FUND_L1': {
      if (scenario === 'xtm-reuses-htlc') {
        // The adversary funds nothing and points this swap at the HTLC of an earlier swap with the same counterparty.
        const other = createStore(path.join(path.resolve(opt('--reuse-from')), 'board')).read('board.json');
        const otherSecret = createStore(path.join(path.resolve(opt('--reuse-from')), 'xtmSeller')).read('secrets.json');
        stores[role].write('secrets.json', { preimage: otherSecret.preimage });
        setFacts(role, { l1FundTx: null, reusedFrom: other.outputHashHex });
        post({ outputHashHex: other.outputHashHex });
        return `ADVERSARY: no HTLC funded; the board points at ${other.outputHashHex.slice(0, 16)}… from another swap`;
      }
      const r = await fundL1Htlc(l1.xtmSeller, { address: readBoard().tariSellerAddress, amountMicroRaw: terms.xtmAmountMicro, feePerGramRaw: FEE_PER_GRAM });
      // R10: a crash between the wallet's send and this write loses the output hash; the XTM is still refundable from
      // the wallet's own history at the refund height, and the tariSeller never funds against an HTLC it never saw.
      stores[role].write('secrets.json', { preimage: r.preImageHex });
      setFacts(role, { l1FundTx: r.transactionId, outputHashHex: r.outputHashHex });
      let announced = sha256(r.preImageHex);
      if (scenario === 'xtm-lies-lock') {
        const decoy = randomBytes(32).toString('hex');
        stores[role].write('secrets.json', { preimage: r.preImageHex, decoy });
        announced = sha256(decoy);
      }
      post({ outputHashHex: r.outputHashHex, announcedHashLockHex: announced });
      return `HTLC funded: output ${r.outputHashHex.slice(0, 16)}…, tx ${r.transactionId}`;
    }
    case 'FUND_L2': {
      const seen = facts(role).lastL1Output;
      const E = sub.shaEscrowEpoch(TIMING, seen.scriptRefundHeight);
      // R3: write-ahead. The spec (and with it the escrow's deterministic id) is durable BEFORE the funding leaves, so a
      // crash after submission still finds and watches the escrow.
      if (!stores[role].exists('escrow-spec.json')) stores[role].write('escrow-spec.json', sub.escrowSpec(terms, record.transcriptHash, E));
      setFacts(role, { l2FundAttempt: { at: tip } });
      const r = await tool('fund', stores[role].path('escrow-spec.json'), stores[role].path('l2-wallet.json'), String(E + 10));
      setFacts(role, { l2FundTx: r.txId });
      post({ escrowFundTx: r.txId });
      return `escrow funded at E = ${E}: tx ${r.txId.slice(0, 16)}…`;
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
      // R17: the refund has no deadline, so its expiry is pinned from the epoch it is SENT in (the validators' consensus
      // epoch), never from E: a party back long after E (e.g. ~90 epochs) must still be able to refund.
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

/** The party's view, as the app shows it: written after every look at the chains. Nothing secret is in it. */
function writeSession(role, record, observation) {
  const view = sub.describeSubmarineSession({ record, observation, timing: TIMING, l1BlockSeconds: externalMiner ? 8 : 5, l1FeePerGram: FEE_PER_GRAM, l1AmountPublic: true });
  stores[role].write('session.json', { schema: 'shadow-swap/submarine-session-view/v1', writtenAt: new Date().toISOString(), network: 'localnet', transcriptHash: record.transcriptHash, view });
  return view;
}

/** Explicit approval of each action. auto-localnet only when both wallets were found on LocalNet. */
async function approved(role, action, view) {
  const next = view.next?.action === action ? view.next : { label: action, explanation: '', disclosures: [], irreversible: false };
  if (approveMode === 'auto-localnet') {
    const cap = shared.read('capability.json', {});
    const local = ROLES.every((r) => cap[r]?.probe?.networkByte === sub.MINOTARI_NETWORK_BYTES.localnet);
    if (!local) throw new Error('--approve auto-localnet is refused: a wallet is not on LocalNet');
    log(`${role}: approved (auto-localnet) ${next.label}${next.disclosures.length ? ` — public: ${next.disclosures.join('; ')}` : ''}`);
    return true;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(`\n${role}: ${next.label}${next.irreversible ? ' (cannot be undone once broadcast)' : ''}\n  ${next.explanation}`);
    if (next.disclosures.length) console.log(`  Becomes public: ${next.disclosures.join('; ')}`);
    for (const f of view.fees) console.log(`  ${f.label}: ${f.value}`);
    return (await rl.question('Approve? Type "yes" to approve: ')).trim() === 'yes';
  } finally {
    rl.close();
  }
}

/** The dishonest xtmSeller of `xtm-lies-lock`: tries to take the escrow with the decoy preimage it announced. */
async function liarAttempt(esc, tip) {
  const f = facts('xtmSeller');
  if (f.decoyAttempt || esc.state !== 'unspent') return;
  setFacts('xtmSeller', { decoyAttempt: 'pending' });
  try {
    const r = await tool('claim-sha', esc.specFile, secrets('xtmSeller').decoy, stores.xtmSeller.path('l2-claim-key.json'), String(sub.shaClaimMaxEpoch(esc.spec.escrowEpoch)), L2_CLAIM_FEE);
    setFacts('xtmSeller', { decoyAttempt: { committed: r.txId } });
    log(`ADVERSARY: escrow claimed with the decoy preimage (THIS WOULD BE A LOSS): ${r.txId}`);
  } catch (e) {
    const why = String(e.stderr ?? e.message).split('\n').filter((l) => /FAILED|did not commit|Reject/.test(l)).join(' ').slice(0, 300);
    setFacts('xtmSeller', { decoyAttempt: { refused: why, at: tip } });
    log(`ADVERSARY: claiming the escrow with the decoy preimage was refused by Ootle: ${why}`);
  }
}

// ---- the run --------------------------------------------------------------------------------------------------------------

async function tick() {
  const epoch = await epochView();
  if (!epoch.ready) {
    log(`Ootle consensus at epoch ${epoch.consensus}, epoch manager at ${epoch.manager}: waiting for it to catch up before acting`);
    await sleep(5000);
    return { acted: false, waited: true };
  }
  let acted = false;
  for (const role of ROLES) {
    const tip = await l1[role].tipHeight();
    const out = await l1Output(role);
    const esc = await escrowState(role);
    const obs = await escrowObserved(role, esc);
    if (role === 'xtmSeller' && scenario === 'xtm-lies-lock' && esc.state === 'unspent' && obs?.exists) await liarAttempt(esc, tip);
    const abandoning =
      role === 'xtmSeller' && ['xtm-abandons', 'xtm-lies-lock', 'xtm-reuses-htlc'].includes(scenario) && esc.state !== 'absent' &&
      out?.kind !== 'SPENT' && tip < (facts('xtmSeller').lastL1Output?.scriptRefundHeight ?? Infinity);
    if (abandoning) continue; // walks away once the escrow exists, and only returns for its own refund
    let record = await loadRecord(role);
    const o = await observe(role, record, tip, epoch.epoch, out, esc, obs);
    record = o.record;
    // An escrow funding that never landed (the escrow's deterministic id is still absent at the validator once its
    // commit window has passed) is re-opened, so funding can be retried while it is still useful.
    const fa = facts(role).l2FundAttempt;
    if (role === 'tariSeller' && record.journal.l2FundingBroadcast && !facts(role).l2FundTx && fa && tip >= fa.at + L2_WINDOW && esc.validator === 'DoesNotExist') {
      record = sub.recordFundL2NotLanded(record, { escrowState: 'DoesNotExist', why: 'commit-window-passed' }, new Date().toISOString());
      await saveRecord(role, record);
      setFacts(role, { l2FundAttempt: null, l2FundRetries: (facts(role).l2FundRetries ?? 0) + 1 });
      log(`tariSeller: the escrow funding did not land (validator: DoesNotExist after ${L2_WINDOW} blocks); funding may be retried`);
    }
    const view = writeSession(role, record, o.observation);
    const actions = sub.decideSubmarineActions({ profile: record.profile, role, timing: TIMING, journal: record.journal, observation: o.observation, fundL1By: record.terms.fundL1By });
    for (const action of actions) {
      // R16: a refund's AfterEpoch(E) leaf is judged at the epoch the validators pin the transaction to (consensus),
      // which can trail the highest view the decision uses; submitted early it is refused (safely) and only waits for
      // its retry window. Wait for consensus to reach E instead.
      if (action === 'BROADCAST_L2_REFUND' && epoch.consensus < (stores[role].read('escrow-spec.json')?.escrowEpoch ?? 0)) {
        log(`${role}: refund allowed from epoch ${stores[role].read('escrow-spec.json').escrowEpoch}; waiting for consensus (at ${epoch.consensus}) to reach it`);
        continue;
      }
      if (!(await approved(role, action, view))) continue; // offered again on the next look, while it is still allowed
      record = sub.recordIntent(record, action, new Date().toISOString());
      await saveRecord(role, record);
      try {
        const what = await perform(role, action, record, tip, epoch);
        record = sub.recordAcknowledged(record, action, new Date().toISOString());
        if (action === 'FUND_L1') {
          // The xtmSeller binds to its OWN wallet's preimage; the tariSeller binds independently, from chain.
          record = await sub.bindShaLock(record, sha256(secrets(role).preimage), new Date().toISOString());
        }
        await saveRecord(role, record);
        log(`[h${tip} e${epoch.epoch}] ${role} ${action}: ${what}`);
        acted = true;
      } catch (e) {
        log(`[h${tip} e${epoch.epoch}] ${role} ${action} failed (the journal decides what happens next): ${(String(e.stderr ?? '').split('\n').find((l) => l.startsWith('FAILED')) ?? String(e.message ?? e).split('\n')[0]).slice(0, 400)}`);
      }
      if (stopAfter === action) return { acted, stop: true };
    }
  }
  return { acted };
}

async function main() {
  const terms = await setup();
  if (terms === null) return finish(false, 'capability-only');
  for (let n = 0; n < maxTicks; n++) {
    let t;
    try {
      t = await tick();
    } catch (e) {
      // A node or tool that cannot be read this tick is not a decision: wait and look again.
      log(`tick could not complete (${String(e.message ?? e).split('\n')[0].slice(0, 160)}); retrying`);
      await sleep(5000);
      continue;
    }
    if (t.stop) {
      log(`stopping after ${stopAfter} (journal saved); run again to resume`);
      return finish(false, 'stopped');
    }
    const s = await settled();
    if (s) return finish(true, s);
    if (t.waited) continue;
    if (externalMiner) await sleep(3000);
    else await mine(t.acted ? 1 : idleStep, 'A');
  }
  return finish(false, 'max-ticks');
}

/** Done when the L1 HTLC is spent and final and the escrow is spent (or was never created, if nobody ever funded it). */
async function settled() {
  const out = await l1Output('tariSeller');
  const esc = await escrowState('tariSeller');
  const l1Done = out?.kind === 'SPENT' && out.confirmations >= TIMING.l1FinalityConfirmations;
  // The reuse attack ends as soon as the tariSeller refuses; if this swap won the HTLC reservation it runs to the end.
  if (scenario === 'xtm-reuses-htlc' && facts('tariSeller').reportedL1 && !stores.tariSeller.exists('escrow-spec.json')) return 'refused';
  if (l1Done && (esc.state === 'spent' || (esc.state === 'absent' && !stores.tariSeller.exists('escrow-spec.json')))) return 'settled';
  return null;
}

async function finish(done, outcome) {
  const out = await l1Output('tariSeller').catch(() => null);
  const esc = await escrowState('tariSeller').catch((e) => ({ state: `unreadable: ${e.message}` }));
  const fx = facts('xtmSeller');
  const ft = facts('tariSeller');
  const terms = shared.read('terms.json', null);
  const summary = {
    direction,
    scenario,
    pair: { xtmSeller: roles.xtmSeller, tariSeller: roles.tariSeller },
    outcome,
    settled: done && outcome === 'settled',
    capability: Object.fromEntries(Object.entries(shared.read('capability.json', {})).map(([k, v]) => [k, { wallet: v.wallet, version: v.probe?.version ?? v.info?.version, ok: v.verdict?.ok, reasons: v.verdict?.reasons, amountPromise: v.verdict?.facts?.amountPromise }])),
    lock: terms ? { xtmSellerBound: (await loadRecord('xtmSeller').catch(() => null))?.terms.lock.hash ?? null, tariSellerBound: (await loadRecord('tariSeller').catch(() => null))?.terms.lock.hash ?? null, announcedOnBoard: readBoard().announcedHashLockHex ?? null } : null,
    l1: out ? { output: readBoard().outputHashHex, state: out.kind, spentBy: out.by ?? null, confirmations: out.confirmations ?? null } : null,
    l2: { escrow: esc.state, validator: esc.validator ?? null, indexerProof: esc.indexer ?? null, escrowEpoch: esc.spec?.escrowEpoch ?? null },
    l1Txs: { fund: fx.l1FundTx ?? null, claim: ft.l1ClaimTx?.id ?? null, refund: fx.l1RefundTx?.id ?? null },
    l2Txs: { fund: ft.l2FundTx ?? null, claim: fx.l2ClaimTx?.id ?? null, refund: ft.l2RefundTx?.id ?? null, fundRetries: ft.l2FundRetries ?? 0 },
    adversary: { decoyClaim: fx.decoyAttempt ?? null, reusedHtlc: fx.reusedFrom ?? null, tariSellerRefusedL1: ft.reportedL1 ?? null, announcedLockIgnored: ft.announcedLockIgnored ?? null },
    escrowFirstSeenEpoch: { xtmSeller: fx.escrowFirstSeenEpoch ?? null, tariSeller: ft.escrowFirstSeenEpoch ?? null },
    balances: { xtmSeller: await l1.xtmSeller.getBalance(), tariSeller: await l1.tariSeller.getBalance() },
  };
  shared.write('summary.json', summary);
  log('summary', JSON.stringify(summary));
  l1.xtmSeller.close();
  l1.tariSeller.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
