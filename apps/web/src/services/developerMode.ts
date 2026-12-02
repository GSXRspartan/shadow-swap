/**
 * Developer-only cross-layer testing mode.
 *
 * WHAT THIS IS AND IS NOT.
 *
 * This module provides a clearly separated opt-in mode that:
 *   - Shows additional diagnostic information in the UI (stage details, contention stats,
 *     raw record JSON, escrow substate dumps).
 *   - Allows simulated/mock-execution swaps on LOCALNET with synthetic assets.
 *   - Surfaces the developer escrow state export and companion command for local testing.
 *
 * This mode does NOT:
 *   - Bypass the CONSENSUS_UNSAFE gate. Live cross-layer trading on Esmeralda or Mainnet
 *     remains disabled regardless of this flag; `crossLayerAvailability` still governs that.
 *   - Accept hidden URL parameters or debug query strings as activation. The only activation
 *     path is explicit user interaction in the UI's Settings section.
 *   - Allow the production UI to submit real-value cross-layer transactions.
 *   - Change network configuration, contract addresses, or generation records.
 *
 * ACTIVATION. The mode is stored in sessionStorage only (not localStorage), so it resets on
 * every tab close. It can never be activated by another page via postMessage or URL manipulation;
 * it is set only by the explicit user action in the SettingsPanel.
 *
 * SESSION ISOLATION. Developer mode is per-tab and does not persist. A production user who
 * navigates to the app after a developer has been testing on the same machine will NOT see
 * developer mode active.
 */

const DEV_MODE_KEY = 'shadowswap.devmode.v1';

/** True when developer mode is active in this session. */
export function isDeveloperMode(): boolean {
  try {
    return window.sessionStorage.getItem(DEV_MODE_KEY) === 'true';
  } catch {
    return false;
  }
}

/** Activate developer mode (explicit user action only — do not call from automated paths). */
export function enableDeveloperMode(): void {
  try {
    window.sessionStorage.setItem(DEV_MODE_KEY, 'true');
  } catch {
    // sessionStorage unavailable — do nothing; isDeveloperMode() returns false
  }
}

/** Deactivate developer mode. */
export function disableDeveloperMode(): void {
  try {
    window.sessionStorage.removeItem(DEV_MODE_KEY);
  } catch {
    // ignore
  }
}

/**
 * Networks on which a mock/simulated swap is permitted in developer mode.
 * Never includes Esmeralda or Mainnet.
 */
export const DEV_ALLOWED_NETWORKS: readonly string[] = ['localnet', 'local', 'devnet'];

/**
 * True when a mock-execution swap MAY be shown in developer mode.
 *
 * This is a necessary condition, not a sufficient one: the CONSENSUS_UNSAFE gate from
 * `crossLayerAvailability` must also be evaluated, and the developer mode flag must be active.
 * A network that passes this check but fails the consensus gate remains disabled.
 *
 * The intent: on LOCALNET, a developer may submit a simulated swap that exercises the full
 * lifecycle (UI, record serialisation, action routing, wallet prompts) without touching real
 * value. The CONSENSUS_UNSAFE gate on Esmeralda remains regardless, so there is no code path
 * from developer mode to live trading on a public network.
 */
export function isDevAllowedNetwork(network: string): boolean {
  const base = network.split('@')[0]?.trim().toLowerCase() ?? '';
  return DEV_ALLOWED_NETWORKS.some((n) => base === n);
}

/** A disclosure notice shown wherever developer features are visible. */
export const DEV_MODE_NOTICE =
  'Developer mode is active. Diagnostic views and simulated swaps on LOCALNET are shown. ' +
  'Cross-layer trading on Esmeralda and Mainnet remains disabled regardless of this flag. ' +
  'This mode is session-only and resets when you close this tab.';

/** Formats a raw swap record for the developer diagnostic panel. Redacts nothing — developer mode only. */
export function devFormatRecord(record: object): string {
  return JSON.stringify(record, null, 2);
}
