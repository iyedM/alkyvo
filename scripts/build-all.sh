#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.cargo/bin:/home/iyed/.nvm/versions/node/v22.23.3/bin:$PATH"

cd "$ROOT_DIR"

echo "========================================================"
echo "  ALKYVO — Full Production Build Pipeline"
echo "========================================================"

echo "[1/4] Running Rust Core unit tests (alkyvo-core)..."
cargo test -p alkyvo-core

echo "[2/4] Compiling Rust -> WebAssembly SIMD package (alkyvo-wasm)..."
wasm-pack build crates/alkyvo-wasm \
  --target web \
  --release \
  --out-dir ../../apps/web/src/wasm-pkg
rm -f apps/web/src/wasm-pkg/.gitignore

echo "[3/4] Testing & building Cloud Rust Server (alkyvo-server)..."
cargo test --workspace
cargo build --release -p alkyvo-server

echo "[4/4] Typechecking & building Hybrid Studio Frontend (apps/web)..."
cd "$ROOT_DIR/apps/web"
npm run typecheck
npm run build

cd "$ROOT_DIR"
echo "========================================================"
echo "  BUILD COMPLETE — 100% GREEN"
echo "  - Wasm binary : $(du -h apps/web/src/wasm-pkg/alkyvo_wasm_bg.wasm | cut -f1)"
echo "  - Rust server : $(du -h target/release/alkyvo-server | cut -f1)"
echo "  - Web bundle  : $(du -sh apps/web/dist | cut -f1)"
echo "========================================================"
