#!/usr/bin/env bash
# Build openrb338.wasm (GPL-3.0-only; not part of build:native, run by build:release and dev).
#
#   bash openrb338/build.sh            # -> openrb338/pkg/openrb338.wasm
#   bash openrb338/build.sh --verify   # also check it bit for bit against upstream openrb-338,
#                                      # and that its audio-thread exports cannot grow memory
#
# The output stays in openrb338/pkg/ (gitignored): nothing here copies it into public/. The
# default Hyphon build bundles it (scripts/openrb338-flavour.mjs; the project is GPL-3.0-or-later,
# docs/audio-engine/openrb338-licensing.md); HYPHON_OPENRB338=0 makes a stub build without it.
set -euo pipefail
cd "$(dirname "$0")"

# +simd128 like every other shipped-capable module (hyphon_native, rubberband,
# mix_bus build -msimd128; the AssemblyScript ones --enable simd). Only on the wasm
# build: RUSTFLAGS would otherwise reach the host `cargo test` below, where
# simd128 is not a target feature. --verify proves the output stays bit-exact.
RUSTFLAGS="${RUSTFLAGS:-} -C target-feature=+simd128" \
  cargo build --release --target wasm32-unknown-unknown --lib
mkdir -p pkg
cp target/wasm32-unknown-unknown/release/hyphon_openrb338.wasm pkg/openrb338.wasm
echo "openrb338.wasm: $(wc -c < pkg/openrb338.wasm) bytes -> openrb338/pkg/openrb338.wasm"

if [[ "${1:-}" == "--verify" ]]; then
  cargo test --release
  cargo run --release --quiet --example reference_render -- target/reference
  node tools/verify-wasm.mjs pkg/openrb338.wasm target/reference
  # The same build with its symbol names kept (the code is byte-identical; render_path checks),
  # so the render-path check can tell Rust's panic machinery from the rest.
  RUSTFLAGS="${RUSTFLAGS:-} -C target-feature=+simd128" CARGO_PROFILE_RELEASE_STRIP=none \
    CARGO_TARGET_DIR=target/names cargo build --release --target wasm32-unknown-unknown --lib
  cargo run --release --quiet --example render_path -- \
    pkg/openrb338.wasm target/names/wasm32-unknown-unknown/release/hyphon_openrb338.wasm
fi
