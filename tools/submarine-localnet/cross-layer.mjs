// Cross-layer submarine swaps between a running Minotari LocalNet and a running Ootle LocalNet, driven by Shadow Swap's
// own protocol implementation (@tari-ootle/protocol-client/submarine): both parties run `decideSubmarineActions` over a
// write-ahead journal, verify the counterparty's leg with `verifyObservedL1Output` / `verifyObservedEscrow`, and act
// through real ports — Minotari console wallets over loopback gRPC (the L1 companion) and the Ootle leg through
// `ootle-submarine-localnet step …` (upstream crates). Every outcome is confirmed on each network separately.
//
// Disposable keys and coins on isolated local networks only. Nothing here can reach a public network: the companion
// refuses non-loopback addresses and the Ootle tool refuses any network but LocalNet.
//
//   node cross-layer.mjs <run-dir> [--direction XTM_TO_TARI|TARI_TO_XTM] [--scenario complete|xtm-abandons]
//                                   [--stop-after <ACTION>]
// Re-running with the same <run-dir> resumes from the journals and the chains.
//
// Environment: L1_WORK (minotari-localnet.sh's WORK), OOTLE_TOOL (path to ootle-submarine-localnet),
// INDEXER (default http://127.0.0.1:18300), VN_RPC (default http://127.0.0.1:18200/json_rpc).

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { createCompanion, loadServices, requireLoopback } from '../l1-companion/companion.mjs';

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
// base_layer_confirmations 100. Every other bound is what this orchestrator guarantees: it mines one block per tick and
// every party acts every tick.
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
const direction = opt('--direction', 'XTM_TO_TARI');
const scenario = opt('--scenario', 'complete');
const stopAfter = opt('--stop-after', null);
// Blocks mined on a tick where nobody acted. 2 keeps every party inside its reaction bound. Larger steps are only for
// stretches where no deadline-bound action can be pending (the abandon scenario once only refunds remain).
const idleStep = Number(opt('--idle-step', '2'));
fs.mkdirSync(runDir, { recursive: true });

const log = (...m) => console.log(new Date().toISOString().slice(11, 19), ...m);
const file = (n) => path.join(runDir, n);
const readJson = (n, d) => (fs.existsSync(file(n)) ? JSON.parse(fs.readFileSync(file(n), 'utf8')) : d);
const writeJson = (n, v) => {
  fs.writeFileSync(file(n) + '.tmp', JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2));
  fs.renameSync(file(n) + '.tmp', file(n)); // durable enough for a local qualification: atomic replace
};
const sha256 = (hex) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');

async function tool(...a) {
  const { stdout } = await run(TOOL, [INDEXER, 'step', ...a], { maxBuffer: 1 << 24 });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}
async function mine(n = 1, who = 'A') {
  await run(path.join(HERE, 'minotari-localnet.sh'), ['mine', String(n), who], { env: { ...process.env, WORK: L1_WORK } });
}
async function vnRpc(method, params = {}) {
  const r = await fetch(VN_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}
async function indexerEpoch() {
  return Number((await (await fetch(`${INDEXER}/network`)).json()).epoch);
}
/**
 * The epoch views that matter, measured on this network: the validator's epoch MANAGER follows L1 at once, but its
 * CONSENSUS worker can lag it by many epochs (after a restart it replays them one at a time), and an indexer can lead
 * consensus. Decisions take the highest (`assessEpoch`); transactions are only submitted once consensus has caught up.
 */
async function epochView() {
  const consensus = Number((await vnRpc('get_consensus_status')).epoch);
  const manager = Number((await vnRpc('get_epoch_manager_stats')).current_epoch);
  const indexer = await indexerEpoch();
  return { ...sub.assessEpoch([consensus, manager, indexer]), consensus, manager, indexer, ready: consensus >= manager - 1 };
}
async function completeAddress(grpcAddr) {
  const { Wallet } = loadServices();
  const w = new Wallet(requireLoopback(grpcAddr), grpc.credentials.createInsecure());
  return new Promise((res, rej) =>
    w.GetCompleteAddress({}, { deadline: Date.now() + 30_000 }, (e, r) => (w.close(), e ? rej(e) : res(r))),
  );
}

// ---- parties ---------------------------------------------------------------------------------------------------------

const WALLETS = { A: '127.0.0.1:18143', B: '127.0.0.1:18153' };
const roles = direction === 'XTM_TO_TARI' ? { xtmSeller: 'A', tariSeller: 'B' } : { xtmSeller: 'B', tariSeller: 'A' };
const l1 = { xtmSeller: createCompanion({ walletAddress: WALLETS[roles.xtmSeller] }), tariSeller: createCompanion({ walletAddress: WALLETS[roles.tariSeller] }) };

async function setup() {
  if (fs.existsSync(file('terms.json'))) return readJson('terms.json');
  const xtmKey = await tool('new-key', file('xtm-l2-claim-key.json'));
  const tariKey = await tool('new-key', file('tari-l2-refund-key.json'));
  const tariWallet = await tool('new-wallet', file('tari-l2-wallet.json'));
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
  writeJson('terms.json', terms);
  writeJson('board.json', { tariSellerAddress: tariAddr.one_sided_address_base58 });
  for (const role of ['xtmSeller', 'tariSeller']) {
    writeJson(`record-${role}.json`, JSON.parse(sub.serializeSwapRecord(await sub.newSwapRecord(terms, role, new Date().toISOString()), [])));
  }
  log(`swap set up: ${direction}, xtmSeller = wallet ${roles.xtmSeller}, tariSeller = wallet ${roles.tariSeller}`);
  return terms;
}

const loadRecord = (role) => sub.parseSwapRecord(fs.readFileSync(file(`record-${role}.json`), 'utf8'));
const secrets = (role) => readJson(`secrets-${role}.json`, {}); // never part of a record
const facts = (role) => readJson(`facts-${role}.json`, {});
async function saveRecord(role, record) {
  const s = Object.values(secrets(role));
  writeJson(`record-${role}.json`, JSON.parse(sub.serializeSwapRecord(record, s)));
}

// ---- observation -------------------------------------------------------------------------------------------------------

async function l1Output(role) {
  const board = readJson('board.json', {});
  if (!board.outputHashHex) return null;
  const f = facts(role);
  const party = role === 'xtmSeller' ? { role: 'FUNDER', ownFundingTxId: f.l1FundTx, ownSpendTxId: f.l1RefundTx } : { role: 'CLAIMANT', ownSpendTxId: f.l1ClaimTx };
  return l1[role].observeOutput(board.outputHashHex, party);
}

async function escrowState() {
  const board = readJson('board.json', {});
  if (!board.escrowSpecFile) return { state: 'absent' };
  const spec = JSON.parse(fs.readFileSync(board.escrowSpecFile, 'utf8'));
  const summary = await tool('spec', board.escrowSpecFile);
  const id = `utxo_${'01'.repeat(32)}_${summary.commitmentHex}`;
  const validator = (await vnRpc('get_substate', { address: id, version: 0 })).status;
  const proof = await tool('escrow-state', board.escrowSpecFile);
  const state = sub.settlementState([
    { source: 'validator', state: validator },
    { source: 'indexer', state: proof.state === 'Up' || proof.state === 'Down' ? proof.state : 'Unknown', verified: Boolean(proof.verified) },
  ]);
  return { state, validator, indexer: proof, spec, summary };
}

async function observe(role, record, ctx) {
  const tip = await l1[role].tipHeight();
  const terms = record.terms;
  const f = facts(role);
  const out = ctx.l1Output;
  let l1Leg = null;
  if (out && out.kind !== 'ABSENT') {
    const spent = out.kind === 'SPENT';
    const cached = spent ? f.lastL1Output : out;
    if (!spent) writeJson(`facts-${role}.json`, { ...f, lastL1Output: out });
    const v = cached
      ? sub.verifyObservedL1Output(
          { profile: 'sha256-stock-htlc', minimumValue: BigInt(terms.xtmAmountMicro), lockHex: cached.hashLockHex, claimKeyHex: terms.tariSeller.l1ScriptKey, minimumCloseHeight: 0, refundWindowBlocks: terms.l1.refundWindowBlocks },
          { scriptHex: '', lockHex: cached.hashLockHex, claimKeyHex: cached.claimPubKeyHex, closeHeight: cached.scriptRefundHeight, provenMinimumValue: BigInt(cached.minimumValuePromiseMicro), minedHeight: cached.minedHeight },
        )
      : { ok: false, reasons: ['never observed unspent'] };
    if (!v.ok && role === 'tariSeller' && !f.reportedL1) {
      log(`tariSeller: L1 HTLC does not verify: ${v.reasons.join('; ')}`);
      writeJson(`facts-${role}.json`, { ...facts(role), reportedL1: true });
    }
    l1Leg = {
      confirmations: cached ? tip - cached.minedHeight + 1 : 0,
      verified: v.ok,
      closeHeight: cached?.scriptRefundHeight ?? 0,
      spent,
      myClaimPending: role === 'tariSeller' && Boolean(f.l1ClaimTx) && !spent,
      myRefundPending: role === 'xtmSeller' && Boolean(f.l1RefundTx) && !spent,
    };
  }
  const esc = ctx.escrow;
  let l2Leg = null;
  if (esc.state !== 'absent' && esc.spec) {
    const obsEscrow = ctx.escrowObserved;
    const agreed = {
      profile: 'sha256-stock-htlc', resource: 'stealth-tari', minimumValue: BigInt(terms.tariAmountMicro),
      unspendableSpendKeyHex: esc.summary.unspendableSpendKeyHex, conditionRootHex: esc.summary.conditionRootHex, escrowEpoch: esc.spec.escrowEpoch,
    };
    const committedEpoch = readJson('board.json', {}).escrowCommittedEpoch ?? Number.MAX_SAFE_INTEGER;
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
      verified,
      escrowEpoch: esc.spec.escrowEpoch,
      spent: esc.state === 'spent',
      myClaimPending: role === 'xtmSeller' && Boolean(f.l2ClaimTx) && esc.state !== 'spent',
      myRefundPending: role === 'tariSeller' && Boolean(f.l2RefundTx) && esc.state !== 'spent',
      myClaimSeen: role === 'xtmSeller' && Boolean(f.l2ClaimTx),
    };
  }
  let secretKnown = role === 'xtmSeller';
  if (role === 'tariSeller' && esc.state === 'spent' && esc.spec) {
    if (!secrets(role).preimage) {
      const spend = await tool('find-spend', esc.summary.commitmentHex);
      if (spend.txId && spend.witnessDataHex && sha256(spend.witnessDataHex) === terms.lock.hash) {
        writeJson(`secrets-${role}.json`, { preimage: spend.witnessDataHex });
        writeJson(`facts-${role}.json`, { ...facts(role), l2ClaimSeenTx: spend.txId });
        log(`tariSeller: read the preimage from the committed escrow claim ${spend.txId.slice(0, 16)}…`);
      }
    }
    secretKnown = Boolean(secrets(role).preimage);
  }
  const counterpartyLegClaimed =
    role === 'xtmSeller' ? esc.state === 'spent' && Boolean(f.l2ClaimTx) : out?.kind === 'SPENT' && out.by === 'CLAIM';
  return {
    now: tip,
    tipFresh: true, // one local node: the only source, and authoritative for its own chain
    epoch: ctx.epoch.epoch,
    l1: l1Leg,
    l2: l2Leg,
    secretKnown,
    presigVerified: false,
    preimageVerified: false,
    presigRequestVerified: false,
    counterpartyLegClaimed,
  };
}

// ---- actions ------------------------------------------------------------------------------------------------------------

async function perform(role, action, record) {
  const f = facts(role);
  const board = readJson('board.json', {});
  const terms = record.terms;
  switch (action) {
    case 'FUND_L1': {
      const r = await fundL1Htlc(l1.xtmSeller, { address: board.tariSellerAddress, amountMicroRaw: terms.xtmAmountMicro, feePerGramRaw: FEE_PER_GRAM });
      writeJson(`secrets-${role}.json`, { preimage: r.preImageHex });
      writeJson(`facts-${role}.json`, { ...f, l1FundTx: r.transactionId });
      writeJson('board.json', { ...board, outputHashHex: r.outputHashHex, hashLockHex: sha256(r.preImageHex) });
      return `HTLC funded: output ${r.outputHashHex.slice(0, 16)}…, tx ${r.transactionId}`;
    }
    case 'FUND_L2': {
      const E = sub.shaEscrowEpoch(TIMING, (await l1Output(role)).scriptRefundHeight);
      const spec = sub.escrowSpec(terms, record.transcriptHash, E);
      const specFile = file('escrow-spec.json');
      writeJson('escrow-spec.json', spec);
      const r = await tool('fund', specFile, file('tari-l2-wallet.json'), String(E + 10));
      writeJson(`facts-${role}.json`, { ...f, l2FundTx: r.txId });
      writeJson('board.json', { ...readJson('board.json', {}), escrowSpecFile: specFile, escrowCommittedEpoch: (await epochView()).epoch });
      return `escrow funded at E = ${E}: tx ${r.txId.slice(0, 16)}…`;
    }
    case 'BROADCAST_L2_CLAIM': {
      const E = JSON.parse(fs.readFileSync(board.escrowSpecFile, 'utf8')).escrowEpoch;
      writeJson(`facts-${role}.json`, { ...f, l2ClaimTx: 'pending' });
      const r = await tool('claim-sha', board.escrowSpecFile, secrets(role).preimage, file('xtm-l2-claim-key.json'), String(sub.shaClaimMaxEpoch(E)));
      writeJson(`facts-${role}.json`, { ...facts(role), l2ClaimTx: r.txId });
      return `escrow claimed (preimage revealed): tx ${r.txId.slice(0, 16)}…`;
    }
    case 'BROADCAST_L1_CLAIM': {
      const r = await claimL1Htlc(l1.tariSeller, { outputHashHex: board.outputHashHex, preImageHex: secrets(role).preimage, feePerGramRaw: FEE_PER_GRAM });
      writeJson(`facts-${role}.json`, { ...f, l1ClaimTx: r.transactionId });
      return `L1 HTLC claimed with the preimage: tx ${r.transactionId}`;
    }
    case 'BROADCAST_L2_REFUND': {
      const E = JSON.parse(fs.readFileSync(board.escrowSpecFile, 'utf8')).escrowEpoch;
      const r = await tool('refund', board.escrowSpecFile, file('tari-l2-refund-key.json'), String(E + 20));
      writeJson(`facts-${role}.json`, { ...f, l2RefundTx: r.txId });
      return `escrow refunded: tx ${r.txId.slice(0, 16)}…`;
    }
    case 'BROADCAST_L1_REFUND': {
      const r = await refundL1Htlc(l1.xtmSeller, { outputHashHex: board.outputHashHex, feePerGramRaw: FEE_PER_GRAM });
      writeJson(`facts-${role}.json`, { ...f, l1RefundTx: r.transactionId });
      return `L1 HTLC refunded: tx ${r.transactionId}`;
    }
    default:
      throw new Error(`unexpected action ${action}`);
  }
}

// ---- the run --------------------------------------------------------------------------------------------------------------

async function main() {
  await setup();
  for (let tick = 0; tick < 2000; tick++) {
    const ctx = { epoch: await epochView(), escrow: await escrowState() };
    if (!ctx.epoch.ready) {
      log(`Ootle consensus at epoch ${ctx.epoch.consensus}, epoch manager at ${ctx.epoch.manager}: waiting for it to catch up before acting`);
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    ctx.escrowObserved = ctx.escrow.spec ? await tool('escrow-observe', readJson('board.json', {}).escrowSpecFile) : null;
    ctx.l1Output = await l1Output('tariSeller');
    let acted = false;
    for (const role of ['xtmSeller', 'tariSeller']) {
      if (role === 'xtmSeller' && scenario === 'xtm-abandons' && ctx.escrow.state !== 'absent' && (ctx.l1Output?.kind !== 'SPENT') && (await l1.xtmSeller.tipHeight()) < (facts('xtmSeller').lastL1Output?.scriptRefundHeight ?? Infinity)) {
        continue; // the counterparty walks away after the escrow is funded, and only returns for its own refund
      }
      let record = await loadRecord(role);
      const o = await observe(role, record, { ...ctx, l1Output: role === 'xtmSeller' ? await l1Output('xtmSeller') : ctx.l1Output });
      const actions = sub.decideSubmarineActions({ profile: record.profile, role, timing: TIMING, journal: record.journal, observation: o, fundL1By: record.terms.fundL1By });
      for (const action of actions) {
        record = sub.recordIntent(record, action, new Date().toISOString());
        await saveRecord(role, record);
        try {
          const what = await perform(role, action, record);
          record = sub.recordAcknowledged(record, action, new Date().toISOString());
          if (action === 'FUND_L1') {
            const bound = await sub.bindShaLock(record, readJson('board.json').hashLockHex, new Date().toISOString());
            record = bound;
            for (const other of ['tariSeller']) await saveRecord(other, await sub.bindShaLock(await loadRecord(other), bound.terms.lock.hash, new Date().toISOString()));
          }
          await saveRecord(role, record);
          log(`[h${o.now} e${o.epoch}] ${role} ${action}: ${what}`);
          acted = true;
        } catch (e) {
          log(`[h${o.now} e${o.epoch}] ${role} ${action} failed (will retry from the journal): ${String(e.message ?? e).split('\n')[0].slice(0, 200)}`);
        }
        if (stopAfter === action) {
          log(`stopping after ${action} (journal saved); run again to resume`);
          return finish(false);
        }
      }
    }
    if (await settled(ctx)) return finish(true);
    await mine(acted ? 1 : idleStep, 'A');
  }
  return finish(false);
}

async function settled(ctx) {
  const out = await l1Output('tariSeller');
  const esc = await escrowState();
  return out?.kind === 'SPENT' && out.confirmations >= TIMING.l1FinalityConfirmations && (esc.state === 'spent' || esc.state === 'absent' && readJson('board.json', {}).escrowSpecFile === undefined);
}

async function finish(done) {
  const out = await l1Output('tariSeller');
  const esc = await escrowState();
  const fx = facts('xtmSeller');
  const ft = facts('tariSeller');
  const summary = {
    direction,
    scenario,
    settled: done,
    l1: out ? { output: readJson('board.json').outputHashHex, state: out.kind, spentBy: out.by ?? null, confirmations: out.confirmations ?? null } : null,
    l2: { escrow: esc.state, validator: esc.validator ?? null, indexerProof: esc.indexer ?? null },
    l1Txs: { fund: fx.l1FundTx ?? null, claim: ft.l1ClaimTx ?? null, refund: fx.l1RefundTx ?? null },
    l2Txs: { fund: ft.l2FundTx ?? null, claim: fx.l2ClaimTx ?? null, refund: ft.l2RefundTx ?? null },
    balances: { xtmSeller: await l1.xtmSeller.getBalance(), tariSeller: await l1.tariSeller.getBalance() },
  };
  writeJson('summary.json', summary);
  log('summary', JSON.stringify(summary));
  l1.xtmSeller.close();
  l1.tariSeller.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
