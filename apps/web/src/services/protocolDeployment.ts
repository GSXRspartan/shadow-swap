/**
 * Where Shadow Swap's templates are TRUSTED, per network generation.
 *
 * TWO SECURITY PROPERTIES LIVE HERE.
 *
 * 1. TEMPLATE IDENTITY IS AN ADDRESS, NEVER A NAME.
 *
 *    The indexer's template catalogue is open: anyone can publish a template and call
 *    its struct `Pool`. Pool discovery used to accept every catalogue entry whose name
 *    was exactly `Pool`, and the authoritative reread of a non-seeded candidate was then
 *    pinned to the candidate's OWN template. A third-party template named `Pool` whose
 *    state happened to decode — `[pools map, lp resource, fee, locked vault]` — would have
 *    been listed and tradable as a Shadow Swap pool, and nothing obliges a hostile
 *    template's `swap` to honour `min_output`. A published template address is
 *    `H(author public key, binary hash)` (`PublishedTemplateAddress::from_author_and_binary_hash`
 *    at v0.48.0), so pinning the ADDRESS pins both the code and its publisher.
 *
 * 2. ADDRESSES DO NOT SURVIVE A RESET.
 *
 *    Ootle v0.48.0 restarts Esmeralda from a fresh genesis. Every template, component and
 *    vault observed before it identifies nothing afterwards, so every address below is
 *    recorded against the GENERATION it was observed on and is consulted only when the
 *    verified indexer reports that same generation (`lib/ootleCohort.ts`).
 *
 * THE v0.49 ROWS ARE EMPTY ON PURPOSE. This campaign does not publish templates. Until the
 * operator publishes the v0.49 builds and records the resulting addresses here, discovery
 * on the reset network truthfully reports that the protocol is not deployed there, and
 * marketplace actions refuse to build a call to a template that does not exist.
 */

import type { OotleReadbackProvider } from '@tari-ootle/protocol-client';
import type { FrontendNetworkId } from '../lib/networks.js';
import { describeGeneration, type NetworkGeneration } from '../lib/ootleCohort.js';

export type MarketplaceTemplateName = 'FixedPriceListing' | 'ItemOffer' | 'CollectionBid';

export interface ProtocolDeployment {
  readonly network: FrontendNetworkId;
  readonly generation: NetworkGeneration;
  /**
   * Registry/cache key. The pre-reset key is the bare network id, which keeps every
   * existing seed and browser cache entry addressable exactly as before; the reset
   * network gets its own key so a cached pre-reset address is never mixed in.
   */
  readonly registryKey: string;
  /** Bare 64-hex template addresses trusted as Shadow Swap's Pool. */
  readonly poolTemplates: readonly string[];
  /** Bare 64-hex marketplace template addresses, or `undefined` when not published. */
  readonly marketplaceTemplates: Readonly<Record<MarketplaceTemplateName, string>> | undefined;
  /**
   * Bare 64-hex SwapOffer (templates/p2p_offer) addresses trusted for P2P offers. Empty =
   * not published on this generation, and every P2P route is unavailable. An invitation that
   * names any other template is refused by `decodeSwapOffer`.
   */
  readonly offerTemplates: readonly string[];
  /**
   * Bare 64-hex RevealedAssetPool addresses (templates/revealed_asset_pool) trusted for
   * revealed-value liquidity. Empty = not published, and every revealed-pool route is
   * unavailable. Deliberately a SEPARATE list from `poolTemplates`: a revealed pool must never
   * be quoted, listed or traded as a public Pool v2, because the assets it admits are exactly
   * the ones Pool v2 refuses.
   */
  readonly revealedPoolTemplates: readonly string[];
  /**
   * `CrossLayerHtlc` addresses recorded for this generation. Empty means the cross-layer market
   * is unavailable and every route reports BLOCKED with its reason.
   *
   * GENERATION-GATED FOR A REAL REASON: the template is built for the v0.48.0 cohort. The local
   * testing team has observed that public Esmeralda may still be running its PRE-RESET v0.47
   * generation, on which this WASM is not valid. `PRE_V048_RESET` therefore keeps an empty list
   * permanently rather than merely "not yet recorded" — see `crossLayerAvailability`.
   */
  readonly crossLayerHtlcTemplates: readonly string[];
  /**
   * Whether the network's CONSENSUS provides authority-gated input locking — i.e. refuses a
   * transaction that declares a lock on a substate its sealing party is not entitled to spend or
   * write, BEFORE the lock is taken.
   *
   * `false` on every generation today, and this is load-bearing, not a placeholder. Without it, a
   * counterparty that knows the escrow's address — which Shadow Swap's own invitation hands it — can
   * deterministically abort or starve an honest L2 claim with cheap, fully authorised transactions,
   * so a cross-layer swap has no enforceable two-asset-loss guarantee. This is measured on
   * tari-ootle v0.50.1 and v0.57.0 (see docs/CROSS_LAYER_ATOMICITY_DECISION.md §2). `crossLayerAvailability`
   * refuses settlement while this is `false`, so merely recording a template address cannot enable a
   * trade the consensus layer cannot make safe. Flip to `true` ONLY for a generation whose consensus
   * enforces the property; a recorded capability that the network does not actually provide would be
   * exactly the manufactured guarantee this gate exists to prevent.
   */
  readonly authorityGatedLocks: boolean;
  /**
   * Whether the network's consensus enforces STEALTH INPUT LOCK ADMISSION: a shard group refuses, before taking any
   * lock, a transaction that declares a stealth TARI output it cannot spend (a top-level spend revealing an admissible
   * leaf, or the output's spend key's signature). This is the narrower property the submarine swap needs — its escrow
   * is a stealth TARI output, not a component — and it is what upstream's `ConsensusConstants::stealth_input_lock_admission`
   * turns on. Prototyped and measured in upstream's multi-validator harness (private), NOT deployed on any network, so
   * `false` everywhere: `submarineSwapAvailability` refuses with CONSENSUS_UNSAFE while it is.
   */
  readonly stealthInputLockAdmission: boolean;
  /** One line for the UI and the docs. */
  readonly status: string;
}

/** Pre-reset Esmeralda: Pool v2 and the three marketplace templates, live-verified 2026-10-13..16. */
const ESMERALDA_PRE_V048: ProtocolDeployment = {
  network: 'esmeralda',
  generation: 'PRE_V048_RESET',
  registryKey: 'esmeralda',
  poolTemplates: ['f47a330eee1bbf91f58d9ff4280b4279c3c4fe91fb59ab5812cd5128442819ab'],
  marketplaceTemplates: {
    FixedPriceListing: '612114e382c28205ee5d4d24754dbdb13351d648237e880b77c991d5f2fa2329',
    ItemOffer: '083fef7d75857d83ea5424e24d7f47058b4082fa727b91b515aace1c50ec22a6',
    CollectionBid: '999ef37f1da524e4d3e06132145c1c6e7bef735a66549da24b747c22d4706a54',
  },
  // SwapOffer and RevealedAssetPool were never published before the reset.
  offerTemplates: [],
  revealedPoolTemplates: [],
  // Permanently empty on the pre-reset generation: cross_layer_htlc is a v0.48 build and is not
  // valid on this network. `crossLayerAvailability` reports that as INCOMPATIBLE_GENERATION
  // rather than as a missing address, so nobody is told to publish it here.
  crossLayerHtlcTemplates: [],
  authorityGatedLocks: false,
  stealthInputLockAdmission: false,
  status: 'Pool v2 and the three marketplace templates were published and live-verified on this generation (2026-10-13 to 2026-10-16).',
};

/** The v0.48 reset network. Nothing is published yet: see the module comment. */
const ESMERALDA_V048: ProtocolDeployment = {
  network: 'esmeralda',
  generation: 'V048_RESET',
  registryKey: 'esmeralda@v048',
  poolTemplates: [],
  marketplaceTemplates: undefined,
  offerTemplates: [],
  revealedPoolTemplates: [],
  crossLayerHtlcTemplates: [],
  authorityGatedLocks: false,
  stealthInputLockAdmission: false,
  status:
    'Shadow Swap templates have not been published on the v0.48 reset network. The v0.48 builds exist and are tested, but publishing them is an operator decision outside this release candidate.',
};

/** The v0.49 reset network, continued by v0.50.1 without another reset. */
const ESMERALDA_V049: ProtocolDeployment = {
  network: 'esmeralda',
  generation: 'V049_RESET',
  registryKey: 'esmeralda@v049',
  poolTemplates: ['1c7d39e782b6ca5023ad186c7d5f82cb2ad171336cd75ae0025245fe84bebae3'],
  marketplaceTemplates: undefined,
  offerTemplates: [],
  revealedPoolTemplates: ['a18e162b3e2600cb8a4ec4fcb5fe2d724ebb8766bacec6cc5ce9d82a8ef2cc34'],
  crossLayerHtlcTemplates: [],
  authorityGatedLocks: false,
  stealthInputLockAdmission: false,
  status:
    'The V2 public Pool template and the RevealedAssetPool template are receipt-verified on Esmeralda v0.50.1 (fee 1535828 µT, 2026-11-07). No marketplace, offer, or cross-layer template is recorded for this generation.',
};

/**
 * Mainnet. Nothing is published, and this row exists so that `deploymentFor` cannot FALL THROUGH
 * to Esmeralda's.
 *
 * That fall-through was real: the previous `deploymentFor` returned an Esmeralda deployment for
 * every network that was not localnet, which was harmless while `FrontendNetworkId` had only two
 * members and became a live hazard the moment mainnet joined it — a mainnet session would have
 * trusted Esmeralda's recorded Pool v2 template address. A testnet template must never be
 * treated as a mainnet deployment, so the function below is exhaustive and this row is empty.
 */
const MAINNET: ProtocolDeployment = {
  network: 'mainnet',
  generation: 'V049_RESET',
  registryKey: 'mainnet',
  poolTemplates: [],
  marketplaceTemplates: undefined,
  offerTemplates: [],
  revealedPoolTemplates: [],
  // Empty like the rest, and for the same reason the whole row exists. Worth noting that the
  // cross-layer market needs BOTH legs plus authorization: Ootle L2 mainnet is live upstream
  // (0.55.0, verified 2026-11-20), but this build refuses mainnet execution and has no Shadow
  // Swap template published there — so the feature stays unavailable on mainnet.
  crossLayerHtlcTemplates: [],
  authorityGatedLocks: false,
  stealthInputLockAdmission: false,
  status:
    'No Shadow Swap template is published on mainnet, and this build refuses mainnet execution (MAINNET_EXECUTION_AUTHORIZED = false; mainnet itself is live upstream at 0.55.0, verified 2026-11-20). Every feature reports unavailable here, which is the truthful state rather than a placeholder.',
};

const LOCALNET: ProtocolDeployment = {
  network: 'localnet',
  generation: 'V049_RESET',
  registryKey: 'localnet',
  poolTemplates: [],
  marketplaceTemplates: undefined,
  offerTemplates: [],
  revealedPoolTemplates: [],
  crossLayerHtlcTemplates: [],
  authorityGatedLocks: false,
  stealthInputLockAdmission: false,
  status: 'Localnet has no recorded deployment. Record a locally published template address here to use it.',
};

/**
 * The deployment for a (network, generation), with NO fall-through.
 *
 * Exhaustive by construction: every `FrontendNetworkId` has its own branch, and the `never`
 * assignment at the end makes adding a network a compile error here rather than a silent
 * inheritance of whichever branch happened to be last.
 */
export function deploymentFor(network: FrontendNetworkId, generation: NetworkGeneration): ProtocolDeployment {
  switch (network) {
    case 'localnet':
      if (generation === 'V049_RESET') return LOCALNET;
      return generation === 'V048_RESET'
        ? { ...LOCALNET, generation, registryKey: 'localnet@v048' }
        : { ...LOCALNET, generation, registryKey: 'localnet@pre-v048' };
    case 'esmeralda':
      if (generation === 'V049_RESET') return ESMERALDA_V049;
      return generation === 'V048_RESET' ? ESMERALDA_V048 : ESMERALDA_PRE_V048;
    case 'mainnet':
      // One row for both generations: nothing is recorded either way, and a mainnet session must
      // never be handed a testnet generation's templates.
      return { ...MAINNET, generation };
    default: {
      const unreachable: never = network;
      throw new Error(`no deployment recorded for network ${String(unreachable)}`);
    }
  }
}

function bare(address: string): string {
  return address.startsWith('template_') ? address.slice('template_'.length) : address;
}

export function isTrustedPoolTemplate(deployment: ProtocolDeployment, templateAddress: string): boolean {
  return deployment.poolTemplates.includes(bare(templateAddress));
}

/** Whether this address is a RevealedAssetPool recorded for the generation. Never conflated with Pool v2. */
export function isTrustedRevealedPoolTemplate(deployment: ProtocolDeployment, templateAddress: string): boolean {
  return deployment.revealedPoolTemplates.includes(bare(templateAddress));
}

/**
 * Which KIND of Shadow Swap pool a template address is, or undefined for anything else. The
 * two lists are disjoint by construction; an address in both would be a recording error, so it
 * is reported as neither rather than silently preferring one.
 */
export function poolKindOf(deployment: ProtocolDeployment, templateAddress: string): 'PUBLIC' | 'REVEALED' | undefined {
  const isPublic = isTrustedPoolTemplate(deployment, templateAddress);
  const isRevealed = isTrustedRevealedPoolTemplate(deployment, templateAddress);
  if (isPublic && isRevealed) return undefined;
  if (isPublic) return 'PUBLIC';
  if (isRevealed) return 'REVEALED';
  return undefined;
}

/** Whether this address is a recorded `CrossLayerHtlc`. Never conflated with any pool template. */
export function isTrustedCrossLayerTemplate(deployment: ProtocolDeployment, templateAddress: string): boolean {
  return deployment.crossLayerHtlcTemplates.includes(bare(templateAddress));
}

/**
 * Whether the cross-layer market can be offered at all, and if not, exactly why.
 *
 * Two distinct blockers, kept distinct because one is permanent and the other is an operator
 * step. Collapsing them into "unavailable" would tell an operator to publish a template onto a
 * network that cannot run it.
 */
export function crossLayerAvailability(
  deployment: ProtocolDeployment,
): { readonly available: true } | { readonly available: false; readonly reason: string; readonly kind: 'CONSENSUS_UNSAFE' | 'INCOMPATIBLE_GENERATION' | 'NOT_RECORDED' } {
  if (deployment.generation !== 'V049_RESET') {
    return {
      available: false,
      kind: 'INCOMPATIBLE_GENERATION',
      reason:
        'The cross-layer escrow template is built for the v0.49.2 cohort, and this network is not on the v0.49 reset generation. It cannot be published or used here — this is not a missing address but an incompatible network. The existing pool and NFT routes are unaffected.',
    };
  }
  if (deployment.crossLayerHtlcTemplates.length === 0) {
    return {
      available: false,
      kind: 'NOT_RECORDED',
      reason:
        'No CrossLayerHtlc template is recorded for this network generation, so there is no escrow to fund. An operator must publish it through walletd and record the address before any cross-layer trade can be built.',
    };
  }
  // Consensus gate — the LAST check, so it only fires for a recorded template on a compatible
  // generation (the case that would otherwise be available). Without authority-gated input locking,
  // an honest L2 claim can be deterministically aborted or starved by a counterparty that knows the
  // escrow address — which the invitation shares — so there is no enforceable guarantee that an
  // adversary cannot end with both assets. No network provides this today, so recording a template
  // address cannot by itself enable a trade the consensus layer cannot settle safely.
  if (!deployment.authorityGatedLocks) {
    return {
      available: false,
      kind: 'CONSENSUS_UNSAFE',
      reason:
        'Live cross-layer trading is disabled at the consensus level: this network does not gate input locking by authority, so a counterparty that knows the escrow address (shared in the invitation) can deterministically abort or starve the L2 claim and keep both assets. This is a consensus-level property, not a missing template — measured on tari-ootle v0.50.1 and v0.57.0. See docs/CROSS_LAYER_ATOMICITY_DECISION.md.',
    };
  }
  return { available: true };
}

/** Experimental, operator-level switch for submarine swaps. Off unless explicitly enabled; never on mainnet here. */
export interface SubmarineSwapFlags {
  readonly experimentalSubmarineSwaps: boolean;
}

export const SUBMARINE_SWAPS_DISABLED: SubmarineSwapFlags = { experimentalSubmarineSwaps: false };

/**
 * Whether a native submarine swap (XTM <-> TARI, no custodian, no wrapped asset) can be offered on this deployment.
 *
 * Unlike the CrossLayerHtlc market, the submarine escrow is a stealth TARI output, so no template address is needed.
 * What it needs is consensus: without stealth input lock admission a counterparty can hold the escrow locked against
 * the honest claim and keep both assets (measured; see docs/SUBMARINE_SWAP_PROTOCOL.md). Checked in order:
 *   1. the network must be a testnet — mainnet is refused here outright, whatever the flags;
 *   2. the network's consensus must provide stealth input lock admission (CONSENSUS_UNSAFE otherwise);
 *   3. the operator must have enabled the experimental flag.
 */
export function submarineSwapAvailability(
  deployment: ProtocolDeployment,
  flags: SubmarineSwapFlags = SUBMARINE_SWAPS_DISABLED,
): { readonly available: true } | { readonly available: false; readonly reason: string; readonly kind: 'MAINNET_REFUSED' | 'CONSENSUS_UNSAFE' | 'EXPERIMENTAL_DISABLED' } {
  if (deployment.network === 'mainnet') {
    return {
      available: false,
      kind: 'MAINNET_REFUSED',
      reason: 'Submarine swaps are an experimental testnet capability and are never offered on mainnet by this build.',
    };
  }
  if (!deployment.stealthInputLockAdmission) {
    return {
      available: false,
      kind: 'CONSENSUS_UNSAFE',
      reason:
        'This network does not enforce stealth input lock admission, so a counterparty that knows the escrow output could hold it locked against your claim until the refund opens and keep both assets. The protocol is implemented; the consensus change it depends on is not deployed here.',
    };
  }
  if (!flags.experimentalSubmarineSwaps) {
    return {
      available: false,
      kind: 'EXPERIMENTAL_DISABLED',
      reason: 'Submarine swaps are implemented behind an experimental flag that is off by default.',
    };
  }
  return { available: true };
}

export function marketplaceTemplateNameFor(deployment: ProtocolDeployment, templateAddress: string): MarketplaceTemplateName | undefined {
  const templates = deployment.marketplaceTemplates;
  if (templates === undefined) return undefined;
  const key = bare(templateAddress);
  for (const name of Object.keys(templates) as MarketplaceTemplateName[]) {
    if (templates[name] === key) return name;
  }
  return undefined;
}

/* ------------------------------------------------------------------------- *
 * The generation this session has VERIFIED, per network.
 *
 * Set only from a verified indexer identity. Marketplace actions consult it before
 * building a call to a template address, so a pre-reset template is never offered on
 * the reset network. Unset means "not yet established", which actions treat as a
 * refusal, not as a default.
 * ------------------------------------------------------------------------- */

const verifiedGeneration = new Map<FrontendNetworkId, NetworkGeneration>();

/**
 * Record the generation an indexer verified. A session that has already verified one
 * generation and then meets an indexer of another is NOT silently switched: the first
 * answer wins and the caller is told, so two generations are never mixed in one view.
 */
export function recordVerifiedGeneration(network: FrontendNetworkId, generation: NetworkGeneration): { ok: true } | { ok: false; reason: string } {
  const existing = verifiedGeneration.get(network);
  if (existing !== undefined && existing !== generation) {
    return {
      ok: false,
      reason: `This session already reads the ${describeGeneration(existing)} ${network} network; an indexer on the other generation was refused so the two are never mixed. Reload to start over.`,
    };
  }
  verifiedGeneration.set(network, generation);
  return { ok: true };
}

export function activeDeployment(network: FrontendNetworkId): ProtocolDeployment | undefined {
  const generation = verifiedGeneration.get(network);
  return generation === undefined ? undefined : deploymentFor(network, generation);
}

/** Test seam. */
export function resetVerifiedGenerations(): void {
  verifiedGeneration.clear();
}

/* ------------------------------------------------------------------------- *
 * Execution-time enforcement.
 *
 * Display is not the only door to a trade: the AMM resolvers in
 * `packages/protocol-client/src/amm.ts` reread the pool with `readPool(component)` and
 * NO template pin, immediately before building the swap / add / remove instructions.
 * This wrapper makes that reread fail closed unless the component's own header names a
 * template recorded for the session's VERIFIED generation, so a deep link or a stale
 * candidate can never route funds into an unrecorded template.
 * ------------------------------------------------------------------------- */


export function withTrustedPoolTemplates(readback: OotleReadbackProvider, network: FrontendNetworkId): OotleReadbackProvider {
  const pinned: OotleReadbackProvider = Object.create(readback) as OotleReadbackProvider;
  pinned.readPool = async (poolComponent, expect) => {
    const deployment = activeDeployment(network);
    if (deployment === undefined) {
      return { status: 'UNAVAILABLE', reason: 'The network generation has not been verified in this session, so no pool template is trusted yet.' };
    }
    // BOTH venues are read through this one seam, because both templates expose the same
    // component shape and the same `swap(Bucket, ResourceAddress, Amount)` method. What the
    // seam must guarantee is that the component's OWN header names a template recorded for
    // this generation — of EITHER kind — never that it is specifically Pool v2. Classifying
    // which kind it is belongs to the caller, from the state's `templateAddress`.
    const trusted = [...deployment.poolTemplates, ...deployment.revealedPoolTemplates];
    if (trusted.length === 0) {
      return { status: 'UNAVAILABLE', reason: `No Shadow Swap pool template is recorded for this network generation. ${deployment.status}` };
    }
    if (expect?.templateAddress !== undefined && poolKindOf(deployment, expect.templateAddress) === undefined) {
      return { status: 'UNAVAILABLE', reason: `Template ${expect.templateAddress} is not a recorded Shadow Swap pool template on this network generation.` };
    }
    const candidates = expect?.templateAddress !== undefined ? [expect.templateAddress] : trusted;
    let last: Awaited<ReturnType<OotleReadbackProvider['readPool']>> = { status: 'UNAVAILABLE', reason: 'No trusted template matched.' };
    for (const templateAddress of candidates) {
      last = await readback.readPool(poolComponent, { ...expect, templateAddress });
      if (last.status === 'FOUND') {
        // Belt and braces: the decoder already compares the header against the expectation
        // we passed, so this can only fire if a transport returned a state whose template is
        // not the one asked for. Fail closed rather than hand back an unclassifiable venue —
        // a caller that cannot name the venue cannot disclose it.
        const reported = last.value.templateAddress;
        if (reported === undefined || poolKindOf(deployment, reported) === undefined) {
          return {
            status: 'UNAVAILABLE',
            reason:
              reported === undefined
                ? `Pool ${poolComponent} did not report its template, so it cannot be established as a recorded Shadow Swap pool.`
                : `Pool ${poolComponent} reports template ${reported}, which is not a recorded Shadow Swap pool template on this network generation.`,
          };
        }
        return last;
      }
    }
    return last;
  };
  return pinned;
}

/**
 * Which venue a pool component belongs to, from the template address in ITS OWN state.
 *
 * The Swap page uses this on every hop of a route it is about to sign: a hop in a
 * revealed-value pool is transparent, so the disclosure and the builder both depend on the
 * answer, and the answer must come from the authoritative read rather than from the
 * discovery snapshot that proposed the route.
 */
export function venueOfPoolState(network: FrontendNetworkId, templateAddress: string): 'PUBLIC' | 'REVEALED' | undefined {
  const deployment = activeDeployment(network);
  return deployment === undefined ? undefined : poolKindOf(deployment, templateAddress);
}

/** All revealed-pool template addresses recorded across every deployment, for security-test allowlists. */
export const ALL_REVEALED_POOL_TEMPLATES: readonly string[] = [
  ...ESMERALDA_V049.revealedPoolTemplates,
];
