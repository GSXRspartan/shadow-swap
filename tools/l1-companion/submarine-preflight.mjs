#!/usr/bin/env node
// READ-ONLY readiness diagnostics for a hash-lock (sha256-stock-htlc) submarine swap on the operator's own machine.
// Nothing is signed, built or sent. It reads the base node (tip, version, network), probes the local console wallet
// with malformed requests that the wallet refuses before touching any key or output (see probeHtlcCapabilities),
// reads each Ootle indexer's GET /info, and checks the Ootle binary. The interpretation lives in readiness.mjs.
//
//   node tools/l1-companion/submarine-preflight.mjs --network esmeralda \
//        [--role xtmSeller|tariSeller|both]           # default both
//        [--wallet-grpc 127.0.0.1:18143] [--base-node-grpc 127.0.0.1:18142] [--indexer URL ...]
//        [--ootle-tool PATH]                          # or OOTLE_TOOL; required on esmeralda
//        [--known-amount-promising-version V]         # local what-if for the wallet check only; never changes the route verdict
//        [--json] [--json-file PATH]
//
// Exit code: 0 ready; 1 a local prerequisite failed; 2 bad arguments or an incomplete install; 3 local setup is fine
// but the network is not (yet) compatible.
// Exit 0 still does not qualify a settlement, and operator consent is not needed or read for the verdict.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Imported lazily so a missing install gives the operator the fix, not a module-resolution stack trace.
let createCompanion, buildReadinessReport, describeError, renderReadinessText;
try {
  ({ createCompanion } = await import('./companion.mjs'));
  ({ buildReadinessReport, describeError, renderReadinessText } = await import('./readiness.mjs'));
} catch (e) {
  if (e?.code !== 'ERR_MODULE_NOT_FOUND' && e?.code !== 'MODULE_NOT_FOUND') throw e;
  console.error(`Setup incomplete: ${String(e.message).split('\n')[0]}`);
  console.error('From the repository root run, in order:');
  console.error('  pnpm install --frozen-lockfile');
  console.error('  pnpm --filter @tari-ootle/protocol-client run build');
  console.error('  cd tools/l1-companion && npm ci');
  process.exit(2);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(name);
  return i < 0 ? dflt : argv[i + 1];
};
const many = (name) => argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []));
const network = arg('--network', 'esmeralda');
const roleArg = arg('--role', 'both');
if (!['esmeralda', 'localnet'].includes(network)) {
  console.error('--network must be esmeralda or localnet (mainnet is refused by this build).');
  process.exit(2);
}
if (!['xtmSeller', 'tariSeller', 'both'].includes(roleArg)) {
  console.error('--role must be xtmSeller, tariSeller or both');
  process.exit(2);
}
const DEFAULT_INDEXERS = {
  esmeralda: ['https://esme-indexer-a.ootle.tari.com', 'https://esme-indexer-b.ootle.tari.com'],
  localnet: ['http://127.0.0.1:18300'],
};
const indexerUrls = many('--indexer').length > 0 ? many('--indexer') : DEFAULT_INDEXERS[network];
const ootleToolPath = arg('--ootle-tool', process.env.OOTLE_TOOL ?? null);

function pinnedRevision() {
  try {
    const toml = readFileSync(path.join(HERE, '..', 'ootle-submarine', 'Cargo.toml'), 'utf8');
    return toml.match(/rev\s*=\s*"([0-9a-f]{40})"/)?.[1] ?? null;
  } catch { return null; }
}

function checkOotleTool() {
  const pin = pinnedRevision();
  if (!ootleToolPath) return { path: null, status: 'unset', detail: 'OOTLE_TOOL is not set', pinnedRevision: pin };
  if (!existsSync(ootleToolPath)) return { path: ootleToolPath, status: 'missing', detail: `${ootleToolPath}: file not found`, pinnedRevision: pin };
  try {
    execFileSync(ootleToolPath, [], { timeout: 5_000, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
    return { path: ootleToolPath, status: 'bad-output', detail: `${ootleToolPath}: unexpected success exit (expected a usage error)`, pinnedRevision: pin };
  } catch (e) {
    const output = String(e.stderr ?? '') + String(e.stdout ?? '');
    if (e.status === 1 && /ootle-submarine-esmeralda|usage:/i.test(output)) {
      return { path: ootleToolPath, status: 'ok', detail: `${ootleToolPath} present and responds with usage`, pinnedRevision: pin };
    }
    return { path: ootleToolPath, status: 'bad-output', detail: `${ootleToolPath}: unexpected output (status ${e.status}): ${output.slice(0, 120)}`, pinnedRevision: pin };
  }
}

const companion = createCompanion({ walletAddress: arg('--wallet-grpc', '127.0.0.1:18143'), baseNodeAddress: arg('--base-node-grpc', '127.0.0.1:18142') });

const baseNode = await companion.baseNodeInfo().then((r) => ({ ok: true, ...r }), (e) => ({ ok: false, error: describeError(e) }));
const wallet = await companion.probeHtlcCapabilities().then((probe) => ({ ok: true, probe }), (e) => ({ ok: false, error: describeError(e) }));
const walletBalance = wallet.ok ? await companion.getBalance().catch(() => null) : null;

const indexers = [];
for (const url of indexerUrls) {
  const base = url.replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/info`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    indexers.push({ url: base, ok: true, info: await res.json() });
  } catch (e) {
    indexers.push({ url: base, ok: false, error: describeError(e) });
  }
}
companion.close();

const report = buildReadinessReport({
  network,
  roles: roleArg === 'both' ? ['xtmSeller', 'tariSeller'] : [roleArg],
  baseNode, wallet, walletBalance, indexers,
  ootleTool: checkOotleTool(),
  assertedAmountPromisingVersions: many('--known-amount-promising-version'),
  env: process.env,
});

if (arg('--json-file', null)) writeFileSync(arg('--json-file'), JSON.stringify(report, null, 2));
console.log(argv.includes('--json') ? JSON.stringify(report, null, 2) : renderReadinessText(report));
process.exit(report.exitCode);
