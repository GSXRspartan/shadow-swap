# Shadow — brand artwork

Shadow is a mischievous Siamese cat in a black hoodie with neon-purple trim. A paw sits between two
bidirectional swap arrows on the hoodie. The four illustrations below were supplied by the project
owner. They are the authoritative character references. Use the artwork itself; never redraw it
with primitive shapes, CSS or SVG.

## Files

| Role | Master (lossless, 1254×1254) | Web derivatives (`apps/web/public/brand/`) | Used for |
|---|---|---|---|
| Hero | `assets/brand/shadow/source/shadow-hero.webp` | `shadow-hero-960.webp`, `shadow-hero-640.webp` | Home page hero (angled face, shield silhouette) |
| Brand mark | `assets/brand/shadow/source/shadow-brand-mark.webp` | `shadow-brand-mark-256.webp`, `shadow-brand-mark-96.webp` | Header and footer mark, favicons and app icons, social profile |
| Success | `assets/brand/shadow/source/shadow-swap-success.webp` | `shadow-swap-success-640.webp`, `shadow-swap-success-400.webp` | `COMPLETED` transaction state only |
| Mascot | `assets/brand/shadow/source/shadow-mascot.webp` | `shadow-mascot-480.webp`, `shadow-mascot-240.webp` | Wallet disconnected, preparing, awaiting approval, cross-layer market header |

Icons derived from the brand mark live in `apps/web/public/`:
- `icon-32.png` and `icon-48.png` use a face crop so the character stays legible at favicon size.
- `icon-180.png` is the Apple touch icon.
- `icon-192.png` and `icon-512.png` are the PWA icons.
- `icon-maskable-512.png` places the full mark inside the 80% safe zone, on the artwork's own
  background.

## Rules

- **Masters are lossless.** They are pixel-identical to the supplied PNGs and are re-encoded only
  as lossless WebP to save space (≈8 MB versus ≈11 MB). They sit outside `public/`, so they are
  versioned but never shipped to browsers. Regenerate derivatives from the masters, never from
  another derivative.
- **Keep the square aspect ratio.** Do not stretch, recolour or crop away the character. The one
  exception is the favicon face crop.
- **Celebration needs evidence.** The success art appears only for `COMPLETED`, which
  `swapStageVisual` produces only from the `SETTLED` stage, and that stage is reached only from a
  balance change read from chain. `apps/web/test/shadow-identity.test.cjs` enforces this.
- **The mascot never implies custody.** Every surface that shows Shadow also says, in words, that
  the user's own wallet signs.

## Palette (from the artwork, defined in `apps/web/src/styles/tokens.css`)

| Token | Value | Source in the art | Use |
|---|---|---|---|
| `--surface-0` | `#0c0c19` | Background of all four illustrations | Page background, so the art has no visible edge |
| `--brand` | `#c084fc` | Hood trim | Branding and selected states |
| `--cyan` | `#22d3ee` | Eyes, paw motion marks | Interactive accents: primary buttons, focus, links |
| `--up` / `--down` | `#34d399` / `#fb7185` | — | Financial status only |

## Regenerating derivatives

```bash
python3 - <<'EOF'
from PIL import Image
for name, sizes in {"shadow-hero": [960, 640], "shadow-brand-mark": [256, 96],
                    "shadow-swap-success": [640, 400], "shadow-mascot": [480, 240]}.items():
    im = Image.open(f"assets/brand/shadow/source/{name}.webp").convert("RGB")
    for s in sizes:
        im.resize((s, s), Image.LANCZOS).save(f"apps/web/public/brand/{name}-{s}.webp", "WEBP", quality=84, method=6)
EOF
```
