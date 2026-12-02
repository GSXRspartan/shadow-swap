// Writes the deployment security headers to `dist/_headers` and records the
// source-map publication decision alongside them.
//
// A meta CSP silently ignores `frame-ancestors`, so clickjacking protection has
// to come from a real response header. Generating it as part of the build means
// it cannot drift from the policy the code documents.
import { writeFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const distDir = join(here, '..', 'dist');
const compiled = join(here, '..', 'build-test', 'lib', 'deploymentHeaders.js');

if (!existsSync(compiled)) {
  throw new Error('build-test/lib/deploymentHeaders.js is missing. Run "npm run build:test" before "npm run build".');
}

// The headers module is TypeScript, so it is compiled into the test build and
// required from there. This keeps ONE source of truth for the policy.
const require = createRequire(import.meta.url);
const { renderHeadersFile, renderRedirectsFile, SECURITY_HEADERS, metaContentSecurityPolicy, WALLET_DAPP_ORIGINS } = require(compiled);

// A connector SRI pin that does not parse must stop the build, not be dropped at run time: a
// deployment that asked for a pinned connector and silently got none is worse than no build.
const { parseConnectorIntegrity } = require(join(here, '..', 'build-test', 'lib', 'walletTransport.js'));
parseConnectorIntegrity(process.env.VITE_WALLET_CONNECTOR_INTEGRITY);

// The meta policy in index.html must list the SAME wallet origins as the response header: a
// browser enforces the intersection of the two, so an origin missing from the meta policy would
// block that wallet's connector even though the header allows it. index.html ships the default;
// a deployment that configured VITE_WALLET_DAPP_ORIGINS has its list written in here.
const indexHtmlPath = join(distDir, 'index.html');
if (existsSync(indexHtmlPath)) {
  const html = readFileSync(indexHtmlPath, 'utf8');
  const meta = /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")([^"]*)(")/;
  if (!meta.test(html)) throw new Error('dist/index.html has no meta Content-Security-Policy to keep in step with the response header.');
  const next = html.replace(meta, (_m, open, _old, close) => `${open}${metaContentSecurityPolicy()}${close}`);
  writeFileSync(indexHtmlPath, next, 'utf8');
  console.log(`meta CSP synchronised with the response header; wallet origins: ${WALLET_DAPP_ORIGINS.join(' ')}`);
}

writeFileSync(join(distDir, '_headers'), renderHeadersFile(), 'utf8');
writeFileSync(join(distDir, '_redirects'), renderRedirectsFile(), 'utf8');

/**
 * SOURCE MAP POLICY.
 *
 * Source maps are published deliberately, for debugging a testnet deployment.
 * They are not a security control and nothing here depends on them being
 * hidden: an attacker who can read the bundle already has the source.
 *
 * The decision is recorded in the emitted artifact so a reviewer sees it rather
 * than having to infer it, and the names of the map files are listed so the
 * operator can strip them without hunting.
 */
const maps = existsSync(join(distDir, 'assets')) ? readdirSync(join(distDir, 'assets')).filter((name) => name.endsWith('.map')) : [];
writeFileSync(
  join(distDir, 'SOURCE_MAP_POLICY.txt'),
  [
    'Source maps ARE published with this build, deliberately, for testnet debugging.',
    'They are not a security control: an attacker who can read the bundle already has the source.',
    'No security property in apps/web relies on source obfuscation.',
    '',
    'To strip them from a deployment, delete these files and the .map comments at the end of each bundle:',
    ...maps.map((name) => `  assets/${name}`),
    '',
    `Security headers in force (${SECURITY_HEADERS.length}):`,
    ...SECURITY_HEADERS.map((header) => `  ${header.name}: ${header.value}`),
    '',
  ].join('\n'),
  'utf8',
);
