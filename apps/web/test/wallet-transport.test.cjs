require('./bootstrap.cjs');
/**
 * Which wallet answers, and where its bridge may come from.
 *
 * Shadow Swap supports the Sapient extension, the Tari Universe web wallet (which frames the
 * dApp), and the WalletConnect transport that pairs with Sapient for Android. All three expose
 * the same `window.tari`, so nothing here detects a BRAND: capabilities are feature-detected and
 * unsupported operations fail closed. What is tested is the part that is a trust decision — the
 * origin a bridge is loaded from, and which provider is allowed to answer in each placement.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const wt = require('../build-test/lib/walletTransport.js');
const headers = require('../build-test/lib/deploymentHeaders.js');

const WALLET = 'https://universe.tari.mw';
const SELF_HOSTED = 'https://wallet.example.org';

// ---------------------------------------------------------------------------------------------
// The trusted-origin list is reviewed configuration, never an input
// ---------------------------------------------------------------------------------------------

test('a wallet origin must be an exact https origin; everything else is refused with a reason', () => {
  assert.equal(wt.parseWalletOrigin(' https://wallet.example.org '), SELF_HOSTED);
  assert.equal(wt.parseWalletOrigin('https://wallet.example.org/'), SELF_HOSTED);
  for (const bad of [
    'https://*.tari.mw',
    '*',
    'http://wallet.example.org',
    'https://user:pw@wallet.example.org',
    'https://wallet.example.org/dapp',
    'https://wallet.example.org/?x=1',
    'https://wallet.example.org/#f',
    'not a url',
    '',
    'javascript:alert(1)',
  ]) {
    assert.throws(() => wt.parseWalletOrigin(bad), wt.WalletOriginError, bad);
  }
});

test('the configured list keeps the default, adds operator origins, and drops bad ones loudly', () => {
  const { origins, rejected } = wt.walletOriginsFrom(`${SELF_HOSTED}, https://evil.example/path , ftp://x, *, ${SELF_HOSTED}`);
  assert.deepEqual(origins, [WALLET, SELF_HOSTED], 'deduplicated, default first');
  assert.equal(rejected.length, 3);
  assert.deepEqual(wt.walletOriginsFrom(undefined).origins, [WALLET], 'with nothing configured, only the default');
  // An operator who drops the hosted wallet entirely keeps a working deployment.
  assert.deepEqual(wt.walletOriginsFrom(SELF_HOSTED, '').origins, [SELF_HOSTED]);
});

// ---------------------------------------------------------------------------------------------
// Placement: a connector is loaded only for a trusted framer, and only from it
// ---------------------------------------------------------------------------------------------

const plan = (facts, trusted = [WALLET, SELF_HOSTED], vendoredConnectorPath) =>
  wt.planWalletTransport({ facts, trustedOrigins: trusted, vendoredConnectorPath });

test('a top-level page loads no wallet script at all', () => {
  const p = plan({ framed: false });
  assert.equal(p.placement, 'TOP_LEVEL');
  assert.equal(p.connectorUrl, undefined);
  assert.match(p.reason, /not framed/);
});

test('framed by a trusted wallet: the connector comes from THAT origin, so a self-hosted wallet works', () => {
  const hosted = plan({ framed: true, parentOrigin: WALLET });
  assert.equal(hosted.placement, 'EMBEDDED');
  assert.equal(hosted.connectorUrl, `${WALLET}/tari-connector.js`);

  const own = plan({ framed: true, parentOrigin: SELF_HOSTED });
  assert.equal(own.placement, 'EMBEDDED');
  assert.equal(own.connectorUrl, `${SELF_HOSTED}/tari-connector.js`);
  assert.equal(own.walletOrigin, SELF_HOSTED);
  // An operator-vendored copy is served by this app instead, with no third-party fetch at all.
  assert.equal(plan({ framed: true, parentOrigin: SELF_HOSTED }, [WALLET, SELF_HOSTED], '/vendor/tari-connector.js').connectorUrl, '/vendor/tari-connector.js');
});

test('framed by anything else: no bridge, because a bridge would hand it our transaction requests', () => {
  for (const origin of ['https://evil.example', 'https://universe.tari.mw.evil.example', 'http://universe.tari.mw']) {
    const p = plan({ framed: true, parentOrigin: origin });
    assert.equal(p.placement, 'FRAMED_BY_UNKNOWN', origin);
    assert.equal(p.connectorUrl, undefined, origin);
  }
  // An origin the browser will not disclose is also not trusted.
  const unknown = plan({ framed: true });
  assert.equal(unknown.placement, 'FRAMED_BY_UNKNOWN');
  assert.equal(unknown.connectorUrl, undefined);
  // And removing the default from the list really does un-trust it.
  assert.equal(plan({ framed: true, parentOrigin: WALLET }, [SELF_HOSTED]).placement, 'FRAMED_BY_UNKNOWN');
});

test('the embedder origin is read from the browser, never from a message or a query parameter', () => {
  const scope = {
    parent: {},
    location: { origin: 'https://app.example', ancestorOrigins: { 0: WALLET, length: 1 } },
    document: { referrer: 'https://evil.example/attack' },
  };
  assert.equal(wt.embeddingFacts(scope).parentOrigin, WALLET, 'ancestorOrigins wins over a forgeable referrer');

  // Without ancestorOrigins (Firefox), the referrer the wallet sends is used.
  const ff = { parent: {}, location: { origin: 'https://app.example' }, document: { referrer: `${SELF_HOSTED}/dapps/shadow-swap` } };
  assert.equal(wt.embeddingFacts(ff).parentOrigin, SELF_HOSTED);
  // A same-origin referrer is a navigation inside our own frame, not an embedder.
  const same = { parent: {}, location: { origin: 'https://app.example' }, document: { referrer: 'https://app.example/swap' } };
  assert.equal(wt.embeddingFacts(same).parentOrigin, undefined);
  assert.equal(wt.embeddingFacts(same).framed, true);
  // Not framed at all.
  const top = { parent: undefined, location: { origin: 'https://app.example' }, document: { referrer: '' } };
  top.parent = top;
  assert.deepEqual(wt.embeddingFacts(top), { framed: false });
});

// ---------------------------------------------------------------------------------------------
// The embedded provider must not be shadowed by an installed extension
// ---------------------------------------------------------------------------------------------

test('inside a wallet frame, an extension answering instead of the wallet is a refusal', () => {
  const embedded = plan({ framed: true, parentOrigin: WALLET });
  assert.equal(wt.describeTransport({ transport: 'embedded' }), 'embedded');
  assert.equal(wt.describeTransport({ transport: 'walletconnect' }), 'walletconnect');
  assert.equal(wt.describeTransport({}), 'extension');
  assert.equal(wt.describeTransport({ transport: null }), 'extension');
  assert.equal(wt.describeTransport(undefined), 'unknown');

  assert.equal(wt.transportMismatch(embedded, { transport: 'embedded' }), undefined, 'the wallet answering its own frame is correct');
  const shadowed = wt.transportMismatch(embedded, {});
  assert.match(shadowed, /installed browser extension/);
  assert.match(shadowed, /different wallet than the one you are looking at/);
  assert.match(wt.transportMismatch(embedded, { transport: 'walletconnect' }), /walletconnect transport/);

  // A top-level page may legitimately be answered by an extension or by WalletConnect.
  const top = plan({ framed: false });
  assert.equal(wt.transportMismatch(top, {}), undefined);
  assert.equal(wt.transportMismatch(top, { transport: 'walletconnect' }), undefined);
  // A bridge answering inside an untrusted frame is reported, not used.
  assert.match(wt.transportMismatch(plan({ framed: true, parentOrigin: 'https://evil.example' }), { transport: 'embedded' }), /does not trust/);
});

// ---------------------------------------------------------------------------------------------
// Loading: a wallet host that has gone away must not break the app
// ---------------------------------------------------------------------------------------------

function fakeDocument() {
  const scripts = [];
  return {
    scripts,
    head: { appendChild: (el) => scripts.push(el) },
    querySelector: () => null,
    createElement: () => {
      const listeners = {};
      return {
        dataset: {},
        addEventListener: (name, fn) => { listeners[name] = fn; },
        fire: (name) => listeners[name]?.(),
      };
    },
  };
}

test('a connector that fails, or never answers, leaves the app running with no wallet', async () => {
  const doc = fakeDocument();
  const p = plan({ framed: true, parentOrigin: WALLET });
  const pending = wt.loadWalletConnector(p, { document: doc, timeoutMs: 50 });
  doc.scripts[0].fire('error');
  const failed = await pending;
  assert.equal(failed.loaded, false);
  assert.match(failed.reason, /Shadow Swap keeps working/);

  const doc2 = fakeDocument();
  const timedOut = await wt.loadWalletConnector(p, { document: doc2, timeoutMs: 10 });
  assert.equal(timedOut.loaded, false);
  assert.match(timedOut.reason, /did not load in time/);

  const doc3 = fakeDocument();
  const ok = wt.loadWalletConnector(p, { document: doc3, timeoutMs: 1000 });
  assert.equal(doc3.scripts[0].src, `${WALLET}/tari-connector.js`);
  assert.equal(doc3.scripts[0].async, true);
  doc3.scripts[0].fire('load');
  assert.equal((await ok).loaded, true);

  // Nothing is appended when there is nothing to load.
  const doc4 = fakeDocument();
  assert.equal((await wt.loadWalletConnector(plan({ framed: false }), { document: doc4 })).loaded, false);
  assert.equal(doc4.scripts.length, 0);
});

// ---------------------------------------------------------------------------------------------
// The deployment policy follows the same list
// ---------------------------------------------------------------------------------------------

test('the CSP allows exactly the trusted wallet origins to frame and to serve scripts', () => {
  const csp = headers.CONTENT_SECURITY_POLICY;
  for (const origin of headers.WALLET_DAPP_ORIGINS) {
    assert.ok(csp.includes(`frame-ancestors 'self' ${headers.WALLET_DAPP_ORIGINS.join(' ')}`), 'every trusted origin may frame the app');
    assert.ok(csp.includes(origin), origin);
  }
  assert.ok(!csp.includes('*'), 'no wildcard anywhere in the policy');
  assert.ok(!/unsafe-eval(?!')/.test(csp.replace("'wasm-unsafe-eval'", '')), 'no unsafe-eval');
  assert.ok(!csp.includes("'unsafe-inline'") || csp.includes("style-src 'self' 'unsafe-inline'"), 'unsafe-inline only for styles');
});

test('the meta policy matches the response header, minus the directive meta cannot carry', () => {
  const meta = headers.metaContentSecurityPolicy();
  assert.ok(!meta.includes('frame-ancestors'), 'browsers ignore frame-ancestors in a meta tag, so it is not claimed there');
  for (const directive of headers.CONTENT_SECURITY_POLICY.split('; ')) {
    if (directive.startsWith('frame-ancestors')) continue;
    assert.ok(meta.includes(directive), `the meta policy must not be narrower than the header: ${directive}`);
  }
  // The built artifact carries that exact policy, so the browser's intersection of the two
  // cannot block a wallet the header allows.
  const built = path.join(__dirname, '..', 'dist', 'index.html');
  if (fs.existsSync(built)) {
    const html = fs.readFileSync(built, 'utf8');
    const found = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html);
    assert.ok(found !== null, 'the built index.html carries a meta CSP');
    assert.equal(found[1], meta);
  }
});

test('the built app loads no third-party script, so a retired wallet host cannot break it', () => {
  const built = path.join(__dirname, '..', 'dist', 'index.html');
  if (!fs.existsSync(built)) return;
  const html = fs.readFileSync(built, 'utf8');
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, '');
  const external = [...withoutComments.matchAll(/<script[^>]*\ssrc="(https?:\/\/[^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(external, [], 'the connector is loaded at runtime, only inside a trusted wallet frame');
});

// ---------------------------------------------------------------------------------------------
// Sapient for Android: WalletConnect, opt-in, and never a silent third-party script
// ---------------------------------------------------------------------------------------------

test('WalletConnect pairing is off unless configured, and then only from a trusted origin', () => {
  const top = { framed: false };
  assert.equal(wt.planWalletTransport({ facts: top, trustedOrigins: [WALLET] }).placement, 'TOP_LEVEL');
  assert.equal(wt.planWalletTransport({ facts: top, trustedOrigins: [WALLET] }).connectorUrl, undefined);

  // Enabled, pointed at a trusted origin: the connector is loaded from there.
  const on = wt.planWalletTransport({ facts: top, trustedOrigins: [WALLET, SELF_HOSTED], walletConnect: { connectorOrigin: SELF_HOSTED } });
  assert.equal(on.placement, 'WALLETCONNECT');
  assert.equal(on.connectorUrl, `${SELF_HOSTED}/tari-connector.js`);

  // Enabled but pointed somewhere untrusted, or nowhere: nothing is loaded, and an extension
  // still works. Enabling a phone wallet must not sneak a third-party script onto every page.
  for (const wc of [{ connectorOrigin: 'https://evil.example' }, { connectorOrigin: undefined }, {}]) {
    const off = wt.planWalletTransport({ facts: top, trustedOrigins: [WALLET], walletConnect: wc });
    assert.equal(off.placement, 'TOP_LEVEL', JSON.stringify(wc));
    assert.equal(off.connectorUrl, undefined, JSON.stringify(wc));
  }
  // A vendored copy needs no third-party origin at all.
  const vendored = wt.planWalletTransport({ facts: top, trustedOrigins: [WALLET], walletConnect: {}, vendoredConnectorPath: '/vendor/tari-connector.js' });
  assert.equal(vendored.placement, 'WALLETCONNECT');
  assert.equal(vendored.connectorUrl, '/vendor/tari-connector.js');

  // A wallet FRAME answering a top-level WalletConnect page is a mismatch, not a bonus.
  assert.match(wt.transportMismatch(on, { transport: 'embedded' }), /not framed by a trusted wallet/);
  assert.equal(wt.transportMismatch(on, { transport: 'walletconnect' }), undefined);
  assert.equal(wt.transportMismatch(on, {}), undefined, 'an extension on the same page is still fine');
});

test('connector SRI pin: optional, validated, and never silently ignored', () => {
  assert.equal(wt.parseConnectorIntegrity(undefined), undefined);
  assert.equal(wt.parseConnectorIntegrity('  '), undefined);
  const pin = 'sha384-oqVuAfXRKap7fdgcCY5uykM6+R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8wC';
  assert.equal(wt.parseConnectorIntegrity(pin), pin);
  assert.equal(wt.parseConnectorIntegrity(`${pin}  sha512-AAAA`), `${pin} sha512-AAAA`, 'several pins are allowed, normalised');
  for (const bad of ['sha1-abc', 'md5-abc', 'sha384-', 'sha384 abc', 'oqVuAfXRKap7', 'sha384-abc!', `${pin} nope`]) {
    assert.throws(() => wt.parseConnectorIntegrity(bad), wt.WalletOriginError, bad);
  }
});

test('connector SRI pin reaches the script element, with CORS mode so the browser can check it', async () => {
  const appended = [];
  const doc = {
    createElement: () => {
      const el = { dataset: {}, listeners: {}, addEventListener(k, f) { this.listeners[k] = f; } };
      return el;
    },
    head: { appendChild(el) { appended.push(el); setImmediate(() => el.listeners.load()); } },
  };
  const plan = wt.planWalletTransport({ facts: { framed: true, parentOrigin: SELF_HOSTED }, trustedOrigins: [WALLET, SELF_HOSTED] });
  const pin = 'sha384-oqVuAfXRKap7fdgcCY5uykM6+R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8wC';
  const r = await wt.loadWalletConnector(plan, { document: doc, integrity: pin });
  assert.equal(r.loaded, true);
  assert.equal(appended[0].src, `${SELF_HOSTED}/tari-connector.js`, 'from the matched trusted origin, never from the referrer string');
  assert.equal(appended[0].integrity, pin);
  assert.equal(appended[0].crossOrigin, 'anonymous');
});
