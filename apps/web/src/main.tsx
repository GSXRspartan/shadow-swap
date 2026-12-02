import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.js';
import { registerValueCodecLoader } from './services/ootleWire.js';
import './styles/global.css';
import './styles/shadow.css';

// Ootle v0.49.2 serves engine values as base64 CBOR. The official decoder is loaded lazily,
// on the first read that needs it, so a pre-v0.48 network never downloads it.
registerValueCodecLoader(async () => (await import('./wasm/ootleWasmBor.browser.js')).loadOotleWasmBor());

// The wallet bridge, when this page is framed by a wallet origin this deployment trusts. See
// `lib/walletTransport.ts`: nothing is loaded in a top-level tab (an extension provides the
// wallet there), nothing is loaded from an untrusted framer, and a connector that fails to load
// leaves the app running with no wallet rather than blocking it.
void (async () => {
  const { embeddingFacts, planWalletTransport, loadWalletConnector, walletOriginsFrom, parseConnectorIntegrity } = await import('./lib/walletTransport.js');
  const { origins } = walletOriginsFrom(import.meta.env?.VITE_WALLET_DAPP_ORIGINS as string | undefined);
  if (origins.length === 0) return;
  // WalletConnect pairing with Sapient for Android is opt-in: the connector must come from an
  // origin this deployment already trusts, so enabling a phone wallet cannot silently
  // reintroduce a third-party script on every page load.
  const wcOrigin = import.meta.env?.VITE_WALLETCONNECT_CONNECTOR_ORIGIN as string | undefined;
  const plan = planWalletTransport({
    facts: embeddingFacts(),
    trustedOrigins: origins,
    ...(wcOrigin === undefined || wcOrigin === '' ? {} : { walletConnect: { connectorOrigin: wcOrigin } }),
  });
  if (plan.placement === 'WALLETCONNECT') {
    const projectId = import.meta.env?.VITE_WALLETCONNECT_PROJECT_ID as string | undefined;
    (window as unknown as { TARI_WALLETCONNECT?: Record<string, string> }).TARI_WALLETCONNECT = projectId === undefined || projectId === '' ? {} : { projectId };
  }
  if (plan.connectorUrl === undefined) return;
  // The connector keeps its own allowlist of wallets it will bridge to; give it the same one,
  // so a self-hosted wallet is trusted by both sides and nothing else is.
  (window as unknown as { TARI_WALLET_ORIGINS?: readonly string[] }).TARI_WALLET_ORIGINS = origins;
  // An optional SRI pin. A malformed pin fails the BUILD (scripts/write-deployment-headers.mjs); if
  // one reaches here anyway, nothing is loaded — failing closed is the point of a pin.
  let integrity: string | undefined;
  try {
    integrity = parseConnectorIntegrity(import.meta.env?.VITE_WALLET_CONNECTOR_INTEGRITY as string | undefined);
  } catch {
    return;
  }
  await loadWalletConnector(plan, { document, integrity });
})();

const container = document.getElementById('root');
if (container === null) throw new Error('Root container #root is missing from index.html.');

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
