import type { TranscribeAudio } from "../runtimes/whisperTranscription.js";

/**
 * The local Transcription Provider: serves `POST /transcribe` on-device via the
 * whisper.cpp Runtime, with no API key (ADR-0003).
 *
 * This is the one Capability where the local Provider deliberately does NOT
 * preserve clicky's Endpoint Contract. The cloud path stays token -> WebSocket
 * (`/transcribe-token`, then the Shell streams to AssemblyAI); the local path is
 * the far simpler record -> POST -> transcript: the Shell posts the whole recorded
 * clip and gets one transcript back, no live streaming. So `/transcribe` is a
 * distinct, contained route, not a local emulation of the cloud one.
 *
 * The Provider is gated on the whisper Runtime being ready (started and
 * health-checked by the supervisor): if it isn't, the route answers 503 so the
 * Shell surfaces "not ready" instead of hanging on a dead Runtime (ADR-0006).
 */
export function createLocalTranscriptionProvider(options: {
  /** Whether the whisper child Runtime is running and healthy right now. */
  isRuntimeReady: () => boolean;
  /** The Provider -> Runtime call (stubbed in tests, real whisper in production). */
  transcribe: TranscribeAudio;
}): (audio: Uint8Array) => Promise<Response> {
  const { isRuntimeReady, transcribe } = options;

  return async (audio: Uint8Array): Promise<Response> => {
    if (!isRuntimeReady()) {
      return notReadyResponse();
    }

    if (audio.byteLength === 0) {
      return new Response(
        JSON.stringify({ error: "No audio to transcribe" }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }

    const result = await transcribe(audio);
    return new Response(
      JSON.stringify({ text: result.text }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
}

/**
 * The whisper Runtime isn't ready (not provisioned, or not yet started/healthy).
 * We answer 503 rather than blocking, mirroring the readiness gating of the other
 * local Providers so the Shell can fall back or show "not ready".
 */
function notReadyResponse(): Response {
  return new Response(
    JSON.stringify({ error: "Local transcription (whisper) is not ready" }),
    { status: 503, headers: { "content-type": "application/json" } },
  );
}
