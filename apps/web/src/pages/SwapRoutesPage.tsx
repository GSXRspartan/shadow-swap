/**
 * Swap: pick any two assets; see every settlement mechanism, which ones can execute, and the
 * executable quotes compared by output.
 *
 * - Reserves come ONLY from the wallet's authoritative reads (pinned to pool templates
 *   recorded for the verified generation, of either venue), never from discovery.
 * - A hop's VENUE — public pool or revealed-value (transparent) pool — is likewise read from
 *   the component's own template address, which decides the builder, the operation name and
 *   the disclosure the signer sees. An unrecorded template is refused, never assumed public.
 * - The chosen route is re-resolved immediately before review (`resolveMultiHopSwap`
 *   re-reads every hop), so a stale quote is refused rather than signed.
 * - Execution reuses the existing review -> submit-once pipeline (`executeSwap`), so
 *   duplicate-submit refusal, pending-approval persistence and reconciliation are unchanged.
 * - Mechanisms that cannot be signed in this build are shown with their exact reason and no
 *   action.
 * - P2P offers (create / import an invitation / my offers) sit below the AMM routes: the way to
 *   trade a pair with no AMM route, a private-typed asset, or one NFT for another. They are
 *   available only where a SwapOffer template is recorded for the verified generation.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resolveMultiHopSwap, type PoolEdge, type RouteQuote } from '@tari-ootle/protocol-client';
import { REVEALED_POOL_DISCLOSURE, ammRouteIntentBuilder, multiHopDisclosureFor, toAmmPreview, type AmmTransactionIntent } from '@tari-ootle/wallet-adapter';
import { useApp } from '../state/AppContext.js';
import { activeDeployment, crossLayerAvailability, venueOfPoolState } from '../services/protocolDeployment.js';
import { Link } from 'react-router-dom';
import { TransactionState, transactionVisual } from '../components/TransactionState.js';
import { executeSwap, newOperationId, IdentityChangedError, ReviewMismatchError, type ExecutionWallets } from '../services/execution.js';
import { reviewFromAmmIntent } from '../lib/review.js';
import { stealthInputFor } from '../services/stealthWithdraw.js';
import { parseDecimalToRaw } from '../lib/amountInput.js';
import { formatAddress, formatUnits, UNAVAILABLE } from '../lib/format.js';
import { DEFAULT_SLIPPAGE_BPS } from '../lib/slippage.js';
import { normalizeError } from '../lib/errorMessage.js';
import { SIGNABLE_MECHANISMS, bestAmmQuote, resolvePairRoutes, type AssetKind, type Mechanism, type RouteOption } from '../lib/routeResolver.js';
import { routeImpactGuard } from '../lib/routeImpactGuard.js';
import { swapAssetCatalog } from '../lib/swapAssetCatalog.js';
import { Badge, Card, CardHeader, DataRow, EmptyState, Notice } from '../components/primitives.js';
import { P2POfferPanel } from '../components/P2POfferPanel.js';

const MAX_EPOCH = '18446744073709551615';

/** What the review card calls the operation, from the venues actually read. */
function operationLabel(operation: AmmTransactionIntent['operation'], hops: number): string {
  if (operation === 'revealed_swap') return 'Transparent-pool swap (revealed-value)';
  if (operation === 'revealed_multi_hop_swap') return `Multi-hop transparent-pool swap (${hops} revealed-value pools, one transaction)`;
  if (operation === 'mixed_multi_hop_swap') return `Mixed multi-hop swap (${hops} pools across both venues, one transaction)`;
  return hops === 1 ? 'AMM swap' : `Multi-hop AMM swap (${hops} pools, one transaction)`;
}

interface AssetChoice {
  resource: string;
  label: string;
  kind: AssetKind;
  decimals: number;
}

export function SwapRoutesPage() {
  const { config, wallet, market, readback, executionWallets, walletBridge, liveExecutionIdentity, balanceOf } = useApp();
  const [edges, setEdges] = useState<PoolEdge[]>([]);
  const [revealedEdges, setRevealedEdges] = useState<PoolEdge[]>([]);
  const [readError, setReadError] = useState<string | undefined>(undefined);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('');
  const [chosen, setChosen] = useState<number>(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'info' | 'warn' | 'danger'; title: string; detail: string } | undefined>(undefined);
  /** Explicit user decision to proceed past the excessive-impact guard (see routeImpactGuard). */
  const [impactOverride, setImpactOverride] = useState(false);
  const guard = useRef(false);

  // Authoritative reserves for every verified pool (pinned readback; display purpose is fine
  // here because execution re-reads every hop before review).
  useEffect(() => {
    const provider = readback();
    if (provider === undefined || market.pools.length === 0) {
      setEdges([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const out: PoolEdge[] = [];
      const revealed: PoolEdge[] = [];
      const failures: string[] = [];
      for (const pool of market.pools) {
        const read = await provider.readPool(pool.poolComponent);
        if (read.status === 'FOUND') {
          const v = read.value;
          const edge = { poolComponent: pool.poolComponent, resourceA: v.resourceA, resourceB: v.resourceB, reserveA: v.reserveA, reserveB: v.reserveB, feeBps: v.feeBps };
          // The two graphs are kept APART: a revealed-value pool holds the privacy-typed
          // assets Pool v2 refuses, so quoting one as a public pool would misdescribe both
          // the asset and the privacy of the trade.
          //
          // Which graph a pool belongs to comes from the template address in its OWN
          // authoritative read, falling back to the discovery hint only when the transport
          // could not report one. A pool that reports a template this session has not
          // recorded is dropped with its reason rather than quoted as either kind.
          const venue = v.templateAddress === undefined ? pool.kind : venueOfPoolState(config.network, v.templateAddress);
          if (venue === 'REVEALED') revealed.push(edge);
          else if (venue === 'PUBLIC') out.push(edge);
          else failures.push(`${formatAddress(pool.poolComponent)}: reports template ${v.templateAddress === undefined ? '(none)' : formatAddress(v.templateAddress)}, which is not a recorded Shadow Swap pool template`);
        } else failures.push(`${formatAddress(pool.poolComponent)}: ${read.reason}`);
      }
      if (!cancelled) {
        setEdges(out);
        setRevealedEdges(revealed);
        setReadError(failures.length > 0 ? failures.join(' · ') : undefined);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [market.pools, readback, config.network]);

  const assets = useMemo<AssetChoice[]>(() => {
    const catalog = swapAssetCatalog({
      pools: market.pools.map((pool) => ({
        base: { resourceAddress: pool.base.resourceAddress, symbol: pool.base.symbol, decimals: pool.base.decimals },
        quote: { resourceAddress: pool.quote.resourceAddress, symbol: pool.quote.symbol, decimals: pool.quote.decimals },
      })),
      balances: wallet.balances.map((b) => ({
        resourceAddress: b.resourceAddress,
        amount: b.amount,
        resourceType: b.resourceType,
        ...(b.divisibility === undefined ? {} : { divisibility: b.divisibility }),
        ...(b.symbol === undefined ? {} : { symbol: b.symbol }),
      })),
    });
    return catalog.map((a) => ({
      resource: a.resource,
      label: a.heldDisplay === undefined ? a.name : `${a.name} — held ${a.heldDisplay}`,
      kind: a.kind as AssetKind,
      decimals: a.decimals,
    }));
  }, [market.pools, wallet.balances]);

  const fromAsset = assets.find((a) => a.resource === from);
  const toAsset = assets.find((a) => a.resource === to);
  const amountRaw = useMemo(() => {
    if (fromAsset === undefined || amount.trim() === '') return undefined;
    try {
      return parseDecimalToRaw(amount.trim(), fromAsset.decimals, 'amount').raw;
    } catch {
      return undefined;
    }
  }, [amount, fromAsset]);

  const deployment = activeDeployment(config.network);
  const options: RouteOption[] = useMemo(() => {
    if (fromAsset === undefined || toAsset === undefined) return [];
    return resolvePairRoutes({
      input: { resource: fromAsset.resource, kind: fromAsset.kind },
      output: { resource: toAsset.resource, kind: toAsset.kind },
      ...(amountRaw === undefined ? {} : { amountIn: amountRaw }),
      pools: edges,
      poolTemplateRecorded: (deployment?.poolTemplates.length ?? 0) > 0,
      offerTemplateRecorded: (deployment?.offerTemplates.length ?? 0) > 0,
      revealedPools: revealedEdges,
      revealedPoolTemplateRecorded: (deployment?.revealedPoolTemplates.length ?? 0) > 0,
    });
  }, [fromAsset, toAsset, amountRaw, edges, revealedEdges, deployment]);

  // The mechanisms this page signs (see SIGNABLE_MECHANISMS for why these and not the rest).
  // Everything else is still listed, with its exact reason and no action.
  const signableMechanisms = new Set<Mechanism>(SIGNABLE_MECHANISMS);
  const quotes: RouteQuote[] = useMemo(
    () =>
      options
        .filter((o) => o.availability === 'EXECUTABLE' && signableMechanisms.has(o.mechanism))
        .flatMap((o) => o.quotes ?? [])
        .sort((a, b) => (BigInt(b.amountOut) > BigInt(a.amountOut) ? 1 : BigInt(b.amountOut) < BigInt(a.amountOut) ? -1 : a.hops.length - b.hops.length)),
    [options],
  );
  const best = bestAmmQuote(options);
  useEffect(() => setChosen(0), [from, to, amountRaw]);
  // A new quote basis is a new decision: the impact-guard override never carries over.
  useEffect(() => setImpactOverride(false), [from, to, amountRaw, chosen]);
  const selected = quotes[chosen];

  const symbolOf = (resource: string) => assets.find((a) => a.resource === resource)?.label ?? formatAddress(resource);
  const decimalsOf = (resource: string) => assets.find((a) => a.resource === resource)?.decimals ?? 0;

  const submit = useCallback(async () => {
    if (selected === undefined || guard.current) return;
    const provider = readback();
    const wallets = executionWallets();
    const bridge = walletBridge();
    const identity = liveExecutionIdentity();
    const account = wallet.account;
    if (provider === undefined || wallets === undefined || bridge === undefined || identity === undefined || account === undefined) {
      setMessage({ tone: 'danger', title: 'Not submitted', detail: 'Connect a wallet first.' });
      return;
    }
    guard.current = true;
    setBusy(true);
    setMessage(undefined);
    try {
      // Re-read EVERY hop and re-derive the quote; refuse if it moved against the user.
      const outcome = await resolveMultiHopSwap<AmmTransactionIntent>(
        {
          inputResource: selected.inputResource,
          outputResource: selected.outputResource,
          rawInputAmount: selected.amountIn,
          pools: selected.hops.map((h) => h.poolComponent),
          slippage: { slippageBps: DEFAULT_SLIPPAGE_BPS },
          maxEpoch: MAX_EPOCH,
          expectedOutput: selected.amountOut,
        },
        {
          readback: provider,
          // Each hop's venue is classified from the template address in its OWN authoritative
          // read, so the builder and the disclosure follow what the chain says rather than the
          // discovery snapshot that proposed the route. An unrecorded template throws here and
          // the route is refused.
          builder: ammRouteIntentBuilder(account, () => newOperationId('route'), (template) => venueOfPoolState(config.network, template)),
        },
      );
      if (outcome.status !== 'ACTIVE') {
        setMessage({ tone: 'warn', title: `Route ${outcome.status.toLowerCase()}`, detail: outcome.reason });
        return;
      }
      // A Stealth-typed input (tTARI) from a Sapient seed account goes through the wallet's
      // native withdrawStealthAndExecute; walletd-relayed accounts keep the plain path.
      const stealthInput = stealthInputFor(outcome.builderIntent.instructions, wallet);
      const review = reviewFromAmmIntent({ intent: outcome.builderIntent, operationId: newOperationId('swap'), network: wallet.networkId ?? 'unknown', identity, minOutputRaw: outcome.minOutput, maxEpochRaw: MAX_EPOCH, ...(stealthInput !== undefined ? { stealthInput } : {}) });
      const result = await executeSwap<AmmTransactionIntent>(wallets as ExecutionWallets, {
        resolvedIntent: outcome.builderIntent,
        recordInput: {
          operationId: review.operationId,
          operationKind: 'AMM_SWAP',
          componentOrOrderId: selected.hops[0]!.poolComponent,
          resources: [selected.inputResource, selected.outputResource],
          amounts: { [selected.inputResource]: selected.amountIn, minOutput: outcome.minOutput },
          quote: { quotedOutput: outcome.quote.amountOut, minOutput: outcome.minOutput },
          lastReadback: outcome.freshness[0]!,
        },
        toPreview: toAmmPreview,
        context: {
          assets: [selected.inputResource, selected.outputResource],
          operation: operationLabel(outcome.builderIntent.operation, selected.hops.length),
          network: wallet.networkId ?? 'unknown',
          poolOrDestination: selected.hops.map((h) => h.poolComponent).join(' -> '),
          // Derived from the venues just read, so a route that touched a transparent pool says
          // so to the signer. A single-hop public swap keeps its original wording.
          privacyDisclosure:
            outcome.builderIntent.operation === 'revealed_swap'
              ? REVEALED_POOL_DISCLOSURE
              : multiHopDisclosureFor(outcome.builderIntent.operation),
        },
        identity,
        liveIdentity: await bridge.liveIdentity(identity.nonce),
        review,
      });
      if (result.outcome === 'UNKNOWN') setMessage({ tone: 'warn', title: 'Submission outcome unknown', detail: `${result.transportError} Recorded as UNKNOWN and reconciled by its durable id; it will not be retried automatically.` });
      else if (result.outcome === 'FAILED') setMessage({ tone: 'danger', title: 'Swap failed', detail: result.reason });
      else setMessage({ tone: 'info', title: 'Swap submitted', detail: `Transaction ${result.transactionId} submitted. Confirmation and balances update on the Activity page.` });
    } catch (error) {
      // LIVE-ACCEPTANCE diagnostic (no console logging): the exact refusal is
      // recorded on the window for the acceptance driver to read. Temporary.
      (globalThis as { __ssLastError?: unknown }).__ssLastError = {
        name: error instanceof Error ? error.name : typeof error,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack?.slice(0, 1200) : undefined,
        at: new Date().toISOString(),
      };
      if (error instanceof IdentityChangedError) {
        setMessage({ tone: 'warn', title: 'Not submitted — wallet changed', detail: `${error.message} Nothing was signed.` });
      } else if (error instanceof ReviewMismatchError) {
        setMessage({ tone: 'danger', title: 'Not submitted — review mismatch', detail: `${error.message}` });
      } else {
        setMessage({ tone: 'danger', title: 'Not submitted', detail: normalizeError({ error }).message });
      }
    } finally {
      guard.current = false;
      setBusy(false);
    }
  }, [selected, readback, executionWallets, walletBridge, liveExecutionIdentity, wallet, config.network]);

  const fromBalance = fromAsset === undefined ? undefined : balanceOf(fromAsset.resource);
  const deploymentForAside = activeDeployment(config.network);
  const crossLayer = deploymentForAside === undefined ? { available: false as const, reason: 'The network generation has not been verified in this session, so no cross-layer template is trusted yet.' } : crossLayerAvailability(deploymentForAside);

  return (
    <div className="page-stack">
      <div className="ss-swap-layout">
      <div className="ss-swap-main">
      <Card className="ss-swap-card">
        <CardHeader title="Swap" actions={<Badge tone="warn">Experimental · testnet</Badge>} />
        {wallet.status !== 'CONNECTED' && <TransactionState {...transactionVisual('DISCONNECTED', "Quotes use your wallet's authoritative pool reads, so a wallet is needed to price a route. Connecting signs nothing.")} />}
        {readError !== undefined && <Notice tone="warn" title="Some pools could not be read">{readError}</Notice>}
        <div className="ss-swap-fields">
          <label className="field">
            <span className="field-label">You pay</span>
            <select className="input" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="Input asset">
              <option value="">Select asset</option>
              {assets.map((a) => (
                <option key={a.resource} value={a.resource}>{a.label}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">Amount</span>
            <input className="input ss-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Input amount" placeholder="0.0" />
          </label>
          <DataRow
            label="Wallet balance"
            value={fromAsset === undefined ? '—' : fromBalance === undefined ? UNAVAILABLE : `${formatUnits(fromBalance, fromAsset.decimals)} ${fromAsset.label}`}
          />
          <button
            type="button"
            className="ss-swap-flip"
            aria-label="Swap input and output assets"
            onClick={() => { setFrom(to); setTo(from); setAmount(''); }}
            disabled={from === '' && to === ''}
          >↓↑</button>
          <label className="field">
            <span className="field-label">You receive</span>
            <select className="input" value={to} onChange={(e) => setTo(e.target.value)} aria-label="Output asset">
              <option value="">Select asset</option>
              {assets.filter((a) => a.resource !== from).map((a) => (
                <option key={a.resource} value={a.resource}>{a.label}</option>
              ))}
            </select>
          </label>
          <DataRow label="Network" value="Ootle L2 → Ootle L2 · settles in one transaction" />
        </div>
      </Card>

      {fromAsset !== undefined && toAsset !== undefined && (
        <Card>
          <CardHeader title="Settlement routes" />
          {options.length === 0 && <EmptyState title="No route" detail="No settlement mechanism applies to this pair." />}
          <ul className="route-list" aria-label="Route mechanisms">
            {options.map((o) => (
              <li key={o.mechanism} className="route-option">
                <Badge tone={o.availability === 'EXECUTABLE' ? 'ok' : o.availability === 'NO_LIQUIDITY' ? 'neutral' : 'warn'}>{o.label}</Badge>{' '}
                <span>{o.availability === 'EXECUTABLE' ? `${o.quotes?.length ?? 0} executable quote(s)` : o.availability.replace(/_/g, ' ').toLowerCase()}</span>
                {o.reason !== undefined && <p className="muted">{o.reason}</p>}
                <p className="muted">Privacy: {o.privacy}</p>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {quotes.length > 0 && (
        <Card>
          <CardHeader title="Executable quotes" />
          <ol className="quote-list" aria-label="Executable quotes">
            {quotes.map((q, i) => (
              <li key={q.hops.map((h) => h.poolComponent).join('>')}>
                <label>
                  <input type="radio" name="route" checked={chosen === i} onChange={() => setChosen(i)} />{' '}
                  <strong>{q.hops.length === 1 ? 'AMM' : `Multi-hop AMM · ${q.hops.length} hops`}</strong>{q === best ? ' · best output' : ''}
                </label>
                <div className="muted">{[q.inputResource, ...q.hops.map((h) => h.outputResource)].map(symbolOf).join(' → ')}</div>
                <DataRow label="You receive (quoted)" value={formatUnits(q.amountOut, decimalsOf(q.outputResource))} />
                <DataRow label="Pool fees" value={`${q.hops.map((h) => `${h.feeBps} bps`).join(' + ')} (kept by each pool's LPs)`} />
                <DataRow label="Total route cost vs mid price" value={`${(Number(q.totalCostBps) / 100).toFixed(2)}% (fees + price impact)`} tone={Number(q.totalCostBps) > 300 ? 'warn' : undefined} />
              </li>
            ))}
          </ol>
          {selected !== undefined && (() => {
            const impact = routeImpactGuard({ totalCostBps: selected.totalCostBps, overrideConfirmed: impactOverride });
            const submitEnabled = !busy && wallet.status === 'CONNECTED' && impact.allowed;
            return (
              <>
                <DataRow label="Minimum received (0.50% slippage, enforced on-chain by the final hop)" value={formatUnits(String((BigInt(selected.amountOut) * 9950n) / 10000n), decimalsOf(selected.outputResource))} />
                {impact.kind === 'WARN' && <Notice tone="warn" title={impact.title!}>{impact.detail}</Notice>}
                {impact.kind === 'BLOCK' && (
                  <Notice tone="danger" title={impact.title!}>{impact.detail}</Notice>
                )}
                {impact.kind === 'BLOCK' && !impact.allowed && (
                  <label className="field">
                    <input
                      type="checkbox"
                      checked={impactOverride}
                      onChange={(e) => setImpactOverride(e.target.checked)}
                    />{' '}
                    I understand the cost: override the price-impact guard (this build is a disposable-testnet client)
                  </label>
                )}
                {impact.kind === 'BLOCK' && impact.allowed && impact.title !== undefined && <Notice tone="warn" title={impact.title}>{impact.detail}</Notice>}
                <p className="muted">The route is re-read from your wallet immediately before review. Every hop settles in one transaction or none does.</p>
                <button
                  type="button"
                  className="btn btn--primary btn--block"
                  disabled={!submitEnabled}
                  onClick={() => void submit()}
                >
                  {busy ? 'Waiting for wallet…' : 'Review and swap'}
                </button>
              </>
            );
          })()}
        </Card>
      )}
      {quotes.length === 0 && fromAsset !== undefined && toAsset !== undefined && amountRaw !== undefined && (
        <Notice tone="info" title="No executable quote">{options.map((o) => o.reason).filter(Boolean).join(' ') || UNAVAILABLE}</Notice>
      )}
      {message !== undefined && <Notice tone={message.tone} title={message.title}>{message.detail}</Notice>}
      </div>

      <aside className="ss-swap-aside" aria-label="Route information">
        <Card>
          <CardHeader title="Routes on this network" />
          <ul className="ss-aside-list">
            <li><strong>Ootle AMM pools</strong> — experimental; every hop settles in one transaction or none does.</li>
            <li><strong>Price &amp; slippage</strong> — quoted from an authoritative reserve read; the minimum received is enforced on-chain.</li>
            <li><strong>Fees</strong> — pool fees go to liquidity providers; there is no developer fee. The network fee is shown by your wallet before you sign.</li>
          </ul>
        </Card>
        <Card>
          <CardHeader title="Cross-layer XTM ⇄ TARI" actions={<Badge tone="warn">{crossLayer.available ? 'Experimental' : 'Not available'}</Badge>} />
          <p className="hint">
            Minotari L1 XTM against Ootle L2 TARI is a separate, two-chain exchange with its own escrows and refund deadlines.
            {crossLayer.available ? ' Both legs need a wallet that can sign them; the L1 leg needs your local L1 wallet.' : ` ${crossLayer.reason}`}
          </p>
          <Link className="btn btn--sm" to="/market">Open the cross-layer market →</Link>
        </Card>
      </aside>
      </div>

      <P2POfferPanel {...(from !== '' ? { offeredResource: from } : {})} {...(to !== '' ? { requestedResource: to } : {})} />
    </div>
  );
}
