/**
 * Shared constants used by background.js, content.js and inject.js.
 *
 * These are intentionally plain JS (no bundler) so the extension can be loaded
 * directly from disk in developer mode without a build step.
 */

export const BRIDGE_URL = 'http://127.0.0.1:18152';
export const BRIDGE_VERSION_REQUIRED = '1.0.0';

/** Storage key for the user-configured auth token. */
export const STORAGE_TOKEN_KEY = 'bridgeToken';

/** Message types used for page-context ↔ content-script communication. */
export const MSG_PAGE_TO_EXT = '__tariL1Bridge:call';
export const MSG_EXT_TO_PAGE = '__tariL1Bridge:reply';
export const MSG_PING = '__tariL1Bridge:ping';
export const MSG_PONG = '__tariL1Bridge:pong';

/** L1 HTLC methods exposed by the bridge. */
export const L1_METHODS = {
  getBalance: 'tari_l1GetBalance',
  getChainStatus: 'tari_l1GetChainStatus',
  htlcInit: 'tari_l1HtlcInit',
  htlcInspect: 'tari_l1HtlcInspect',
  htlcClaim: 'tari_l1HtlcClaim',
  htlcRefund: 'tari_l1HtlcRefund',
};

/** Capability key advertised to window.tari when the bridge is reachable. */
export const L1_SHA_CAP_KEY = 'l1ShaAtomicSwap';
