/**
 * Browser-side MinotariWalletProvider backed by window.tari.
 *
 * CURRENT STATUS: ALL L1 OPERATIONS REFUSE because no published wallet
 * advertises the required L1 HTLC capabilities yet. See
 * docs/TARI_BROWSER_SHA_SWAP_UPSTREAM_PLAN.md, §3 Layer B.
 *
 * This adapter is independently testable: a mock provider claiming arbitrary
 * tari_getCapabilities shapes can exercise the routing logic before the real
 * wallet exists. When the upstream bridge lands and a wallet starts
 * advertising the future `l1ShaAtomicSwap` capability flags, this adapter
 * routes operations to the corresponding tari_l1* methods without any
 * change to the protocol coordinator.
 *
 * NEVER hardcode the capabilities as "present". The only source of truth is
 * the wallet's own tari_getCapabilities advertisement, which is currently
 * absent for every live provider.
 */

import type {
  MinotariWalletProvider,
  MinotariWalletInfo,
  MinotariChainStatus,
  MinotariBalanceInfo,
  L1HtlcFundingIntent,
  L1HtlcObservation,
  WalletLegCapabilities,
  L1PrimitiveStatus,
} from '@tari-ootle/protocol-client/crosschain';
import type { SecretHex } from '@tari-ootle/protocol-client/crosschain';
import { NO_WALLET_LEG_CAPABILITIES } from '@tari-ootle/protocol-client/crosschain';
import { TariProviderError, call, TARI_METHODS, type TariProvider } from './tariWindow.js';

/**
 * The future structured capability key the upstream bridge will add to
 * tari_getCapabilities. See docs/TARI_BROWSER_SHA_SWAP_UPSTREAM_PLAN.md §3 Layer B:
 *   capabilities.l1ShaAtomicSwap: { init, inspect, claim, refund }
 * No live wallet sets this today.
 */
export const L1_SHA_CAP_KEY = 'l1ShaAtomicSwap';

/**
 * The future tari_l1* method names from the upstream plan.
 *
 * NOT in the current TariMethod union: these are called through a typed cast
 * (`callFutureL1Method`) when the wallet advertises the capability. They must
 * never be called speculatively — the capability check gates them.
 */
export const L1_FUTURE_METHODS = {
  getBalance: 'tari_l1GetBalance',
  getChainStatus: 'tari_l1GetChainStatus',
  htlcInit: 'tari_l1HtlcInit',
  htlcInspect: 'tari_l1HtlcInspect',
  htlcClaim: 'tari_l1HtlcClaim',
  htlcRefund: 'tari_l1HtlcRefund',
} as const;

export type FutureL1Method = typeof L1_FUTURE_METHODS[keyof typeof L1_FUTURE_METHODS];

/** Throw, with the return type `never` so callers satisfy any declared return type. */
function unsupported(operation: string): never {
  throw new TariProviderError(
    `The window.tari provider does not advertise L1 SHA HTLC capabilities (required for: ${operation}). ` +
    `Upgrade to a wallet that implements the upstream L1 bridge; see ` +
    `docs/TARI_BROWSER_SHA_SWAP_UPSTREAM_PLAN.md for the upstream work required.`,
    'UNSUPPORTED_METHOD',
  );
}

/**
 * Detect the future l1ShaAtomicSwap capability from a live capabilities reply.
 *
 * The upstream plan specifies the wallet will advertise:
 *   l1ShaAtomicSwap: { init: boolean, inspect: boolean, claim: boolean, refund: boolean }
 *
 * Today no wallet advertises this key; this always returns all-false capability flags.
 * When a wallet does, the returned flags reflect exactly what it advertised — no inference.
 *
 * The L2 flags are deliberately left false here: this function only maps L1 flags.
 * The L2 adapter (ootleHtlcLeg.ts) has its own capability read.
 */
export function detectL1Capabilities(raw: unknown): WalletLegCapabilities {
  if (raw === null || typeof raw !== 'object') return { ...NO_WALLET_LEG_CAPABILITIES };
  const bag = raw as Record<string, unknown>;
  const l1 = bag[L1_SHA_CAP_KEY];
  if (l1 === null || typeof l1 !== 'object') return { ...NO_WALLET_LEG_CAPABILITIES };
  const f = l1 as Record<string, unknown>;
  const l1Balance = typeof bag.l1Balance === 'boolean' && bag.l1Balance;
  return {
    l1Balance,
    l1NormalSend: false,
    l1ShaInit: f.init === true,
    l1ShaInspect: f.inspect === true,
    l1ShaClaim: f.claim === true,
    l1ShaRefund: f.refund === true,
    l2HtlcFund: false,
    l2HtlcClaim: false,
    l2HtlcRefund: false,
  };
}

/**
 * Call a future tari_l1* method not yet in the TariMethod union.
 *
 * The TariProvider.request overloads only accept documented TariMethod values.
 * Future L1 methods are outside that union, so a cast is required. This helper
 * is the ONLY place that cast exists, so it is easy to find and review.
 *
 * NEVER call this without a prior capability check: the capability gate is the
 * only thing that prevents calling a method the wallet does not implement.
 */
function callFutureL1Method(provider: TariProvider, method: FutureL1Method, params?: Record<string, unknown>): Promise<unknown> {
  type AnyProvider = { request(args: { method: string; params?: unknown }): Promise<unknown> };
  return (provider as unknown as AnyProvider).request(params === undefined ? { method } : { method, params });
}

/**
 * Browser MinotariWalletProvider backed by window.tari.
 *
 * All operations gate on the relevant capability flag and call `unsupported()`
 * when the flag is absent. When the upstream bridge is live and a wallet
 * advertises the flags, the operations route to the corresponding tari_l1*
 * methods through `callFutureL1Method`.
 */
export class TariBrowserL1Provider implements MinotariWalletProvider {
  private constructor(
    private readonly _provider: TariProvider,
    private readonly _network: string,
    private readonly _caps: WalletLegCapabilities,
  ) {}

  /**
   * Factory. Fetches capabilities from the live provider so the returned instance
   * reflects what the wallet currently advertises. Never throws: a provider that
   * fails the capability read returns an all-false instance.
   */
  static async create(provider: TariProvider, network: string): Promise<TariBrowserL1Provider> {
    // Intentionally NOT using fetchCapabilities() here: it calls mapCapabilities(),
    // which filters the reply down to the known boolean flags and discards any
    // future keys the wallet might include. We need the raw reply so that
    // detectL1Capabilities can read the future `l1ShaAtomicSwap` nested object.
    let rawCaps: unknown;
    try {
      rawCaps = await call<unknown>(provider, TARI_METHODS.getCapabilities);
    } catch {
      rawCaps = undefined;
    }
    const caps = detectL1Capabilities(rawCaps);
    return new TariBrowserL1Provider(provider, network, caps);
  }

  providerName(): string { return 'tari-browser-l1'; }
  primitivesStatus(): L1PrimitiveStatus { return 'PENDING_TRACE'; }
  network(): string { return this._network; }
  capabilities(): WalletLegCapabilities { return this._caps; }

  async discoverWallets(): Promise<MinotariWalletInfo[]> { return []; }

  async readiness(): Promise<'READY' | 'SYNCING' | 'UNAVAILABLE'> {
    if (!this._caps.l1Balance) return 'UNAVAILABLE';
    try {
      await callFutureL1Method(this._provider, L1_FUTURE_METHODS.getChainStatus);
      return 'READY';
    } catch {
      return 'UNAVAILABLE';
    }
  }

  async chainStatus(): Promise<MinotariChainStatus> {
    if (!this._caps.l1Balance) return unsupported('chainStatus');
    const reply = await callFutureL1Method(this._provider, L1_FUTURE_METHODS.getChainStatus);
    const bag = reply as Record<string, unknown>;
    return {
      network: typeof bag.network === 'string' ? bag.network : this._network,
      currentHeight: typeof bag.currentHeight === 'string' ? bag.currentHeight : String(bag.height ?? '0'),
      synced: bag.synced === true,
    };
  }

  async balance(_walletAddress: string): Promise<MinotariBalanceInfo> {
    if (!this._caps.l1Balance) return unsupported('balance');
    const reply = await callFutureL1Method(this._provider, L1_FUTURE_METHODS.getBalance);
    const bag = reply as Record<string, unknown>;
    return {
      available: String(bag.available ?? '0'),
      pendingIncoming: String(bag.pendingIncoming ?? '0'),
      pendingOutgoing: String(bag.pendingOutgoing ?? '0'),
    };
  }

  constructHtlcFunding(intent: L1HtlcFundingIntent): { intent: L1HtlcFundingIntent; feeEstimate: string } {
    if (!this._caps.l1ShaInit) return unsupported('constructHtlcFunding');
    return { intent, feeEstimate: '0' };
  }

  async authorizeFunding(_: { intent: L1HtlcFundingIntent; feeEstimate: string }): Promise<{ authorized: true }> {
    if (!this._caps.l1ShaInit) return unsupported('authorizeFunding');
    return { authorized: true };
  }

  async submitFunding(intent: L1HtlcFundingIntent): Promise<{ l1TxId: string; walletPreimageHex?: string; outputHashHex?: string }> {
    if (!this._caps.l1ShaInit) return unsupported('submitFunding');
    const reply = await callFutureL1Method(this._provider, L1_FUTURE_METHODS.htlcInit, {
      amountMicro: intent.amountRaw,
      claimRecipientAddress: intent.claimRecipient,
    });
    const bag = reply as Record<string, unknown>;
    const l1TxId = typeof bag.transactionId === 'string' ? bag.transactionId : typeof bag.txId === 'string' ? bag.txId : '';
    if (!l1TxId) throw new TariProviderError('tari_l1HtlcInit returned no transactionId.', 'MALFORMED_REPLY');
    return {
      l1TxId,
      walletPreimageHex: typeof bag.preimageHex === 'string' ? bag.preimageHex : undefined,
      outputHashHex: typeof bag.outputHash === 'string' ? bag.outputHash : undefined,
    };
  }

  async observeHtlc(l1TxId: string): Promise<L1HtlcObservation> {
    if (!this._caps.l1ShaInspect) return unsupported('observeHtlc');
    const reply = await callFutureL1Method(this._provider, L1_FUTURE_METHODS.htlcInspect, { outputHash: l1TxId });
    const bag = reply as Record<string, unknown>;
    return {
      l1TxId,
      exists: bag.exists === true,
      amountRaw: typeof bag.amountRaw === 'string' ? bag.amountRaw : '0',
      hashHex: typeof bag.hashHex === 'string' ? bag.hashHex : undefined,
      claimRecipient: typeof bag.claimPubKeyHex === 'string' ? bag.claimPubKeyHex : undefined,
      refundHeight: typeof bag.refundHeight === 'string' ? bag.refundHeight : undefined,
      confirmations: typeof bag.confirmations === 'string' ? bag.confirmations : '0',
      currentHeight: typeof bag.currentHeight === 'string' ? bag.currentHeight : '0',
      spent: bag.spent === true,
      spentByTxId: typeof bag.spentByTxId === 'string' ? bag.spentByTxId : undefined,
      source: 'BASE_NODE',
      scriptHex: typeof bag.scriptHex === 'string' ? bag.scriptHex : undefined,
      outputHashHex: l1TxId,
      minedAtHeight: typeof bag.minedAtHeight === 'string' ? bag.minedAtHeight : undefined,
      amountAuthoritative: bag.amountAuthoritative === true,
      refundRecipient: typeof bag.refundPubKeyHex === 'string' ? bag.refundPubKeyHex : undefined,
    };
  }

  async constructClaim(_l1TxId: string, _preimage: SecretHex, _claimRecipient: string, _operationId: string): Promise<{ feeEstimate: string }> {
    if (!this._caps.l1ShaClaim) return unsupported('constructClaim');
    return { feeEstimate: '0' };
  }

  async authorizeClaim(_l1TxId: string, _preimage: SecretHex): Promise<{ authorized: true }> {
    if (!this._caps.l1ShaClaim) return unsupported('authorizeClaim');
    return { authorized: true };
  }

  async submitClaim(l1TxId: string, preimage: SecretHex): Promise<{ l1TxId: string }> {
    if (!this._caps.l1ShaClaim) return unsupported('submitClaim');
    const reply = await callFutureL1Method(this._provider, L1_FUTURE_METHODS.htlcClaim, {
      outputHash: l1TxId,
      preimageHex: preimage,
    });
    const bag = reply as Record<string, unknown>;
    const txId = typeof bag.transactionId === 'string' ? bag.transactionId : typeof bag.txId === 'string' ? bag.txId : '';
    if (!txId) throw new TariProviderError('tari_l1HtlcClaim returned no transactionId.', 'MALFORMED_REPLY');
    return { l1TxId: txId };
  }

  async constructRefund(_l1TxId: string, _refundRecipient: string, _operationId: string): Promise<{ feeEstimate: string }> {
    if (!this._caps.l1ShaRefund) return unsupported('constructRefund');
    return { feeEstimate: '0' };
  }

  async authorizeRefund(_l1TxId: string): Promise<{ authorized: true }> {
    if (!this._caps.l1ShaRefund) return unsupported('authorizeRefund');
    return { authorized: true };
  }

  async submitRefund(l1TxId: string): Promise<{ l1TxId: string }> {
    if (!this._caps.l1ShaRefund) return unsupported('submitRefund');
    const reply = await callFutureL1Method(this._provider, L1_FUTURE_METHODS.htlcRefund, { outputHash: l1TxId });
    const bag = reply as Record<string, unknown>;
    const txId = typeof bag.transactionId === 'string' ? bag.transactionId : typeof bag.txId === 'string' ? bag.txId : '';
    if (!txId) throw new TariProviderError('tari_l1HtlcRefund returned no transactionId.', 'MALFORMED_REPLY');
    return { l1TxId: txId };
  }

  async lookupTransaction(l1TxId: string): Promise<'COMMITTED' | 'REJECTED' | 'NOT_FOUND' | 'UNKNOWN'> {
    if (!this._caps.l1ShaInspect) return unsupported('lookupTransaction');
    const obs = await this.observeHtlc(l1TxId);
    if (!obs.exists) return 'NOT_FOUND';
    if (obs.spent) return 'COMMITTED';
    return 'UNKNOWN';
  }

  async listInFlightSwaps(_walletAddress: string): Promise<Array<{ operationId: string; l1TxId?: string }>> {
    return [];
  }
}
