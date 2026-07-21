# Snappy

Hi, I'm **Muhammad Samiullah** ([samidev.me](https://samidev.me)) - Snappy is a macOS menu bar companion I build on.

Snappy lives entirely in your status bar (no dock icon, no main window). You hold a hotkey (**Control + Option**) to talk to it; it takes a screenshot of your screen, sends your question to a vision model, and answers back with streamed text and voice. A blue cursor overlay can fly across your monitors to point at the UI elements it references.

It runs **fully local and free by default** - reasoning, transcription, and speech all happen on-device - or you can route any capability to cloud services with your own API keys.

## What makes it different

- **Local-first.** On first launch you pick "Run locally and free" or "Use cloud services." Local mode downloads and sets everything up itself - no config, no terminal.
  - **Reasoning:** Qwen3-VL 8B (4-bit MLX) via LM Studio, driven headlessly.
  - **Transcription:** whisper.cpp (large-v3-turbo, Metal), batch-on-release.
  - **Speech:** Kokoro-82M (54 voices) in-process via ONNX Runtime.
- **Everything is bundled.** The app ships a self-contained local server (the "Sidecar": a Node runtime, the bundled server, native addons, and the whisper binary). LM Studio and the model weights are installed/downloaded automatically during first-run setup.
- **Cloud is optional.** The same three endpoints (`/chat`, `/tts`, `/transcribe-token`) can route to Claude, ElevenLabs, and AssemblyAI (via a Cloudflare Worker proxy) when you'd rather use cloud APIs. Keys live in the macOS Keychain, never in the app or config.

## Requirements

- macOS 14.2+ (Apple Silicon; ScreenCaptureKit + Metal)
- Xcode 15+ with a signing team selected (a free Apple ID works)
- ~8 GB free disk for local models (downloaded on first run)

## Build & run

```bash
open leanring-buddy.xcodeproj
```

In Xcode: select the **leanring-buddy** scheme, set your Team under **Signing & Capabilities** (needed so macOS permission grants persist across builds), then **Cmd + R**.

The app appears in the **menu bar** (not the dock). Click the icon, choose **"Run locally and free"** on first launch, and let it set itself up. Then hold **Control + Option** to talk to it.

> The Sidecar (local server) is bundled into the app automatically at build time, so a normal build is fully self-contained - nothing to install separately.

### Permissions

Grant these when asked (System Settings → Privacy & Security):

- **Microphone** - push-to-talk voice capture
- **Accessibility** - the global Control + Option shortcut
- **Screen Recording** - screenshots when you use the hotkey
- **Screen Content** - ScreenCaptureKit access

## Architecture

The full technical breakdown lives in `AGENTS.md`. The short version:

A SwiftUI **menu bar app** (the "Shell") owns two `NSPanel` windows - the control panel and a full-screen transparent cursor overlay. On launch it spawns a local **Sidecar** (Node/TypeScript, `sidecar/`) that answers a small HTTP contract and routes each request to the configured provider (local runtime or cloud). Push-to-talk records audio, transcribes it, sends the transcript + screenshot to the reasoning model over streaming SSE, and plays the response as sentence-streamed speech. The model can embed `[POINT:x,y:label:screenN]` tags to make the cursor point at specific UI elements across monitors.

## Project structure

```
leanring-buddy/       # Swift source — the menu bar Shell (UI, capture, overlay, Sidecar lifecycle)
sidecar/              # Local Node/TypeScript server: routing, providers, runtimes, provisioning
worker/               # Optional Cloudflare Worker proxy for the cloud path
scripts/              # Packaging + build phases (embed the Sidecar, build whisper-server, release)
AGENTS.md             # Full architecture doc
```

## License

MIT. This project builds on the open-source [clicky](https://github.com/farzaa/clicky) by Farza Majeed - Snappy reworks it into a local-first, self-provisioning app.

Got feedback? Reach me at [samidev.me](https://samidev.me).
