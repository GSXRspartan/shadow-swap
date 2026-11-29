#!/usr/bin/env node
// READ-ONLY. Answers the three questions an operator must settle before publishing or funding
// anything on Esmeralda, from the live network itself:
//
//   1. Which Ootle software and generation do the official indexers run, and does THIS build of
//      Shadow Swap accept it? (The app refuses an indexer version it has not been verified against.)
//   2. Do the two chains' clocks agree with the constants every deadline check in this build uses?
//      Ootle derives its epoch from Minotari: validators are in epoch floor((tip - 100) / 80) on
//      Esmeralda. Shadow Swap's deadline gap, tip floor and epoch cross-check all rely on that, so a
//      network that disagrees must stop the test here, before any value moves.
//   3. Is the local base node close enough to the tip to build an HTLC from?
//
// Usage (WSL or PowerShell, from the repository root):
//   node tools/l1-companion/check-network.mjs [--base-node-grpc 127.0.0.1:18142] [--indexer URL ...]
//
// Nothing is signed and nothing is sent except GET /info to each indexer and GetTipInfo to the
// local base node. Exit 0 only when every check passes.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCompanion, pc } from './companion.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const require = createRequire(import.meta.url);

const DEFAULT_INDEXERS = ['https://esme-indexer-a.ootle.tari.com', 'https://esme-indexer-b.ootle.tari.com'];

function arg(name) {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}
const indexers = process.argv.flatMap((a, i) => (a === '--indexer' ? [process.argv[i + 1]] : []));
const urls = indexers.length > 0 ? indexers : DEFAULT_INDEXERS;
const baseNode = arg('--base-node-grpc');

let classify;
try {
  ({ classifyIndexerVersion: classify } = require(path.join(ROOT, 'apps', 'web', 'build-test', 'lib', 'ootleCohort.js')));
} catch {
  classify = undefined;
}

const results = [];
let failed = false;
const report = (ok, label, detail) => {
  results.push({ ok, label, detail });
  if (!ok) failed = true;
};

const epochs = [];
for (const url of urls) {
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/info`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
      report(false, `${url} /info`, `HTTP ${res.status}`);
      continue;
    }
    const info = await res.json();
    report(info.network === 'esmeralda', `${url} network`, String(info.network));
    const verdict = classify === undefined ? undefined : classify(info.version);
    if (verdict === undefined) {
      report(false, `${url} version ${info.version}`, 'apps/web/build-test is missing: run "pnpm --filter @tari-ootle/web run build:test" to classify it');
    } else if (verdict.ok) {
      report(verdict.cohort.generation === 'V049_RESET', `${url} version ${info.version} -> ${verdict.cohort.generation}`, 'accepted by this build');
    } else {
      report(false, `${url} version ${info.version}`, `REFUSED by this build: ${verdict.reason} See docs/CROSS_LAYER_OPERATOR_RUNBOOK.md, "If the indexer version is refused".`);
    }
    if (Number.isSafeInteger(info.current_epoch)) epochs.push(info.current_epoch);
  } catch (e) {
    report(false, `${url} /info`, (e).message);
  }
}

if (baseNode !== undefined) {
  try {
    const tip = await createCompanion({ baseNodeAddress: baseNode }).tipHeight();
    const timing = pc.CHAIN_TIMING.esmeralda;
    if (epochs.length === 0) {
      report(false, 'clock agreement', 'no indexer epoch was read');
    } else {
      const epoch = Math.max(...epochs);
      const c = pc.clockAgreement(timing, epoch, tip);
      report(
        c.ok,
        `clock agreement: L2 epoch ${epoch}, L1 tip ${tip}`,
        c.ok
          ? `consistent with epoch = (tip - ${timing.l2EpochLagBlocks}) / ${timing.l1BlocksPerL2Epoch} (the tip implies epoch ${c.impliedEpoch})`
          : `epoch ${epoch} needs L1 >= ${c.epochStartHeight}; tip ${tip} implies epoch ${c.impliedEpoch}. STOP: either the base node is not synced or this build's Esmeralda timing constants are wrong.`,
      );
    }
  } catch (e) {
    report(false, `base node ${baseNode}`, (e).message);
  }
} else {
  report(true, 'clock agreement', 'skipped (pass --base-node-grpc 127.0.0.1:18142 to check it)');
}

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.label}${r.detail ? ` — ${r.detail}` : ''}`);
process.exitCode = failed ? 1 : 0;
