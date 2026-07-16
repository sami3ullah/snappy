# Local Transcription: batch-on-release, not streaming

The local Transcription Provider records the push-to-talk clip and transcribes it in one shot with **whisper.cpp (large-v3-turbo, Metal)** when the hotkey is released - it does **not** emulate AssemblyAI's live streaming.

## Why

clicky's cloud STT is streaming and token-brokered: `/transcribe-token` hands the Swift app a token, and the app opens a WebSocket directly to AssemblyAI for live partial transcripts. Reproducing that locally means reimplementing a proprietary streaming protocol against a streaming Whisper (with its own ~1-3s latency buffer) - fragile, for little gain. Because Snappy is push-to-talk with short utterances, whisper.cpp turbo transcribes a released clip in well under a second on Apple Silicon, so release→transcript latency is on par with streaming while being far simpler and more robust. Interruption (barge-in) is unaffected: it is driven by the hotkey, not by continuous listening.

## Consequences

- This is the one Capability where the local Provider does **not** preserve clicky's Endpoint Contract (contrast ADR-0001). The cloud path stays token→WebSocket; the local path is record→`POST`→transcript.
- The Swift app therefore needs a dedicated, contained code path for local Transcription. This is accepted and localized to the STT capability.
- No live partial transcripts in local mode, and release→transcript latency grows with clip length (~1/10th of spoken duration), which is fine for short questions and would only matter for long-form dictation.
