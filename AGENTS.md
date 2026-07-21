# Clicky - Agent Instructions

<!-- This is the single source of truth for all AI coding agents. CLAUDE.md is a symlink to this file. -->
<!-- AGENTS.md spec: https://github.com/agentsmd/agents.md — supported by Claude Code, Cursor, Copilot, Gemini CLI, and others. -->

## Overview

macOS menu bar companion app. Lives entirely in the macOS status bar (no dock icon, no main window). Clicking the menu bar icon opens a custom floating panel with companion voice controls. Uses push-to-talk (ctrl+option) to capture voice input, transcribes it via AssemblyAI streaming, and sends the transcript + a screenshot of the user's screen to Claude. Claude responds with text (streamed via SSE) and voice (ElevenLabs TTS). A blue cursor overlay can fly to and point at UI elements Claude references on any connected monitor.

All API keys live on a Cloudflare Worker proxy — nothing sensitive ships in the app.

## Architecture

- **App Type**: Menu bar-only (`LSUIElement=true`), no dock icon or main window
- **Framework**: SwiftUI (macOS native) with AppKit bridging for menu bar panel and cursor overlay
- **Pattern**: MVVM with `@StateObject` / `@Published` state management
- **AI Chat / Reasoning**: local Qwen3-VL 8B (4-bit MLX) in headless LM Studio by default, or Claude (Sonnet 4.6 default, Opus 4.6 optional) when routed to cloud; the Sidecar owns the canonical prompt + SSE and adapts each Provider's transport
- **Speech-to-Text**: local whisper.cpp (large-v3-turbo, Metal) batch-on-release by default, or AssemblyAI real-time streaming (`u3-rt-pro`) when routed to cloud, with OpenAI and Apple Speech as fallbacks
- **Text-to-Speech**: local Kokoro-82M (in-process via `onnxruntime-node`, 54 voices) by default, or ElevenLabs (`eleven_flash_v2_5`) when keyed; sentence-streamed for low first-audio latency
- **Screen Capture**: ScreenCaptureKit (macOS 14.2+), multi-monitor support
- **Voice Input**: Push-to-talk via `AVAudioEngine` + pluggable transcription-provider layer. System-wide keyboard shortcut via listen-only CGEvent tap.
- **Element Pointing**: Claude embeds `[POINT:x,y:label:screenN]` tags in responses. The overlay parses these, maps coordinates to the correct monitor, and animates the blue cursor along a bezier arc to the target.
- **Concurrency**: `@MainActor` isolation, async/await throughout
- **Analytics**: PostHog via `ClickyAnalytics.swift`

### API Proxy (Cloudflare Worker)

The app never calls external APIs directly. All requests go through a Cloudflare Worker (`worker/src/index.ts`) that holds the real API keys as secrets.

| Route | Upstream | Purpose |
|-------|----------|---------|
| `POST /chat` | `api.anthropic.com/v1/messages` | Claude vision + streaming chat |
| `POST /tts` | `api.elevenlabs.io/v1/text-to-speech/{voiceId}` | ElevenLabs TTS audio |
| `POST /transcribe-token` | `streaming.assemblyai.com/v3/token` | Fetches a short-lived (480s) AssemblyAI websocket token |

The Sidecar also serves `GET /status` (per-Capability ready/not-ready readiness; not proxied to the Worker), the Provisioning routes `POST /provision` / `GET /provision-status` / `POST /provision-cancel`, `POST /transcribe` (local batch Transcription - binary audio in, transcript out), and, for local Speech, answers `/tts` on-device via Kokoro instead of proxying ElevenLabs.

Worker secrets: `ANTHROPIC_API_KEY`, `ASSEMBLYAI_API_KEY`, `ELEVENLABS_API_KEY`
Worker vars: `ELEVENLABS_VOICE_ID`

### Local Sidecar (`sidecar/`)

Snappy answers the same Endpoint Contract from a **local Node/TypeScript Sidecar** (`http://127.0.0.1:8765`) instead of the remote Worker. The Shell's endpoint base URL (`SnappyEndpointConfiguration`) defaults to the local Sidecar, so the same three routes now run on-device. The cloud Provider path in the Sidecar is ported nearly verbatim from `worker/src/index.ts`; the Worker stays deployable to Cloudflare unchanged. (spec ADR-0011, ADR-0012 step 4)

The Sidecar is a router: it maps each Endpoint Contract request onto the configured Provider. Routing is **config-driven** (issue 04): a human-readable JSON file in Application Support (`~/Library/Application Support/Snappy/config.json`) holds the Provider + Model Slot + Voice per Capability, and the Sidecar reads it to decide how to route each request. The Sidecar watches that file, so a change the Shell writes (the user editing Settings) **reconciles routing with no restart**. Selecting a Provider that isn't wired yet answers a clean `503` "not ready". The one internal seam for cloud Providers is the **Provider → Runtime call** (`UpstreamFetch`), injected so the Endpoint Contract integration tests can stub the Runtime boundary (spec Seam 1). Cloud Providers are **credentials-gated**: with no key present a route answers `503` without touching the network. Every Capability now has a local Provider registered (Speech via Kokoro, Transcription via whisper, Reasoning via LM Studio); adding another Runtime is a registration change, not a routing rewrite.

**Local Speech (Kokoro)** is the first local Provider wired (issue 05, ADR-0004/0010). It serves `/tts` on-device with no API key, via Kokoro-82M run in-process through `onnxruntime-node` - the one local Provider whose "Runtime" is the Sidecar itself. It sits behind an injectable `KokoroSpeechEngine` seam (`runtimes/kokoroSpeechEngine.ts`) so the Endpoint Contract tests stub synthesis without shipping weights. The user picks among Kokoro's 54 Voices in Settings; an unknown/absent Voice falls back to `af_heart`. `GET /status` reports per-Capability ready/not-ready so the Shell can surface "not ready" instead of hanging. The Shell **sentence-streams** the answer: as each sentence of the Reasoning stream completes it is synthesized and played while the next generates, matching how clicky streamed ElevenLabs. The real in-process synthesis engine is wired (`runtimes/nodeKokoroSpeechEngine.ts` + pure `runtimes/kokoroSynthesis.ts`): it loads the Provisioning-downloaded Kokoro ONNX model + per-voice embedding via `onnxruntime-node`, converts text to phonemes with espeak-ng (`phonemizer`), tokenizes against Kokoro's canonical vocab, runs inference, and encodes 24 kHz WAV. Readiness follows Provisioning (weights verified), so local `/tts` answers `503` only until the model + all 54 voice files download. The onnxruntime-node inference and espeak phonemization are the injected, untested thin edge (like the other node runtimes); the deterministic transforms are unit-tested.

**Provisioning (issue 06, ADR-0009)** is the one-click download machinery under `sidecar/src/provisioning/`. It downloads the pinned model weights (`manifest.ts`) into one Snappy-managed models directory (`Application Support/Snappy/models`), and is built to survive the boring failures: a **preflight** checks free disk + network and installs LM Studio if missing; downloads are **resumable** (`.part` file + HTTP Range) and **checksum-verified** (a corrupt file is rejected and re-fetched, then finalized atomically); recovery is **idempotent per-Runtime** (a re-run skips already-verified artifacts, reuses an existing LM Studio copy, and retries only what failed); versions are **pinned**. A Runtime is "ready" only once every artifact verifies (`orchestrator.isRuntimeProvisioned`), which drives the Speech Provider's `/status` readiness. All outside effects (network, filesystem, disk, LM Studio) are behind injected **gateways** (`gateways.ts`, real impls in `nodeGateways.ts`), the one Seam-3 boundary the tests stub. It is driven over HTTP: `POST /provision` (start, 202), `GET /provision-status` (live progress + per-Runtime state), `POST /provision-cancel`.

**Explicit opt-in model updates (issue 11, ADR-0009)** keep model versions pinned and never updated silently. The pinned manifest is the *baseline*; a static, in-repo **update catalog** (`provisioning/updateCatalog.ts`, empty in v1) declares any newer pinned versions the app knows about. A persisted **installed-pin store** (`provisioning/pinStore.ts`, `Application Support/Snappy/models/installed-pin.json`) records which version is currently pinned per Runtime and resolves the **effective manifest** (baseline overlaid with any applied update) that all verification and readiness now check against. `GET /model-updates` surfaces which installed models have a newer version by pure comparison - it never fetches anything, so the app can say "an update exists" without spending bandwidth. `POST /model-update-apply` (`{ runtimeId }`) is the only path that downloads a newer version: it rides the exact same Provisioning path (resumable, checksum-verified, into the managed directory) via the controller's `startUpdate`, and the pin advances (`recordApplied`) **only after** every artifact verifies. A failed or cancelled update leaves the pin - and the on-disk known-good weights - untouched (the download stages into `.part` and only renames over the live file on verify; the live file is never deleted first). The Shell surfaces updates in Settings (`SnappyModelUpdatesClient`, `SnappyModelUpdates`).

**First-run two-tier onboarding (issue 09, ADR-0008)** is the jargon-free first-run experience that drives those Provisioning routes. On first launch the panel shows a single either/or with no model names - "Run locally and free" or "Use cloud services" (`SnappyFirstRunOnboardingView`). Choosing local writes the all-local routing config (`SnappyRoutingConfiguration.localDefaults`) and orchestrates one-click Provisioning of every local Runtime's weights behind a progress bar (`CompanionManager` polls `GET /provision-status`); the app becomes usable only once Provisioning succeeds (Providers gate on "ready"). Choosing cloud collects API keys into the Keychain and continues immediately. The choice is persisted (`snappyProviderMode`), and completion of a local setup is remembered (`hasCompletedLocalProvisioning`) so a returning user isn't sent back through the download. With no keys the all-local path is the default and the app is fully functional. The persistent Settings surface (`SnappyCapabilitySettingsView`) remains the second tier for full per-Capability control afterward.

**Local Transcription (whisper.cpp)** is wired in issue 07 (ADR-0003, ADR-0006). It runs whisper.cpp (large-v3-turbo, Metal) as a **supervised child Runtime** and introduces the lazy, per-Provider child-Runtime startup + health-checking that Reasoning will reuse: `ChildRuntimeSupervisor` (`runtimes/childRuntimeSupervisor.ts`) reconciles a desired set of child Runtimes (from the routing config) against what's running - starting only what's needed, stopping what isn't, and health-checking each so `/status` can report "not ready" instead of hanging. Kokoro is excluded (it runs in-process, not a child). Transcription is **batch-on-release**, the one Capability where the local path deliberately diverges from the Endpoint Contract: the cloud path stays token → WebSocket (`/transcribe-token`, then the Shell streams to AssemblyAI), while the local path is record → `POST /transcribe` → transcript (whole clip in, one transcript out, no live partials). The Provider (`providers/localTranscriptionProvider.ts`) is gated on the whisper Runtime being provisioned AND healthy, and reaches it through an injectable `TranscribeAudio` seam (`runtimes/whisperTranscription.ts`; real impl `runtimes/nodeWhisperRuntime.ts`) the tests stub. The Shell has a dedicated, contained local-STT path (`SnappyLocalWhisperTranscriptionProvider`) selected when Transcription is routed local, leaving the cloud path intact.

**Local Reasoning (Qwen3-VL via LM Studio)** is wired in issue 08 (ADR-0002, ADR-0005, ADR-0007), completing the fully-local loop and the highest-risk swap. Qwen3-VL 8B (4-bit MLX) runs inside LM Studio driven **headlessly** via the `lms` CLI (the user never opens LM Studio), and the Sidecar routes `/chat` to LM Studio's OpenAI-compatible endpoint. The Sidecar owns the **canonical system prompt** (`reasoning/canonicalSystemPrompt.ts`, persona + Point Tag grammar) and the **canonical Anthropic SSE** wire format; this Provider adapts *transport only*. One request flows: parse the Anthropic request → **downscale** each screenshot moderately (ADR-0005, uniform 0.5 factor via `sharp`) → translate to an OpenAI chat request (`reasoning/anthropicToOpenAiTranslation.ts`, images as `data:` URIs, stated dimensions rewritten) → stream the completion from LM Studio → adapt its OpenAI SSE into canonical Anthropic SSE (`reasoning/qwenSseAdapter.ts`). A light **output sanitizer** (`reasoning/pointTagCanonicalizer.ts`) repairs a sloppy local model's `[POINT:x,y:label:screenN]` tags into the exact canonical form the Swift parser matches and **remaps** the model's downscaled-space coordinates back to real screenshot pixels (incl. the multi-screen `screenN` case); a streaming guard holds back the trailing tag until it's complete so it's emitted intact. The two Provider→Runtime seams (`StreamChatCompletion`, `DownscaleScreenshot` in `runtimes/lmStudioReasoning.ts`) are stubbed by the tests; the real edge (`runtimes/nodeLmStudioRuntime.ts`, thin/untested) starts `lms server`, POSTs completions, and resizes with `sharp`. The Provider is gated on the LM Studio Runtime being provisioned AND its headless server healthy (503 when not ready). LM Studio joins whisper under the same `ChildRuntimeSupervisor` via a combined gateway (`runtimes/combinedChildRuntimeGateway.ts`). **Barge-in** (pressing the hotkey during playback) already aborts the in-flight `/chat` stream and stops TTS in the Shell, provider-agnostic. Selecting the heavier `qwen3-vl-30b-a3b` Model Slot with everything local trips the memory warning (`SnappyMemoryBudget`) before applying.

API keys live in the macOS **Keychain** (never the config file); the Shell reads them and forwards them to the Sidecar via the environment at spawn. A key add/remove is reconciled by a Sidecar restart (keys are read from the environment at spawn); Provider/Model Slot/Voice changes reconcile live via the watched config file.

Sidecar env: `SNAPPY_SIDECAR_PORT` (default 8765), `SNAPPY_SHELL_PID` (Shell's pid, for crash teardown), `SNAPPY_CONFIG_PATH` (absolute path to the routing config file), `SNAPPY_WHISPER_SERVER_PATH` (the whisper-server binary; the Shell forwards the bundled copy in packaged builds - issue 10 - or absent in dev → whisper reports not-ready), plus the cloud keys (from the Keychain) and `ELEVENLABS_VOICE_ID` (a dev fallback Voice). Empty/absent keys leave the matching cloud Provider gated off.

**Packaging (issue 10, ADR-0010/0011)** ships the shippable notarized `.app`. The `.app` bundles only what Snappy owns: the Sidecar, the Node runtime, the native addons, and the whisper.cpp Metal binary, staged into `Contents/Resources/Sidecar/`. `sidecar/scripts/build-sidecar-payload.sh` (also `npm run build:payload`) builds this payload - it uses `bun build` to collapse all of `src/` into one `snappy-sidecar.mjs`, copies the `node` runtime beside it, installs production `node_modules` (the native addons - `sharp`, `onnxruntime-node`, plus `phonemizer`'s espeak wasm, all kept external to the bundle), prunes `onnxruntime-node`'s non-darwin/arm64 prebuilt binaries (foreign `.node` files would break release signing), and stages the `whisper-server` binary - building it from pinned source via `build-whisper-server.sh` when `SNAPPY_WHISPER_SERVER_SRC` isn't provided (whisper.cpp is source-only on macOS). **Not a literal single binary:** ADR-0011 left the compiler open ("Bun if native-addon support is clean, else Node SEA"); empirically it is not clean - a Node/TS app with native addons (`sharp`, later `onnxruntime-node`) cannot embed and then `dlopen` them from inside a single file, so neither `bun build --compile` nor Node SEA works. We instead ship a self-contained payload directory (runtime + bundled app + native addons), which still meets the issue's intent: no user Node install, ~100-200MB, everything notarizable. `scripts/release.sh` builds the payload, archives/exports via xcodebuild, injects the payload into the exported `.app`, deep-re-signs every nested Mach-O (the Node runtime, whisper-server, native `.node`/`.dylib`) and the bundle with the hardened runtime + entitlements + secure timestamp, then wraps and notarizes the DMG. The hardened-runtime entitlements (`allow-jit`, `allow-unsigned-executable-memory`, `disable-library-validation`) let the bundled Node/V8 JIT and load the unsigned native addons plus the Provisioning-downloaded LM Studio. LM Studio and all model weights are **not** bundled - they arrive during first-run Provisioning (ADR-0009).

```bash
cd sidecar
npm install
npm test            # Endpoint Contract integration tests (Seam 1) + config unit tests
npm run typecheck
npm run build       # tsc -> dist/
npm run build:payload  # build the self-contained .app Sidecar payload (issue 10)
npm run dev         # run from source via tsx
```

**Every build is self-contained.** An Xcode "Embed Sidecar payload" build phase (`scripts/xcode-embed-sidecar.sh`) stages the `build/sidecar-payload` (Node runtime + bundled Sidecar + native addons + `whisper-server`) into `Contents/Resources/Sidecar/` on every build and ad-hoc signs the nested binaries, so a plain Cmd+R yields an app that spawns its own Sidecar with no Info.plist overrides and no machine setup. The Shell resolves `Sidecar/snappy-sidecar.mjs` (run by the bundled `Sidecar/node`) and `Sidecar/whisper-server` from Resources. The Info.plist overrides `SnappySidecarNodePath` / `SnappySidecarScriptPath` / `SnappyWhisperServerPath` remain available only to point a dev build at an external checkout (e.g. `sidecar/dist/index.js`); when absent (the default) the embedded payload is used. The payload is rebuilt with `npm run build:payload` (from `sidecar/`) whenever the Sidecar source changes.

### Key Architecture Decisions

**Shell owns the process tree**: On launch the Shell spawns the Sidecar as a child (`SidecarProcessManager`), and on quit sends SIGTERM then SIGKILL. On a Shell *crash* the Shell can't run teardown, so the Sidecar watches the Shell's pid (`SNAPPY_SHELL_PID`) and exits when the Shell disappears (parent-death watchdog). The Shell owns the Sidecar; the Sidecar owns any Runtimes it spawns - so killing the Sidecar collapses the whole tree. The Shell only spawns a Sidecar when configured for the local endpoint (a build pointed at the remote Worker has no local process to own). (spec ADR-0006, ADR-0013)

**Menu Bar Panel Pattern**: The companion panel uses `NSStatusItem` for the menu bar icon and a custom borderless `NSPanel` for the floating control panel. This gives full control over appearance (dark, rounded corners, custom shadow) and avoids the standard macOS menu/popover chrome. The panel is non-activating so it doesn't steal focus. A global event monitor auto-dismisses it on outside clicks.

**Cursor Overlay**: A full-screen transparent `NSPanel` hosts the blue cursor companion. It's non-activating, joins all Spaces, and never steals focus. The cursor position, response text, waveform, and pointing animations all render in this overlay via SwiftUI through `NSHostingView`.

**Global Push-To-Talk Shortcut**: Background push-to-talk uses a listen-only `CGEvent` tap instead of an AppKit global monitor so modifier-based shortcuts like `ctrl + option` are detected more reliably while the app is running in the background.

**Shared URLSession for AssemblyAI**: A single long-lived `URLSession` is shared across all AssemblyAI streaming sessions (owned by the provider, not the session). Creating and invalidating a URLSession per session corrupts the OS connection pool and causes "Socket is not connected" errors after a few rapid reconnections.

**Transient Cursor Mode**: When "Show Clicky" is off, pressing the hotkey fades in the cursor overlay for the duration of the interaction (recording → response → TTS → optional pointing), then fades it out automatically after 1 second of inactivity.

## Key Files

| File | Lines | Purpose |
|------|-------|---------|
| `leanring_buddyApp.swift` | ~89 | Menu bar app entry point. Uses `@NSApplicationDelegateAdaptor` with `CompanionAppDelegate` which creates `MenuBarPanelManager` and starts `CompanionManager`. No main window — the app lives entirely in the status bar. |
| `CompanionManager.swift` | ~1026 | Central state machine. Owns dictation, shortcut monitoring, screen capture, Claude API, ElevenLabs TTS, and overlay management. Tracks voice state (idle/listening/processing/responding), conversation history, model selection, and cursor visibility. Coordinates the full push-to-talk → screenshot → Claude → TTS → pointing pipeline. |
| `MenuBarPanelManager.swift` | ~243 | NSStatusItem + custom NSPanel lifecycle. Creates the menu bar icon, manages the floating companion panel (show/hide/position), installs click-outside-to-dismiss monitor. |
| `CompanionPanelView.swift` | ~761 | SwiftUI panel content for the menu bar dropdown. Shows companion status, push-to-talk instructions, model picker (Sonnet/Opus), permissions UI, DM feedback button, and quit button. Dark aesthetic using `DS` design system. |
| `OverlayWindow.swift` | ~881 | Full-screen transparent overlay hosting the blue cursor, response text, waveform, and spinner. Handles cursor animation, element pointing with bezier arcs, multi-monitor coordinate mapping, and fade-out transitions. |
| `CompanionResponseOverlay.swift` | ~217 | SwiftUI view for the response text bubble and waveform displayed next to the cursor in the overlay. |
| `CompanionScreenCaptureUtility.swift` | ~132 | Multi-monitor screenshot capture using ScreenCaptureKit. Returns labeled image data for each connected display. |
| `BuddyDictationManager.swift` | ~885 | Push-to-talk voice pipeline. Handles microphone capture via `AVAudioEngine`, provider-aware permission checks, keyboard/button dictation sessions, transcript finalization, shortcut parsing, contextual keyterms, and live audio-level reporting. Its transcription backend is swappable (`setTranscriptionProvider`) so the Shell can switch to on-device whisper when Transcription is routed local. |
| `BuddyTranscriptionProvider.swift` | ~100 | Protocol surface and provider factory for voice transcription backends. Resolves provider based on `VoiceTranscriptionProvider` in Info.plist — AssemblyAI, OpenAI, or Apple Speech. |
| `AssemblyAIStreamingTranscriptionProvider.swift` | ~478 | Streaming transcription provider. Fetches temp tokens from the Cloudflare Worker, opens an AssemblyAI v3 websocket, streams PCM16 audio, tracks turn-based transcripts, and delivers finalized text on key-up. Shares a single URLSession across all sessions. |
| `OpenAIAudioTranscriptionProvider.swift` | ~317 | Upload-based transcription provider. Buffers push-to-talk audio locally, uploads as WAV on release, returns finalized transcript. |
| `SnappyLocalWhisperTranscriptionProvider.swift` | ~215 | The Shell's dedicated on-device STT path (ADR-0003). Implements the transcription session protocol but buffers the clip and POSTs raw WAV to the Sidecar's `/transcribe` on release (record → POST → transcript), no live streaming. Selected when Transcription is routed local; the cloud AssemblyAI token→WebSocket path stays intact. |
| `AppleSpeechTranscriptionProvider.swift` | ~147 | Local fallback transcription provider backed by Apple's Speech framework. |
| `BuddyAudioConversionSupport.swift` | ~108 | Audio conversion helpers. Converts live mic buffers to PCM16 mono audio and builds WAV payloads for upload-based providers. |
| `GlobalPushToTalkShortcutMonitor.swift` | ~132 | System-wide push-to-talk monitor. Owns the listen-only `CGEvent` tap and publishes press/release transitions. |
| `ClaudeAPI.swift` | ~291 | Claude vision API client with streaming (SSE) and non-streaming modes. TLS warmup optimization, image MIME detection, conversation history support. |
| `OpenAIAPI.swift` | ~142 | OpenAI GPT vision API client. |
| `SpeechStreamPlayer.swift` | ~185 | Sentence-streaming Speech client. Sends each sentence to `/tts` and plays clips in order while later sentences synthesize (pipelined), Provider-agnostic (local Kokoro or cloud ElevenLabs). Exposes `onFirstAudioStarted`, `isPlaying`, `didPlayAnyAudio`, and `stop()` for barge-in. Replaced `ElevenLabsTTSClient`. |
| `SpeechSentenceChunker.swift` | ~110 | Pure sentence splitter for the streaming Reasoning output: emits each completed sentence once (guarding decimal points like "3.14"), holds back and drops the trailing `[POINT:...]` tag. Unit-tested. |
| `SnappyKokoroVoices.swift` | ~85 | The Shell's mirror of Kokoro's 54 Voice ids + derived display names, for the Settings Voice picker. Must stay in sync with the Sidecar's `KOKORO_VOICES`. |
| `SnappySidecarStatus.swift` | ~35 | Codable model of `GET /status` (per-Capability ready/not-ready), matching the Sidecar's `StatusReport`. |
| `ElementLocationDetector.swift` | ~335 | Detects UI element locations in screenshots for cursor pointing. |
| `DesignSystem.swift` | ~880 | Design system tokens — colors, corner radii, shared styles. All UI references `DS.Colors`, `DS.CornerRadius`, etc. |
| `ClickyAnalytics.swift` | ~121 | PostHog analytics integration for usage tracking. |
| `WindowPositionManager.swift` | ~262 | Window placement logic, Screen Recording permission flow, and accessibility permission helpers. |
| `AppBundleConfiguration.swift` | ~28 | Runtime configuration reader for keys stored in the app bundle Info.plist. |
| `SnappyEndpointConfiguration.swift` | ~57 | Resolves the Endpoint Contract base URL the Shell talks to (`/chat`, `/tts`, `/transcribe-token`). Defaults to the local Sidecar; an Info.plist key can override it to the remote Worker. Exposes whether the Shell is in local-Sidecar mode. |
| `SidecarProcessManager.swift` | ~290 | Shell-side process-tree owner. Spawns the Node Sidecar as a child on launch (only in local-Sidecar mode), forwards port/pid/config-path via env plus the cloud keys read from the Keychain and the bundled `whisper-server` path (`SNAPPY_WHISPER_SERVER_PATH`, issue 10), ensures the config file exists, and tears it down (SIGTERM→SIGKILL) on quit. `restart()` reconciles a changed key. Resolves the Node runtime, the bundled single-file Sidecar (`snappy-sidecar.mjs`), and the whisper-server binary from Info.plist overrides or the app's bundled Resources. |
| `SnappyCapabilityConfiguration.swift` | ~120 | The Shell's routing-config domain model + JSON codec (Capability / ProviderKind / CapabilitySelection / RoutingConfiguration), with `cloudDefaults` and the all-local `localDefaults` first-run writes. The JSON shape matches the Sidecar's `snappyConfig.ts` exactly; holds no secrets. |
| `SnappyConfigurationStore.swift` | ~85 | Reads/writes the routing config file in Application Support (`Snappy/config.json`). Falls back to the cloud-green defaults when absent/corrupt, mirroring the Sidecar. Exposes the file path the Shell forwards as `SNAPPY_CONFIG_PATH`. |
| `SnappyKeychainStore.swift` | ~95 | macOS Keychain wrapper for the three cloud API keys (`SnappyCloudCredential`). Read back and forwarded to the Sidecar via env at spawn; the keys never touch the config file. |
| `SnappyProviderAvailability.swift` | ~80 | Pure credentials-gating rules: which Provider is selectable per Capability given the keys present (cloud) and which local Providers are wired (all three - Speech, Transcription, Reasoning). Unit-tested. |
| `SnappyProvisioningStatus.swift` | ~135 | Codable model of the Sidecar's Provisioning status (phase / total+downloaded bytes / preflight failure), matching `controller.ts`, plus pure UI-derivation helpers (download fraction, phase predicates, human-readable progress summary). Unit-tested. |
| `SnappyProvisioningClient.swift` | ~75 | Thin HTTP client for the Sidecar's Provisioning routes (`POST /provision`, `GET /provision-status`, `POST /provision-cancel`), each returning the decoded `SnappyProvisioningStatus`. Owns no polling loop (CompanionManager drives that on the main actor). |
| `SnappyModelUpdates.swift` | ~45 | Codable model of `GET /model-updates` (issue 11): the available, not-yet-applied newer model versions per Runtime (`SnappyModelUpdate` + response envelope). Matches the Sidecar's `ModelUpdateAvailability`. |
| `SnappyModelUpdatesClient.swift` | ~80 | Thin HTTP client for the explicit model-update routes: `GET /model-updates` (read-only, never downloads) and `POST /model-update-apply` (the opt-in, returning the `SnappyProvisioningStatus` so the caller polls the shared `/provision-status` progress). |
| `SnappyFirstRunOnboardingView.swift` | ~300 | The jargon-free first-run surface (issue 09, ADR-0008), shown in the panel until onboarding completes: the "Run locally and free" vs "Use cloud services" either/or, the one-click "Set up local mode" button with a live Provisioning progress bar + cancel/retry + preflight-failure messaging, and cloud API-key entry (SecureField → Keychain). |
| `SnappyMemoryBudget.swift` | ~95 | Pure memory-budget estimator: maps a proposed routing config onto an estimated resident footprint and decides whether to warn (never block) before applying a heavy local combination (ADR-0006). Unit-tested. |
| `SnappyCapabilitySettingsView.swift` | ~490 | The persistent Settings surface (reached via the gear in the panel header): per-Capability Provider / Model Slot / Voice pickers (Kokoro's 54-voice menu when Speech is local; a voice-id field when cloud) with cloud options greyed until keyed, cloud-key entry (SecureField → Keychain), per-Capability "not ready" notes from `GET /status`, the memory-warning confirm dialog, and the MODEL UPDATES section (issue 11) that lists available updates with an explicit per-Runtime "Update" button (self-contained via `SnappyModelUpdatesClient`). |
| `worker/src/index.ts` | ~142 | Cloudflare Worker proxy. Three routes: `/chat` (Claude), `/tts` (ElevenLabs), `/transcribe-token` (AssemblyAI temp token). Ported into the Sidecar as the cloud Provider path; still deployable to Cloudflare unchanged. |
| `sidecar/scripts/build-sidecar-payload.sh` | ~150 | Builds the self-contained Sidecar payload bundled into the notarized `.app` (issue 10): `bun build` collapses `src/` into one `snappy-sidecar.mjs`, the `node` runtime is copied beside it, production `node_modules` (native addons: `sharp`, `onnxruntime-node`, `phonemizer` - kept external) are installed and pruned to darwin/arm64, and the `whisper-server` binary is staged (built from source via `build-whisper-server.sh` when `SNAPPY_WHISPER_SERVER_SRC` isn't set). Consumed by `scripts/release.sh`. |
| `sidecar/scripts/build-whisper-server.sh` | ~95 | Compiles the whisper.cpp `whisper-server` binary bundled into the `.app` (whisper.cpp is source-only on macOS - no hosted prebuilt Metal binary exists). Pins a whisper.cpp commit, builds self-contained (static libs + `GGML_METAL_EMBED_LIBRARY`) so the arm64 binary depends only on system frameworks and is notarizable. Installs cmake via Homebrew if missing. |
| `scripts/xcode-embed-sidecar.sh` | ~55 | Xcode "Embed Sidecar payload" build phase: stages `build/sidecar-payload` into the built app's `Contents/Resources/Sidecar/` and ad-hoc signs the nested binaries, so **every** local/dev build (Cmd+R) is self-contained - no Info.plist path overrides, no separate setup. Builds the payload first if absent. Release builds are still deep-signed by `scripts/release.sh`. |
| `sidecar/src/server.ts` | ~185 | Sidecar HTTP server. Routes the Endpoint Contract POSTs (incl. binary-body `/transcribe`) plus the GET readiness/progress routes (`/status`, `/provision-status`, `/model-updates`) and the Provisioning + model-update POSTs (`/model-update-apply`) onto injected handlers, streaming each web `Response` back to the socket (SSE pass-through). Transport only, no Provider logic. |
| `sidecar/src/providers/cloudProviders.ts` | ~185 | Cloud Provider path ported from the Worker. Credentials-gated handlers for `/chat` (Anthropic), `/tts` (ElevenLabs, using the config's selected Voice), `/transcribe-token` (AssemblyAI), reaching upstream through the injectable `UpstreamFetch` seam. Registered as the `cloud` Provider for each Capability in the router. |
| `sidecar/src/snappyConfig.ts` | ~160 | The routing config model (Provider + Model Slot + Voice per Capability) with cloud-green defaults, tolerant JSON parse/merge, load-from-file, and `desiredLocalRuntimes` (the reconciliation seam mapping a config onto the Runtimes that should run). Matches `SnappyCapabilityConfiguration.swift`. |
| `sidecar/src/capabilityRouter.ts` | ~150 | Config-driven router. `createRoutingHandlers` dispatches each route to the selected Provider (503 "not ready" when absent); `RoutingConfigStore` holds the live config and reloads it on file change (reconcile). Registers Providers per Capability. |
| `sidecar/src/providers/localSpeechProvider.ts` | ~80 | Local `/tts` Provider (Kokoro): synthesizes on-device via the injected `KokoroSpeechEngine`, honors the config's selected Voice (fallback `af_heart`), 400 on empty text, 503 when the Runtime isn't ready. |
| `sidecar/src/runtimes/kokoroSpeechEngine.ts` | ~115 | The `KokoroSpeechEngine` Provider→Runtime seam, Kokoro's 54-Voice list + validation (`DEFAULT_KOKORO_VOICE`, `isKnownKokoroVoice`), and the deferred no-op-synthesis engine used as a test double. The real audio-producing engine is `nodeKokoroSpeechEngine.ts`. |
| `sidecar/src/runtimes/nodeKokoroSpeechEngine.ts` | ~150 | The real in-process Kokoro Speech engine: loads the provisioned ONNX model + per-voice `.bin` and synthesizes via `onnxruntime-node`, with text→phoneme conversion (espeak-ng via `phonemizer`) and ONNX inference as injected, lazily-loaded seams. Composes the pure transforms in `kokoroSynthesis.ts`. Thin edge (like the other node runtimes). |
| `sidecar/src/runtimes/kokoroSynthesis.ts` | ~185 | Pure, testable Kokoro transforms: the canonical phoneme-token vocab (copied verbatim from the model's `tokenizer.json`), `phonemesToTokenIds`, `buildInputIds`, voice `selectStyleVector`, and float-PCM→WAV `encodeWavFromFloatPcm`. Unit-tested. |
| `sidecar/src/statusReporter.ts` | ~120 | Builds `GET /status`: per-Capability ready/not-ready for the currently-selected Provider (cloud → key present; local Speech → Kokoro weights provisioned+verified; local Transcription → whisper provisioned + child process healthy; local Reasoning → LM Studio provisioned + headless server healthy). |
| `sidecar/src/runtimes/childRuntimeSupervisor.ts` | ~140 | Lazy, per-Provider child-Runtime supervision (ADR-0006): reconciles a desired set of child Runtimes against what's running (start/stop/health-check), per-runtime state, `isReady`, `stopAll`. Process I/O behind the injectable `ChildRuntimeGateway`. Reused by Reasoning later. |
| `sidecar/src/runtimes/whisperTranscription.ts` | ~30 | The `TranscribeAudio` Provider→Runtime seam for local Transcription (one clip in, one transcript out - batch, not streaming) + `TranscriptionResult`. |
| `sidecar/src/runtimes/nodeWhisperRuntime.ts` | ~110 | Real Node whisper.cpp edge: spawns/stops/health-checks `whisper-server` (the child gateway) and POSTs clips to it (`TranscribeAudio`). Thin, untested; the logic above it is tested against stubs. |
| `sidecar/src/providers/localTranscriptionProvider.ts` | ~80 | Local `/transcribe` Provider: gated on whisper readiness (503 when not ready), 400 on empty audio, else transcribes the clip via the seam and returns `{ text }`. |
| `sidecar/src/providers/localReasoningProvider.ts` | ~95 | Local `/chat` Provider (Qwen via LM Studio): gated on LM Studio readiness (503), parses the Anthropic request, downscales screenshots, translates to an OpenAI request, streams the completion via the seam, and adapts it into canonical Anthropic SSE with Point Tags repaired + remapped. |
| `sidecar/src/reasoning/canonicalSystemPrompt.ts` | ~40 | The Sidecar-owned canonical system prompt (persona + Point Tag grammar), used as the authority when a request omits `system` so every Reasoning Provider gets identical instructions (ADR-0007). |
| `sidecar/src/reasoning/anthropicToOpenAiTranslation.ts` | ~200 | Pure transport translation: parse the Anthropic `/chat` request, extract screenshots, and build the OpenAI chat request (images as `data:` URIs, downscaled-dimension rewrite). |
| `sidecar/src/reasoning/qwenSseAdapter.ts` | ~180 | Seam-2 adapter: converts LM Studio's OpenAI-compatible SSE stream into canonical Anthropic SSE (`message_start`/`content_block_delta`/`message_stop`), applying the Point Tag stream guard + remap. |
| `sidecar/src/reasoning/pointTagCanonicalizer.ts` | ~200 | The output sanitizer + coordinate remap: repairs malformed `[POINT:...]` tags into the exact canonical form, remaps downscaled coords to real screen space, and buffers the trailing tag while streaming (`PointTagStreamGuard`). Unit-tested. |
| `sidecar/src/runtimes/lmStudioReasoning.ts` | ~95 | The Provider→Runtime seams for local Reasoning: OpenAI request/message types, `StreamChatCompletion`, and `DownscaleScreenshot` (both stubbed by tests). |
| `sidecar/src/runtimes/nodeLmStudioRuntime.ts` | ~180 | Real Node LM Studio edge: `lms server` child gateway (start/stop/health), the OpenAI-compatible completion stream, and `sharp`-backed screenshot downscale (uniform 0.5). Thin, untested; the logic above it is tested against stubs. |
| `sidecar/src/runtimes/combinedChildRuntimeGateway.ts` | ~30 | Composes the per-Runtime child gateways (whisper, LM Studio) into the single `ChildRuntimeGateway` the supervisor drives, dispatching by Runtime id. |
| `sidecar/src/runtimes/lmStudioCli.ts` | ~110 | LM Studio CLI helpers. `resolveLmsExecutablePath` finds `lms` (bootstrapped `~/.lmstudio/bin/lms`, else the in-bundle `LM Studio.app/Contents/Resources/app/.webpack/lms`, else PATH). `ensureLmStudioInitialized` performs LM Studio's mandatory one-time init - every `lms` command fails ("daemon not running / no valid installation") until the app has run once - by launching it hidden+backgrounded (`open -g -j`) to create `~/.lmstudio`, no manual GUI open. Used by `nodeGateways` (`lms get`) and `nodeLmStudioRuntime` (`server start`). Resolution is unit-tested. |
| `sidecar/src/childProcessPath.ts` | ~50 | Repairs the Sidecar's `PATH` at startup (`augmentPathForTools`) to include `/opt/homebrew/bin` and `~/.lmstudio/bin`. A Finder-launched Shell (and this child Sidecar) inherit a minimal PATH, so without this the tools Provisioning shells out to (`brew`, `lms`) fail with ENOENT even when installed. Unit-tested. |
| `sidecar/src/provisioning/manifest.ts` | ~280 | The pinned Provisioning manifest with **real** artifacts: whisper `large-v3-turbo` weights and the Kokoro ONNX model + all 54 voice files (public HuggingFace `resolve` URLs, real SHA-256 + sizes). Qwen3-VL is instead an `lmStudioModel` (LM Studio-managed MLX model fetched via `lms get`, no pinned files). Per-artifact `url/sha256/size/version` + helpers (`allArtifacts`, `findRuntime`, `runtimeDownloadBytes`, `totalDownloadBytes`). Versions pinned; updates are explicit. |
| `sidecar/src/provisioning/gateways.ts` | ~130 | The Seam-3 boundaries: `RangeDownloadGateway`, `FileSystemGateway`, `DiskSpaceProbe`, `NetworkProbe`, `LmStudioGateway` - the only ways Provisioning touches network/fs/disk/process, injected so tests stub them. `LmStudioGateway` drives LM Studio's own model store: `hasModel` / `downloadModel` (`lms get`) instead of pinned-file download. |
| `sidecar/src/provisioning/nodeGateways.ts` | ~280 | Real Node-backed gateway implementations (fetch Range downloads, fs, statfs disk probe, dns network probe). LM Studio: app detection, install via Homebrew cask, `hasModel` via the `~/.lmstudio/models/<owner>/<repo>` dir, and `downloadModel` shelling out to `lms get --yes` (parsing its percentage for progress, killable on cancel). Thin; the logic is tested against the fakes. |
| `sidecar/src/provisioning/verify.ts` | ~50 | Streaming SHA-256 checksum verification: `computeSha256` and `isArtifactVerified` (missing/wrong file → not verified), the anchor for both corruption detection and "ready". |
| `sidecar/src/provisioning/download.ts` | ~180 | Resumable, checksum-verified single-artifact download: resume from `.part` via Range, reject+refetch on mismatch, atomic finalize, progress + cancel. `ChecksumMismatchError`, `ProvisioningCancelledError`. |
| `sidecar/src/provisioning/preflight.ts` | ~95 | Preflight: network + free-disk (size + margin) checks and LM Studio install-if-missing, returning a clean typed failure rather than throwing. |
| `sidecar/src/provisioning/orchestrator.ts` | ~230 | Idempotent per-Runtime orchestrator: preflight then provision each selected Runtime, isolating failures, with progress + cancel and `isRuntimeProvisioned` readiness. Branches by Runtime shape: file artifacts go through the checksum-verified download path (skip already-verified); the LM Studio model goes through `lms get`/`hasModel` (skip if LM Studio already holds it). |
| `sidecar/src/provisioning/controller.ts` | ~140 | Runs one Provisioning run in the background and exposes live status/progress for polling; caches per-Runtime readiness (refreshed at boot + after each run) powering `/status`. |
| `sidecar/src/provisioning/httpHandlers.ts` | ~75 | Thin HTTP adapters for `POST /provision` (optional `{runtimes}` selection, default all), `GET /provision-status`, `POST /provision-cancel` over the controller. |
| `sidecar/src/provisioning/updateCatalog.ts` | ~95 | The model-update catalog (issue 11): a static, in-repo declaration of the newer pinned versions the app knows about per Runtime (empty in v1), plus `findLatestCatalogUpdate` and dotted-version `compareVersions`. Surfacing an update is pure comparison over this - it never fetches. |
| `sidecar/src/provisioning/pinStore.ts` | ~150 | The persisted installed-pin store (issue 11): records which version is pinned per Runtime (`installed-pin.json`), resolves the **effective manifest** (baseline overlaid with applied updates) that verification/readiness check against, and advances the pin (`recordApplied`) only after a verified update. Tolerates a missing/corrupt/unknown-version record by falling back to baseline. Unit-tested. |
| `sidecar/src/provisioning/modelUpdates.ts` | ~110 | Pure computation of which updates to surface (`computeAvailableUpdates`: catalog newer than installed AND Runtime provisioned) and `buildUpdateManifest` (a one-Runtime manifest swapping in the catalog's newer artifacts for the apply download). Unit-tested. |
| `sidecar/src/provisioning/modelUpdateHttpHandlers.ts` | ~95 | HTTP adapters for `GET /model-updates` (surface available updates, never fetches) and `POST /model-update-apply` (`{ runtimeId }`, the explicit opt-in; starts the update via the controller, 400 on an unknown Runtime). |
| `sidecar/src/config.ts` | ~85 | Reads Sidecar env config (port + cloud keys + voice + `SNAPPY_CONFIG_PATH` + `SNAPPY_WHISPER_SERVER_PATH`); empty values are treated as absent so cloud Providers stay credentials-gated. |
| `sidecar/src/runtimeGateway.ts` | ~15 | Defines `UpstreamFetch`, the one internal seam (Provider → Runtime call) the Endpoint Contract tests stub. |
| `sidecar/src/parentWatchdog.ts` | ~70 | Parent-death watchdog: exits the Sidecar when the Shell's pid disappears, so a Shell crash never orphans the process tree. |
| `sidecar/src/index.ts` | ~215 | Sidecar entry point. Loads the routing config, wires cloud + local Speech/Transcription/Reasoning Providers, builds the Provisioning orchestrator/controller and the child-Runtime supervisor (whisper + LM Studio via a combined gateway), reconciles child Runtimes on config change (start/stop whisper/LM Studio), starts the server, watches the config file, arms the watchdog, tears down child Runtimes + handles SIGTERM/SIGINT. |
| `sidecar/test/endpointContract.test.ts` | ~285 | Endpoint Contract integration tests (Seam 1) for the cloud Provider porting: boot the real Sidecar, stub the Runtime boundary, fire real HTTP at all three routes; assert canonical SSE (incl. Point Tags), audio, token, error forwarding, and credentials-gating. |
| `sidecar/test/routing.test.ts` | ~230 | Endpoint Contract tests (Seam 1) for the config-driven router: cloud routing, selected-Voice pass-through, `local` → 503 not-ready without a Runtime call, live reconcile on config change, and `RoutingConfigStore` reload. |
| `sidecar/test/localSpeech.test.ts` | ~210 | Endpoint Contract tests (Seam 1) for local Speech: stubbed Kokoro engine, on-device `/tts` with no key honoring the selected Voice (+ fallback), 400 empty text, 503 when not ready, and `GET /status` readiness (local + cloud). |
| `sidecar/test/kokoroSynthesis.test.ts` | ~110 | Unit tests for the pure Kokoro transforms: vocab tokenization + truncation, `buildInputIds` framing, voice `selectStyleVector` (row-by-token-count, clamping, too-small guard), and 16-bit WAV encoding (header + sample clamping). |
| `sidecar/test/provisioningFakes.ts` | ~210 | Seam-3 in-memory test doubles: fake filesystem, download gateway (resume/interrupt/corrupt), disk/network probes, LM Studio gateway, and `makeFakeGateways`. |
| `sidecar/test/provisioningDownload.test.ts` | ~120 | Seam-3 tests for the resumable checksum download: verify+finalize, progress, idempotent skip, resume-after-interruption, corrupt-then-refetch, persistent-mismatch throws. |
| `sidecar/test/provisioningPreflight.test.ts` | ~120 | Seam-3 tests for preflight: offline + insufficient-disk clean failures, install-LM-Studio-if-missing, no install when present or not needed. |
| `sidecar/test/provisioningOrchestrator.test.ts` | ~215 | Seam-3 tests for the orchestrator: provision to ready, preflight-fail stops downloads, idempotent re-run, retry-only-failed, the LM Studio `lms get` model path (download, skip-when-held, progress), tagged progress, and `isRuntimeProvisioned` (files + LM Studio store). |
| `sidecar/test/provisioningHttp.test.ts` | ~290 | Seam-3 + HTTP tests: real server driving the controller/orchestrator - `POST /provision` to success flips `/status` to ready, offline preflight failure, idle status, cancel; plus the model-update flow (issue 11): `GET /model-updates` surfaces a newer version with zero downloads, `POST /model-update-apply` downloads + advances the pin on success, a failed verify keeps the pin and known-good weights, 400 on unknown Runtime. |
| `sidecar/test/pinStore.test.ts` | ~120 | Unit tests for the installed-pin store (issue 11): baseline default, pin advance + effective-manifest rewrite on `recordApplied`, reload from disk, and safe fallback for an unknown/corrupt record. |
| `sidecar/test/modelUpdates.test.ts` | ~140 | Unit tests for update computation (issue 11): surfaced only when catalog newer AND provisioned, hidden once the pin advances or when not installed, and `buildUpdateManifest` swapping in the newer artifacts. |
| `sidecar/test/snappyConfig.test.ts` | ~130 | Unit tests for the routing config model: parse/merge/defaults, load-from-file fallback, and `desiredLocalRuntimes`. |
| `sidecar/test/childRuntimeSupervisor.test.ts` | ~130 | Seam-3 tests for the child-Runtime supervisor: lazy start of only-desired Runtimes, stop-when-undesired, failed on unhealthy/failed-start, idempotent reconcile, health refresh, stopAll. |
| `sidecar/test/localTranscription.test.ts` | ~130 | Endpoint Contract tests (Seam 1) for `/transcribe`: stubbed whisper seam - one-shot transcript, 503 when not ready, 400 empty audio, empty transcript for silence. |
| `sidecar/test/transcriptionReadiness.test.ts` | ~130 | Integration test tying supervisor readiness to `/status` + `/transcribe`: not-ready until whisper provisioned AND healthy, ready after reconcile, stays not-ready without weights. |
| `sidecar/test/localReasoning.test.ts` | ~230 | Endpoint Contract tests (Seam 1) for `/chat` routed local: stubbed LM Studio + downscale seams - canonical SSE shape, OpenAI request build (downscaled image, config Model Slot, canonical prompt), malformed-tag repair + coordinate remap, cloud/local tag parity, 503 when not ready. |
| `sidecar/test/qwenSseAdapter.test.ts` | ~150 | Seam-2 tests for the OpenAI→canonical-SSE adapter: canonical event shape, tag preservation, malformed-tag repair, downscaled-coordinate remap (incl. multi-screen), split-delta tags, `[POINT:none]`. |
| `sidecar/test/pointTagCanonicalizer.test.ts` | ~140 | Unit tests for the output sanitizer + remap + stream guard: remap math, tag repair (spacing/casing/separators/floats/screenN/none), and holding back the trailing tag until repaired. |
| `sidecar/test/anthropicToOpenAiTranslation.test.ts` | ~150 | Unit tests for the request translation: parse/extract screenshots, map system/history/current turn, downscaled data-URI + dimension rewrite, canonical-prompt fallback. |

## Build & Run

```bash
# Open in Xcode
open leanring-buddy.xcodeproj

# Select the leanring-buddy scheme, set signing team, Cmd+R to build and run

# Known non-blocking warnings: Swift 6 concurrency warnings,
# deprecated onChange warning in OverlayWindow.swift. Do NOT attempt to fix these.
```

**Do NOT run `xcodebuild` from the terminal** — it invalidates TCC (Transparency, Consent, and Control) permissions and the app will need to re-request screen recording, accessibility, etc.

## Cloudflare Worker

```bash
cd worker
npm install

# Add secrets
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put ASSEMBLYAI_API_KEY
npx wrangler secret put ELEVENLABS_API_KEY

# Deploy
npx wrangler deploy

# Local dev (create worker/.dev.vars with your keys)
npx wrangler dev
```

## Code Style & Conventions

### Variable and Method Naming

IMPORTANT: Follow these naming rules strictly. Clarity is the top priority.

- Be as clear and specific with variable and method names as possible
- **Optimize for clarity over concision.** A developer with zero context on the codebase should immediately understand what a variable or method does just from reading its name
- Use longer names when it improves clarity. Do NOT use single-character variable names
- Example: use `originalQuestionLastAnsweredDate` instead of `originalAnswered`
- When passing props or arguments to functions, keep the same names as the original variable. Do not shorten or abbreviate parameter names. If you have `currentCardData`, pass it as `currentCardData`, not `card` or `cardData`

### Code Clarity

- **Clear is better than clever.** Do not write functionality in fewer lines if it makes the code harder to understand
- Write more lines of code if additional lines improve readability and comprehension
- Make things so clear that someone with zero context would completely understand the variable names, method names, what things do, and why they exist
- When a variable or method name alone cannot fully explain something, add a comment explaining what is happening and why

### Swift/SwiftUI Conventions

- Use SwiftUI for all UI unless a feature is only supported in AppKit (e.g., `NSPanel` for floating windows)
- All UI state updates must be on `@MainActor`
- Use async/await for all asynchronous operations
- Comments should explain "why" not just "what", especially for non-obvious AppKit bridging
- AppKit `NSPanel`/`NSWindow` bridged into SwiftUI via `NSHostingView`
- All buttons must show a pointer cursor on hover
- For any interactive element, explicitly think through its hover behavior (cursor, visual feedback, and whether hover should communicate clickability)

### Do NOT

- Do not add features, refactor code, or make "improvements" beyond what was asked
- Do not add docstrings, comments, or type annotations to code you did not change
- Do not try to fix the known non-blocking warnings (Swift 6 concurrency, deprecated onChange)
- Do not rename the project directory or scheme (the "leanring" typo is intentional/legacy)
- Do not run `xcodebuild` from the terminal — it invalidates TCC permissions

## Git Workflow

- Branch naming: `feature/description` or `fix/description`
- Commit messages: imperative mood, concise, explain the "why" not the "what"
- Do not force-push to main

## Self-Update Instructions

<!-- AI agents: follow these instructions to keep this file accurate. -->

When you make changes to this project that affect the information in this file, update this file to reflect those changes. Specifically:

1. **New files**: Add new source files to the "Key Files" table with their purpose and approximate line count
2. **Deleted files**: Remove entries for files that no longer exist
3. **Architecture changes**: Update the architecture section if you introduce new patterns, frameworks, or significant structural changes
4. **Build changes**: Update build commands if the build process changes
5. **New conventions**: If the user establishes a new coding convention during a session, add it to the appropriate conventions section
6. **Line count drift**: If a file's line count changes significantly (>50 lines), update the approximate count in the Key Files table

Do NOT update this file for minor edits, bug fixes, or changes that don't affect the documented architecture or conventions.
