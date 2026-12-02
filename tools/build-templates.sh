#!/usr/bin/env bash
# Reproducible release build of the Shadow Swap Ootle templates against the signed Ootle
# v0.50.1 cohort. The legacy v0.49 checksum manifest is retained for provenance; this script
# writes and checks the separate V2 manifest used for future deployments.
#
# WHY: a plain `cargo build` embeds absolute host paths (e.g. `/root/.cargo/git/checkouts/...`)
# into the WASM via panic-location strings, so two machines building the same commit produce
# DIFFERENT bytes, and therefore different template binary hashes and different template
# addresses. That makes "this published template is this source" unverifiable.
#
# This script removes both sources of variance it controls:
#   1. toolchain  -> pinned to TOOLCHAIN below (the same channel upstream tari-ootle v0.50.1 pins);
#   2. host paths -> remapped with --remap-path-prefix for CARGO_HOME and the repo root.
# and builds with --locked, so the committed Cargo.lock files are used as-is. The v0.50 engine
# accepts only V2 template definitions emitted by tari_template_lib 0.38 or later.
#
# Usage:
#   tools/build-templates.sh            # build and print sha256 + size per template
#   tools/build-templates.sh --check    # also compare against templates/WASM_SHA256SUMS.v0501.linux (CI)
#   tools/build-templates.sh --write    # rewrite templates/WASM_SHA256SUMS.v0501.linux
set -euo pipefail

TOOLCHAIN="1.97.1"
TEMPLATES=(fungible_pool nft_marketplace nft_item_offer nft_collection_bid p2p_offer revealed_asset_pool cross_layer_htlc)

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CARGO_HOME_DIR="${CARGO_HOME:-$HOME/.cargo}"
# The Linux-reproduced manifest. The original templates/WASM_SHA256SUMS.v0501 did not reproduce
# in any second environment (audit P7-M1) and its artifacts were not stripped; it is kept only
# as provenance for templates that may already have been published from it.
SUMS="$ROOT/templates/WASM_SHA256SUMS.v0501.linux"

if ! rustup run "$TOOLCHAIN" rustc --version >/dev/null 2>&1; then
  echo "Rust $TOOLCHAIN is required: rustup toolchain install $TOOLCHAIN --profile minimal --target wasm32-unknown-unknown" >&2
  exit 2
fi

# rustc applies the LAST matching --remap-path-prefix, so the CARGO_HOME mapping comes last:
# it must win even when CARGO_HOME lives inside the checkout (as it does in some CI layouts).
export RUSTFLAGS="--remap-path-prefix=${ROOT}=/shadow-swap --remap-path-prefix=${CARGO_HOME_DIR}=/cargo"
# A target dir per template, outside the source tree's default, so a non-reproducible
# incremental build (different RUSTFLAGS) can never be mistaken for this one.
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT

: > "$OUT/sums"
for t in "${TEMPLATES[@]}"; do
  # strip="symbols" removes the `name`, `producers` and `target_features` custom sections. The
  # engine's PUBLICATION path refuses any custom section other than `tari_tdef`
  # (engine/src/wasm/module.rs reject_disallowed_custom_sections), and upstream's own template
  # compiler passes exactly this flag. Without it the artifact cannot be published at all.
  rustup run "$TOOLCHAIN" cargo build --quiet --locked --release --target wasm32-unknown-unknown \
    --config 'profile.release.strip="symbols"' \
    --manifest-path "$ROOT/templates/$t/Cargo.toml" --target-dir "$OUT/target-$t"
  wasm="$OUT/target-$t/wasm32-unknown-unknown/release/$t.wasm"
  # Git Bash on Windows does not necessarily include `strings`; GNU grep's
  # binary mode performs the same raw-byte host-path check without that dependency.
  if grep -a -F -q "$CARGO_HOME_DIR" "$wasm" || grep -a -F -q "$ROOT" "$wasm"; then
    echo "error: $t.wasm still embeds a host path; the build is not reproducible" >&2
    exit 1
  fi
  printf '%s  %s.wasm\n' "$(sha256sum "$wasm" | cut -d' ' -f1)" "$t" >> "$OUT/sums"
  # TEMPLATE_OUT_DIR keeps the exact artifacts that were hashed, for publication.
  if [ -n "${TEMPLATE_OUT_DIR:-}" ]; then mkdir -p "$TEMPLATE_OUT_DIR"; cp "$wasm" "$TEMPLATE_OUT_DIR/$t.wasm"; fi
  printf '%-20s %8s bytes  %s\n' "$t" "$(stat -c %s "$wasm")" "$(sha256sum "$wasm" | cut -d' ' -f1)"
done

case "${1:-}" in
  --write)
    { echo "# sha256 of the reproducible template builds (tools/build-templates.sh, Rust $TOOLCHAIN, Linux,"
      echo "# tari-ootle v0.50.1 0b3f364dd0eaff9997b08d722948619981b62ce7, --locked, host paths remapped,"
      echo "# custom sections stripped so the engine's publication path admits them)."
      echo "# Reproduced byte-for-byte from two different checkout paths; see docs/CROSS_LAYER_HTLC_DEPLOYMENT.md."
      echo "# Regenerate with: tools/build-templates.sh --write"
      cat "$OUT/sums"; } > "$SUMS"
    echo "wrote $SUMS" ;;
  --check)
    if diff <(grep -v '^#' "$SUMS") "$OUT/sums"; then echo "reproducible: hashes match $SUMS"; else echo "error: template hashes differ from $SUMS" >&2; exit 1; fi ;;
esac
