# Spec: Snappy v1 - local-first, plug-and-play AI voice tutor

> Status: ready-for-agent
> Vocabulary: see `CONTEXT.md`. Decisions ratified in `docs/adr/0001`..`0013`.

## Problem Statement

clicky is an on-screen AI voice tutor: you press a hotkey, ask a question about whatever is on your screen, and it answers out loud while pointing your cursor at the thing it's talking about. It's a delightful loop, but every turn of it costs money and leaks your screen to three separate paid cloud services (Anthropic for Reasoning, AssemblyAI for Transcription, ElevenLabs for Speech). A non-technical person can't run it without signing up for and wiring three API keys, and even a technical person pays per question and can't use it offline or privately.

As a user I want the same tutor - same voice, same on-screen pointing - but running **fully local and free** on my own Mac, with no accounts, no keys, and nothing sent to the cloud, while still being *able* to opt into a cloud service when I specifically want its quality (a premium voice, or a stronger model when I'm plugged in and don't care about cost). And I want setup to be one click, not a developer onboarding.

## Solution

Fork clicky into **Snappy** and turn each of its three AI **Capabilities** (Transcription, Reasoning, Speech) into a **Provider** chosen by configuration rather than hardcoded. Every Capability ships with a `local` Provider (an on-device model) and keeps clicky's original `cloud` Provider. Cloud Providers are **credentials-gated**: offered only when their API key is present, so with no keys Snappy is fully local and free.

All three Providers answer the same **Endpoint Contract** clicky already defined - `/chat`, `/tts`, `/transcribe-token` - but that contract is now served by a local **Sidecar** (a Node.js server) instead of clicky's Cloudflare Worker. The Sidecar is a *router*: it maps each request onto the configured Provider and, for local Providers, delegates to separate on-device **Runtimes** (LM Studio running Qwen3-VL for Reasoning, whisper.cpp for Transcription, Kokoro for Speech). The Sidecar owns all business logic - the canonical system prompt, the canonical SSE wire format, Point Tag repair, config, lifecycle, Provisioning - so the front-end **Shell** (Swift/macOS today) stays thin and a future Electron/React Shell can reuse the Sidecar wholesale.

First run is a single either/or - "Run locally and free" (one **Provisioning** click that installs Runtimes and downloads weights with a progress bar) or "Use cloud services" (paste keys) - with no jargon. The app's Settings then permanently expose full per-Capability control: Provider choice, **Model Slot**, and **Voice**.

## User Stories

### First run and setup

1. As a non-technical user, I want a first-run screen that offers exactly two choices - "Run locally and free" or "Use cloud services" - so that I'm not confronted with model names or jargon before I've done anything.
2. As a non-technical user, I want a single "Set up local mode" button to install and download everything needed, so that I never have to install a Runtime or find a model myself.
3. As a user starting Provisioning, I want a visible progress bar for the multi-gigabyte download, so that I know the app is working and roughly how long is left.
4. As a user on flaky wifi, I want an interrupted download to resume where it left off rather than restart, so that a dropped connection doesn't cost me the whole download again.
5. As a user, I want the download to be checksum-verified, so that a corrupted file is caught and re-fetched instead of silently producing a broken model.
6. As a user with a nearly-full disk, I want a preflight check that warns me about insufficient free space before the download starts, so that I don't fail halfway through.
7. As a user with no network, I want a preflight check that tells me the network is unavailable before Provisioning starts, so that I get a clear reason rather than a stalled bar.
8. As a user whose Provisioning failed partway, I want re-running it to retry only what failed (idempotent per-Runtime recovery), so that I don't re-download things that already succeeded.
9. As a user who doesn't have LM Studio, I want Provisioning to install it for me, so that the Reasoning Runtime is available without a separate manual install.
10. As a user who already has LM Studio with the model, I want Snappy to reuse the existing copy of the weights, so that I don't download gigabytes I already have.
11. As a technical user who chose cloud at first run, I want to paste my API keys, so that I can use the original cloud services immediately.
12. As a user with no keys, I want the app to be fully functional locally out of the box, so that "free and private" is the default, not an advanced option.

### The core interaction (parity with clicky)

13. As a user, I want to press a push-to-talk hotkey and speak a question about my screen, so that I can ask about whatever I'm looking at.
14. As a user, I want Snappy to capture my screen when I ask, so that its answer is grounded in what's actually visible.
15. As a user, I want the answer spoken aloud, so that I can keep looking at my screen instead of reading.
16. As a user, I want Snappy to move my cursor to and point at the thing it's describing (via **Point Tags**), so that I can see exactly what it means.
17. As a user, I want first audio to start quickly rather than after the whole answer is generated, so that the tutor feels responsive.
18. As a user, I want to interrupt Snappy while it's talking by pressing the hotkey again (**Barge-in**), so that I can redirect it without waiting for it to finish.
19. As a user who interrupts, I want the in-flight answer generation aborted (not just the audio muted), so that interrupting actually stops work and lets me ask something new immediately.
20. As a user on multiple monitors, I want pointing to land on the correct screen and coordinate, so that multi-display setups still work.

### Running locally

21. As a local user, I want Reasoning answered by an on-device vision model (Qwen3-VL 8B in LM Studio), so that my screen never leaves my machine.
22. As a local user, I want LM Studio driven headlessly by the app, so that I never have to open or configure it myself.
23. As a local user, I want Transcription done on-device (whisper.cpp) when I release the hotkey, so that my voice never leaves my machine.
24. As a local user, I want release-to-transcript latency to feel about as fast as streaming for short questions, so that going local doesn't feel slow.
25. As a local user, I want Speech synthesized on-device (Kokoro), so that the tutor's voice is free and private.
26. As a local user, I want the on-device voice to sound natural, so that the free option is pleasant to listen to, not robotic.
27. As a local user, I want only the Runtimes for my currently-selected local Providers to be running, so that RAM isn't wasted on capabilities I've routed to the cloud.
28. As a local user, I want all local Runtimes torn down when I quit or if the app crashes, so that no model process lingers holding gigabytes of RAM.

### Choosing cloud selectively

29. As a user who wants a premium voice, I want to supply an ElevenLabs key and pick ElevenLabs for Speech only, so that I get better audio without sending my screen or voice anywhere else.
30. As a user plugged in and not caring about cost, I want to select the cloud Reasoning Provider for a stronger model, so that I can trade privacy/cost for quality when I choose to.
31. As a user, I want cloud options greyed out until I've supplied the relevant key, so that I'm never offered something that can't work.
32. As a user, I want each Capability's Provider chosen independently, so that a broken or unwanted choice in one Capability never forces the others.

### Settings and configuration

33. As a user, I want a persistent Settings surface (not just first-run) where I can change Providers, Model Slots, and Voices at any time, so that my choice isn't locked in at onboarding.
34. As a user, I want to pick a Voice per Speech Provider (Kokoro's 54, or ElevenLabs' own), so that I can choose how the tutor sounds.
35. As a user, I want swapping the Reasoning model to be a Model Slot change, not a reinstall, so that trying a bigger model is a selection, not a rebuild.
36. As a user, I want changing a Setting to take effect on the running app - e.g. switching Speech to cloud stops the local voice Runtime - so that my selections and the running processes stay in sync.
37. As a user selecting a memory-heavy combination (e.g. the 30B model with everything local), I want to be warned before it's applied rather than hard-blocked, so that I stay in control but informed.
38. As a user, I want my API keys stored in the macOS Keychain rather than a plaintext config file, so that my secrets aren't sitting readable on disk.
39. As a user, I want a Runtime that isn't ready surfaced as "not ready" in the UI, so that the app tells me rather than hanging on a dead process.

### Updates and disk

40. As a user, I want model versions pinned so that behavior doesn't change under me between sessions, so that a working setup stays working.
41. As a user, I want model updates to be explicit and opt-in, never a silent multi-gigabyte background download, so that I'm never surprised by disk or bandwidth use or a behavior change mid-use.
42. As a user, I want to be told an update exists without it being fetched automatically, so that I decide when to spend the bandwidth.
43. As a user, I want all weights in one managed directory, so that reclaiming disk space or uninstalling is a single obvious action.

### Installation and trust

44. As a user, I want to download a normal notarized macOS `.app`, so that Gatekeeper doesn't fight me and I trust what I'm running.
45. As a user, I want the initial download to be modest (~100-200MB), with the big model weights fetched only if I choose local mode, so that I'm not forced to download gigabytes I might not use.
46. As a user, I don't want to install Node, Python, or any developer toolchain, so that Snappy is an app, not a project to set up.

## Implementation Decisions

### Architecture and boundaries

- **Two components, one seam.** A thin front-end **Shell** (Swift/macOS now) and a fat **Sidecar** (Node.js/TypeScript). The only seam between them is the HTTP/SSE **Endpoint Contract**. All business logic lives in the Sidecar; the Shell does only irreducibly shell-specific work: screen capture, mic capture, audio playback, cursor overlay, settings UI, global hotkey, and owning the process tree. No business logic in the Shell. (ADR-0013)
- **Sidecar is a router, not an inference engine.** It maps each request onto the configured **Provider** for that **Capability** and delegates local inference to separate **Runtimes**. It does not load model weights in-process, with the one deliberate exception of Kokoro (below). (glossary; ADR-0010)
- **Sidecar is ported from clicky's Cloudflare Worker**, not rewritten. The Worker already implements the three Endpoint Contract handlers in TypeScript; the cloud Provider path *is* that Worker code running locally, ported nearly verbatim. The Worker remains deployable to Cloudflare unchanged if a hosted mode is ever wanted. Compiled to a single self-contained binary for distribution (Bun if its native-addon support is clean, else Node SEA - a packaging detail, not a language commitment). (ADR-0011)

### Providers behind the Endpoint Contract

- **Every Provider satisfies the same Endpoint Contract**, including response shapes (streaming SSE for `/chat`), so local Providers emulate cloud response formats rather than inventing their own. (ADR-0001)
- **Cloud Providers are credentials-gated** as a general rule: a cloud Provider (cloud Reasoning, cloud Transcription, ElevenLabs Speech) is offered only when its key is present. Absent keys, Snappy is fully local. (ADR-0004)
- **`/chat` canonicalization.** The Sidecar owns a single canonical system prompt (persona + `[POINT:x,y:label:screenN]` grammar + screen geometry) and the canonical SSE wire format clicky's Swift parser expects. Each Reasoning Provider adapts only *transport* - translating its native stream (Claude SSE; Qwen's OpenAI-compatible SSE) into the canonical SSE - never the meaning. Cloud Claude and local Qwen receive identical instructions and emit identical tag output; the Shell stays provider-agnostic. A light **output sanitizer** repairs malformed Point Tags rather than trusting a small local model to be perfect. Per-Provider prompt overrides are a future option behind the same canonical grammar, not built now. (ADR-0007)
- **Reasoning local Provider:** Qwen3-VL 8B (4-bit MLX) inside **LM Studio**, driven headlessly. The Sidecar routes `/chat` to LM Studio's OpenAI-compatible endpoint. LM Studio is a swappable Runtime and the model is a swappable Model Slot; bumping to Qwen3-VL 30B-A3B is a later Slot change, not a rewrite. Snappy depends on the `lms` CLI contract staying stable. (ADR-0002)
- **Transcription local Provider:** whisper.cpp (large-v3-turbo, Metal), **batch-on-release** - it records the push-to-talk clip and transcribes it in one shot on hotkey release. It does **not** emulate AssemblyAI's live streaming. This is the one Capability where the local Provider does **not** preserve the Endpoint Contract: the cloud path stays token→WebSocket (`/transcribe-token` brokers a token, Shell opens a WebSocket to AssemblyAI); the local path is record→`POST`→transcript. The Shell therefore has a dedicated, contained code path for local Transcription. No live partial transcripts in local mode. (ADR-0003)
- **Speech local Provider:** Kokoro-82M (Apache-2.0), **sentence-streamed** - each sentence the Reasoning model emits is synthesized and played while the next is still generating, for low first-audio latency, matching how clicky streamed ElevenLabs. ElevenLabs remains a premium Speech Provider, offered only when an ElevenLabs key is supplied. XTTS v2 was rejected (heavier, slower, non-commercial license). (ADR-0004)
- **Point Tags / visual grounding kept as-is for v1.** Screenshots are downscaled *moderately* before being sent to the model (helps latency/memory without wrecking grounding); returned coordinates are remapped to real screen space. Downscale factor is an empirically-tuned knob. If 8B grounding is too loose, the known upgrade triggers - neither of which touch the Shell's tag parsing - are: bump the Reasoning Model Slot to 30B-A3B, or add an Accessibility-assisted grounding path (model picks among macOS Accessibility-API element frames). Both deferred, not rejected. (ADR-0005)

### Lifecycle and process tree

- **The Shell owns the process tree.** On launch it spawns the Sidecar as a child; on quit or crash the whole tree is torn down so no Runtime lingers. "Swift owns the process tree" (ADR-0006) generalizes to "the Shell owns the process tree" - Swift now, Electron's main process later. (ADR-0006, ADR-0013)
- **Lazy, per-Provider Runtime startup.** The Sidecar starts only the Runtimes needed by the currently-selected local Providers and health-checks them. If Speech is set to cloud ElevenLabs, Kokoro is never launched. The Sidecar surfaces per-Runtime health to the UI ("not ready") instead of hanging on a dead Runtime. (ADR-0006)
- **Barge-in** is driven by the hotkey, independent of the Transcription Provider: pressing push-to-talk during playback stops TTS and aborts the in-flight Reasoning stream, then starts recording. (glossary)

### Configuration

- **Two tiers.** First run is a single either/or with opinionated defaults and no jargon. The app's Settings permanently expose full per-Capability config: Provider choice (Local/Cloud, cloud disabled until a key exists), a Model Slot picker, and a Voice picker for Speech. Configuration is always reachable, not first-run-only. (ADR-0008)
- **Single source of truth.** One human-readable config file in Application Support holds Provider + Model Slot + Voice per Capability. API keys live in the macOS Keychain, not the file. The Sidecar reads this config to decide which Runtimes to start and which transport adapters to use. (ADR-0008)
- **Changing a Setting reconciles the running process tree** - selecting cloud Speech stops Kokoro; selecting a heavier Model Slot may trigger the memory warning. (ADR-0008)
- **Memory warning, not hard block.** Warn before applying a Model Slot combination that would exceed a safe memory budget (e.g. 30B + all-local, ~22GB on a 32GB machine); don't block it. (ADR-0006)

### Provisioning

- Provisioning is **resumable, checksum-verified, idempotent per-Runtime, and pinned**. A preflight checks free disk and network and installs LM Studio if missing. All weights live in one Snappy-managed models directory in Application Support, reusing LM Studio's copy if present. Model versions are pinned; updates are explicit and never silent. A Provider reports "not ready" until its weights verify, so a half-provisioned model is never used. (ADR-0009)

### Packaging

- **Bundle what we own, download the big/third-party rest.** The notarized `.app` bundles: the Sidecar as a self-contained single binary (no "install Node" step), the whisper.cpp Metal binary, and the Kokoro TTS runtime as **ONNX run in-process in the Sidecar via `onnxruntime-node`** (no Python environment). Downloaded during Provisioning: LM Studio (a third-party vendor app we can't bundle) and all model weights (~8GB, pinned). Result: a ~100-200MB signed app plus first-run downloads; downloaded vendor binaries run as child processes. (ADR-0010)
- **Kokoro is the deliberate exception** to "Sidecar only routes": TTS is light enough that in-process ONNX is more robust to package than a separate Python process. The Sidecar/Runtime separation still holds for Reasoning (LM Studio) and Transcription (whisper.cpp). (ADR-0010)

### Bootstrap sequencing (how the fork is built)

Cloud-green baseline first, then swap Providers by ascending risk. (ADR-0012)

1. Clone clicky in, preserving upstream git history; add clicky's GitHub as an `upstream` remote. `CONTEXT.md` + `docs/adr/` live alongside.
2. Rename at the edges only (app name, bundle ID, menu-bar label → Snappy). Internal types/files are *not* mass-renamed, to keep upstream diffs mergeable.
3. One seam change: replace the hardcoded Cloudflare Worker URL in the Swift app with a configurable base URL defaulting to the local Sidecar (`http://127.0.0.1:<port>`).
4. Sidecar as cloud stub: port the Worker's three handlers into the Sidecar, initially wired to cloud Providers, proving the fork works end-to-end.
5. Incremental local swap: Speech (Kokoro, lowest risk) → Transcription (whisper batch) → Reasoning (Qwen via LM Studio, highest risk), each behind per-Capability selection. Any logic clicky kept in Swift is moved down into the Sidecar during this, not preserved in place.

## Testing Decisions

**What makes a good test here:** it exercises external behavior at a seam, not implementation details. For Snappy the externally-observable behavior is the **Endpoint Contract** (what the Shell can see) and the Provisioning/lifecycle outcomes (ready/not-ready, resume, teardown). Tests assert on responses and states, never on how a Provider internally talks to its Runtime. A test should survive swapping one Provider's transport adapter for another as long as the contract output is unchanged - that is the whole point of the design.

### Seam 1 (primary): the Endpoint Contract

- Boot the real Sidecar with a given config (Provider selection per Capability) and fire real HTTP requests at `/chat`, `/tts`, `/transcribe-token`.
- **Stub the Runtime boundary.** The outbound calls to LM Studio's OpenAI-compatible endpoint, the whisper.cpp child process, and the in-process ONNX Kokoro call are faked, so tests are deterministic and need no multi-gigabyte weights. This introduces exactly one internal seam - the Provider→Runtime call - which is the injection point for the stubs.
- Behaviors to cover at this seam:
  - `/chat` emits the **canonical SSE** shape clicky's parser expects, for both cloud Claude and local Qwen transport, from identical canonical prompt input.
  - The **output sanitizer** repairs malformed `[POINT:x,y:label:screenN]` tags from a (simulated) sloppy local model into well-formed canonical tags.
  - Coordinate remapping: downscaled-space coordinates from the model come back out in real screen space, including the multi-screen (`screenN`) case.
  - Credentials-gating: with no key, a cloud Provider is not offered/selectable; with a key present, it is.
  - The Transcription contract divergence (ADR-0003): the cloud path returns a token (`/transcribe-token`), the local path accepts a recorded clip and returns a transcript. Both are covered as distinct, contained contracts.
  - `/tts` returns audio for the selected Provider and respects the selected **Voice**.

### Seam 2: Provider→Runtime (internal, stubbed above; unit-tested directly for adapters)

- Each transport adapter is unit-tested in isolation: given a Runtime's native stream/response, it produces the canonical output. This is the seam the primary tests stub, tested here directly so adapter logic has focused coverage.

### Seam 3: Provisioning / lifecycle (Sidecar-internal)

- Test Provisioning and process-tree lifecycle at their own module boundary, with the network, filesystem, and process layers stubbed. Keeps the Endpoint Contract seam clean.
- Behaviors to cover: resume after an interrupted download; checksum verification rejects a corrupted file and re-fetches; idempotent per-Runtime retry runs only the failed Runtime; preflight fails clearly on insufficient disk / no network; reuse of an existing LM Studio weights copy; a Provider reports "not ready" until weights verify; selecting cloud Speech stops the Kokoro Runtime (reconciliation); lazy startup launches only selected local Runtimes; quit/crash tears down the whole tree.

### Prior art

- clicky's existing Worker handlers and Swift SSE parser define the exact `/chat`/`/tts`/`/transcribe-token` shapes to assert against; use them as the golden contract. (To be located when clicky is cloned in per ADR-0012 step 1 - no Snappy source exists in this repo yet.)
- Once the Sidecar is ported (ADR-0012 step 4), the cloud-stub baseline is itself the first integration test target: the same Endpoint Contract tests should pass against the cloud Providers before any local Provider is wired.

## Out of Scope

- **Windows/Linux and the Electron/React Shell.** v1 is macOS (Apple Silicon) only. The thin-Shell discipline exists to make that later migration front-end-only, but the migration itself is not v1 work. (ADR-0013)
- **Live/streaming local Transcription and long-form dictation.** Local STT is batch-on-release for short push-to-talk utterances; no live partial transcripts locally, and long-form dictation is explicitly not a target. (ADR-0003)
- **Accessibility-assisted visual grounding** and **the 30B-A3B Reasoning model.** Both are pre-identified upgrade paths if 8B grounding disappoints, deliberately deferred (not rejected) so v1 stays simple. (ADR-0005)
- **Per-Provider prompt tuning.** v1 uses one shared canonical prompt for all Reasoning Providers; per-Provider overrides are a future option, not built now. (ADR-0007)
- **A hosted/deployed cloud mode.** The Worker can still deploy to Cloudflare unchanged, but shipping a hosted Snappy is not v1. (ADR-0011)
- **Bundling our own MLX runtime or Ollama** for Reasoning; **XTTS v2** for Speech. All considered and rejected. (ADR-0002, ADR-0004)
- **Silent/automatic model updates.** Explicitly rejected; updates are opt-in. (ADR-0009)
- **Mass-renaming clicky internals.** Renames are edge-only to keep upstream merges viable. (ADR-0012)

## Further Notes

- **Memory budget (32GB reference machine):** all-local at Qwen3-VL 8B is ~10GB resident. The only tight case is bumping Reasoning to 30B-A3B (~18GB), where all-local approaches ~22GB and crowds macOS + browser - handled by a warning on that Slot, not a v1 concern.
- **Reversibility is a theme:** LM Studio (Runtime) and the models (Model Slots) are swappable without touching the Shell; the grounding upgrade paths don't touch tag parsing; the shared prompt can gain per-Provider overrides behind the same grammar. The design deliberately keeps escape hatches cheap.
- **Known external dependency risk:** Snappy depends on the `lms` CLI contract staying stable; a breaking change there breaks Provisioning/Reasoning bring-up. (ADR-0002)
- **Naming inconsistency is accepted:** internals will say "clicky" in exchange for mergeable upstream fixes. Don't treat that as a bug to clean up. (ADR-0012)
- No Snappy application source exists in this repository yet - only `CONTEXT.md` and the ADRs. This spec covers the whole v1 fork; the bootstrap sequence in ADR-0012 is the intended order of construction.
