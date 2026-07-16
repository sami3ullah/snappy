# Packaging: bundle what we own, download the big/third-party rest

The notarized `.app` bundles only the code Snappy owns and controls; everything large or third-party is fetched during Provisioning.

**Bundled** (small, signed by us, hardened runtime): the Node Sidecar compiled to a self-contained single binary (no "install Node" step); the whisper.cpp Metal binary; and the Kokoro TTS runtime as **ONNX run in-process in the Sidecar via `onnxruntime-node`** (no Python environment to manage).

**Downloaded during Provisioning**: LM Studio (a separate vendor GUI app - we can't bundle someone else's product; ADR-0002 installs it if missing) and all model weights (~8GB, pinned/updatable per ADR-0009).

## Why

Python inside a Mac `.app` is the fragility we've been avoiding, so Kokoro runs via ONNX in-process rather than as a Python process. Running Kokoro in-process bends the "Sidecar only routes, never infers" boundary (glossary: Sidecar/Runtime), but TTS is light enough that spawning a separate process isn't worth it, and in-process ONNX is far more robust to package. whisper.cpp stays a child process (native binary, not ours to embed as a library). Weights and LM Studio are too big / not ours to ship, so they are Provisioned downloads.

## Consequences

- Result is a ~100-200MB signed app plus first-run downloads; everything we ship is notarized, and downloaded vendor binaries (LM Studio) run as child processes.
- Kokoro is the one local Provider whose "Runtime" is the Sidecar itself; the Sidecar/Runtime separation holds for Reasoning (LM Studio) and Transcription (whisper.cpp).
