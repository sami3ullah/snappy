# Reasoning Provider: app-driven LM Studio running Qwen3-VL 8B

The default local Reasoning Provider runs **Qwen3-VL 8B (4-bit MLX)** inside **LM Studio**, but Snappy drives LM Studio *headlessly* rather than asking the user to install and open it. The one-click "Set up local mode" flow (Provisioning) installs LM Studio if missing, downloads the model with a progress bar, and starts `lms server`; the Node Sidecar then routes `/chat` to LM Studio's OpenAI-compatible endpoint.

## Why

The user wants both LM Studio + Qwen3-VL 8B *and* a one-click setup a non-technical person can run. Those only coexist if the app controls LM Studio's lifecycle instead of the user. LM Studio ships the `lms` CLI and a headless server for exactly this, giving MLX-class speed on Apple Silicon without a GUI step. Qwen3-VL 8B (~6GB at 4-bit) leaves headroom on 32GB for the Transcription and Speech Runtimes and keeps the loop snappy; a bigger model (e.g. 30B-A3B) is a later Model Slot change, not a rewrite.

## Considered Options

- **Bundle our own headless MLX runtime** - most self-contained, but Python/MLX packaging inside a Mac app bundle is fragile to maintain.
- **Require the user to install and run LM Studio** - simple for us, but that is the technical-user path, not one-click.
- **Ollama as the bundled runtime** - single self-contained binary, easiest to automate, but weaker/slower Mac vision support than MLX.

## Consequences

- Snappy depends on the `lms` CLI contract staying stable; a breaking change there breaks Provisioning.
- LM Studio is a swappable Runtime (MLX/Ollama remain future options) and the model is a swappable Model Slot, so this choice is reversible without touching the Swift front-end.
