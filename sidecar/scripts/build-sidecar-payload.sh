#!/bin/bash
set -euo pipefail

# =============================================================================
# build-sidecar-payload.sh - Builds the self-contained Sidecar payload that is
# bundled into the notarized .app (issue 10, ADR-0010, ADR-0011).
#
# What it produces (a directory, copied into the app's Contents/Resources/Sidecar
# by scripts/release.sh, then deep-re-signed with the hardened runtime):
#
#   snappy-sidecar.mjs   The whole Sidecar, bundled from src/ into one JS file.
#   node                 The JavaScript runtime, so the user never installs Node.
#   node_modules/        Production dependencies only - the native addons that
#                        CANNOT be embedded in the bundle (sharp now; the Kokoro
#                        ONNX runtime, onnxruntime-node, once the synth follow-up
#                        adds it as a dependency). See "Why not a single binary".
#   whisper-server       The whisper.cpp Metal binary (optional here; see below).
#
# Why not a single binary:
#   ADR-0011 left the compiler open ("Bun if its native-addon support is clean,
#   else Node SEA"). Empirically it is NOT clean: a Node/TS app with native addons
#   (sharp, and later onnxruntime-node) cannot become a literal single file - the
#   native .node/dylibs must exist as real files on disk, and neither `bun build
#   --compile` nor Node SEA can embed and then dlopen them. So we ship the runtime
#   + the bundled app + the native addons as one self-contained payload directory.
#   This still meets the issue's intent: no user Node install, ~100-200MB, and
#   everything we ship is notarizable.
#
# Usage:
#   sidecar/scripts/build-sidecar-payload.sh [OUTPUT_DIR]
#     OUTPUT_DIR defaults to <repo>/build/sidecar-payload
#
# Environment overrides:
#   SIDECAR_NODE_BINARY        Absolute path to the `node` binary to bundle.
#                              Defaults to the `node` on PATH (resolved through
#                              symlinks). Use a pinned arm64 Node for reproducible
#                              release builds.
#   SNAPPY_WHISPER_SERVER_SRC  Absolute path to a prebuilt whisper.cpp `whisper-server`
#                              (Metal) binary to bundle. Absent → the payload ships
#                              without it and local Transcription reports "not ready"
#                              in that build (the Shell forwards no whisper path).
#
# Requires (build machine only, never the end user): bun (for bundling) and npm.
# =============================================================================

SIDECAR_DIR="$(cd "$(dirname "$0")/.." && pwd)"
REPO_DIR="$(cd "${SIDECAR_DIR}/.." && pwd)"
OUTPUT_DIR="${1:-${REPO_DIR}/build/sidecar-payload}"

BUNDLE_ENTRY="${SIDECAR_DIR}/src/index.ts"
BUNDLE_NAME="snappy-sidecar.mjs"

# Modules that must stay external to the JS bundle rather than be inlined by bun:
#   - sharp / onnxruntime-node: native .node/dylib addons dlopen'd at runtime.
#   - phonemizer: ships an espeak-ng wasm asset it loads from its own package dir.
# All three are installed into the sibling node_modules (Step 3) and resolved there.
NATIVE_EXTERNAL_MODULES=(sharp onnxruntime-node phonemizer)

# ── Preconditions ────────────────────────────────────────────────────────────

if ! command -v bun >/dev/null 2>&1; then
    echo "❌ bun is required to bundle the Sidecar. Install it: https://bun.sh"
    exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
    echo "❌ npm is required to install the Sidecar's production dependencies."
    exit 1
fi

echo "🧩 Building Sidecar payload → ${OUTPUT_DIR}"
rm -rf "${OUTPUT_DIR}"
mkdir -p "${OUTPUT_DIR}"

# ── Step 1: Bundle the whole Sidecar into one JS file ────────────────────────
# All of src/ is inlined into a single ESM file; only the native modules stay
# external (resolved from the sibling node_modules at runtime).

EXTERNAL_FLAGS=()
for nativeModule in "${NATIVE_EXTERNAL_MODULES[@]}"; do
    EXTERNAL_FLAGS+=(--external "${nativeModule}")
done

echo "📦 Bundling app code (bun build)…"
bun build --target=node --format=esm "${EXTERNAL_FLAGS[@]}" \
    "${BUNDLE_ENTRY}" --outfile "${OUTPUT_DIR}/${BUNDLE_NAME}"

# ── Step 2: Bundle the Node runtime ──────────────────────────────────────────
# Copy the actual binary (resolving symlinks) so no user Node install is needed.

NODE_BINARY="${SIDECAR_NODE_BINARY:-$(command -v node || true)}"
if [ -z "${NODE_BINARY}" ] || [ ! -x "${NODE_BINARY}" ]; then
    echo "❌ Could not locate a node binary to bundle (set SIDECAR_NODE_BINARY)."
    exit 1
fi
echo "📦 Bundling Node runtime from ${NODE_BINARY}…"
cp -L "${NODE_BINARY}" "${OUTPUT_DIR}/node"
chmod +x "${OUTPUT_DIR}/node"

# ── Step 3: Install production dependencies (native addons) ──────────────────
# Installed into a throwaway prefix so the working checkout's node_modules (which
# holds dev deps like vitest/tsx) is never disturbed, then copied beside the bundle.

echo "📦 Installing production dependencies (native addons)…"
DEPENDENCY_STAGING_DIR="$(mktemp -d)"
trap 'rm -rf "${DEPENDENCY_STAGING_DIR}"' EXIT
cp "${SIDECAR_DIR}/package.json" "${SIDECAR_DIR}/package-lock.json" "${DEPENDENCY_STAGING_DIR}/"
( cd "${DEPENDENCY_STAGING_DIR}" && npm ci --omit=dev --no-audit --no-fund )
cp -R "${DEPENDENCY_STAGING_DIR}/node_modules" "${OUTPUT_DIR}/node_modules"
# npm leaves empty scope directories behind for the platform-specific optional
# packages it skips (e.g. @img/sharp-linux-*); prune them so the payload is tidy.
find "${OUTPUT_DIR}/node_modules" -type d -empty -delete

# onnxruntime-node ships prebuilt binaries for every platform in one package
# (bin/napi-v6/{darwin,linux,win32}/{x64,arm64}). Keep only darwin/arm64: the others
# are dead weight AND would break release signing, since release.sh runs `codesign`
# over every *.node and a non-Mach-O (Linux/Windows) binary fails to sign.
ONNX_BIN_DIR="${OUTPUT_DIR}/node_modules/onnxruntime-node/bin/napi-v6"
if [ -d "${ONNX_BIN_DIR}" ]; then
    find "${ONNX_BIN_DIR}" -mindepth 1 -maxdepth 1 -type d ! -name darwin -exec rm -rf {} +
    find "${ONNX_BIN_DIR}/darwin" -mindepth 1 -maxdepth 1 -type d ! -name arm64 -exec rm -rf {} + 2>/dev/null || true
fi

# ── Step 4: Bundle the whisper.cpp Metal binary ──────────────────────────────
# We own and ship whisper-server (ADR-0010); the weights come from Provisioning.
# whisper.cpp is source-only on macOS (no hosted prebuilt Metal binary exists), so
# if a prebuilt copy isn't supplied via SNAPPY_WHISPER_SERVER_SRC we compile it here
# from the pinned source. Either way the payload always ships whisper-server, so
# local Transcription works out of the box once its weights download.

WHISPER_SERVER_SRC="${SNAPPY_WHISPER_SERVER_SRC:-}"
if [ -z "${WHISPER_SERVER_SRC}" ]; then
    echo "📦 No whisper-server provided - building it from pinned source…"
    WHISPER_SERVER_SRC="${OUTPUT_DIR}/../whisper-server-build/whisper-server"
    bash "${SIDECAR_DIR}/scripts/build-whisper-server.sh" "${WHISPER_SERVER_SRC}"
fi
if [ ! -x "${WHISPER_SERVER_SRC}" ]; then
    echo "❌ whisper-server is not an executable file: ${WHISPER_SERVER_SRC}"
    exit 1
fi
echo "📦 Bundling whisper-server from ${WHISPER_SERVER_SRC}…"
cp "${WHISPER_SERVER_SRC}" "${OUTPUT_DIR}/whisper-server"
chmod +x "${OUTPUT_DIR}/whisper-server"

# The Kokoro ONNX runtime (onnxruntime-node) ships automatically via Step 3's
# node_modules once the synth follow-up adds it as a dependency - no change here.

echo ""
echo "✅ Sidecar payload built: ${OUTPUT_DIR}"
du -sh "${OUTPUT_DIR}" 2>/dev/null || true
