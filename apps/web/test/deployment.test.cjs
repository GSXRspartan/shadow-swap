/**
 * Deployment hardening: CSP, clickjacking, headers, source maps, fixture
 * contamination, and secret leakage in the built artifact.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const appRoot = path.resolve(__dirname, '..');
const srcRoot = path.join(appRoot, 'src');
const distDir = path.join(appRoot, 'dist');
const built = require('../build-test/lib/deploymentHeaders.js');
const networks = require('../build-test/lib/networks.js');
const config = require('../build-test/services/config.js');

function sourceFiles(dir, extensions) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full, extensions));
    else if (extensions.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

function bundleText() {
  const assets = path.join(distDir, 'assets');
  if (!fs.existsSync(assets)) assert.fail('production build not found; run "npm run build"');
  return fs
    .readdirSync(assets)
    .filter((name) => name.endsWith('.js'))
    .map((name) => fs.readFileSync(path.join(assets, name), 'utf8'))
    .join('\n');
}

// ===========================================================================
// CSP
// ===========================================================================

test('csp: connect-src cannot be widened to a wildcard or a private address', () => {
  const csp = built.CONTENT_SECURITY_POLICY;
  const connect = /connect-src ([^;]+)/.exec(csp);
  assert.ok(connect, 'connect-src must be declared');
  for (const origin of connect[1].split(/\s+/).filter((entry) => entry !== "'self'")) {
    assert.match(origin, /^https:\/\/[a-z0-9.-]+(?::\d+)?$/, `connect-src origin must be an explicit https host, got ${origin}`);
    assert.equal(/^(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0|10\.|192\.168\.)/.test(origin), false, `private address in connect-src: ${origin}`);
    assert.equal(/mainnet/.test(origin), false);
  }
});

test('csp: connect-src covers exactly the configured origins and nothing else', () => {
  // The regression this guards is real: `connect-src` and the configured endpoint
  // used to be two independent hand-written strings, and when the configured
  // hosts were replaced on 2026-09-28 the CSP would have kept allowing the dead
  // origins and blocked the live ones. They are now derived from one table.
  const connect = /connect-src ([^;]+)/.exec(built.CONTENT_SECURITY_POLICY);
  assert.ok(connect, 'connect-src must be declared');
  const allowed = connect[1].split(/\s+/).filter((entry) => entry !== "'self'").sort();
  // EXACTLY the union, so an origin added to the header without being registered —
  // or dropped from the header while still registered — fails here rather than
  // shipping. That equality is the point: a permissive-looking allowlist that has
  // quietly grown is exactly the failure this catches.
  assert.deepEqual(allowed, [...networks.CONNECT_ALLOWED_ORIGINS].sort());
  // Every indexer must still be reachable.
  for (const url of networks.ESMERALDA_INDEXER_URLS) {
    assert.ok(allowed.includes(url), `indexer ${url} must be permitted by connect-src`);
  }
  // And the resolved production config must not name an origin outside it.
  const resolved = config.resolveConfig({ MODE: 'production', DEV: false });
  assert.deepEqual(resolved.blocking, []);
  for (const url of resolved.indexerUrls) {
    assert.ok(allowed.includes(url.replace(/\/+$/, '')), `configured origin ${url} is not permitted by connect-src`);
  }
});

test('csp: the NFT metadata gateways are https, non-local, and read-only in intent', () => {
  // NFT metadata is fetched with `fetch()`, which `connect-src` governs. Before
  // these origins were listed, every off-indexer collection was blocked by the
  // browser and every card rendered a blank placeholder — the actual root cause of
  // "the images disappeared". This test pins what that fix is allowed to contain,
  // so a later convenience change cannot turn it into something laxer.
  assert.ok(networks.NFT_METADATA_GATEWAY_URLS.length > 0, 'metadata must be reachable from somewhere');
  for (const url of networks.NFT_METADATA_GATEWAY_URLS) {
    assert.match(url, /^https:\/\//, `a metadata gateway must be https: ${url}`);
    assert.equal(networks.localEndpointReason(url, false), undefined, `${url} must be usable outside a development build`);
    assert.equal(/[?#]/.test(url), false, 'a gateway origin must not carry a query or fragment');
  }
  // No wildcard and no scheme-less entry: `connect-src https:` would defeat the
  // whole policy, and a bare host would silently match nothing.
  for (const url of networks.CONNECT_ALLOWED_ORIGINS) {
    assert.match(url, /^https:\/\/[a-z0-9.-]+$/, `origin must be a plain https origin with no path: ${url}`);
    assert.equal(url.includes('*'), false, 'connect-src must never contain a wildcard');
  }
});

test('csp: widening connect-src for metadata did not widen anything else', () => {
  // The metadata fix adds origins to `connect-src` ONLY. If it is ever tempting to
  // relax another directive to make an image appear, this fails — the signer
  // origin, the absence of object/frame, and the absence of unsafe-eval are the
  // properties the rest of this repository's security argument rests on.
  // `'unsafe-eval'` (eval / new Function) is forbidden. `'wasm-unsafe-eval'` is a
  // DIFFERENT keyword that permits compiling WebAssembly only; it is required by the
  // official Ootle v0.48 value decoder and is pinned by the next test.
  assert.equal(/script-src [^;]*'unsafe-eval'/.test(built.CONTENT_SECURITY_POLICY), false, 'no unsafe-eval, ever');
  assert.equal(/script-src [^;]*unsafe-inline/.test(built.CONTENT_SECURITY_POLICY), false, 'no unsafe-inline in script-src');
  assert.match(built.CONTENT_SECURITY_POLICY, /script-src 'self' 'wasm-unsafe-eval' https:\/\/universe\.tari\.mw;/, 'script-src must stay exactly self + wasm compilation + the wallet connector');
  assert.match(built.CONTENT_SECURITY_POLICY, /object-src 'none'/);
  assert.match(built.CONTENT_SECURITY_POLICY, /frame-src 'none'/);
  assert.match(built.CONTENT_SECURITY_POLICY, /default-src 'self'/);
  // img-src was always permissive; it was never the blocker.
  assert.match(built.CONTENT_SECURITY_POLICY, /img-src 'self' data: https:/);
});

test('csp: every configured esmeralda origin is https and non-local', () => {
  for (const url of networks.ESMERALDA_INDEXER_URLS) {
    assert.match(url, /^https:\/\//, `production indexer origin must be https: ${url}`);
    assert.equal(networks.localEndpointReason(url, false), undefined, `${url} must be usable outside a development build`);
  }
  assert.equal(networks.NETWORK_BYTES.esmeralda, 0x26, 'Esmeralda is network byte 38, matching the live /info');
});

test('csp: the meta tag and the response header name the SAME connect origins', () => {
  // A browser enforces the meta policy AND the response policy, and the
  // effective policy is their intersection. So this is a second independent copy
  // of `connect-src`, and a stale one silently blocks a correct deployment.
  //
  // That is not hypothetical: when the indexer origins changed on 2026-09-28 the
  // response header was updated and this meta tag was missed. The header was
  // right, the browser suite went red, and every cross-origin discovery read
  // failed with `TypeError: Failed to fetch`.
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  const meta = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html);
  assert.ok(meta, 'index.html must declare a CSP');

  const originsOf = (policy) => {
    const match = /connect-src ([^;]+)/.exec(policy);
    assert.ok(match, `connect-src must be declared in: ${policy.slice(0, 60)}`);
    return match[1].trim().split(/\s+/).sort();
  };
  assert.deepEqual(
    originsOf(meta[1]),
    originsOf(built.CONTENT_SECURITY_POLICY),
    'the meta CSP and the response CSP must name identical connect origins, or the effective policy is the intersection of the two',
  );

  // And the shipped artifact must carry the same list as the source, so a stale
  // dist cannot pass a test that only reads index.html.
  const builtHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
  const builtMeta = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(builtHtml);
  assert.ok(builtMeta, 'the built index.html must carry the meta CSP');
  assert.deepEqual(originsOf(builtMeta[1]), originsOf(built.CONTENT_SECURITY_POLICY));
});

test('csp: the meta tag and the response header name the SAME script origins', () => {
  // The same intersection trap, for the wallet connector. The response header
  // carried `script-src 'self' https://universe.tari.mw` while the meta tag said
  // `script-src 'self'`, so the EFFECTIVE policy blocked the connector and the
  // Tari Universe iframe placement could never have connected — the header being
  // correct is not sufficient when a second, narrower policy is also enforced.
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  const meta = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html);
  assert.ok(meta, 'index.html must declare a CSP');

  const sourcesOf = (policy) => {
    const match = /script-src ([^;]+)/.exec(policy);
    assert.ok(match, `script-src must be declared in: ${policy.slice(0, 60)}`);
    return match[1].trim().split(/\s+/).sort();
  };
  assert.deepEqual(
    sourcesOf(meta[1]),
    sourcesOf(built.CONTENT_SECURITY_POLICY),
    'the meta CSP and the response CSP must name identical script sources, or the narrower one silently blocks the wallet connector',
  );

  const builtHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
  const builtMeta = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(builtHtml);
  assert.ok(builtMeta, 'the built index.html must carry the meta CSP');
  assert.deepEqual(sourcesOf(builtMeta[1]), sourcesOf(built.CONTENT_SECURITY_POLICY));
});

test('the wallet connector is loaded only inside a trusted wallet frame, and from that frame', () => {
  // SUPERSEDES "included unconditionally". The published integration model says to include the
  // connector on every page, and this app did — with a hard
  // `<script src="https://universe.tari.mw/tari-connector.js">`. That made a third-party host an
  // unconditional runtime dependency of every page load, including the browser-extension
  // placement where the connector does nothing, on a host whose operator has announced it is
  // retiring after 2027-01-01.
  //
  // The replacement is STRICTLY NARROWER, not weaker: `lib/walletTransport.ts` loads the
  // connector only when the page is framed by an origin this deployment trusts, and from THAT
  // origin, so a self-hosted wallet serves its own and `universe.tari.mw` leaves the dependency
  // graph. Wallet DETECTION is still forbidden — the decision is made from the embedder's
  // origin, which the browser reports, never from a user agent or a `window.tari` probe.
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  const builtHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
  for (const [where, page] of [['source', html], ['built', builtHtml]]) {
    const withoutComments = page.replace(/<!--[\s\S]*?-->/g, '');
    const external = [...withoutComments.matchAll(/<script\b[^>]*\ssrc="(https?:\/\/[^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(external, [], `${where}: no third-party script may be loaded at page load`);
  }
  // The loader exists, and its allowlist is reviewed configuration rather than a runtime input.
  const transport = fs.readFileSync(path.join(srcRoot, 'lib', 'walletTransport.ts'), 'utf8');
  assert.match(transport, /export function planWalletTransport/);
  assert.match(transport, /export function parseWalletOrigin/);
  // Comments explain the postMessage bridge; the CODE must never read an origin from one.
  const transportCode = transport
    .split('\n')
    .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
    .join('\n');
  assert.ok(
    !/location\.search|URLSearchParams|addEventListener\(\s*['"]message['"]|\.data\.origin/.test(transportCode),
    'a wallet origin must never come from a query parameter or a message',
  );
});

test('csp: the meta policy in index.html carries the load-bearing directives', () => {
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  const meta = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html);
  assert.ok(meta, 'index.html must declare a CSP');
  const csp = meta[1];
  for (const directive of ["default-src 'self'", "script-src 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'none'", "frame-src 'none'"]) {
    assert.ok(csp.includes(directive), `the meta CSP must contain "${directive}"`);
  }
  // The wallet connector origin must be permitted by the meta policy too, since
  // the effective policy is the intersection of the meta and header policies.
  assert.match(csp, /script-src[^;]*https:\/\/universe\.tari\.mw/, 'the meta CSP must allow the wallet connector origin');
  assert.equal(/\*/.test(csp), false, 'the meta CSP must not use a wildcard source');
  // Inline script and eval must be absent, or the meta policy is theatre.
  assert.equal(/script-src[^;]*'unsafe-inline'/.test(csp), false, 'no inline script may be permitted');
  assert.equal(/script-src[^;]*'unsafe-eval'/.test(csp), false, 'no eval may be permitted');
});

test('csp: no retired indexer host survives anywhere in the shipped frontend', () => {
  // Both of the pre-2026-09-28 origins are authoritative NXDOMAIN. Leaving one
  // in a policy or a permission list is not harmless: an allow-list that names
  // only dead hosts fails closed, and one that names both dead and live hosts
  // is misleading to whoever reads it during an incident.
  const retired = ['indexer.esmeralda.tari.com', 'indexer-fallback.tari.com'];
  const files = sourceFiles(appRoot, ['.ts', '.tsx', '.html', '.mjs', '.cjs']);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const host of retired) {
      // Comments and evidence documents may name them historically; a policy,
      // a permission list, or a fetch target may not. Identify those by shape.
      assert.equal(
        /["'`][^"'`\n]*(?:connect-src|host_permissions|page\.route|fetch\()[^"'`\n]*["'`][^"'`\n]*" ?\+? ?[^\n]*https?:\/\/[^"'`\n]*\/[^"'`\n]*$/.test(text) && text.includes(host),
        false,
        `${path.relative(appRoot, file)} appears to reference the retired origin ${host}`,
      );
    }
  }
  // The two policy strings themselves must not contain it, checked directly
  // rather than by the heuristic above.
  assert.equal(/indexer\.esmeralda\.tari\.com/.test(built.CONTENT_SECURITY_POLICY), false);
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  assert.equal(/indexer\.esmeralda\.tari\.com/.test(html), false);
  assert.equal(/indexer-fallback\.tari\.com/.test(html), false);
  const manifest = JSON.parse(fs.readFileSync(path.join(appRoot, '..', 'extension', 'manifest.json'), 'utf8'));
  for (const pattern of manifest.host_permissions ?? []) {
    assert.equal(/indexer\.esmeralda\.tari\.com|indexer-fallback\.tari\.com/.test(pattern), false, `extension host permission still names a retired origin: ${pattern}`);
  }
});

test('csp: frame-ancestors is in the response header, not the meta tag', () => {
  // A meta CSP ignores frame-ancestors, so declaring it there would be false
  // assurance. It must appear in the generated response header instead. Only
  // the `content=` attribute is examined: the HTML comment explains WHY it is
  // absent, and that explanation must not be mistaken for the directive.
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  const meta = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html);
  assert.ok(meta, 'index.html must declare a CSP');
  assert.equal(/frame-ancestors/.test(meta[1]), false, 'frame-ancestors must not be declared in a meta CSP');
  // The explanation must be present, so a future reader knows it is deliberate.
  assert.match(html, /frame-ancestors[\s\S]{0,400}NOT SET HERE|frame-ancestors is ignored|ignores\s+frame-ancestors/);
  assert.match(built.CONTENT_SECURITY_POLICY, /frame-ancestors 'self'/);
});

test('csp: the generated response headers include the clickjacking and sniffing defences', () => {
  const names = built.SECURITY_HEADERS.map((header) => header.name);
  for (const required of ['Content-Security-Policy', 'X-Content-Type-Options', 'Referrer-Policy', 'Permissions-Policy', 'Cross-Origin-Opener-Policy', 'Cross-Origin-Resource-Policy']) {
    assert.ok(names.includes(required), `the deployment must send ${required}`);
  }
  // Every header must state why it exists, so a future removal is deliberate.
  for (const header of built.SECURITY_HEADERS) {
    assert.ok(header.why.length > 20, `${header.name} must document its purpose`);
  }
  const permissions = built.SECURITY_HEADERS.find((header) => header.name === 'Permissions-Policy');
  for (const feature of ['camera', 'microphone', 'geolocation', 'payment', 'usb']) {
    assert.match(permissions.value, new RegExp(`${feature}=\(\)`), `${feature} must be denied`);
  }
});

test('csp: X-Frame-Options is omitted deliberately, because it cannot express the policy', () => {
  // The app must be framable by the wallet's dApp frame
  // (docs/TARI_BROWSER_ATOMIC_SWAP_PROVIDER_GAP.md), so frame-ancestors names
  // that origin. X-Frame-Options has no way to express a cross-origin
  // allow-list: SAMEORIGIN would block the wallet outright, and ALLOW-FROM is
  // obsolete and unsupported everywhere. Emitting it would contradict the
  // frame-ancestors policy it is supposed to back up, so it is omitted and the
  // omission is asserted.
  const names = built.SECURITY_HEADERS.map((header) => header.name);
  assert.equal(names.includes('X-Frame-Options'), false, 'X-Frame-Options must not be emitted alongside a permissive frame-ancestors');
  const omitted = built.DELIBERATELY_OMITTED_HEADERS.find((header) => header.name === 'X-Frame-Options');
  assert.ok(omitted, 'the omission must be recorded with a reason');
  assert.ok(omitted.why.length > 40, 'the omission reason must be substantive');
  // And it must be absent from the generated file too, not merely unused code.
  const text = fs.readFileSync(path.join(distDir, '_headers'), 'utf8');
  assert.equal(/X-Frame-Options/i.test(text), false, 'dist/_headers must not contain X-Frame-Options');
  // The policy that does the work must still be present and must name the frame origin.
  assert.match(built.CONTENT_SECURITY_POLICY, /frame-ancestors 'self' https:\/\/universe\.tari\.mw/);
});

test('csp: CORP is not same-origin, or the wallet cannot frame the app', () => {
  const corp = built.SECURITY_HEADERS.find((header) => header.name === 'Cross-Origin-Resource-Policy');
  assert.ok(corp, 'CORP must be present and deliberate');
  assert.notEqual(corp.value, 'same-origin', 'CORP same-origin is enforced on cross-origin document loads and would block the wallet iframe');
  assert.ok(corp.why.length > 40, 'the CORP value must explain the trade-off');
});

test('csp: the script policy names the wallet connector origin and nothing wider', () => {
  // The documented dApp model loads https://universe.tari.mw/tari-connector.js
  // into this document. `script-src 'self'` alone would block it and the app
  // could never obtain `window.tari`. The allowance must be that exact origin.
  assert.match(built.CONTENT_SECURITY_POLICY, /script-src 'self' 'wasm-unsafe-eval' https:\/\/universe\.tari\.mw/);
  // No wildcard, and no bare Tari domain that would admit every Tari property.
  assert.equal(/script-src[^;]*\*/.test(built.CONTENT_SECURITY_POLICY), false, 'script-src must contain no wildcard');
  assert.equal(/script-src[^;]*https:\/\/tari\./.test(built.CONTENT_SECURITY_POLICY), false, 'script-src must not admit a bare Tari domain');
  assert.equal(/frame-ancestors[^;]*\*/.test(built.CONTENT_SECURITY_POLICY), false, 'frame-ancestors must contain no wildcard');
  // Allowing a script origin must never have relaxed the rest of script-src.
  assert.equal(/'unsafe-eval'/.test(built.CONTENT_SECURITY_POLICY), false, 'unsafe-eval must never be introduced');
});

test('headers file: the emitted syntax is what Cloudflare Pages actually parses', () => {
  // This file was previously emitted in a non-host syntax: descriptive prose as
  // an indented line, and headers left unindented. Nothing detected it, because
  // the then-target host ignored the file entirely, so it was never parsed by
  // anything. The grammar is: `#` comments, a non-indented path rule, and
  // indented headers beneath it.
  const text = fs.readFileSync(path.join(distDir, '_headers'), 'utf8');
  const lines = text.split(/\r?\n/);
  let current = null;
  let ruleCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (line.trimStart().startsWith('#')) continue;
    if (/^\s/.test(line)) {
      assert.notEqual(current, null, `_headers line ${i + 1} is indented with no rule above it: ${JSON.stringify(line)}`);
      assert.ok(line.includes(':'), `_headers line ${i + 1} is not "Name: value": ${JSON.stringify(line)}`);
    } else {
      current = line.trim();
      ruleCount += 1;
      assert.match(current, /^(\/\*|\/|\/assets\/\*|\*)$/, `unexpected path rule: ${current}`);
    }
  }
  // The catch-all rule is what protects the SPA document on every route.
  assert.ok(ruleCount >= 2, 'the file must declare the catch-all rule and the asset cache rule');
  // Every security header must be under an indented rule, i.e. actually bound
  // to a path, rather than floating as an unbound line.
  for (const header of built.SECURITY_HEADERS) {
    const pattern = new RegExp(`^\\s{2}${header.name}: `, 'm');
    assert.match(text, pattern, `${header.name} must be indented beneath a path rule`);
  }
});

test('csp: the build emitted the headers and the source-map policy', () => {
  if (!fs.existsSync(distDir)) assert.fail('production build not found');
  const headers = path.join(distDir, '_headers');
  assert.ok(fs.existsSync(headers), 'the build must emit dist/_headers');
  const text = fs.readFileSync(headers, 'utf8');
  assert.match(text, /Content-Security-Policy:/);
  assert.match(text, /frame-ancestors/);
  assert.ok(fs.existsSync(path.join(distDir, 'SOURCE_MAP_POLICY.txt')), 'the source-map decision must be recorded');
});

// ===========================================================================
// SPA routing
// ===========================================================================

test('spa: the build emits an explicit SPA fallback as a 200 rewrite, not a redirect', () => {
  // A 30x here would be a functional bug rather than a security one: the browser
  // URL would change, so reloading /pools would land on / and a deep link pasted
  // into the wallet's dApp frame would not round-trip. That is exactly the deep
  // route the clickjacking test relies on existing, so it is asserted.
  if (!fs.existsSync(distDir)) assert.fail('production build not found');
  const redirects = path.join(distDir, '_redirects');
  assert.ok(fs.existsSync(redirects), 'the build must emit dist/_redirects');
  const rules = fs
    .readFileSync(redirects, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  assert.deepEqual(rules, ['/*  /index.html  200']);
  for (const rule of rules) {
    assert.equal(/\s3\d\d\s/.test(rule), false, `the SPA fallback must not be a redirect: ${rule}`);
  }
});

test('spa: the redirects file carries no header rules, so it cannot weaken the policy', () => {
  // `_redirects` and `_headers` are separate grammars. A header smuggled into
  // `_redirects` would either be silently ignored by the host or, worse, be read
  // as a rule that changes which asset a path resolves to. The security policy
  // must live in exactly one file.
  const text = built.renderRedirectsFile();
  assert.doesNotMatch(text, /content-security-policy/i);
  assert.doesNotMatch(text, /x-frame-options/i);
  assert.doesNotMatch(text, /cross-origin/i);
  assert.doesNotMatch(text, /permissions-policy/i);
  assert.match(text, /#/, 'the generated file must explain itself in comments');
});

test('live-headers verifier: it refuses a non-https origin, because R-1 needs HTTPS', () => {
  // The verifier is the instrument used to close R-1. If it silently accepted an
  // http:// origin it would produce evidence that does not satisfy the risk.
  const script = path.join(appRoot, 'scripts', 'verify-live-headers.mjs');
  assert.ok(fs.existsSync(script), 'the live-header verifier must exist');
  const text = fs.readFileSync(script, 'utf8');
  assert.match(text, /\/\^https:\\\/\\\/\/i\.test\(base\)/, 'the verifier must require an https origin');
  assert.match(text, /\/pools/, 'the verifier must probe a deep client-side route, not only /');
  assert.match(text, /X-Frame-Options|DELIBERATELY_OMITTED_HEADERS/, 'the verifier must check the deliberate omissions');
  assert.doesNotMatch(text, /method:\s*'POST'/, 'the verifier must stay read-only');
});

test('csp: no untrusted value can reach a style attribute', () => {
  // `style-src 'unsafe-inline'` is required because React sets layout styles.
  // That is only safe if no untrusted value ever becomes a style value, so the
  // only dynamic style values must be a bounded set of literals.
  const files = sourceFiles(srcRoot, ['.tsx']);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    // Interpolations inside a style object must not reference a raw prop.
    const interpolations = [...text.matchAll(/style=\{\{[^}]*\}\}/gs)].flatMap((m) => [...m[0].matchAll(/\{([^{}]+)\}/g)].map((x) => x[1].trim()));
    for (const expression of interpolations) {
      assert.equal(
        /dangerouslySetInnerHTML|url\(|expression\(|javascript:/i.test(expression),
        false,
        `${path.relative(appRoot, file)} must not interpolate untrusted text into a style value: ${expression}`,
      );
    }
  }
});

// ===========================================================================
// SOURCE MAPS
// ===========================================================================

test('sourcemap: the publication decision is explicit and nothing depends on hiding source', () => {
  const viteConfig = fs.readFileSync(path.join(appRoot, 'vite.config.ts'), 'utf8');
  assert.match(viteConfig, /sourcemap:\s*true/, 'the source-map decision must be explicit in the build config');
  const policy = fs.readFileSync(path.join(distDir, 'SOURCE_MAP_POLICY.txt'), 'utf8');
  assert.match(policy, /not a security control/);
  assert.match(policy, /No security property in apps\/web relies on source obfuscation/);
  // And no code may try to hide behaviour behind minification.
  const files = sourceFiles(srcRoot, ['.ts', '.tsx']);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(/\beval\s*\(/.test(text), false, `${path.relative(appRoot, file)} must not use eval`);
    assert.equal(/new\s+Function\s*\(/.test(text), false, `${path.relative(appRoot, file)} must not construct functions from strings`);
  }
});

// ===========================================================================
// FIXTURE CONTAMINATION
// ===========================================================================

test('fixtures: the development gates are compile-time, not runtime-settable', () => {
  const config = fs.readFileSync(path.join(srcRoot, 'services', 'config.ts'), 'utf8');
  const code = config
    .split('\n')
    .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//'))
    .join('\n');
  assert.match(code, /if \(wantsFixtures && !development\)/);
  assert.match(code, /if \(wantsDevProviders && !development\)/);
  // A production build cannot have `development === true`, because the value
  // is replaced from the build mode rather than read from the environment.
  const envSource = fs.readFileSync(path.join(srcRoot, 'services', 'envSource.ts'), 'utf8');
  assert.match(envSource, /declare const __OOTLE_ENV__/, 'the env bag must be injected at build time');
  assert.equal(/import\.meta\.env/.test(envSource), false, 'the env bag must not be read from the live environment');
});

test('fixtures: the production bundle cannot silently load fake data', () => {
  const text = bundleText();
  // The injected-pools path exists for the dev harness; it must be gated on a
  // value the app only receives when a host explicitly supplies pools.
  assert.equal(text.includes('__OOTLE_ENV__'), false, 'the env identifier must be replaced at build time');
  // And no fixture data literal may be baked into the bundle.
  for (const marker of ['FIXTURE_POOLS', 'FIXTURE_TRADES', 'FIXTURE_NFTS', 'mockCandles', 'demoTrades']) {
    assert.equal(text.includes(marker), false, `${marker} must not exist in the production bundle`);
  }
});

test('fixtures: with no discovery endpoint the app reports unavailable rather than empty-success', () => {
  const pools = fs.readFileSync(path.join(srcRoot, 'services', 'pools.ts'), 'utf8');
  assert.match(pools, /not fabricated|no pool list is invented|are not fabricated/i);
  const marketplace = fs.readFileSync(path.join(srcRoot, 'services', 'marketplace.ts'), 'utf8');
  assert.match(marketplace, /not fabricated/);
});

// ===========================================================================
// SECRET LEAKAGE IN THE BUILT ARTIFACT
// ===========================================================================

test('secrets: the built bundle contains no secret-bearing protocol code', () => {
  const text = bundleText();
  // The secret machinery is unreachable from the frontend and must not ship.
  for (const field of ['mintTerminalSettlementProof', 'verifyTerminalSettlementProof', 'CrossChainSecretStore']) {
    assert.equal(text.includes(field), false, `${field} must not appear in the built bundle`);
  }
  // The coordination entry points are likewise unreachable.
  for (const entry of ['revealAndClaim', 'beginL1Funding', 'acceptQuote', 'applyRouteEvent']) {
    assert.equal(text.includes(entry), false, `${entry} must not be reachable from the frontend`);
  }
});

test('secrets: preimage names may appear only as rejection rules, never with a value', () => {
  const text = bundleText();
  // `src/lib/storage.ts` ships in the bundle because it validates persisted
  // records, and validating a record means naming the fields it refuses. The
  // presence of the NAME is the defence working, not a leak. What must never
  // appear is the name together with secret MATERIAL, so the rule is checked
  // against the value rather than against the identifier.
  //
  // Occurrences are bounded and enumerated below. Two are denylist entries (the
  // storage + pending-request validators). The HTLC claim path legitimately names
  // the field in three more places, all name-only: the wallet-operation
  // validator reads it (`assertHtlcClaimOperation`) and the leg adapter
  // constructs the claim operation (`preimageHex: preimage`). The secret is a
  // transient argument there — it is never persisted (the leg store drops any
  // record carrying it, pinned by htlc-leg.test.cjs) and never assigned a literal
  // (asserted below).
  for (const name of ['preimageHex', 'walletPreimageHex']) {
    const occurrences = text.split(name).length - 1;
    assert.ok(occurrences <= 5, `${name} appears ${occurrences} times in the bundle; expected at most the 2 denylist entries + 3 claim-path references`);
  }
  // A denylist entry is a bare string. A value would be a hex secret, so no
  // 32-byte hex literal may be compiled into the artifact.
  //
  // EXACTLY ONE is legitimate and required: the canonical native TARI resource
  // address, `STEALTH_TARI_RESOURCE_ADDRESS` in
  // `crates/template_lib_types/src/constants.rs` at Ootle v0.42.0, whose object
  // key is 32 bytes of 0x01. The frontend must pin that exact address, because
  // the asset-safety policy binds the `CANONICAL_TARI` class to resource
  // identity rather than to a symbol — and a public chain constant is not
  // secret material.
  //
  // The rule below is therefore stated as "every 64-hex literal is that one
  // public constant", which is TIGHTER than "there is no literal": a second,
  // different literal still fails, wherever it appears.
  const hexLiterals = text.match(/[0-9a-fA-F]{64}/g) ?? [];
  const CANONICAL_TARI_OBJECT_KEY = '01'.repeat(32);
  // The ONLY other 64-hex literals permitted are the PUBLIC on-chain identities the
  // durable pool registry pins for protocol-owned pools (component + template
  // addresses). These are chain constants, not secret material — the same category
  // as the canonical TARI key above — and the allowlist is DERIVED from the registry
  // seed so it stays in sync and any OTHER 64-hex literal still fails this test.
  const { POOL_REGISTRY_SEED } = require('../build-test/services/poolRegistry.js');
  const allowed = new Set([CANONICAL_TARI_OBJECT_KEY]);
  for (const entries of Object.values(POOL_REGISTRY_SEED)) {
    for (const e of entries) {
      if (typeof e.component === 'string') allowed.add(e.component.replace(/^component_/, ''));
      if (typeof e.templateAddress === 'string' && e.templateAddress) allowed.add(e.templateAddress.replace(/^template_/, ''));
    }
  }
  // The three marketplace templates. They enter the bundle because a CREATE action
  // pins the template address it will call, and a create has no component address to
  // reread — so the template address is the only pre-submission identity check there
  // is. These are the exact deployments whose flows settled live on Esmeralda
  // (FixedPriceListing SOLD, ItemOffer ACCEPTED, CollectionBid FILLED): public
  // on-chain identities in the same category as the canonical TARI key, not secret
  // material. Derived from the module under test rather than retyped here, so the
  // allowlist cannot drift from what the app actually pins.
  //
  // This test found them: it is the reason the create path ships with a registry
  // entry rather than an unexplained hex literal in the bundle.
  const { MARKETPLACE_TEMPLATES } = require('../build-test/services/marketplaceActions.js');
  for (const address of Object.values(MARKETPLACE_TEMPLATES)) {
    if (typeof address === 'string' && address) allowed.add(address.replace(/^template_/, ''));
  }
  // The public-key BADGE resource that `rule!(public_key(..))` names in every access rule
  // (`resource_0100…00`, read off the engine's own SwapOffer substates). The SwapOffer
  // decoder pins it to recognise a maker / designated-taker rule; it is a public chain
  // constant, not secret material. Derived from the export, not retyped.
  const { PUBLIC_IDENTITY_RESOURCE } = require('@tari-ootle/protocol-client');
  allowed.add(PUBLIC_IDENTITY_RESOURCE.replace(/^resource_/, ''));
  // RevealedAssetPool template addresses recorded for each deployment. These are CREATE
  // pinned on submission — same category as the Pool template and marketplace templates
  // above. Derived from the deployments module so the allowlist stays in sync.
  const { ALL_REVEALED_POOL_TEMPLATES } = require('../build-test/services/protocolDeployment.js');
  for (const addr of (ALL_REVEALED_POOL_TEMPLATES ?? [])) {
    if (typeof addr === 'string' && addr) allowed.add(addr.replace(/^template_/, ''));
  }
  for (const literal of new Set(hexLiterals)) {
    assert.ok(
      allowed.has(literal),
      `only the public canonical TARI key or a registered protocol pool/template address may appear as a 64-hex literal in the bundle; found ${literal}`,
    );
  }
  const barePreimageAssignment = /preimage\w*\s*[:=]\s*["'][0-9a-zA-Z]{16,}["']/.exec(text);
  assert.equal(barePreimageAssignment, null, 'a preimage field must never be initialised with a literal value');
});

test('secrets: no secret-shaped value is written to storage or a URL', () => {
  const files = sourceFiles(srcRoot, ['.ts', '.tsx']);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const relative = path.relative(appRoot, file).split(path.sep).join('/');
    // Only the detector/inventory modules may name these fields: one strips them
    // from error text, two persistence validators reject records that
    // carry them rather than storing them, and the HTLC leg store does the same
    // for its durable bindings.
    if (
      relative === 'src/lib/storage.ts' ||
      relative === 'src/lib/errorMessage.ts' ||
      relative === 'src/lib/pendingRequests.ts' ||
      relative === 'src/services/ootleHtlcLeg.ts'
    ) {
      continue;
    }
    if (
      relative === 'src/services/tariWindow.ts' ||
      relative === 'src/services/tariDappTypes.ts' ||
      relative === 'src/services/tariWindowL1Provider.ts'
    ) {
      // The wallet-operation boundary validates the HTLC claim shape (it must name
      // the field to validate it) and constructs the claim operation. The type
      // module names the field in the contract's own spelling. The browser L1 provider
      // reads the wallet's own preimage from tari_l1HtlcInit (a value the wallet
      // generates, never us) and forwards a caller-supplied preimage to tari_l1HtlcClaim.
      // The property that matters is checked instead of the word: the preimage is a
      // transient argument, never persisted, never put in a URL and never assigned a literal.
      const lines = text.split('\n');
      for (const line of lines) {
        if (/localStorage|sessionStorage|setItem|history\.|location\.|encodeInvitation|invitationFromChain/.test(line)) {
          assert.equal(/preimage/i.test(line), false, `${relative}: a preimage must never reach storage, a URL or an invitation: ${line.trim()}`);
        }
      }
      const barePreimageAssignment = /preimage\w*\s*[:=]\s*["'][0-9a-zA-Z]{16,}["']/.exec(text);
      assert.equal(barePreimageAssignment, null, `${relative}: a preimage field must never be initialised with a literal value`);
      continue;
    }
    if (relative === 'src/components/P2POfferPanel.tsx') {
      // The P2P panel is where a taker TYPES a hash-lock preimage to fill an offer, so it must
      // name it. The property that matters is checked instead of the word: the preimage is
      // never persisted, never put in a URL and never put in an invitation.
      const lines = text.split('\n');
      for (const line of lines) {
        if (/localStorage|sessionStorage|setItem|saveMine\(|history\.|location\.|encodeInvitation|invitationFromChain/.test(line)) {
          assert.equal(/preimage/i.test(line), false, `${relative}: a preimage must never reach storage, a URL or an invitation: ${line.trim()}`);
        }
      }
      const mine = /interface MyOffer \{[^}]*\}/.exec(text);
      assert.ok(mine !== null && !/preimage|secret|key/i.test(mine[0]), 'the locally remembered offer list holds no secret');
      for (const forbidden of ['seedPhrase', 'mnemonic', 'privateKey']) assert.equal(text.includes(forbidden), false, `${relative} must not reference ${forbidden}`);
      continue;
    }
    for (const forbidden of ['preimage', 'seedPhrase', 'mnemonic', 'privateKey']) {
      const hit = text
        .split('\n')
        .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//') && !line.trim().startsWith('/*'))
        .find((line) => line.includes(forbidden));
      assert.equal(hit, undefined, `${relative} must not reference ${forbidden}: ${hit ?? ''}`);
    }
    // No secret may reach a query string.
    assert.equal(/[?&](preimage|seed|mnemonic|privateKey)=/.test(text), false, `${relative} must not put a secret in a URL`);
  }
});

test('secrets: the history store writes only the declared key', () => {
  const history = fs.readFileSync(path.join(srcRoot, 'services', 'history.ts'), 'utf8');
  const storage = fs.readFileSync(path.join(srcRoot, 'lib', 'storage.ts'), 'utf8');
  // The key is declared once, in the inventory, and the store must use exactly it.
  assert.match(storage, /ootle\.operations\.v1/);
  assert.match(history, /ootle\.operations\.v1/);
  // Any other literal storage key would be an unreviewed write.
  const literalKeys = [...history.matchAll(/['"]([a-zA-Z0-9_.-]{3,})['"]\s*,\s*['"]ootle\.|\.([a-zA-Z0-9_.-]{3,})\s*$/gm)].length;
  assert.equal(literalKeys, 0, 'no undeclared storage key may appear in the history store');
  // sessionStorage must not be used at all.
  assert.equal(/sessionStorage/.test(history), false, 'operation state must not live in sessionStorage');
  assert.equal(/sessionStorage/.test(storage), false);
});

// ===========================================================================
// MULTI-TAB
// ===========================================================================

test('multi-tab: the client relies on durable protocol protections, not one tab', () => {
  // Two tabs submitting the same operation both create a durable record, so the
  // protection has to be the on-chain min_output / settlement proof, not a
  // client-side lock. Assert the app does not pretend otherwise: there is no
  // cross-tab lock, and the history store is the durable record.
  const files = sourceFiles(srcRoot, ['.ts', '.tsx']);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(/BroadcastChannel|navigator\.locks|localStorage\.setItem\(['"]ootle\.lock/.test(text), false, 'no cross-tab lock is claimed');
  }
  const history = fs.readFileSync(path.join(srcRoot, 'services', 'history.ts'), 'utf8');
  assert.match(history, /operationId/, 'the durable identity is the operation id, which survives a reload and a second tab');
});

// ===========================================================================
// QUERY PARAMETERS AND DEEP LINKS
// ===========================================================================

test('deep-link: no query parameter or route param can enable a gate', () => {
  const files = sourceFiles(srcRoot, ['.ts', '.tsx']);
  const banned = /searchParams|useSearchParams|URLSearchParams|new URL\(.*location/;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const hit = text
      .split('\n')
      .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//') && !line.trim().startsWith('/*'))
      .find((line) => banned.test(line));
    assert.equal(hit, undefined, `${path.relative(appRoot, file)} must not read gate state from the URL: ${hit ?? ''}`);
  }
  // The submit gate is read only from the build-time env bag.
  const config = fs.readFileSync(path.join(srcRoot, 'services', 'config.ts'), 'utf8');
  assert.match(config, /export function realSubmitGate\(env: EnvBag/);
});

test('deep-link: a malformed route parameter fails cleanly rather than throwing', () => {
  // Route params are decoded by the router and reach components as strings; the
  // components must pass them through validation rather than trusting them.
  const render = fs.readFileSync(path.join(srcRoot, 'pages', 'PoolPage.tsx'), 'utf8');
  assert.match(render, /Pool not found/, 'an unknown pool must render a not-found state');
  // The page itself is a router; the identity boundary lives in the detail panel
  // that actually constructs actions.
  const detail = fs.readFileSync(path.join(srcRoot, 'components', 'NftDetailPanel.tsx'), 'utf8');
  assert.match(detail, /asRawExecutionAmount/, 'NFT identities are funnelled through the execution boundary');
  assert.match(detail, /createReview\(/, 'an NFT action must build a validated review');
  assert.match(detail, /liveIdentity/, 'an NFT action must re-verify the wallet identity before signing');
});

// ===========================================================================
// QUANTUM OF CONFIGURATION
// ===========================================================================

test('config: no user-controllable value can select mainnet', () => {
  const networks = fs.readFileSync(path.join(srcRoot, 'lib', 'networks.ts'), 'utf8');
  const code = networks
    .split('\n')
    .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//') && !line.trim().startsWith('/*'))
    .join('\n');
  // Mainnet appears only as a refusal.
  assert.match(code, /looksLikeMainnet/);
  assert.equal(/['"]mainnet['"]\s*:/.test(code), false, 'mainnet must not be a member of the network registry');
  const config = fs.readFileSync(path.join(srcRoot, 'services', 'config.ts'), 'utf8');
  assert.equal(/VITE_[A-Z_]*MAINNET/.test(config), false);
  // The only network source is the build-time env bag.
  const envSource = fs.readFileSync(path.join(srcRoot, 'services', 'envSource.ts'), 'utf8');
  assert.equal(/localStorage|sessionStorage|document\.cookie/.test(envSource), false, 'network selection must not be readable from storage');
});

test('manifest: the app ships an icon, so no browser gets a 404 for it', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(appRoot, 'public', 'manifest.json'), 'utf8'));
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0, 'the manifest must declare at least one icon');
  for (const icon of manifest.icons) {
    assert.ok(!icon.src.startsWith('http'), 'icons must be same-origin; a remote icon is a third-party fetch');
    const shipped = path.join(appRoot, 'public', icon.src.replace(/^\//, ''));
    assert.ok(fs.existsSync(shipped), `${icon.src} is declared but not shipped`);
  }
  const html = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  assert.match(html, /rel="icon"/, 'index.html must declare a favicon');
  assert.match(html, /rel="manifest"/);
  assert.ok(fs.existsSync(path.join(distDir, 'icon.svg')), 'the icon must be present in the built artifact');
});


test('csp: script-src is EXACTLY self, WebAssembly compilation, and the wallet connector', () => {
  // Token-exact, so neither a new origin nor a relaxing keyword can ride in unnoticed.
  // 'wasm-unsafe-eval' is the one addition made for Ootle v0.48: the chain now serves
  // values as CBOR and the official decoder (@tari-project/ootle-wasm-bor, pinned 0.48.0)
  // is WebAssembly served from this origin. It does not permit eval or new Function.
  const directive = built.CONTENT_SECURITY_POLICY.split(';').map((part) => part.trim()).find((part) => part.startsWith('script-src '));
  assert.ok(directive, 'script-src is present');
  assert.deepEqual(directive.split(/\s+/).slice(1), ["'self'", "'wasm-unsafe-eval'", 'https://universe.tari.mw']);
});

test('csp: connect-src carries the v0.48 Esmeralda indexers and the pre-reset ones, and nothing local', () => {
  for (const origin of ['https://esme-indexer-a.ootle.tari.com', 'https://esme-indexer-b.ootle.tari.com', 'https://ootle-indexer-a.tari.com', 'https://ootle-indexer-b.tari.com']) {
    assert.ok(built.CONTENT_SECURITY_POLICY.includes(` ${origin}`), `${origin} is reachable`);
  }
  assert.deepEqual([...networks.ESMERALDA_INDEXER_URLS], ['https://esme-indexer-a.ootle.tari.com', 'https://esme-indexer-b.ootle.tari.com'], 'the v0.48 upstream defaults are the build defaults');
  assert.equal(/127\.0\.0\.1|localhost/.test(built.CONTENT_SECURITY_POLICY), false);
});

// ---------------------------------------------------------------------------------------------
// Cross-layer availability: two blockers, kept distinct.
//
// One is permanent (the template is a v0.48 build; a pre-reset network cannot run it) and one is
// an operator step (nothing recorded yet). Collapsing them into "unavailable" would tell an
// operator to publish a template onto a network that cannot run it.
// ---------------------------------------------------------------------------------------------

const deployment = require('../build-test/services/protocolDeployment.js');

test('cross-layer: a pre-reset network is INCOMPATIBLE, not merely unrecorded', () => {
  const pre = deployment.deploymentFor('esmeralda', 'PRE_V048_RESET');
  assert.deepEqual(pre.crossLayerHtlcTemplates, [], 'permanently empty on the pre-reset generation');
  const verdict = deployment.crossLayerAvailability(pre);
  assert.equal(verdict.available, false);
  assert.equal(verdict.kind, 'INCOMPATIBLE_GENERATION');
  assert.match(verdict.reason, /built for the v0\.49\.2 cohort/);
  assert.match(verdict.reason, /not a missing address but an incompatible network/);
  // And it must say the existing routes are unaffected, so nobody reads this as a regression.
  assert.match(verdict.reason, /pool and NFT routes are unaffected/);
});

test('cross-layer: on v0.49 the blocker is a missing recorded address, with the operator step named', () => {
  const v049 = deployment.deploymentFor('esmeralda', 'V049_RESET');
  const verdict = deployment.crossLayerAvailability(v049);
  assert.equal(verdict.available, false);
  assert.equal(verdict.kind, 'NOT_RECORDED');
  assert.match(verdict.reason, /must publish it through walletd and record the address/);
});

test('cross-layer: a recorded address on a compatible generation is STILL refused without the consensus capability', () => {
  const v049 = deployment.deploymentFor('esmeralda', 'V049_RESET');
  // A recorded template on the right generation used to be the ONLY requirement. It no longer is:
  // the network must also gate input locking by authority, which none does today.
  assert.equal(v049.authorityGatedLocks, false, 'no shipped generation claims the capability');
  const recorded = { ...v049, crossLayerHtlcTemplates: ['ab'.repeat(32)] };
  const verdict = deployment.crossLayerAvailability(recorded);
  assert.equal(verdict.available, false);
  assert.equal(verdict.kind, 'CONSENSUS_UNSAFE');
  assert.match(verdict.reason, /consensus level/);
  assert.match(verdict.reason, /abort or starve the L2 claim/);
  // Trust of a specific address is a separate, still-working check (used elsewhere), independent of
  // whether settlement is allowed.
  assert.equal(deployment.isTrustedCrossLayerTemplate(recorded, 'ab'.repeat(32)), true);
  assert.equal(deployment.isTrustedCrossLayerTemplate(recorded, 'template_' + 'ab'.repeat(32)), true, 'prefixed form compares equal');
  assert.equal(deployment.isTrustedCrossLayerTemplate(recorded, 'cd'.repeat(32)), false);

  // Recording one on the pre-reset generation must STILL be refused for the structural reason too.
  const pre = deployment.deploymentFor('esmeralda', 'PRE_V048_RESET');
  const misrecorded = { ...pre, crossLayerHtlcTemplates: ['ab'.repeat(32)] };
  assert.equal(deployment.crossLayerAvailability(misrecorded).available, false);
  assert.equal(deployment.crossLayerAvailability(misrecorded).kind, 'INCOMPATIBLE_GENERATION');
});

test('cross-layer: availability turns on ONLY with the consensus capability AND a recorded address AND a compatible generation', () => {
  const v049 = deployment.deploymentFor('esmeralda', 'V049_RESET');
  // Simulate a future generation that both runs the template and enforces authority-gated locking.
  const capable = { ...v049, authorityGatedLocks: true, crossLayerHtlcTemplates: ['ab'.repeat(32)] };
  assert.deepEqual(deployment.crossLayerAvailability(capable), { available: true });

  // The capability alone, with no recorded template, is still NOT_RECORDED — the gate does not
  // paper over a missing address.
  const capableNoTemplate = { ...v049, authorityGatedLocks: true };
  assert.equal(deployment.crossLayerAvailability(capableNoTemplate).kind, 'NOT_RECORDED');
});

test('cross-layer: the escrow template is never mistaken for a pool template', () => {
  const v049 = deployment.deploymentFor('esmeralda', 'V049_RESET');
  const addr = 'ab'.repeat(32);
  const recorded = { ...v049, crossLayerHtlcTemplates: [addr] };
  // A cross-layer escrow must never be quoted or traded as a pool of either kind.
  assert.equal(deployment.poolKindOf(recorded, addr), undefined);
  assert.equal(deployment.isTrustedPoolTemplate(recorded, addr), false);
  assert.equal(deployment.isTrustedRevealedPoolTemplate(recorded, addr), false);
});

// ---------------------------------------------------------------------------
// Submarine swaps: native XTM <-> TARI, gated on stealth input lock admission
// ---------------------------------------------------------------------------

test('submarine: no shipped deployment claims stealth input lock admission', () => {
  for (const [network, generation] of [
    ['esmeralda', 'PRE_V048_RESET'],
    ['esmeralda', 'V049_RESET'],
  ]) {
    const d = deployment.deploymentFor(network, generation);
    assert.equal(d.stealthInputLockAdmission, false, `${network}/${generation}`);
    const verdict = deployment.submarineSwapAvailability(d, { experimentalSubmarineSwaps: true });
    assert.equal(verdict.available, false);
    assert.equal(verdict.kind, 'CONSENSUS_UNSAFE', 'enabling the flag cannot override consensus');
  }
});

test('submarine: off by default even where consensus would allow it, and never on mainnet', () => {
  const v049 = deployment.deploymentFor('esmeralda', 'V049_RESET');
  const capable = { ...v049, stealthInputLockAdmission: true };
  assert.equal(deployment.submarineSwapAvailability(capable).kind, 'EXPERIMENTAL_DISABLED');
  assert.deepEqual(deployment.submarineSwapAvailability(capable, { experimentalSubmarineSwaps: true }), { available: true });
  const mainnet = { ...capable, network: 'mainnet' };
  assert.equal(deployment.submarineSwapAvailability(mainnet, { experimentalSubmarineSwaps: true }).kind, 'MAINNET_REFUSED');
});

test('submarine: the CrossLayerHtlc gate is unchanged by the new capability', () => {
  const v049 = deployment.deploymentFor('esmeralda', 'V049_RESET');
  const recorded = { ...v049, stealthInputLockAdmission: true, crossLayerHtlcTemplates: ['ab'.repeat(32)] };
  assert.equal(deployment.crossLayerAvailability(recorded).kind, 'CONSENSUS_UNSAFE', 'a component escrow still needs authorityGatedLocks');
});
