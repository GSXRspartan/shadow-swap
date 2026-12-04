// Fail-closed regression tests for network-gate.mjs. Pure: no wallet, network, filesystem state or process spawn.
// Operator consent and protocol compatibility are separate requirements; consent must never substitute for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  NETWORK_COMPATIBILITY, OPERATOR_CONSENT_ENV, assessProtocolCompatibility, authorizeNetworkWrites, createNetworkGate, hasOperatorConsent,
} from '../network-gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const CONSENT = { [OPERATOR_CONSENT_ENV]: '1' };
const codes = (r) => r.blockers.map((b) => b.code);

// ---- operator consent is strict and is only one of two requirements ------------------------------------------------

test('consent: only the exact string "1" counts', () => {
  assert.equal(hasOperatorConsent(CONSENT), true);
  for (const v of ['0', 'false', 'true', 'yes', ' 1', '1 ', '01', '', '   ', 'test', undefined, null]) {
    assert.equal(hasOperatorConsent({ [OPERATOR_CONSENT_ENV]: v }), false, JSON.stringify(v));
  }
  assert.equal(hasOperatorConsent({}), false);
  assert.equal(hasOperatorConsent(undefined), false);
});

// ---- the shipped record: no public network is compatible, so consent is irrelevant ---------------------------------

test('esmeralda, nextnet, stagenet: not compatible, and consent never changes that', () => {
  for (const network of ['esmeralda', 'nextnet', 'stagenet']) {
    const without = authorizeNetworkWrites({ network, env: {} });
    const withConsent = authorizeNetworkWrites({ network, env: CONSENT, walletVersions: ['6.3.0-pre.6'] });
    for (const r of [without, withConsent]) {
      assert.equal(r.allowed, false, network);
      assert.equal(r.compatible, false, network);
      assert.ok(codes(r).includes('CONSENSUS_UNSAFE'), `${network}: P1 must be reported`);
      assert.ok(codes(r).includes('WALLET_AMOUNT_PROMISE_UNAVAILABLE'), `${network}: P2 must be reported`);
    }
    assert.equal(without.compatible, withConsent.compatible, 'consent must not influence compatibility');
    assert.equal(withConsent.consent, true);
  }
});

test('every consent-like value is refused on esmeralda', () => {
  for (const v of ['1', '0', 'false', 'true', 'yes', ' ', 'test', 'set-on-purpose']) {
    assert.equal(authorizeNetworkWrites({ network: 'esmeralda', env: { [OPERATOR_CONSENT_ENV]: v }, walletVersions: ['6.3.0-pre.6'] }).allowed, false, v);
  }
});

test('assessProtocolCompatibility takes no environment: compatibility is not configurable', () => {
  assert.equal(assessProtocolCompatibility.length <= 2, true);
  assert.equal(assessProtocolCompatibility('esmeralda').compatible, false);
});

test('mainnet is refused whatever the spelling, consent or wallet', () => {
  for (const network of ['mainnet', 'Mainnet', 'MAINNET', 'tari-mainnet', 'esmeralda-mainnet']) {
    const r = authorizeNetworkWrites({ network, env: CONSENT, walletVersions: ['6.3.0-pre.6'] });
    assert.equal(r.allowed, false, network);
    assert.deepEqual(codes(r), ['MAINNET_REFUSED'], network);
  }
});

test('unknown, mistyped, malformed and prototype-key networks are refused, even with consent', () => {
  for (const network of ['esmeralda ', 'Esmeralda', 'ESMERALDA', 'esme', 'localnet2', 'local', '', '__proto__', 'constructor', 'toString', 'hasOwnProperty', undefined, null, 7, {}, ['esmeralda']]) {
    const r = authorizeNetworkWrites({ network, env: CONSENT, walletVersions: ['x'] });
    assert.equal(r.allowed, false, String(network));
    assert.deepEqual(codes(r), ['UNKNOWN_NETWORK'], String(network));
  }
});

test('isolated networks (localtest, localnet) need no consent and no compatibility record', () => {
  for (const network of ['localtest', 'localnet']) {
    const r = authorizeNetworkWrites({ network, env: {} });
    assert.equal(r.allowed, true, network);
    assert.equal(r.isolated, true);
  }
});

test('the shipped record cannot be mutated at runtime', () => {
  assert.throws(() => { NETWORK_COMPATIBILITY.esmeralda.stealthInputLockAdmission = true; }, TypeError);
  assert.throws(() => { NETWORK_COMPATIBILITY.esmeralda.amountPromisingWalletVersions.push('6.3.0-pre.6'); }, TypeError);
  assert.throws(() => { NETWORK_COMPATIBILITY.newnet = { isolated: true }; }, TypeError);
  assert.equal(authorizeNetworkWrites({ network: 'esmeralda', env: CONSENT, walletVersions: ['6.3.0-pre.6'] }).allowed, false);
});

// ---- hypothetical tables: both requirements are individually necessary ----------------------------------------------

const RELEASE = '9.9.9';
const gateFor = (rec) => createNetworkGate({ testnet: rec });
const full = { isolated: false, stealthInputLockAdmission: true, amountPromisingWalletVersions: [RELEASE] };

test('compatible + wallet verified + consent: allowed (the only way a public network is ever allowed)', () => {
  const r = gateFor(full).authorizeNetworkWrites({ network: 'testnet', env: CONSENT, walletVersions: [RELEASE] });
  assert.equal(r.allowed, true);
});

test('compatible but NO consent: refused', () => {
  const r = gateFor(full).authorizeNetworkWrites({ network: 'testnet', env: {}, walletVersions: [RELEASE] });
  assert.equal(r.allowed, false);
  assert.equal(r.compatible, true);
  assert.deepEqual(codes(r), ['OPERATOR_CONSENT_REQUIRED']);
});

test('consent but P1 missing: refused (consent is not a substitute)', () => {
  const g = gateFor({ ...full, stealthInputLockAdmission: false });
  for (const v of [true, 'true', 1, undefined, null]) {
    const r = createNetworkGate({ testnet: { ...full, stealthInputLockAdmission: v } }).authorizeNetworkWrites({ network: 'testnet', env: CONSENT, walletVersions: [RELEASE] });
    assert.equal(r.allowed, v === true, String(v));
  }
  const r = g.authorizeNetworkWrites({ network: 'testnet', env: CONSENT, walletVersions: [RELEASE] });
  assert.deepEqual(codes(r), ['CONSENSUS_UNSAFE']);
});

test('consent but P2 missing (no recorded release): refused', () => {
  for (const list of [[], undefined, null, 'x']) {
    const r = gateFor({ ...full, amountPromisingWalletVersions: list }).authorizeNetworkWrites({ network: 'testnet', env: CONSENT, walletVersions: [RELEASE] });
    assert.equal(r.allowed, false, JSON.stringify(list));
    assert.deepEqual(codes(r), ['WALLET_AMOUNT_PROMISE_UNAVAILABLE']);
  }
});

test('consent + compatible network but the wallet in use is not a recorded release: refused', () => {
  const g = gateFor(full);
  for (const walletVersions of [['6.3.0-pre.6'], [RELEASE, '6.3.0-pre.6'], [], [null], [9], undefined]) {
    const r = g.authorizeNetworkWrites({ network: 'testnet', env: CONSENT, walletVersions });
    assert.equal(r.allowed, false, JSON.stringify(walletVersions));
    assert.deepEqual(codes(r), ['WALLET_VERSION_UNVERIFIED'], JSON.stringify(walletVersions));
  }
});

// ---- drift tripwire and static guards ---------------------------------------------------------------------------------

test('parity: the app records no network with stealth input lock admission, so the companion must record none either', () => {
  const app = readFileSync(path.join(REPO, 'apps/web/src/services/protocolDeployment.ts'), 'utf8');
  const enabled = [...app.matchAll(/stealthInputLockAdmission:\s*true/g)].length;
  const companionEnabled = Object.values(NETWORK_COMPATIBILITY).filter((r) => r.stealthInputLockAdmission === true).length;
  assert.equal(enabled, 0, 'the app now records lock admission for a deployment: review network-gate.mjs in the same change');
  assert.equal(companionEnabled, enabled, 'companion and app records must change together, by reviewed code change');
});

test('static: no companion entry point decides writes from the environment variable directly', () => {
  for (const f of ['bridge.mjs', 'esmeralda-agent.mjs']) {
    const src = readFileSync(path.join(HERE, '..', f), 'utf8');
    assert.doesNotMatch(src, /process\.env\.REAL_CROSSCHAIN_SUBMIT_ENV/, `${f} must go through network-gate.mjs`);
    assert.match(src, /network-gate\.mjs/, `${f} must use the shared gate`);
  }
});

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (['node_modules', 'dist', 'target', '.git', 'coverage'].includes(name)) continue;
    const p = path.join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* walk(p);
    else if (/\.(ts|tsx|mjs|cjs|js)$/.test(name)) yield p;
  }
}

test('static: the legacy cross-layer coordinator (consent-only gate) has no caller outside protocol-client', () => {
  const names = '(?:beginL1Funding|beginL2Funding|revealAndClaimL2)';
  const uses = new RegExp(`\\b${names}\\s*\\(|import[^;]*\\b${names}\\b|require\\([^)]*\\)[^;]*\\b${names}\\b`);
  const offenders = [];
  for (const f of walk(REPO)) {
    const rel = path.relative(REPO, f).split(path.sep).join('/');
    if (rel.startsWith('packages/protocol-client/') || /(^|\/)(test|tests|build-test)\//.test(rel) || /\.test\./.test(rel)) continue;
    if (uses.test(readFileSync(f, 'utf8'))) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], 'a caller of the coordinator write path must also check compatibility (crossLayerAvailability)');
});
