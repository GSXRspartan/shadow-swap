#!/usr/bin/env node
// Guarded publication of the CrossLayerHtlc template through a LOCAL walletd on ESMERALDA.
//
// Default is a DRY RUN: it verifies the artifact's sha256 against the reproducible manifest,
// checks the walletd network, and asks walletd for the publication fee. Nothing is submitted.
//
// Submitting requires BOTH --submit and --i-have-authorisation: publication spends testnet
// funds and creates a permanent template, and the project's rule is that it happens only with
// explicit human authorisation.
//
//   node tools/live-executor/publish-cross-layer-htlc.mjs --wasm <artifact> [--walletd http://127.0.0.1:5100] [--max-fee 3000000]
//   node tools/live-executor/publish-cross-layer-htlc.mjs --wasm <artifact> --submit --i-have-authorisation
//
// walletd rewrites the binary with wasm-opt before publishing (tari_walletd wasm_optimizer.rs),
// so the published template's address is derived from the OPTIMISED bytes. Predict and then
// verify it with tools/template-publication (see docs/CROSS_LAYER_HTLC_DEPLOYMENT.md).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WalletdExecutor } from './walletd.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST = path.resolve(HERE, '..', '..', 'templates', 'WASM_SHA256SUMS.v0501.linux');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

export function pinnedSha256(manifestText, file = 'cross_layer_htlc.wasm') {
  const line = manifestText.split('\n').find((l) => l.trim().endsWith(`  ${file}`));
  if (line === undefined) throw new Error(`${file} is not in the reproducible manifest`);
  return line.trim().split(/\s+/)[0];
}

async function main() {
  const wasmPath = arg('wasm');
  if (typeof wasmPath !== 'string') throw new Error('--wasm <path to the reproducible cross_layer_htlc.wasm> is required');
  const binary = fs.readFileSync(wasmPath);
  const sha = crypto.createHash('sha256').update(binary).digest('hex');
  const pinned = pinnedSha256(fs.readFileSync(MANIFEST, 'utf8'));
  if (sha !== pinned) throw new Error(`artifact sha256 ${sha} is not the reproducible build ${pinned}; rebuild with tools/build-templates.sh`);

  const submit = arg('submit') === true;
  if (submit && arg('i-have-authorisation') !== true) {
    throw new Error('Publication needs explicit human authorisation: re-run with --submit --i-have-authorisation only once it has been given.');
  }
  const executor = new WalletdExecutor({
    url: typeof arg('walletd') === 'string' ? arg('walletd') : undefined,
    maxFeePerTxMicro: typeof arg('max-fee') === 'string' ? Number(arg('max-fee')) : 3_000_000,
    ledgerPath: path.join(HERE, 'live-op-ledger.jsonl'),
  });
  const result = await executor.publishTemplate({
    opId: `publish-cross-layer-htlc-${sha.slice(0, 12)}`,
    intent: 'Publish the CrossLayerHtlc template (reproducible Linux build) on Esmeralda',
    binary,
    dryRunOnly: !submit,
    meta: { artifactSha256: sha },
  });
  console.log(JSON.stringify({ artifactSha256: sha, ...result, raw: undefined }, null, 2));
  if (!submit) console.log('Dry run only. Nothing was published.');
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e) => {
    console.error(`error: ${e.message}`);
    process.exit(1);
  });
}
