/**
 * Which wallet this page can reach, and — where a connector is involved — where that connector
 * is allowed to come from.
 *
 * THREE PLACEMENTS, ONE PROVIDER INTERFACE. `window.tari` is implemented by the Sapient browser
 * extension, by the Tari Universe web wallet (which frames the dApp and bridges over
 * `postMessage`), and by the WalletConnect transport that pairs with Sapient for Android. The
 * request surface is identical in all three, so NOTHING in this app branches on which wallet it
 * has: capabilities are feature-detected through `tari_getCapabilities`, and every unsupported
 * operation fails closed through `requireLegCapabilities`. This module decides only how the
 * provider gets into the page.
 *
 * WHY THE CONNECTOR IS NO LONGER A HARD `<script src="https://universe.tari.mw/…">`.
 *
 * That tag made a third-party host a permanent, unconditional runtime dependency of Shadow Swap,
 * on a host whose operator has announced it is retiring after 2027-01-01. It was also loaded in
 * every placement, including the extension one, where it does nothing. Now the connector is
 * fetched only when this page is actually FRAMED BY A TRUSTED WALLET ORIGIN, and it is fetched
 * FROM THAT ORIGIN — so a wallet the operator self-hosts serves its own connector and
 * `universe.tari.mw` disappears from the dependency graph entirely. If no connector loads, the
 * app still runs: the extension placement is unaffected, and the embedded placement reports an
 * honest "no wallet" rather than a blank page.
 *
 * TRUST IS A REVIEWED LIST, NEVER AN INPUT. The origins come from a build-time constant plus
 * `VITE_WALLET_DAPP_ORIGINS`, each entry validated to be an exact `https://` origin with no
 * wildcard, no path, no credentials and no query. A URL from a query parameter, a message, or
 * any other runtime source is never trusted: a wallet origin that an attacker chooses would
 * receive this page's transaction requests, which carry an HTLC preimage.
 *
 * THE EMBEDDED PROVIDER MUST NOT BE SHADOWED BY AN EXTENSION. Inside the wallet's frame an
 * installed Sapient extension may also inject `window.tari`, and a request answered by the
 * extension instead of the embedding wallet would be signed by the wrong account. The connector
 * resolves this itself — it reports which transport won through `window.tari.transport`
 * ("embedded" | "walletconnect" | null) — so `describeTransport` reads that back and
 * `transportMismatch` turns a disagreement into a refusal rather than a silent substitution.
 */

/** The wallet origin shipped by default. Exact, no wildcard. */
export const DEFAULT_WALLET_DAPP_ORIGIN = 'https://universe.tari.mw';

export class WalletOriginError extends Error {}

/**
 * Validates one configured wallet origin. Exact origins only: anything with a path, a wildcard,
 * credentials, a query or a non-https scheme is refused rather than normalised, because a
 * "close enough" origin is how a wallet allowance becomes a hole.
 */
export function parseWalletOrigin(value: string): string {
  const raw = value.trim();
  if (raw === '') throw new WalletOriginError('A wallet origin may not be empty.');
  if (raw.includes('*')) throw new WalletOriginError(`"${raw}" contains a wildcard; a wallet origin must be exact.`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WalletOriginError(`"${raw}" is not a URL.`);
  }
  if (url.protocol !== 'https:') throw new WalletOriginError(`"${raw}" is not https; a wallet bridge carries transaction requests and must be authenticated.`);
  if (url.username !== '' || url.password !== '') throw new WalletOriginError(`"${raw}" carries credentials.`);
  if (url.search !== '' || url.hash !== '') throw new WalletOriginError(`"${raw}" carries a query or fragment; give the origin only.`);
  if (url.pathname !== '/' && url.pathname !== '') throw new WalletOriginError(`"${raw}" carries a path; give the origin only.`);
  if (url.origin !== `${url.protocol}//${url.host}`) throw new WalletOriginError(`"${raw}" is not a plain origin.`);
  return url.origin;
}

/**
 * The reviewed allowlist: the default origin plus whatever the deployment configured. Invalid
 * entries are dropped with a reason rather than silently ignored, and the list is deduplicated.
 */
export function walletOriginsFrom(configured: string | undefined, fallback = DEFAULT_WALLET_DAPP_ORIGIN): { readonly origins: readonly string[]; readonly rejected: readonly string[] } {
  const origins: string[] = [];
  const rejected: string[] = [];
  const add = (candidate: string): void => {
    try {
      const origin = parseWalletOrigin(candidate);
      if (!origins.includes(origin)) origins.push(origin);
    } catch (e) {
      rejected.push((e as Error).message);
    }
  };
  if (fallback !== '') add(fallback);
  for (const entry of (configured ?? '').split(/[\s,]+/)) {
    if (entry !== '') add(entry);
  }
  return { origins, rejected };
}

export type WalletPlacement =
  /** Framed by a trusted wallet origin: the connector bridges to that wallet. */
  | 'EMBEDDED'
  /** A top-level page pairing with a phone wallet over WalletConnect, by configuration. */
  | 'WALLETCONNECT'
  /** A top-level page: an installed extension may have injected a provider. */
  | 'TOP_LEVEL'
  /** Framed by something that is NOT a trusted wallet. No connector is loaded. */
  | 'FRAMED_BY_UNKNOWN';

export interface EmbeddingFacts {
  readonly framed: boolean;
  /** The embedder's origin, where the browser will say. `undefined` when it will not. */
  readonly parentOrigin?: string;
}

/**
 * Reads the embedder's origin the way the browser allows: `ancestorOrigins` where it exists
 * (Chromium, WebKit), else the `strict-origin` referrer the wallet sends on the first load.
 * Never from a message or a query parameter.
 */
export function embeddingFacts(scope: Window | undefined = typeof window === 'undefined' ? undefined : window): EmbeddingFacts {
  if (scope === undefined) return { framed: false };
  let framed = false;
  try {
    framed = scope.parent !== scope;
  } catch {
    // A cross-origin parent can throw on access; that itself means we are framed.
    framed = true;
  }
  if (!framed) return { framed: false };
  try {
    const ancestors = scope.location.ancestorOrigins;
    if (ancestors !== undefined && ancestors.length > 0) {
      const first = ancestors[0];
      if (typeof first === 'string' && first !== '') return { framed: true, parentOrigin: first };
    }
  } catch {
    /* not available in this browser */
  }
  try {
    const referrer = scope.document.referrer;
    if (typeof referrer === 'string' && referrer !== '') {
      const origin = new URL(referrer).origin;
      if (origin !== scope.location.origin) return { framed: true, parentOrigin: origin };
    }
  } catch {
    /* malformed or absent */
  }
  return { framed: true };
}

export interface TransportPlan {
  readonly placement: WalletPlacement;
  /** The wallet origin this page is embedded in, when it is a trusted one. */
  readonly walletOrigin?: string;
  /** The connector to load, or `undefined` when none should be. Always same-origin with the wallet. */
  readonly connectorUrl?: string;
  /** Shown to the user. Why a connector is or is not being loaded. */
  readonly reason: string;
}

/** The connector path the wallet serves. Same name in the hosted wallet and in a self-hosted fork. */
export const CONNECTOR_PATH = '/tari-connector.js';

/**
 * Decides whether to load a wallet connector, and from where.
 *
 * A connector is loaded ONLY for `EMBEDDED`, and only from the trusted origin that is actually
 * framing this page. A top-level page uses whatever extension is installed, or nothing.
 */
export function planWalletTransport(input: {
  readonly facts: EmbeddingFacts;
  readonly trustedOrigins: readonly string[];
  /** An operator-vendored connector served by this app, used instead of the wallet's copy. */
  readonly vendoredConnectorPath?: string | undefined;
  /**
   * Opt-in WalletConnect pairing with Sapient for Android, for a TOP-LEVEL page with no
   * extension. Off unless the deployment asks for it, and then the connector must be served
   * from an origin the deployment already trusts (or a vendored copy), so enabling a phone
   * wallet never silently reintroduces a third-party script.
   */
  readonly walletConnect?: { readonly connectorOrigin?: string | undefined } | undefined;
}): TransportPlan {
  const { facts, trustedOrigins } = input;
  if (!facts.framed) {
    const wc = input.walletConnect;
    if (wc === undefined) {
      return { placement: 'TOP_LEVEL', reason: 'This page is not framed, so it uses an installed Tari wallet extension if there is one. No wallet script is loaded from anywhere else.' };
    }
    const vendored = input.vendoredConnectorPath;
    if (vendored !== undefined && vendored !== '') {
      return { placement: 'WALLETCONNECT', connectorUrl: vendored, reason: 'WalletConnect pairing with a phone wallet is enabled, using this deployment\'s own copy of the connector.' };
    }
    const origin = wc.connectorOrigin;
    if (origin === undefined || !trustedOrigins.includes(origin)) {
      return {
        placement: 'TOP_LEVEL',
        reason: `WalletConnect pairing is enabled but no trusted connector origin is configured for it${origin === undefined ? '' : ` (${origin} is not in the trusted list)`}, so no script is loaded. An installed extension still works.`,
      };
    }
    return { placement: 'WALLETCONNECT', walletOrigin: origin, connectorUrl: `${origin}${CONNECTOR_PATH}`, reason: `WalletConnect pairing with a phone wallet is enabled; the connector is loaded from the trusted origin ${origin}.` };
  }
  const parent = facts.parentOrigin;
  if (parent === undefined) {
    return {
      placement: 'FRAMED_BY_UNKNOWN',
      reason: 'This page is framed, but the browser will not say by whom, so no wallet bridge is loaded. Open Shadow Swap directly, or from a wallet that sends its origin.',
    };
  }
  if (!trustedOrigins.includes(parent)) {
    return {
      placement: 'FRAMED_BY_UNKNOWN',
      walletOrigin: parent,
      reason: `This page is framed by ${parent}, which is not a wallet this deployment trusts. No wallet bridge is loaded: a bridge to an untrusted frame would hand it this page's transaction requests.`,
    };
  }
  const connectorUrl = input.vendoredConnectorPath !== undefined && input.vendoredConnectorPath !== '' ? input.vendoredConnectorPath : `${parent}${CONNECTOR_PATH}`;
  return {
    placement: 'EMBEDDED',
    walletOrigin: parent,
    connectorUrl,
    reason: `Framed by the trusted wallet at ${parent}; its connector is loaded from that same origin${input.vendoredConnectorPath ? ' (operator-vendored copy)' : ''}.`,
  };
}

/** What the connector says it ended up using. `null`/absent means a plain extension provider. */
export type ProviderTransport = 'embedded' | 'walletconnect' | 'extension' | 'unknown';

export function describeTransport(provider: unknown): ProviderTransport {
  if (typeof provider !== 'object' || provider === null) return 'unknown';
  const value = (provider as { transport?: unknown }).transport;
  if (value === 'embedded' || value === 'walletconnect') return value;
  // The extension injects the same interface without a `transport` marker.
  if (value === null || value === undefined) return 'extension';
  return 'unknown';
}

/**
 * Refuses a provider that is not the one the placement requires.
 *
 * Inside a wallet frame, a request answered by an installed extension would be signed by a
 * different account than the wallet the user is looking at. That is a silent substitution, so it
 * is reported as a refusal with its remedy rather than used.
 */
export function transportMismatch(plan: TransportPlan, provider: unknown): string | undefined {
  const transport = describeTransport(provider);
  if (plan.placement === 'EMBEDDED' && transport !== 'embedded') {
    return `This page is framed by the wallet at ${plan.walletOrigin}, but the provider answering here is ${transport === 'extension' ? 'an installed browser extension' : `the ${transport} transport`}. Approving a transaction would use a different wallet than the one you are looking at. Close the other wallet, or open Shadow Swap in its own tab.`;
  }
  if (plan.placement === 'WALLETCONNECT' && transport === 'embedded') {
    return 'A wallet frame is answering on a page that is not framed by a trusted wallet. Nothing will be signed through it.';
  }
  if (plan.placement === 'FRAMED_BY_UNKNOWN' && transport === 'embedded') {
    return 'A wallet bridge is answering although this page is framed by an origin this deployment does not trust. Nothing will be signed through it.';
  }
  return undefined;
}

/**
 * Loads the connector, once, resolving when `window.tari` is usable or the load fails.
 *
 * The failure path matters as much as the success one: a wallet host that has gone away must
 * leave the app running and honest about having no wallet, never hanging on a pending script.
 */
/**
 * Validates an optional Subresource Integrity pin for the connector (`VITE_WALLET_CONNECTOR_INTEGRITY`).
 *
 * The connector runs in THIS page's origin, so whoever serves it is part of this page's trusted
 * base for as long as it runs: it can read what the page shows and what the user types into it
 * (a claim's sealed secret and passphrase included). That is already the trust a user places in
 * the wallet that signs, so loading it from the wallet's own origin is consistent — but a deployment
 * that wants the script it reviewed, not whatever the host serves today, pins it here. The browser
 * then refuses any other bytes (and the wallet host must send CORS headers for the connector).
 * Unset means no pin; a malformed value is an error, never silently ignored.
 */
export function parseConnectorIntegrity(value: string | undefined): string | undefined {
  const raw = (value ?? '').trim();
  if (raw === '') return undefined;
  const parts = raw.split(/\s+/);
  for (const part of parts) {
    if (!/^sha(256|384|512)-[A-Za-z0-9+/]+={0,2}$/.test(part)) {
      throw new WalletOriginError(`"${part}" is not a Subresource Integrity value (sha256-, sha384- or sha512- followed by base64).`);
    }
  }
  return parts.join(' ');
}

const loadedConnectors = new Set<string>();

export async function loadWalletConnector(
  plan: TransportPlan,
  options: { readonly document: Document; readonly timeoutMs?: number; readonly integrity?: string | undefined } = { document: globalThis.document },
): Promise<{ readonly loaded: boolean; readonly reason: string }> {
  const url = plan.connectorUrl;
  if (url === undefined) return { loaded: false, reason: plan.reason };
  const doc = options.document;
  // Tracked here rather than by querying the DOM: `CSS.escape` does not exist outside a browser,
  // and a connector must be loaded at most once per page whatever the environment.
  if (loadedConnectors.has(url)) return { loaded: true, reason: 'The wallet connector was already loaded.' };
  loadedConnectors.add(url);
  return new Promise((resolve) => {
    const script = doc.createElement('script');
    script.src = url;
    script.async = true;
    script.dataset.tariConnector = url;
    if (options.integrity !== undefined && options.integrity !== '') {
      script.integrity = options.integrity;
      script.crossOrigin = 'anonymous';
    }
    const timer = setTimeout(() => {
      loadedConnectors.delete(url);
      resolve({ loaded: false, reason: `The wallet connector at ${url} did not load in time. Shadow Swap keeps working; there is just no wallet bridge.` });
    }, options.timeoutMs ?? 10_000);
    script.addEventListener('load', () => {
      clearTimeout(timer);
      resolve({ loaded: true, reason: plan.reason });
    });
    script.addEventListener('error', () => {
      clearTimeout(timer);
      loadedConnectors.delete(url);
      resolve({ loaded: false, reason: `The wallet connector at ${url} could not be loaded. Shadow Swap keeps working; there is just no wallet bridge.` });
    });
    doc.head.appendChild(script);
  });
}
