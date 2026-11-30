/**
 * Developer settings page.
 *
 * Developer mode is session-only (sessionStorage), never bypasses the CONSENSUS_UNSAFE gate,
 * and is restricted to LOCALNET/devnet. It is activated only by explicit user action here —
 * never by a URL parameter or any external message.
 *
 * This page is registered in the router and linked from the nav. It is intentionally not
 * hidden: a user who stumbles on it should understand what it does and what it does not do.
 */
import { useEffect, useState } from 'react';
import {
  DEV_ALLOWED_NETWORKS,
  DEV_MODE_NOTICE,
  disableDeveloperMode,
  enableDeveloperMode,
  isDeveloperMode,
  isDevAllowedNetwork,
} from '../services/developerMode.js';
import { useApp } from '../state/AppContext.js';
import { Card, CardHeader, Notice } from '../components/primitives.js';

export function SettingsPage() {
  const { config } = useApp();
  const [devMode, setDevMode] = useState(false);
  const networkAllowed = isDevAllowedNetwork(config.network);

  useEffect(() => {
    setDevMode(isDeveloperMode());
  }, []);

  const toggleDevMode = () => {
    if (devMode) {
      disableDeveloperMode();
      setDevMode(false);
    } else {
      if (!networkAllowed) return;
      enableDeveloperMode();
      setDevMode(true);
    }
  };

  return (
    <div className="page-stack">
      <Card>
        <CardHeader title="Settings" />

        <section>
          <h3 style={{ fontSize: 'var(--text-sm)', fontWeight: 600, marginBottom: 'var(--s-3)' }}>
            Developer tools
          </h3>

          {!networkAllowed && (
            <Notice tone="info" title="Not available on this network">
              Developer mode is only available on {DEV_ALLOWED_NETWORKS.join(', ')}. The current
              network is <strong>{config.network}</strong>. Connect to a local test network to
              enable it.
            </Notice>
          )}

          {networkAllowed && devMode && (
            <Notice tone="warn" title="Developer mode is active">
              {DEV_MODE_NOTICE}
            </Notice>
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s-4)', marginTop: 'var(--s-3)' }}>
            <button
              type="button"
              className={`button ${devMode ? 'button--danger' : 'button--secondary'}`}
              disabled={!networkAllowed}
              onClick={toggleDevMode}
            >
              {devMode ? 'Disable developer mode' : 'Enable developer mode'}
            </button>
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)' }}>
              {devMode ? 'Active — this session only.' : 'Inactive.'}
            </span>
          </div>

          <p style={{ marginTop: 'var(--s-4)', fontSize: 'var(--text-xs)', color: 'var(--color-text-muted)', maxWidth: '60ch' }}>
            When active: diagnostic views and simulated swaps on local test networks are shown.
            Cross-layer trading on Esmeralda and Mainnet remains disabled regardless of this flag.
            The flag is stored in <code>sessionStorage</code> only and resets when you close this
            tab. It cannot be activated from a URL parameter, a postMessage, or any external
            source.
          </p>
        </section>
      </Card>
    </div>
  );
}
