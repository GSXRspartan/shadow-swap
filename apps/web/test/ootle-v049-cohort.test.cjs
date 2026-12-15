require('./bootstrap.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');

const cohort = require('../build-test/lib/ootleCohort.js');
const deployment = require('../build-test/services/protocolDeployment.js');

test('v0.50.1 indexers retain the v0.49-reset CBOR decoding cohort', () => {
  const result = cohort.classifyIndexerVersion('0.50.1');
  assert.equal(result.ok, true);
  assert.equal(result.cohort.generation, 'V049_RESET');
  assert.equal(result.cohort.wireFormat, 'CBOR_VALUES');
  assert.equal(cohort.PINNED_OOTLE_RELEASE.tag, 'v0.50.1');
  assert.equal(cohort.PINNED_OOTLE_RELEASE.commit, '0b3f364dd0eaff9997b08d722948619981b62ce7');
});

test('v0.57.0 indexers retain the v0.49-reset CBOR decoding cohort (verified live 2026-12-15)', () => {
  const result = cohort.classifyIndexerVersion('0.57.0');
  assert.equal(result.ok, true);
  assert.equal(result.cohort.generation, 'V049_RESET');
  assert.equal(result.cohort.wireFormat, 'CBOR_VALUES');
  assert.equal(result.cohort.major, 0);
  assert.equal(result.cohort.minor, 57);
  // Only the exact 0.57.0 patch was verified — 0.57.1+ are refused until separately verified
  const v571 = cohort.classifyIndexerVersion('0.57.1');
  assert.equal(v571.ok, false);
  // v0.56 was never observed and remains refused
  const v56 = cohort.classifyIndexerVersion('0.56.0');
  assert.equal(v56.ok, false);
  // v0.58 is not yet verified and must be refused
  const v58 = cohort.classifyIndexerVersion('0.58.0');
  assert.equal(v58.ok, false);
});

test('the v0.49-reset registry records only receipt-verified v0.50.1 public-pool deployment', () => {
  const v049 = deployment.deploymentFor('esmeralda', 'V049_RESET');
  const v048 = deployment.deploymentFor('esmeralda', 'V048_RESET');
  assert.equal(v049.registryKey, 'esmeralda@v049');
  assert.deepEqual(v049.poolTemplates, ['1c7d39e782b6ca5023ad186c7d5f82cb2ad171336cd75ae0025245fe84bebae3']);
  assert.deepEqual(v049.offerTemplates, []);
  assert.deepEqual(v049.crossLayerHtlcTemplates, []);
  assert.equal(deployment.crossLayerAvailability(v048).kind, 'INCOMPATIBLE_GENERATION');
  assert.equal(deployment.crossLayerAvailability(v049).kind, 'NOT_RECORDED');
});

test('unsupported versions produce accurate direction messages in rejection reason', () => {
  // Genuinely newer: major>0 or minor>57 → "newer than"
  const v058 = cohort.classifyIndexerVersion('0.58.0');
  assert.equal(v058.ok, false);
  assert.match(v058.reason, /newer than/);

  const v100 = cohort.classifyIndexerVersion('1.0.0');
  assert.equal(v100.ok, false);
  assert.match(v100.reason, /newer than/);

  // Genuinely older: minor<41 → "older than"
  const v040 = cohort.classifyIndexerVersion('0.40.0');
  assert.equal(v040.ok, false);
  assert.match(v040.reason, /older than/);

  const v010 = cohort.classifyIndexerVersion('0.10.0');
  assert.equal(v010.ok, false);
  assert.match(v010.reason, /older than/);

  // In-range but skipped (0.41-0.47, 0.53, 0.54, 0.56): "not within the verified range of"
  // (not "older than" or "newer than")
  const v056 = cohort.classifyIndexerVersion('0.56.0');
  assert.equal(v056.ok, false);
  assert.match(v056.reason, /not within the verified range of/);
  assert.doesNotMatch(v056.reason, /older than/);
  assert.doesNotMatch(v056.reason, /newer than/);

  const v053 = cohort.classifyIndexerVersion('0.53.0');
  assert.equal(v053.ok, false);
  assert.match(v053.reason, /not within the verified range of/);

  const v054 = cohort.classifyIndexerVersion('0.54.0');
  assert.equal(v054.ok, false);
  assert.match(v054.reason, /not within the verified range of/);
});
