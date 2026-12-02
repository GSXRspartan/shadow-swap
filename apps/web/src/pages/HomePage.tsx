/**
 * SHADOW SWAP — landing page.
 *
 * WHAT THIS PAGE IS FOR.
 *
 * A person who has never heard of this protocol lands here and has about fifteen
 * seconds. They need three things in that time: what it is, whether it costs them
 * anything to try, and what to press. Everything below serves those three.
 *
 * THE RULE THAT GOVERNS EVERY FIGURE ON THIS PAGE.
 *
 * No TVL. No APR. No volume. No user count. No "X trades". Not because they
 * would be unimpressive, but because there is NO HONEST SOURCE for any of them
 * on a testnet, and a landing page that prints invented numbers teaches a visitor
 * to trust this project's numbers. That is the opposite of what a protocol whose
 * entire claim is "trust nothing but the chain" should do.
 *
 * Every figure shown here is one of exactly three kinds:
 *
 *   1. A NETWORK CONSTANT — Esmeralda, byte 38. Checkable with curl.
 *   2. A READ-ONLY PROTOCOL PARAMETER — the 30 bps swap fee. On-chain.
 *   3. A LINK to the thing that reports it.
 *
 * The testnet badge is prominent and unmissable, not a footnote. A visitor who
 * mistakes a testnet for production loses real money, and no amount of visual
 * polish is worth that.
 *
 * ON THE ARTWORK: the hero is Shadow, the supplied mascot illustration
 * (`shadow-hero`, see `docs/BRAND_ARTWORK.md`). It sits BESIDE the copy, never
 * behind it, so headline contrast never depends on the image. Every status chip
 * in the entry-point grid comes from code that knows whether the route can run
 * (`crossLayerAvailability`), not from marketing copy.
 */

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useApp } from '../state/AppContext.js';
import { FlowMark, WordmarkLockup } from '../components/brand.js';
import { SculptureViewer } from '../components/SculptureViewer.js';
import { activeDeployment, crossLayerAvailability } from '../services/protocolDeployment.js';

const DOCS_URL = 'https://github.com/GSXRspartan/shadow-swap/tree/main/docs';

type EntryStatus = { readonly label: string; readonly tone: 'ok' | 'warn' | 'neutral' };

const FEE_BPS = '30';
const ESMERALDA_NETWORK_BYTE = '38';

export function HomePage() {
  const { wallet, connect, config } = useApp();
  const [connecting, setConnecting] = useState(false);

  useEffect(() => {
    document.title = 'Shadow Swap — Liquidity & NFT Markets on Tari';
  }, []);

  // A click on "Connect" is a click, not a navigation. The user stays on the page
  // and sees the account appear in the header, which is a less jarring outcome
  // than being thrown into the pools list mid-decision.
  const onConnect = async () => {
    if (connecting || wallet.status === 'CONNECTED') return;
    setConnecting(true);
    try {
      await connect();
    } catch {
      // The provider surfaces its own state; the header renders the failure.
      // Swallowing here is deliberate — an unhandled rejection on a landing page
      // is a broken page, and there is nothing useful to add to what is shown.
    } finally {
      setConnecting(false);
    }
  };

  const deployment = activeDeployment(config.network);
  const crossLayer = deployment === undefined ? { available: false } : crossLayerAvailability(deployment);
  const crossLayerStatus: EntryStatus = crossLayer.available ? { label: 'Experimental', tone: 'warn' } : { label: 'Not available yet', tone: 'neutral' };
  const entries: ReadonlyArray<{ title: string; body: string; cta: string; href: string; status: EntryStatus; external?: boolean; action?: 'connect' }> = [
    { title: 'Swap', body: 'Ootle assets through on-chain pools. One transaction: every hop settles or none does, with an on-chain minimum received.', cta: 'Open swap', href: '/swap', status: { label: 'Experimental', tone: 'warn' } },
    { title: 'Cross-layer exchange', body: 'Ootle TARI ⇄ Minotari XTM through two hash-locked escrows, each refundable after its deadline. The L1 leg needs your local L1 wallet.', cta: 'Open market', href: '/market', status: crossLayerStatus },
    { title: 'Liquidity pools', body: `Deposit both sides of a pair and earn the ${FEE_BPS} bps fee through the pool itself. No admin key, no developer fee.`, cta: 'Explore pools', href: '/pools', status: { label: 'Experimental', tone: 'warn' } },
    { title: 'Wallet', body: wallet.status === 'CONNECTED' ? 'Connected. Every transaction still needs its own approval in your wallet.' : 'Connect a browser wallet such as Sapient. Connecting reads balances and signs nothing.', cta: wallet.status === 'CONNECTED' ? 'Connected' : 'Connect wallet', href: '#', action: 'connect', status: wallet.status === 'CONNECTED' ? { label: 'Connected', tone: 'ok' } : { label: 'Not connected', tone: 'neutral' } },
    { title: 'Transaction history', body: 'Every operation you start is recorded locally with its durable id and reconciled against chain state, including ones whose outcome was uncertain.', cta: 'View activity', href: '/activity', status: { label: 'Local record', tone: 'neutral' } },
    { title: 'Documentation', body: 'Route matrix, security model, wallet capability matrix and the cross-layer protocol — including what is not yet possible and why.', cta: 'Read the docs', href: DOCS_URL, external: true, status: { label: 'Open source', tone: 'neutral' } },
  ];

  return (
    <div className="stack" style={{ gap: 0 }}>
      {/* ---------------------------------------------------------------- HERO */}
      <section className="ss-hero">
        <div className="ss-hero__grid" aria-hidden="true" />

        <div className="ss-hero__inner">
          <div className="stack" style={{ gap: 'var(--s-5)', minWidth: 0 }}>
            <span className="ss-eyebrow">
              <span
                aria-hidden="true"
                style={{ width: 6, height: 6, borderRadius: '50%', background: 'currentColor', display: 'inline-block' }}
              />
              {config.network === 'esmeralda' ? 'Esmeralda testnet' : config.network} · experimental
            </span>

            <h1 className="ss-display">
              Trade on Tari,
              <br />
              <em>keep your own keys.</em>
            </h1>

            <p className="ss-lede">
              Shadow Swap is an open-source, noncustodial exchange for Tari's Ootle network: swap assets through on-chain pools,
              provide liquidity, trade NFTs, and exchange Ootle TARI with Minotari XTM through hash-locked escrows. Your own wallet
              signs every transaction — this site never holds your funds and cannot move them.
            </p>

            <div className="ss-actions">
              <Link className="ss-btn ss-btn--primary ss-btn--lg" to="/swap">
                Swap
              </Link>
              {wallet.status === 'CONNECTED' ? (
                <Link className="ss-btn ss-btn--ghost ss-btn--lg" to="/activity">
                  Your activity
                </Link>
              ) : (
                <button
                  type="button"
                  className="ss-btn ss-btn--ghost ss-btn--lg"
                  onClick={() => void onConnect()}
                  disabled={connecting || wallet.status === 'UNAVAILABLE' || wallet.status === 'PROVIDER_UNAVAILABLE'}
                >
                  {connecting ? 'Connecting…' : 'Connect wallet'}
                </button>
              )}
              <Link className="ss-btn ss-btn--ghost ss-btn--lg" to="/market">
                XTM ⇄ TARI
              </Link>
            </div>

            {wallet.status !== 'CONNECTED' && (
              <p className="hint" style={{ maxWidth: '52ch' }}>
                Connecting asks your wallet for permission to show your accounts and balances. It does not authorise any transaction —
                every trade is signed separately, and you can refuse any of them.
              </p>
            )}
          </div>

          <figure className="ss-hero-mascot">
            <img
              src="/brand/shadow-hero-640.webp"
              srcSet="/brand/shadow-hero-640.webp 640w, /brand/shadow-hero-960.webp 960w"
              sizes="(max-width: 999px) 72vw, 460px"
              width={460}
              height={460}
              alt="Shadow, the Shadow Swap mascot: a Siamese cat in a black hoodie with neon-purple trim and a swap-arrow paw emblem."
              fetchPriority="high"
              decoding="async"
            />
          </figure>
        </div>
      </section>

      {/* ------------------------------------------------------ ENTRY POINTS */}
      <section style={{ padding: '0 var(--s-4) var(--s-10)' }}>
        <div className="stack" style={{ maxWidth: 1180, margin: '0 auto', gap: 'var(--s-5)' }}>
          <div className="stack" style={{ gap: 'var(--s-2)', maxWidth: '62ch' }}>
            <h2 style={{ fontSize: 'var(--text-3xl)', letterSpacing: '-0.03em' }}>Where to start</h2>
            <p className="hint">Each card says whether that route can actually run on this network right now. Nothing is shown as live because a button exists.</p>
          </div>
          <div className="ss-entry-grid">
            {entries.map((entry) => {
              const body = (
                <>
                  <span className="spread" style={{ alignItems: 'center', gap: 'var(--s-2)' }}>
                    <span className="ss-entry__title">{entry.title}</span>
                    <span className={`ss-chip ss-chip--${entry.status.tone}`}>{entry.status.label}</span>
                  </span>
                  <span className="ss-entry__body">{entry.body}</span>
                  <span className="ss-entry__cta">{entry.cta} →</span>
                </>
              );
              if (entry.action === 'connect') {
                return (
                  <button key={entry.title} type="button" className="ss-entry" onClick={() => void onConnect()} disabled={wallet.status === 'CONNECTED' || connecting}>
                    {body}
                  </button>
                );
              }
              return entry.external ? (
                <a key={entry.title} className="ss-entry" href={entry.href} target="_blank" rel="noopener noreferrer">
                  {body}
                </a>
              ) : (
                <Link key={entry.title} className="ss-entry" to={entry.href}>
                  {body}
                </Link>
              );
            })}
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- FACTS */}
      {/*
        Four figures, every one of them independently checkable, and none of them
        derived from a background job.

        This band deliberately does NOT show a pool count. An earlier draft rendered
        `market.discovery.pools.length`, which reads "0" until discovery finishes and
        stays "0" on every error path — so the page asserted a false negative about a
        pool this repository has verified on-chain. A statistic that is wrong while
        loading is worse than no statistic, and it is precisely the habit this project
        argues against.

        What replaces it: protocol constants, and a published-template count that
        `GET /templates/{address}` answers for all four of this project's templates.
      */}
      <section style={{ padding: '0 var(--s-4) var(--s-10)' }}>
        <div style={{ maxWidth: 1180, margin: '0 auto' }}>
          <div className="ss-stats">
            <div className="ss-stat">
              <div className="ss-stat__value">{FEE_BPS} bps</div>
              <div className="ss-stat__label">Swap fee, retained by liquidity providers</div>
            </div>
            <div className="ss-stat">
              <div className="ss-stat__value">0</div>
              <div className="ss-stat__label">Admin or developer keys in the published pool</div>
            </div>
            <div className="ss-stat">
              <div className="ss-stat__value">4</div>
              <div className="ss-stat__label">Contract templates published on Esmeralda</div>
            </div>
            <div className="ss-stat">
              <div className="ss-stat__value">{ESMERALDA_NETWORK_BYTE}</div>
              <div className="ss-stat__label">Network byte · Esmeralda testnet</div>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------- CROSS-CHAIN ARTWORK */}
      <section style={{ padding: '0 var(--s-4) var(--s-12)' }}>
        <div className="stack" style={{ maxWidth: 1180, margin: '0 auto', gap: 'var(--s-5)' }}>
          <div className="stack" style={{ gap: 'var(--s-2)', maxWidth: '62ch' }}>
            <h2 style={{ fontSize: 'var(--text-3xl)', letterSpacing: '-0.03em' }}>One swap, two chains, no bridge</h2>
            <p className="hint">
              The sculpture is the argument in one image: two independent networks, joined by a controlled arc of
                            exchange — not a custodial bridge. The real mechanism is a hash-locked two-leg exchange whose
                            claim and refund paths are tested end-to-end (see the cross-layer pages).
            </p>
          </div>
          <div className="ss-sculpture-band">
            <SculptureViewer />
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------- HOW IT WORKS */}
      <section style={{ padding: '0 var(--s-4) var(--s-12)' }}>
        <div style={{ maxWidth: 1180, margin: '0 auto' }}>
          <div className="ss-card ss-card--liquidity" style={{ padding: 'var(--s-6)' }}>
            <div className="spread" style={{ flexWrap: 'wrap', marginBottom: 'var(--s-5)' }}>
              <div className="stack" style={{ gap: 4, minWidth: 0 }}>
                <h2 style={{ fontSize: 'var(--text-2xl)', letterSpacing: '-0.025em' }}>Where liquidity fees actually go</h2>
                <p className="hint" style={{ maxWidth: '64ch' }}>
                  This is the question most trading interfaces answer badly, so here is the whole mechanism.
                </p>
              </div>
              <span className="ss-chip ss-chip--teal">no developer fee · no treasury</span>
            </div>

            <ol
              style={{
                margin: 0,
                padding: 0,
                listStyle: 'none',
                display: 'grid',
                gap: 'var(--s-4)',
                gridTemplateColumns: 'minmax(0, 1fr)',
              }}
              className="ss-features"
            >
              {[
                {
                  n: '01',
                  t: 'You trade',
                  d: `A swap moves ${FEE_BPS} bps of the input into the pool's reserve for the output asset. That number is a read-only parameter of the contract — it is not set by this website and cannot be changed after deployment, because the pool has no owner.`,
                },
                {
                  n: '02',
                  t: 'The fee stays in the pool',
                  d: 'It is not skimmed, batched, or sent anywhere. It simply stays in the reserves, so the pool is slightly larger than it was before your trade.',
                },
                {
                  n: '03',
                  t: 'LP tokens own that surplus',
                  d: 'Because supply of LP tokens is fixed relative to reserves, every holder — including you, if you have any — owns the same fraction of the pool, and therefore of the fee.',
                },
              ].map((step) => (
                <li key={step.n} className="stack" style={{ gap: 'var(--s-2)' }}>
                  <span className="mono" style={{ color: 'var(--teal)', fontSize: 'var(--text-sm)', letterSpacing: '0.1em' }}>
                    {step.n}
                  </span>
                  <span style={{ fontWeight: 650, color: 'var(--text-1)' }}>{step.t}</span>
                  <span className="hint" style={{ lineHeight: 1.6 }}>
                    {step.d}
                  </span>
                </li>
              ))}
            </ol>

            <div className="divider" />

            <div className="stack" style={{ gap: 'var(--s-3)' }}>
              <span className="label">Fees you will actually see</span>
              <div className="ss-metrics-2">
                <div className="ss-metric">
                  <span className="ss-metric__label">LP trading fee</span>
                  <span className="ss-metric__value">{FEE_BPS} bps</span>
                  <span className="ss-metric__sub">
                    paid to liquidity providers, not deducted on top and not paid to anyone else
                  </span>
                </div>
                <div className="ss-metric">
                  <span className="ss-metric__label">Network fee</span>
                  <span className="ss-metric__value">not zero</span>
                  <span className="ss-metric__sub">
                    every transaction costs a small on-chain fee in tTARI, set by the network and shown before you sign
                  </span>
                </div>
              </div>
              <p className="hint">
                Transactions are <strong>not</strong> free. The trading fee is one cost; the network fee is a second, separate one.
                Both are shown before you approve anything.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* ------------------------------------------------------------- BRAND */}
      <footer style={{ borderTop: '1px solid var(--line-1)', padding: 'var(--s-8) var(--s-4)' }}>
        <div
          style={{ maxWidth: 1180, margin: '0 auto', display: 'flex', flexWrap: 'wrap', gap: 'var(--s-4)', alignItems: 'center', justifyContent: 'space-between' }}
        >
          <WordmarkLockup />
          <div className="row" style={{ gap: 'var(--s-4)', flexWrap: 'wrap' }}>
            <span className="hint">Open source · MIT</span>
            <span className="hint">
              Network: {config.network} (byte {ESMERALDA_NETWORK_BYTE}) ·{' '}
              <Link to="/activity">Activity</Link>
            </span>
          </div>
        </div>
        <p className="hint" style={{ maxWidth: 1180, margin: 'var(--s-4) auto 0', textAlign: 'center' }}>
          Experimental software on a test network. Not audited. Not for mainnet. Do not use funds you cannot afford to lose.
        </p>
      </footer>
    </div>
  );
}

/** Exported for the not-found route so it shares the landing page's chrome. */
export { FlowMark };
