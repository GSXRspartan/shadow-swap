/**
 * The cross-layer market page: exchange existing L2 TARI for existing L1 XTM, and the reverse.
 *
 * Kept separate from `/cross-layer` (the official one-way burn-and-claim conversion) because the
 * two are different operations with different risks, and a user reaching for one when they meant
 * the other would be an expensive mistake. Nothing here falls back to the burn route.
 *
 * Two sides, one page, and deliberately not one form. A taker checks a counterparty's escrow
 * against chain before committing; a maker accounts for coins they hold and promises them to one
 * named taker at a time. Sharing the controls would blur which side's funds are at risk at each
 * step, so the two surfaces are switched between rather than merged.
 */
import { useCallback, useState } from 'react';
import { CrossLayerMarketPanel } from '../components/CrossLayerMarketPanel.js';
import { MakerInventoryPanel } from '../components/MakerInventoryPanel.js';
import { SubmarineSwapPanel } from '../components/SubmarineSwapPanel.js';
import { SwapHistoryPanel } from '../components/SwapHistoryPanel.js';
import { SegmentedControl } from '../components/primitives.js';

type Side = 'TAKE' | 'MAKE';

export function CrossLayerMarketPage() {
  const [side, setSide] = useState<Side>('TAKE');
  const [resumeSwapId, setResumeSwapId] = useState<string | undefined>(undefined);

  const handleResumeSwap = useCallback((swapId: string) => {
    setResumeSwapId(swapId);
    setSide('TAKE');
  }, []);

  return (
    <div className="page-stack">
      <header className="ss-xlayer-header">
        <div className="stack" style={{ gap: 'var(--s-2)', minWidth: 0 }}>
          <h1 style={{ fontSize: 'var(--text-3xl)', letterSpacing: '-0.02em' }}>TARI ⇄ XTM</h1>
          <p className="hint" style={{ maxWidth: '52ch' }}>
            A hash-locked exchange between Minotari L1 and Ootle L2 — not a bridge and not a custodian. Each side funds
            its own escrow; each escrow is claimable with the shared secret or refundable to its funder after its
            deadline. The two sides below share the same escrow &amp; claim logic; only the counterparty differs.
          </p>
          <span className="hint" style={{ fontSize: 'var(--text-xs)' }}>
            Experimental. The L1 browser signer is still upstream-blocked (see the readiness card below). No fake “swap
            now” control is offered until a wallet can sign the L1 leg.
          </span>
        </div>
        <img
          src="/brand/shadow-mascot-240.webp"
          srcSet="/brand/shadow-mascot-240.webp 240w, /brand/shadow-mascot-480.webp 480w"
          sizes="180px"
          width={180}
          height={180}
          alt=""
          aria-hidden="true"
          loading="lazy"
          decoding="async"
          className="ss-xlayer-header__art"
        />
      </header>
      <SegmentedControl<Side>
        label="Which side of the market you are on"
        value={side}
        options={[
          { value: 'TAKE', label: 'Take an offer', title: "Check a counterparty's escrow against chain, then trade" },
          { value: 'MAKE', label: 'Provide liquidity', title: 'Quote prices against coins you already hold' },
        ]}
        onChange={setSide}
      />
      {side === 'TAKE' ? <CrossLayerMarketPanel resumeSwapId={resumeSwapId} /> : <MakerInventoryPanel />}
      <SwapHistoryPanel onResumeSwap={handleResumeSwap} />
      <SubmarineSwapPanel />
    </div>
  );
}
