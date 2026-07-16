# Pluggable providers: keep both cloud and local

Snappy will not delete clicky's cloud integrations (Anthropic, AssemblyAI, ElevenLabs). Instead, each of the three AI Capabilities (Transcription, Reasoning, Speech) becomes a **Provider** selected by configuration, with the local on-device model as one option and the original cloud service as another.

## Why

The obvious path - rip out the paid services and hardcode local models - would make it impossible to fall back to cloud quality when the user wants it (e.g. a better TTS voice, or a stronger model when plugged in and not caring about cost). Keeping both behind clicky's existing three-endpoint contract (`/chat`, `/tts`, `/transcribe-token`) costs little because the Swift app already talks to that abstract contract; only the thing answering it changes.

## Consequences

- The Swift front-end stays essentially untouched; it points at a configurable base URL (local Sidecar vs deployed Cloudflare Worker).
- Every Provider must satisfy the same Endpoint Contract, including response shapes (e.g. streaming SSE for `/chat`), so local providers have to emulate cloud response formats rather than invent their own.
