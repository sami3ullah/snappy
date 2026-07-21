/**
 * The Provider -> Runtime seam for local Transcription (ADR-0003): how the local
 * Transcription Provider hands a recorded push-to-talk clip to the whisper.cpp
 * child Runtime and gets back a transcript.
 *
 * Local Transcription is **batch-on-release**, not streaming: the Shell records
 * the whole clip and POSTs it once on hotkey release, and whisper.cpp
 * (large-v3-turbo, Metal) transcribes it in one shot. So this seam is a single
 * call, not a stream. Modelling it as an injectable function lets the Endpoint
 * Contract tests stub the Runtime boundary (spec Seam 1) - no whisper binary or
 * model weights needed - while the real implementation talks to the running
 * whisper Runtime.
 */

/** The transcript produced from one audio clip. */
export interface TranscriptionResult {
  /** The recognized text (may be empty for silence). */
  text: string;
}

/**
 * Transcribes one complete audio clip in a single shot. `audio` is the recorded
 * WAV bytes the Shell posted. Rejects if the Runtime can't produce a transcript.
 */
export type TranscribeAudio = (audio: Uint8Array) => Promise<TranscriptionResult>;
