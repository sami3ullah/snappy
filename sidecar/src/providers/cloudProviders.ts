import type { SidecarConfig } from "../config.js";
import type { UpstreamFetch } from "../runtimeGateway.js";
import type {
  ChatProviderHandler,
  SpeechProviderHandler,
  TranscribeTokenProviderHandler,
} from "../capabilityRouter.js";

/**
 * The cloud Provider path, ported nearly verbatim from clicky's Cloudflare
 * Worker (`worker/src/index.ts`). Each handler maps an Endpoint Contract route
 * onto its upstream cloud Runtime:
 *
 *   /chat             -> Anthropic Messages API (streaming SSE)
 *   /tts              -> ElevenLabs text-to-speech
 *   /transcribe-token -> AssemblyAI short-lived streaming token
 *
 * The Worker held its keys as Cloudflare secrets; here they come from
 * `SidecarConfig`. Every route is credentials-gated: with no key the Provider
 * is not offered and the route answers 503 without touching the network (spec
 * ADR-0004). The upstream call goes through the injected `UpstreamFetch` so the
 * Endpoint Contract tests can stub the Runtime boundary.
 *
 * These handlers are registered as the `cloud` Provider for each Capability in
 * the router (`capabilityRouter.ts`); the router selects among Providers per the
 * routing config.
 */
export interface CloudProviderHandlers {
  handleChat: ChatProviderHandler;
  handleTextToSpeech: SpeechProviderHandler;
  handleTranscribeToken: TranscribeTokenProviderHandler;
}

export function createCloudProviders(
  config: SidecarConfig,
  upstreamFetch: UpstreamFetch,
): CloudProviderHandlers {
  return {
    handleChat: (requestBody: string) => handleChat(config, upstreamFetch, requestBody),
    handleTextToSpeech: (requestBody: string, selectedVoice?: string) =>
      handleTextToSpeech(config, upstreamFetch, requestBody, selectedVoice),
    handleTranscribeToken: () => handleTranscribeToken(config, upstreamFetch),
  };
}

async function handleChat(
  config: SidecarConfig,
  upstreamFetch: UpstreamFetch,
  requestBody: string,
): Promise<Response> {
  if (config.anthropicApiKey === undefined) {
    return credentialsMissingResponse("Anthropic");
  }

  const upstreamResponse = await upstreamFetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": config.anthropicApiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: requestBody,
  });

  if (!upstreamResponse.ok) {
    return forwardUpstreamError("/chat", "Anthropic", upstreamResponse);
  }

  // Stream the SSE straight through, preserving the canonical wire shape the
  // Swift parser consumes (including any [POINT:x,y:label:screenN] tags Claude
  // emits in its text deltas).
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    headers: {
      "content-type": upstreamResponse.headers.get("content-type") ?? "text/event-stream",
      "cache-control": "no-cache",
    },
  });
}

async function handleTextToSpeech(
  config: SidecarConfig,
  upstreamFetch: UpstreamFetch,
  requestBody: string,
  selectedVoice: string | undefined,
): Promise<Response> {
  if (config.elevenLabsApiKey === undefined) {
    return credentialsMissingResponse("ElevenLabs");
  }

  // The Voice comes from the routing config (the user's Settings selection);
  // the environment-provided voice id is the fallback for the cloud-green
  // baseline before the Shell writes a config file.
  const voiceId = selectedVoice ?? config.elevenLabsVoiceId ?? "";
  const upstreamResponse = await upstreamFetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`,
    {
      method: "POST",
      headers: {
        "xi-api-key": config.elevenLabsApiKey,
        "content-type": "application/json",
        accept: "audio/mpeg",
      },
      body: requestBody,
    },
  );

  if (!upstreamResponse.ok) {
    return forwardUpstreamError("/tts", "ElevenLabs", upstreamResponse);
  }

  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    headers: {
      "content-type": upstreamResponse.headers.get("content-type") ?? "audio/mpeg",
    },
  });
}

async function handleTranscribeToken(
  config: SidecarConfig,
  upstreamFetch: UpstreamFetch,
): Promise<Response> {
  if (config.assemblyAiApiKey === undefined) {
    return credentialsMissingResponse("AssemblyAI");
  }

  const upstreamResponse = await upstreamFetch(
    "https://streaming.assemblyai.com/v3/token?expires_in_seconds=480",
    {
      method: "GET",
      headers: {
        authorization: config.assemblyAiApiKey,
      },
    },
  );

  if (!upstreamResponse.ok) {
    return forwardUpstreamError("/transcribe-token", "AssemblyAI", upstreamResponse);
  }

  const tokenPayload = await upstreamResponse.text();
  return new Response(tokenPayload, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/**
 * A cloud Provider whose key is absent is not offered. We answer 503 (Service
 * Unavailable) rather than proxying an unauthenticated call, so the Shell learns
 * the Provider is unavailable instead of receiving a confusing upstream 401.
 */
function credentialsMissingResponse(providerName: string): Response {
  return new Response(
    JSON.stringify({ error: `${providerName} credentials are not configured` }),
    { status: 503, headers: { "content-type": "application/json" } },
  );
}

/**
 * Forwards a non-2xx upstream status and body to the Shell unchanged, mirroring
 * the Worker so the Shell's existing error handling keeps working.
 */
async function forwardUpstreamError(
  route: string,
  providerName: string,
  upstreamResponse: Response,
): Promise<Response> {
  const errorBody = await upstreamResponse.text();
  console.error(`[${route}] ${providerName} error ${upstreamResponse.status}: ${errorBody}`);
  return new Response(errorBody, {
    status: upstreamResponse.status,
    headers: { "content-type": "application/json" },
  });
}
