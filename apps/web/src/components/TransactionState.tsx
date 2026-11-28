/**
 * The one visual treatment for transaction state. See `lib/transactionState.ts` for
 * the rules; this component only draws them.
 *
 * Artwork: the clean Shadow mascot for waiting states, and the raised-paw Shadow
 * ONLY for `COMPLETED` (which the mapping produces solely from settlement
 * evidence). Both are the supplied illustrations, never a redrawing.
 */
import type { TransactionVisual } from '../lib/transactionState.js';

export { swapStageVisual, transactionVisual } from '../lib/transactionState.js';

const ART: Record<'mascot' | 'success', { readonly src: string; readonly srcSet: string }> = {
  mascot: { src: '/brand/shadow-mascot-240.webp', srcSet: '/brand/shadow-mascot-240.webp 240w, /brand/shadow-mascot-480.webp 480w' },
  success: { src: '/brand/shadow-swap-success-400.webp', srcSet: '/brand/shadow-swap-success-400.webp 400w, /brand/shadow-swap-success-640.webp 640w' },
};

const GLYPH: Record<TransactionVisual['tone'], string> = {
  neutral: '○',
  progress: '◔',
  ok: '✓',
  warn: '!',
  danger: '×',
};

export function TransactionState({ state, title, tone, art, detail, compact = false }: TransactionVisual & { compact?: boolean }) {
  const image = art === 'none' || compact ? undefined : ART[art];
  return (
    <div className={`ss-txstate ss-txstate--${tone}${image !== undefined ? ' ss-txstate--art' : ''}`} role="status" aria-live="polite" data-state={state}>
      {image !== undefined && (
        <img
          className={`ss-txstate__art${art === 'success' ? ' ss-txstate__art--success' : ''}`}
          src={image.src}
          srcSet={image.srcSet}
          sizes={art === 'success' ? '(max-width: 600px) 60vw, 200px' : '96px'}
          width={art === 'success' ? 200 : 96}
          height={art === 'success' ? 200 : 96}
          alt=""
          aria-hidden="true"
          loading="lazy"
          decoding="async"
        />
      )}
      <div className="ss-txstate__body">
        <span className="ss-txstate__title">
          <span className="ss-txstate__glyph" aria-hidden="true">{GLYPH[tone]}</span>
          {title}
        </span>
        <span className="ss-txstate__detail">{detail}</span>
      </div>
    </div>
  );
}
