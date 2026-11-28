/**
 * Protocol mark: Shadow, the Shadow Swap brand mark.
 *
 * The supplied illustration (circular composition, `shadow-brand-mark`), not a
 * redrawing of it. Rendered from a 96px web derivative so the header costs ~4 kB;
 * the lossless master lives in `assets/brand/shadow/source/` (see
 * `docs/BRAND_ARTWORK.md`). `alt=""` because the wordmark beside it, and the
 * link's aria-label, already name the app.
 */
export const BRAND_MARK_SRC = '/brand/shadow-brand-mark-96.webp';

export function ProtocolMark({ size = 24 }: { size?: number }) {
  return (
    <img
      src={BRAND_MARK_SRC}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      decoding="async"
      className="ss-brandmark"
      style={{ flex: 'none', display: 'block', width: size, height: size, borderRadius: '50%', objectFit: 'cover' }}
    />
  );
}
