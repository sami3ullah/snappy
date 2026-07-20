/**
 * The local Reasoning Provider (ADR-0002, ADR-0007): serves `POST /chat` on-device
 * by driving Qwen3-VL inside LM Studio, with no API key. It adapts transport only -
 * it reshapes the Shell's Claude-shaped request into LM Studio's OpenAI-compatible
 * request, streams the model's OpenAI SSE back as canonical Anthropic SSE, and
 * repairs/remaps the Point Tag - while the persona, grammar, and canonical wire
 * format are owned by the Sidecar and identical to the cloud path.
 *
 * The pipeline for one request:
 *   1. Parse the Anthropic request and pull out its screenshots.
 *   2. Downscale each screenshot moderately (ADR-0005) via the injected seam.
 *   3. Build the OpenAI request (downscaled images + dimension-rewritten labels).
 *   4. Stream the completion from LM Studio via the injected Runtime seam.
 *   5. Adapt the OpenAI SSE into canonical Anthropic SSE, remapping the Point Tag's
 *      downscaled coordinates back to real screenshot pixels.
 *
 * The Provider is gated on the LM Studio Runtime being ready (provisioned and its
 * headless server healthy): if it isn't, the route answers 503 so the Shell shows
 * "not ready" instead of hanging on a Runtime that will never respond (ADR-0006).
 */
import {
  buildOpenAiChatRequest,
  extractScreenshots,
  parseAnthropicChatRequest,
} from "../reasoning/anthropicToOpenAiTranslation.js";
import { adaptQwenSseToCanonicalSse } from "../reasoning/qwenSseAdapter.js";
import { remapForScaleFactor } from "../reasoning/pointTagCanonicalizer.js";
import type { DownscaleScreenshot, StreamChatCompletion } from "../runtimes/lmStudioReasoning.js";

export function createLocalReasoningProvider(options: {
  /** Whether the LM Studio Runtime is provisioned and its headless server is healthy. */
  isRuntimeReady: () => boolean;
  /** The Provider -> Runtime call: stream a completion from LM Studio (stubbed in tests). */
  streamChatCompletion: StreamChatCompletion;
  /** Downscales a screenshot before it is sent to the model (stubbed in tests). */
  downscaleScreenshot: DownscaleScreenshot;
  /** The LM Studio Model Slot to load, read live from the routing config. */
  getModelSlot: () => string;
}): (requestBody: string) => Promise<Response> {
  const { isRuntimeReady, streamChatCompletion, downscaleScreenshot, getModelSlot } = options;

  return async (requestBody: string): Promise<Response> => {
    if (!isRuntimeReady()) {
      return notReadyResponse();
    }

    let parsedRequest;
    try {
      parsedRequest = parseAnthropicChatRequest(requestBody);
    } catch (error) {
      return new Response(
        JSON.stringify({ error: `Malformed chat request: ${String(error)}` }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }

    const screenshots = extractScreenshots(parsedRequest);
    const downscaledScreenshots = await Promise.all(
      screenshots.map((screenshot) => downscaleScreenshot(screenshot)),
    );

    const openAiRequest = buildOpenAiChatRequest({
      request: parsedRequest,
      downscaledScreenshots,
      modelSlot: getModelSlot(),
    });

    // Every screenshot shares one uniform downscale factor, so the remap that
    // scales the model's coordinates back up is the inverse of that single factor
    // (the identity when nothing was downscaled).
    const uniformScaleFactor = downscaledScreenshots[0]?.scaleFactor ?? 1;
    const remapCoordinate = remapForScaleFactor(uniformScaleFactor);

    let openAiSse: ReadableStream<Uint8Array>;
    try {
      openAiSse = await streamChatCompletion(openAiRequest);
    } catch (error) {
      console.error("[/chat] LM Studio request failed:", error);
      return new Response(
        JSON.stringify({ error: "Local reasoning (LM Studio) request failed" }),
        { status: 502, headers: { "content-type": "application/json" } },
      );
    }

    const canonicalSse = adaptQwenSseToCanonicalSse(openAiSse, remapCoordinate);
    return new Response(canonicalSse, {
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    });
  };
}

/**
 * The LM Studio Runtime isn't ready (not provisioned, or its headless server isn't
 * healthy). We answer 503 rather than blocking, mirroring the other local Providers
 * so the Shell can surface "not ready" instead of hanging.
 */
function notReadyResponse(): Response {
  return new Response(
    JSON.stringify({ error: "Local reasoning (Qwen via LM Studio) is not ready" }),
    { status: 503, headers: { "content-type": "application/json" } },
  );
}
