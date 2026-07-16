# Sidecar is Node/TypeScript, ported from clicky's Cloudflare Worker

The Sidecar is written in Node.js/TypeScript, ported from clicky's existing Cloudflare Worker rather than rewritten in another language.

## Why

The Worker already implements the three Endpoint Contract handlers (`/chat`, `/tts`, `/transcribe-token`) in TypeScript, so the **cloud Provider path is essentially that Worker code running locally** - ported nearly verbatim, preserving the canonical SSE shape (ADR-0007) with minimal rewrite and minimal risk. Node also covers the local path natively: an OpenAI-compatible client for LM Studio, first-class SSE streaming, `child_process` for the whisper.cpp binary, and `onnxruntime-node` for in-process Kokoro (ADR-0010). A Python or Go rewrite would discard the reusable Worker code and gain nothing, since inference lives in separate Runtimes anyway.

## Consequences

- The Worker doesn't disappear; it becomes the cloud-path code inside the local Sidecar, and can still be deployed to Cloudflare unchanged if a hosted cloud mode is ever wanted.
- Compiled to a single self-contained binary for distribution (Bun if its native-addon support is clean, else Node SEA) - a packaging detail, not a language commitment.
