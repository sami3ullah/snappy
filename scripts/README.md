# Release Scripts

## `release.sh` — Ship a new version of makesomething

Automates the full release pipeline: build → sign → DMG → notarize → Sparkle appcast → GitHub Release.

### Quick start

```bash
# Auto-bumps version and build number from the latest GitHub Release
./scripts/release.sh
```

The script checks GitHub for the latest release (e.g. `v1.5`, build 6) and automatically bumps to `v1.6`, build 7. You'll see a confirmation prompt before anything runs.

### Override version or build

```bash
# Set a specific marketing version (auto-bumps build)
./scripts/release.sh 2.0

# Set both marketing version and build number
./scripts/release.sh 2.0 10
```

### Safety

- **Duplicate detection**: If the tag already exists on GitHub, the script exits with an error and suggests what to do.
- **Confirmation prompt**: Shows the version, build, and previous release before proceeding. Press `y` to continue.

### What it does

1. Fetches the latest release from GitHub to determine version + build
2. Builds the self-contained Sidecar payload (`sidecar/scripts/build-sidecar-payload.sh`)
3. Archives the app via `xcodebuild`
4. Exports a signed `.app` with Developer ID
5. Injects the Sidecar payload into the `.app` and deep-re-signs it with the hardened runtime + entitlements (issue 10)
6. Creates a DMG with the drag-to-Applications background
7. Notarizes the DMG with Apple (Gatekeeper compliance)
8. Signs the DMG with the Sparkle EdDSA key
9. Generates `appcast.xml` for Sparkle auto-updates
10. Creates a GitHub Release with the DMG attached
11. Pushes the updated `appcast.xml` to the releases repo

### Bundling the whisper.cpp binary and Node runtime

The `.app` bundles the whisper.cpp Metal `whisper-server` binary. Point the payload build at a prebuilt copy before releasing:

```bash
export SNAPPY_WHISPER_SERVER_SRC=/absolute/path/to/whisper-server
# optionally pin the Node runtime that gets bundled:
export SIDECAR_NODE_BINARY=/absolute/path/to/node
./scripts/release.sh
```

If `SNAPPY_WHISPER_SERVER_SRC` is unset, the payload ships without whisper-server and local Transcription reports "not ready" in that build. LM Studio and all model weights are **not** bundled - they are fetched during first-run Provisioning.

Prerequisites for the payload build: **[bun](https://bun.sh)** (bundles the Sidecar) and **npm** (installs production dependencies).

### One-time setup (prerequisites)

1. **Xcode** with your Developer ID signing certificate
2. **Homebrew tools**:
   ```bash
   brew install create-dmg gh
   ```
3. **GitHub CLI auth**:
   ```bash
   gh auth login
   ```
4. **Apple notarization credentials** (stored in Keychain):
   ```bash
   xcrun notarytool store-credentials "AC_PASSWORD" \
       --apple-id YOUR_APPLE_ID \
       --team-id YOUR_TEAM_ID
   ```
   You'll be prompted for an app-specific password (generate one at [appleid.apple.com](https://appleid.apple.com)).
5. **Sparkle EdDSA key** — already generated and stored in Keychain (done during initial Sparkle setup)
6. **Build the project in Xcode at least once** so SPM downloads Sparkle and the Sparkle CLI tools are available
