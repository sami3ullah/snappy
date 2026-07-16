# Snappy

A fork of [clicky](https://github.com/farzaa/clicky) - an on-screen AI voice tutor - reworked so its three AI services (speech-to-text, vision reasoning, text-to-speech) can run **fully local and free**, while still being able to fall back to the original cloud services. Ships on macOS (Apple Silicon) now; intended to become a cross-platform Electron/React app later, which is why all logic lives in the Sidecar and the front-end Shell stays thin.

## Language

**Provider**:
A concrete backend that fulfills one AI capability. Every capability has at least a `cloud` provider (clicky's original service) and a `local` provider (an on-device model). Selected by configuration, not hardcoded. A cloud Provider is **credentials-gated**: it is only offered when its API key is present, so with no keys Snappy is fully local.
_Avoid_: backend, service, driver, adapter (when you mean this specific concept)

**Capability**:
One of the three AI functions the app needs: **Transcription** (speech-to-text), **Reasoning** (the vision-language model that reads the screenshot and answers), **Speech** (text-to-speech). Each capability is served by a Provider.
_Avoid_: feature, module

**Endpoint Contract**:
The three HTTP endpoints the Swift app calls - `/chat`, `/tts`, `/transcribe-token`. This is the seam every Provider must satisfy, inherited unchanged from clicky's Cloudflare Worker. Keeping the contract stable is what lets cloud and local be swapped.
_Avoid_: API, interface (when you mean this specific set of three endpoints)

**Sidecar**:
The local **Node.js** server that answers the Endpoint Contract, replacing (but not deleting) clicky's Cloudflare Worker. It is a *router*, not an inference engine: it maps each request onto the configured Provider for that Capability. Local Providers delegate to separate on-device model runtimes; it does not run models in-process.
_Avoid_: server, proxy, worker

**Shell**:
The front-end app the user launches - Swift/macOS today, Electron/React in the intended future. It does only shell-specific work (screen capture, mic capture, audio playback, cursor overlay, settings UI, owning the process tree) and holds **no business logic**; everything else lives in the Sidecar so the future migration is front-end-only.
_Avoid_: client, app, front-end (when precision matters), UI

**Runtime**:
A separate on-device process that actually executes a model (e.g. an MLX/OpenAI-compatible LLM server, a Whisper process, a TTS server). The Sidecar routes to Runtimes; it never loads model weights itself.
_Avoid_: engine, backend

**Provisioning**:
The one-click first-run flow that makes a local Provider usable for a non-technical person: install/launch its Runtime and download the model weights, in the background with visible progress, before the app is used. A local Provider is not "ready" until Provisioning completes.
_Avoid_: install, setup, onboarding (when you mean this specific flow)

**Model Slot**:
The currently-selected model for a Capability. Swapping models is changing a Model Slot's value (a config change), never a code change - this is what "plug-and-play" means in Snappy.
_Avoid_: model config, selection

**Point Tag**:
An inline marker the Reasoning model emits in its response - `[POINT:x,y:label:screenN]` - telling the overlay to animate the cursor to a screen coordinate and point at something. Inherited unchanged from clicky. Producing accurate coordinates is *visual grounding*, the riskiest thing to ask of a small local VLM.
_Avoid_: marker, annotation

**Voice**:
A user-selectable speaking voice for the Speech Capability, chosen in the app. Each Speech Provider exposes its own set (Kokoro's 54 voices; ElevenLabs' own). Selecting a Voice is a config change, like a Model Slot.
_Avoid_: speaker, persona

**Barge-in**:
Interrupting Snappy while it is speaking: pressing the push-to-talk hotkey during playback stops TTS and aborts the in-flight Reasoning stream, then starts recording. Driven by the hotkey, independent of the Transcription Provider.
_Avoid_: interrupt, cut off (as jargon)
