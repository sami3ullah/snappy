#!/bin/bash
set -euo pipefail

# =============================================================================
# xcode-embed-sidecar.sh - Xcode build phase that embeds the self-contained
# Sidecar payload into the app bundle, so EVERY build (not just the notarized
# release) ships a fully self-contained app: the Node runtime, the bundled
# Sidecar, its native addons, and the whisper-server binary all live in
# Contents/Resources/Sidecar. This is what lets the app spawn the Sidecar with no
# developer machine setup, no Info.plist path overrides, and no separate install.
#
# The Shell resolves these from the bundle at runtime (SidecarProcessManager):
#   Contents/Resources/Sidecar/{node, snappy-sidecar.mjs, whisper-server, node_modules}
#
# LM Studio and the model weights are intentionally NOT embedded - they are
# installed/downloaded during first-run Provisioning (ADR-0002, ADR-0009).
#
# Release builds (scripts/release.sh) still do their own inject + hardened-runtime
# deep-sign after export for notarization; this phase covers local/dev builds so
# Cmd+R yields a self-contained app too.
# =============================================================================

# Xcode sets these. Bail clearly if somehow run outside a build.
: "${BUILT_PRODUCTS_DIR:?must run as an Xcode build phase}"
: "${CONTENTS_FOLDER_PATH:?must run as an Xcode build phase}"
: "${SRCROOT:?must run as an Xcode build phase}"

PAYLOAD_SRC="${SRCROOT}/build/sidecar-payload"
DEST="${BUILT_PRODUCTS_DIR}/${CONTENTS_FOLDER_PATH}/Resources/Sidecar"

# Build the payload if it's missing or incomplete. Reuse a previously-compiled
# whisper-server (build/prebuilt) so this doesn't recompile whisper.cpp every build.
if [ ! -f "${PAYLOAD_SRC}/snappy-sidecar.mjs" ] || [ ! -x "${PAYLOAD_SRC}/node" ] || [ ! -x "${PAYLOAD_SRC}/whisper-server" ]; then
    echo "note: Sidecar payload missing/incomplete - building it"
    export PATH="/opt/homebrew/bin:${HOME}/.bun/bin:${PATH}"
    PREBUILT_WHISPER="${SRCROOT}/build/prebuilt/whisper-server"
    if [ -x "${PREBUILT_WHISPER}" ]; then
        export SNAPPY_WHISPER_SERVER_SRC="${PREBUILT_WHISPER}"
    fi
    ( cd "${SRCROOT}/sidecar" && npm run build:payload )
fi

echo "note: embedding Sidecar payload -> ${DEST}"
mkdir -p "${DEST}"
# rsync (not rm+cp) so an unchanged 200 MB payload is a near-instant no-op on
# incremental builds, while --delete keeps the embedded copy exactly in sync.
rsync -a --delete "${PAYLOAD_SRC}/" "${DEST}/"

# Ad-hoc sign the nested Mach-O binaries so the app can exec them locally. Release
# builds re-sign these with Developer ID + hardened runtime in scripts/release.sh.
find "${DEST}" -type f \
    \( -name node -o -name whisper-server -o -name '*.node' -o -name '*.dylib' \) \
    -print0 | while IFS= read -r -d '' nestedBinary; do
    codesign --force --sign - "${nestedBinary}" 2>/dev/null || true
done

echo "note: Sidecar payload embedded ($(du -sh "${DEST}" | cut -f1))"
