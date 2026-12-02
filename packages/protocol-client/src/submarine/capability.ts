/**
 * Wallet capability checks, made BEFORE a party is offered a funding step. Funding is the one step a party cannot take
 * back early (an L1 HTLC returns only at its refund height, an L2 escrow only at its epoch), so a wallet that cannot
 * finish the swap must be found out first, not after the coins are locked.
 *
 * The L1 probe (`probeHtlcCapabilities` in tools/l1-companion) moves nothing: it reads the wallet's version and own
 * address, and calls each HTLC method with a malformed request, which the console wallet refuses after its method
 * allow-list check and before it touches a key or an output. This module decides from that report.
 */

export type L1MethodState = 'allowed' | 'disabled' | 'missing' | 'unexpected-success' | `unknown: ${string}`;

export interface L1WalletProbe {
  readonly version: string;
  /** The network byte of the wallet's own address (tari `Network` as u8). */
  readonly networkByte: number | null;
  readonly methods: {
    readonly SendShaAtomicSwapTransaction: L1MethodState;
    readonly ClaimShaAtomicSwapTransaction: L1MethodState;
    readonly ClaimHtlcRefundTransaction: L1MethodState;
  };
}

/** tari `common/src/configuration/network.rs`. */
export const MINOTARI_NETWORK_BYTES = {
  mainnet: 0x00,
  stagenet: 0x01,
  nextnet: 0x02,
  localnet: 0x10,
  igor: 0x24,
  esmeralda: 0x26,
} as const;
export type MinotariNetworkName = keyof typeof MINOTARI_NETWORK_BYTES;

export interface L1CapabilityPolicy {
  readonly network: MinotariNetworkName;
  /**
   * Wallet versions known to build an HTLC whose output promises its amount (`minimum_value_promise = amount`, see
   * tools/minotari-mvp-patch). The wallet API does not report it, so it is a property of the build. EMPTY for every
   * public network today: no released Minotari wallet does it.
   */
  readonly amountPromisingVersions: readonly string[];
  /**
   * LocalNet only: the operator attests that this build carries the amount-promise change (a locally patched wallet
   * reports the stock version string). Refused for any other network: a local patch proves nothing about a public one.
   */
  readonly localBuildAttestedAmountPromise?: boolean;
}

import type { SwapRole } from './protocol.js';

export interface L1CapabilityVerdict {
  /** The party may be offered this role's funding step. */
  readonly ok: boolean;
  /** Why not, in words an operator or user can act on. Empty when ok. */
  readonly reasons: readonly string[];
  /** Facts the verdict rests on, for display. */
  readonly facts: {
    readonly version: string;
    readonly network: string;
    readonly amountPromise: 'known' | 'attested-local-build' | 'not-established';
  };
}

const NETWORK_BY_BYTE = new Map<number, string>(Object.entries(MINOTARI_NETWORK_BYTES).map(([k, v]) => [v, k]));

/**
 * Can this L1 wallet carry its side of a `sha256-stock-htlc` swap?
 *
 * - xtmSeller: sends the HTLC and may need to refund it, and its HTLC must prove its amount (an honest tariSeller
 *   refuses an HTLC that promises 0, so funding with a stock wallet only locks the XTM until the refund height).
 * - tariSeller: claims the HTLC with the preimage.
 * Both: the wallet must be on the agreed network.
 */
export function assessL1WalletCapability(role: SwapRole, probe: L1WalletProbe, policy: L1CapabilityPolicy): L1CapabilityVerdict {
  const reasons: string[] = [];
  const network = probe.networkByte === null ? 'unknown' : (NETWORK_BY_BYTE.get(probe.networkByte) ?? `0x${probe.networkByte.toString(16)}`);
  if (network !== policy.network) {
    reasons.push(`the wallet is on ${network}, the swap is on ${policy.network}`);
  }
  const need: (keyof L1WalletProbe['methods'])[] =
    role === 'xtmSeller' ? ['SendShaAtomicSwapTransaction', 'ClaimHtlcRefundTransaction'] : ['ClaimShaAtomicSwapTransaction'];
  for (const m of need) {
    const state = probe.methods[m];
    if (state === 'allowed') continue;
    if (state === 'disabled') reasons.push(`the wallet's gRPC does not allow ${m} (add it to grpc_server_allow_methods)`);
    else if (state === 'missing') reasons.push(`this wallet build has no ${m}`);
    else reasons.push(`${m} answered a probe unexpectedly (${state}); not relying on it`);
  }
  let amountPromise: L1CapabilityVerdict['facts']['amountPromise'] = 'not-established';
  if (policy.amountPromisingVersions.includes(probe.version)) amountPromise = 'known';
  else if (policy.localBuildAttestedAmountPromise === true) {
    if (policy.network === 'localnet') amountPromise = 'attested-local-build';
    else reasons.push('a local-build attestation is accepted on localnet only; a patched binary proves nothing about a public network');
  }
  if (role === 'xtmSeller' && amountPromise === 'not-established') {
    reasons.push(
      `wallet ${probe.version || '(no version)'} is not known to build an HTLC that proves its amount; the counterparty would ` +
        'refuse it and the XTM would stay locked until the refund height',
    );
  }
  return { ok: reasons.length === 0, reasons, facts: { version: probe.version, network, amountPromise } };
}

/** The fields of an Ootle indexer's `GET /info` that decide whether it can serve a swap's watcher. */
export interface OotleIndexerInfo {
  readonly version?: string;
  readonly network?: string;
  readonly current_epoch?: number;
  /** null = kept forever. */
  readonly transaction_retention_epochs: number | null;
  readonly index_gossiped_transactions: boolean;
  readonly verify_substate_proofs: boolean;
  readonly substate_cache_max_serve_lag_secs?: number;
}

export interface WatcherIndexerVerdict {
  readonly ok: boolean;
  readonly reasons: readonly string[];
  /** Epochs between the escrow claim committing and the last moment the tariSeller can still use its preimage. */
  readonly epochsNeeded: number;
}

/**
 * Can this indexer serve the tariSeller's watcher for a sha256-stock-htlc swap?
 *
 * The tariSeller learns the preimage only from the committed escrow claim, and it may read it as late as the HTLC's
 * refund height. An indexer lists a transaction only while it keeps the body (`transaction_retention_epochs`, default
 * 50 upstream) and lists a transaction submitted through ANOTHER indexer only if it indexes the gossip topic
 * (`index_gossiped_transactions`). Settlement answers are taken from it only when proof-verified. Measured upstream at
 * tari-ootle 36c5360: LocalNet's HTLC window is 720 blocks = 72 epochs, longer than the default retention, so a default
 * indexer can forget the claim before the tariSeller is out of time.
 */
export function assessWatcherIndexer(
  info: OotleIndexerInfo,
  swap: { readonly l1BlocksPerEpoch: number; readonly refundWindowBlocks: number; readonly network?: string },
): WatcherIndexerVerdict {
  const reasons: string[] = [];
  // The claim commits before E; the tariSeller can use the preimage until the refund height. One epoch spare for the
  // epoch the claim commits in, one for the epoch the pruner rounds to.
  const epochsNeeded = Math.ceil(swap.refundWindowBlocks / swap.l1BlocksPerEpoch) + 2;
  const keep = info.transaction_retention_epochs;
  if (keep !== null && keep < epochsNeeded) {
    reasons.push(`the indexer keeps transactions ${keep} epochs; the claim may be needed for ${epochsNeeded}`);
  }
  if (!info.index_gossiped_transactions) {
    reasons.push('the indexer does not index gossiped transactions, so it cannot see a claim submitted through another indexer');
  }
  if (!info.verify_substate_proofs) reasons.push('the indexer does not verify substate proofs, so its settlement answers cannot be relied on');
  if (swap.network !== undefined && info.network !== undefined && info.network.toLowerCase() !== swap.network.toLowerCase()) {
    reasons.push(`the indexer is on ${info.network}, the swap is on ${swap.network}`);
  }
  return { ok: reasons.length === 0, reasons, epochsNeeded };
}
