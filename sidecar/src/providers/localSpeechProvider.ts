import type { SpeechProviderHandler } from "../capabilityRouter.js";
import {
  DEFAULT_KOKORO_VOICE,
  isKnownKokoroVoice,
  SpeechEngineNotReadyError,
  type KokoroSpeechEngine,
} from "../runtimes/kokoroSpeechEngine.js";

/**
 * The local Speech Provider: serves `/tts` on-device via the Kokoro Runtime, with
 * no API key (ADR-0004). It satisfies the same `/tts` contract as the cloud
 * ElevenLabs Provider - request body carries the text, response is audio bytes -
 * so the Shell plays it identically. The Voice comes from the routing config
 * (the user's Settings selection); an absent or unknown Voice falls back to
 * Kokoro's default rather than failing.
 *
 * When the Runtime's weights aren't ready (the deferred engine until issue 06),
 * the Provider answers 503 "not ready" without attempting synthesis, mirroring
 * credentials-gating so the Shell can surface "not ready" instead of hanging.
 */
export function createLocalSpeechProvider(engine: KokoroSpeechEngine): SpeechProviderHandler {
  return async (requestBody: string, selectedVoice: string | undefined): Promise<Response> => {
    if (!engine.isReady()) {
      return notReadyResponse();
    }

    const text = extractTextFromRequestBody(requestBody);
    if (text.length === 0) {
      return new Response(
        JSON.stringify({ error: "No text to synthesize" }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }

    const voice = resolveVoice(selectedVoice);

    try {
      const result = await engine.synthesize({ text, voice });
      // Wrap in a Buffer so the audio bytes are an unambiguous `BodyInit`.
      return new Response(Buffer.from(result.audio), {
        status: 200,
        headers: { "content-type": result.contentType },
      });
    } catch (error) {
      if (error instanceof SpeechEngineNotReadyError) {
        return notReadyResponse();
      }
      throw error;
    }
  };
}

/**
 * Reads the text to synthesize from the `/tts` request body. The Shell posts the
 * same JSON shape it sends to ElevenLabs (`{ "text": "..." }`), so both Providers
 * accept one wire format. A malformed body yields empty text (a 400 upstream).
 */
function extractTextFromRequestBody(requestBody: string): string {
  try {
    const parsed = JSON.parse(requestBody) as { text?: unknown };
    return typeof parsed.text === "string" ? parsed.text.trim() : "";
  } catch {
    return "";
  }
}

/** Falls back to Kokoro's default Voice when none is selected or the name is unknown. */
function resolveVoice(selectedVoice: string | undefined): string {
  if (selectedVoice !== undefined && isKnownKokoroVoice(selectedVoice)) {
    return selectedVoice;
  }
  return DEFAULT_KOKORO_VOICE;
}

function notReadyResponse(): Response {
  return new Response(
    JSON.stringify({ error: "Kokoro Speech Runtime is not ready" }),
    { status: 503, headers: { "content-type": "application/json" } },
  );
}
