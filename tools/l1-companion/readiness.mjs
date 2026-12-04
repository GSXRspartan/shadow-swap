// Read-only readiness report for a sha256-stock-htlc submarine swap on a Tari testnet. Pure: it interprets
// observations that submarine-preflight.mjs collected and never performs I/O, signs or sends anything.
//
// Four things are reported separately and never merged:
//   local        every prerequisite this machine can check and fix (connectivity, versions, wallet, indexers, binary)
//   network      recorded protocol compatibility of the network and wallet release (P1, P2; see network-gate.mjs)
//   routes       what the two swap directions can do right now
//   settlement   whether a real public-testnet settlement has been qualified (always "not performed" here)
// A passing local section never makes a route available, and operator consent never changes the network section.
import { createRequire } from 'node:module';
import { authorizeNetworkWrites, NETWORK_COMPATIBILITY } from './network-gate.mjs';

const sub = createRequire(import.meta.url)('../../packages/protocol-client/dist/submarine/index.js');

export const READINESS_SCHEMA = 'shadow-swap.readiness/1';
export const EXIT = Object.freeze({ READY: 0, LOCAL_NOT_READY: 1, NETWORK_NOT_COMPATIBLE: 3 });

const ROUTES = ['XTM_TO_TARI', 'TARI_TO_XTM'];
const ROLES = ['xtmSeller', 'tariSeller'];

export function describeError(e) {
  const code = e?.cause?.code ?? e?.code;
  const base = String(e?.details ?? e?.message ?? e).split('\n')[0].replace(/\s*Resolution note:.*$/, '').slice(0, 160);
  const cause = e?.cause?.message ? ` (${String(e.cause.message).slice(0, 100)})` : '';
  return { code: code === undefined ? null : String(code), text: `${base}${cause}` };
}

export function buildReadinessReport(obs) {
  const { network } = obs;
  const timing = sub.SUBMARINE_TIMING[network];
  const checks = [];
  const add = (id, category, status, detail, { blocking = true, hint = null, scope = 'local' } = {}) => checks.push({ id, category, scope, status, blocking, detail, hint });

  // ---- L1 base node ----
  const bn = obs.baseNode;
  if (!bn.ok) {
    add('l1.base-node.reachable', 'connectivity', 'fail', `base node gRPC unreachable: ${bn.error.text}`, { hint: 'start minotari_node with --grpc-enabled on this network and pass --base-node-grpc if it is not 127.0.0.1:18142' });
  } else {
    add('l1.base-node.reachable', 'connectivity', 'pass', `tip ${bn.tipHeight ?? 'unknown'}`);
    add('l1.base-node.version', 'version', bn.version ? 'info' : 'unverified', bn.version ? `minotari_node ${bn.version}` : 'the node did not report a version', { blocking: false });
    const expected = sub.MINOTARI_NETWORK_BYTES[network];
    if (bn.networkByte === null) add('l1.base-node.network', 'identity', 'unverified', 'the node did not report its network', { blocking: false });
    else add('l1.base-node.network', 'identity', bn.networkByte === expected ? 'pass' : 'fail', `node network byte 0x${bn.networkByte.toString(16)}, ${network} is 0x${expected.toString(16)}`, { hint: 'point --base-node-grpc at a base node running this network' });
    add('l1.base-node.synced', 'connectivity', bn.synced && bn.tipHeight !== null ? 'pass' : 'fail', bn.synced ? 'initial sync achieved' : 'the node has not finished its initial sync', { hint: 'wait for the base node to sync before running a qualification' });
  }

  // ---- L1 wallet ----
  const w = obs.wallet;
  const walletVersions = [];
  if (!w.ok) {
    add('l1.wallet.reachable', 'connectivity', 'fail', `wallet gRPC unreachable: ${w.error.text}`, { hint: 'start minotari_console_wallet with --grpc-enabled and pass --wallet-grpc if it is not 127.0.0.1:18143' });
  } else {
    const probe = w.probe;
    walletVersions.push(probe.version);
    add('l1.wallet.reachable', 'connectivity', 'pass', `console wallet ${probe.version}`);
    add('l1.wallet.version', 'version', 'info', `console wallet ${probe.version}`, { blocking: false });
    const asserted = obs.assertedAmountPromisingVersions ?? [];
    const isolatedNet = NETWORK_COMPATIBILITY[network]?.isolated === true;
    for (const role of obs.roles ?? ROLES) {
      // Public networks: the local check is the wallet's interface (network, allowed methods). Whether its HTLC promises
      // the amount is a property of the wallet release, reported as network.p2 and never fixable by local setup.
      const policy = { network, amountPromisingVersions: isolatedNet ? asserted : [probe.version] };
      const verdict = sub.assessL1WalletCapability(role, probe, policy);
      add(`l1.wallet.${role}`, 'capability', verdict.ok ? 'pass' : 'fail',
        verdict.ok ? `${role} methods allowed on ${verdict.facts.network}${isolatedNet ? `; amount promise ${verdict.facts.amountPromise}` : ''}` : verdict.reasons.join('; '),
        { hint: verdict.ok ? null : 'allow the HTLC methods in the wallet gRPC configuration (grpc_server_allow_methods) and use a wallet on the right network' });
    }
    if (asserted.length > 0 && !isolatedNet) {
      add('l1.wallet.asserted-version', 'version', 'info', `--known-amount-promising-version ${asserted.join(', ')} is operator-asserted and is not a recorded release; it does not change any verdict`, { blocking: false });
    }
    if (obs.walletBalance) add('l1.wallet.balance', 'funds', 'info', `available ${obs.walletBalance.available} µT, pending in ${obs.walletBalance.pendingIncoming}`, { blocking: false });
  }

  // ---- Ootle indexers (the agent needs at least one usable watcher; each indexer is reported individually) ----
  const epochs = [];
  let usableIndexers = 0;
  for (const ix of obs.indexers) {
    const id = `l2.indexer ${ix.url}`;
    if (!ix.ok) { add(id, 'connectivity', 'fail', `unreachable: ${ix.error.text}`, { blocking: false, hint: 'check the indexer URL and outbound HTTPS; pass --indexer to use another' }); continue; }
    const v = sub.assessWatcherIndexer(ix.info, { l1BlocksPerEpoch: timing.l1BlocksPerEpoch, refundWindowBlocks: sub.STOCK_WALLET_HTLC_REFUND_BLOCKS, network });
    if (v.ok) usableIndexers += 1;
    add(id, 'capability', v.ok ? 'pass' : 'fail',
      `${ix.info.version ?? 'unknown version'} on ${ix.info.network ?? 'unknown network'}, retention ${ix.info.transaction_retention_epochs ?? 'forever'} epochs (needs ${v.epochsNeeded}), gossip ${ix.info.index_gossiped_transactions}, proofs ${ix.info.verify_substate_proofs}${v.ok ? '' : `: ${v.reasons.join('; ')}`}`,
      { blocking: false });
    if (Number.isSafeInteger(ix.info.current_epoch)) epochs.push(ix.info.current_epoch);
  }
  add('l2.indexer.any', 'capability', usableIndexers > 0 ? 'pass' : 'fail', `${usableIndexers} of ${obs.indexers.length} indexers can serve this swap's watcher`, { hint: 'at least one reachable, proof-verifying, gossip-indexing indexer on this network with enough retention is required' });
  let decisionEpoch = null;
  if (epochs.length > 0) {
    const { epoch, spread } = sub.assessEpoch(epochs);
    decisionEpoch = epoch;
    add('l2.epoch-agreement', 'timing', spread <= 1 ? 'pass' : 'fail', `indexers report epochs ${epochs.join(', ')} (decision epoch ${epoch})`);
  }
  if (bn.ok && bn.tipHeight !== null && decisionEpoch !== null) {
    const expectedEpoch = Math.floor((bn.tipHeight - timing.epochLagBlocks) / timing.l1BlocksPerEpoch);
    add('clock.l1-l2', 'timing', Math.abs(expectedEpoch - decisionEpoch) <= 1 ? 'pass' : 'fail', `L1 tip ${bn.tipHeight} implies epoch ~${expectedEpoch}; indexers say ${decisionEpoch}`);
  }
  if (bn.ok && bn.tipHeight !== null) {
    const h1 = bn.tipHeight + sub.STOCK_WALLET_HTLC_REFUND_BLOCKS;
    const E = sub.shaEscrowEpoch(timing, h1);
    const fundAt = bn.tipHeight + timing.l1MineDelayBlocks + timing.l1FinalityConfirmations + timing.reactionBlocks;
    const ok = sub.shaFundingStillUseful(timing, fundAt, E);
    add('timing.feasible', 'timing', ok ? 'pass' : 'fail', `an HTLC funded now refunds at ${h1}; escrow epoch E = ${E}; the escrow could be funded by height ${fundAt}: ${ok ? 'in time' : 'too late'}`);
  }

  // ---- Ootle binary ----
  const t = obs.ootleTool;
  if (t.status === 'ok') add('l2.ootle-tool', 'binary', 'pass', t.detail);
  else add('l2.ootle-tool', 'binary', 'fail', t.detail, { hint: t.status === 'unset' ? 'set OOTLE_TOOL (or pass --ootle-tool) to the ootle-submarine-esmeralda binary' : 'build it: cargo build --features esmeralda --bin ootle-submarine-esmeralda --manifest-path tools/ootle-submarine/Cargo.toml --release' });
  add('l2.ootle-revision', 'binary', 'unverified',
    `the binary is pinned to tari-ootle ${t.pinnedRevision ?? '(Cargo.toml not found)'}; the network's indexers report ${obs.indexers.filter((i) => i.ok).map((i) => i.info.version).join(', ') || '(no version read)'}. A pinned revision cannot be matched to a release automatically.`,
    { blocking: false, scope: 'network', hint: 'confirm with the Tari team that the network runs the pinned revision, or rebuild against the one it runs' });

  // ---- recorded network compatibility (independent of operator consent) ----
  const gate = authorizeNetworkWrites({ network, env: obs.env ?? {}, walletVersions: w.ok ? walletVersions : undefined });
  const rec = NETWORK_COMPATIBILITY[network];
  const isolated = rec?.isolated === true;
  if (isolated) {
    add('network.p1-lock-admission', 'network-compat', 'info', `${network} is isolated: consensus lock admission is not required`, { blocking: false, scope: 'network' });
    add('network.p2-amount-promise', 'network-compat', 'info', `${network} is isolated: the wallet amount promise is checked locally only`, { blocking: false, scope: 'network' });
  } else {
    const p1 = rec?.stealthInputLockAdmission === true;
    add('network.p1-lock-admission', 'network-compat', p1 ? 'pass' : 'fail',
      p1 ? `${network} is recorded as enforcing stealth input lock admission` : `${network} is not recorded as enforcing stealth input lock admission (P1): a counterparty could hold the escrow against the honest claim`,
      { blocking: false, scope: 'network', hint: p1 ? null : 'upstream: the network must enforce lock admission; recorded here by a reviewed code change once it does' });
    const recorded = rec?.amountPromisingWalletVersions ?? [];
    const inUse = w.ok && recorded.includes(walletVersions[0]);
    add('network.p2-amount-promise', 'network-compat', inUse ? 'pass' : 'fail',
      recorded.length === 0 ? 'no Minotari wallet release that promises the HTLC amount (P2) is recorded' : (inUse ? `wallet ${walletVersions[0]} is a recorded amount-promising release` : `wallet ${w.ok ? walletVersions[0] : '(unreadable)'} is not one of the recorded amount-promising releases: ${recorded.join(', ')}`),
      { blocking: false, scope: 'network', hint: inUse ? null : 'upstream: a Minotari wallet release must promise the HTLC amount; recorded here by a reviewed code change once released' });
  }
  add('operator.consent', 'consent', 'info', gate.consent ? 'REAL_CROSSCHAIN_SUBMIT_ENV=1 is set in this shell (consent never changes compatibility)' : 'operator consent is not set (REAL_CROSSCHAIN_SUBMIT_ENV); this diagnostic never needs it', { blocking: false, scope: 'operator' });
  add('faucet.l2-genesis', 'funds', 'unverified', 'the Esmeralda fund step takes test TARI from the genesis faucet; whether it is operating cannot be checked read-only', { blocking: false, scope: 'on-machine', hint: 'confirm the faucet works for a throwaway account before a qualification run' });

  // ---- verdict ----
  const localFailed = checks.filter((c) => c.scope === 'local' && c.blocking && c.status !== 'pass' && c.status !== 'info');
  const localReady = localFailed.length === 0;
  const networkBlockers = gate.blockers.filter((b) => b.code !== 'OPERATOR_CONSENT_REQUIRED');
  const networkCompatible = gate.compatible;
  const routeBlockers = [
    ...networkBlockers.map((b) => ({ source: 'network', code: b.code, reason: b.reason })),
    ...localFailed.map((c) => ({ source: 'local', code: c.id, reason: c.detail })),
  ];
  const routeStatus = routeBlockers.length > 0 ? 'BLOCKED' : (gate.consent || isolated ? 'AVAILABLE' : 'READY_PENDING_OPERATOR_CONSENT');
  const routes = Object.fromEntries(ROUTES.map((r) => [r, { status: routeStatus, blockers: routeBlockers }]));
  const exitCode = !localReady ? EXIT.LOCAL_NOT_READY : (networkCompatible ? EXIT.READY : EXIT.NETWORK_NOT_COMPATIBLE);

  const prerequisites = [
    ...checks.filter((c) => c.status === 'fail' || c.status === 'unverified').filter((c) => c.hint).map((c) => ({ id: c.id, kind: c.scope === 'network' && c.category === 'network-compat' ? 'upstream' : c.scope === 'network' ? 'upstream-confirmation' : c.scope, met: c.status === 'fail' ? false : null, action: c.hint })),
  ];

  return {
    schema: READINESS_SCHEMA,
    generatedAt: obs.now ?? new Date().toISOString(),
    readOnly: true,
    targetNetwork: network,
    components: {
      baseNode: bn.ok ? { reachable: true, version: bn.version, networkByte: bn.networkByte, tipHeight: bn.tipHeight, synced: bn.synced } : { reachable: false, error: bn.error },
      wallet: w.ok ? { reachable: true, version: w.probe.version, networkByte: w.probe.networkByte, methods: w.probe.methods } : { reachable: false, error: w.error },
      indexers: obs.indexers.map((i) => (i.ok ? { url: i.url, reachable: true, version: i.info.version ?? null, network: i.info.network ?? null, epoch: i.info.current_epoch ?? null } : { url: i.url, reachable: false, error: i.error })),
      ootleTool: { path: t.path ?? null, status: t.status, pinnedRevision: t.pinnedRevision ?? null },
    },
    checks,
    local: { ready: localReady, failed: localFailed.map((c) => c.id) },
    network: { compatible: networkCompatible, blockers: networkBlockers, operatorConsent: gate.consent },
    routes,
    prerequisites,
    settlement: { qualified: false, performed: false, note: 'This diagnostic is read-only. No transaction was built, signed or sent, and no settlement on a public testnet has been qualified.' },
    exitCode,
  };
}

export function renderReadinessText(r) {
  const mark = { pass: 'PASS', fail: 'FAIL', unverified: 'UNVERIFIED', info: 'INFO' };
  const lines = [`Shadow Swap readiness (${r.targetNetwork}) - read-only, ${r.generatedAt}`, ''];
  for (const c of r.checks) lines.push(`${mark[c.status].padEnd(10)} ${c.id}${' '.repeat(Math.max(1, 41 - c.id.length))}${c.detail}`);
  lines.push('', `LOCAL PREREQUISITES   ${r.local.ready ? 'READY' : `NOT READY (${r.local.failed.join(', ')})`}`);
  lines.push(`NETWORK COMPATIBILITY ${r.network.compatible ? 'COMPATIBLE' : `NOT COMPATIBLE (${r.network.blockers.map((b) => b.code).join(', ')})`}`);
  for (const [name, route] of Object.entries(r.routes)) lines.push(`ROUTE ${name.padEnd(12)} ${route.status}${route.blockers.length ? ` (${[...new Set(route.blockers.map((b) => b.code))].join(', ')})` : ''}`);
  lines.push('SETTLEMENT            NOT QUALIFIED (this tool never submits transactions)');
  const open = r.prerequisites.filter((p) => p.met !== true);
  if (open.length > 0) {
    lines.push('', 'Outstanding prerequisites:');
    for (const p of open) lines.push(`  [${p.kind}] ${p.id}: ${p.action}`);
  }
  lines.push('', `Exit code ${r.exitCode}: ${r.exitCode === 0 ? 'ready' : r.exitCode === EXIT.LOCAL_NOT_READY ? 'a local prerequisite failed' : 'local setup is fine but the network is not compatible'}.`);
  return lines.join('\n');
}
