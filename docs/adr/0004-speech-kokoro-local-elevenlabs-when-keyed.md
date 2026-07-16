# Speech Provider: Kokoro local, ElevenLabs only when a key is supplied

The local Speech Provider is **Kokoro-82M** (Apache-2.0), sentence-streamed for low first-audio latency. **ElevenLabs** remains available as a premium Speech Provider, but **only when the user supplies an ElevenLabs API key** - with no key, Snappy is fully local for Speech.

## Why

Kokoro is the best free, commercially-usable local voice in 2026: natural (unlike Piper's flat output), faster-than-realtime on Apple Silicon, permissively licensed. No free local model matches ElevenLabs' top tier, so per-capability selection (ADR-0001) lets Speech flip to cloud for premium voice without affecting the local Reasoning/Transcription path. XTTS v2 was rejected: heavier, slower (hurts snappiness), and non-commercial licensed.

To stay snappy, Speech is pipelined - each sentence the Reasoning model emits is synthesized and played while the next is still generating - matching how clicky streamed ElevenLabs audio.

## Consequences

- **Cloud Providers are credentials-gated in general:** a cloud Provider (ElevenLabs, and by the same rule the cloud Reasoning/Transcription options) is only offered when its key is present. Absent keys, Snappy runs fully local.
- Voice is user-selectable in the app (see the `Voice` concept), per Speech Provider - Kokoro ships 54 voices; ElevenLabs exposes its own set.
