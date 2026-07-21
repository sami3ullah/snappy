/**
 * The Provider -> Runtime seams for local Reasoning (ADR-0002): how the local
 * Reasoning Provider talks to Qwen3-VL running inside LM Studio, and how it
 * downscales screenshots before sending them.
 *
 * LM Studio exposes an OpenAI-compatible HTTP endpoint, so the "native" wire
 * format of this Runtime is an OpenAI chat-completion request in and an
 * OpenAI-compatible SSE stream out. Both are expressed here as injectable seams
 * so the Endpoint Contract tests (Seam 1) and the adapter unit tests (Seam 2)
 * exercise the translation logic against canned streams - no LM Studio, no model
 * weights, no `sharp` needed. The real Node implementation lives in
 * `nodeLmStudioRuntime.ts`.
 */

/** An OpenAI chat message text content part. */
export interface OpenAiTextPart {
  type: "text";
  text: string;
}

/** An OpenAI chat message image content part (a `data:` URI carries the bytes). */
export interface OpenAiImagePart {
  type: "image_url";
  image_url: { url: string };
}

export type OpenAiContentPart = OpenAiTextPart | OpenAiImagePart;

/** One OpenAI-compatible chat message. Content is plain text or a parts array. */
export interface OpenAiChatMessage {
  role: "system" | "user" | "assistant";
  content: string | OpenAiContentPart[];
}

/** The OpenAI-compatible chat-completion request sent to LM Studio. */
export interface OpenAiChatRequest {
  model: string;
  stream: true;
  messages: OpenAiChatMessage[];
  max_tokens?: number;
}

/**
 * Streams a chat completion from LM Studio's OpenAI-compatible endpoint, yielding
 * the raw SSE bytes. The adapter (`qwenSseAdapter.ts`) consumes this and produces
 * the canonical Anthropic SSE the Shell expects. Modelling it as an injectable
 * function is what lets the tests feed a canned OpenAI SSE stream instead of a
 * live model. Rejects if the Runtime can't be reached.
 */
export type StreamChatCompletion = (
  request: OpenAiChatRequest,
) => Promise<ReadableStream<Uint8Array>>;

/** A screenshot decoded from the Anthropic `/chat` request, ready to be downscaled. */
export interface Screenshot {
  /** Base64-encoded image bytes (no `data:` prefix). */
  base64Data: string;
  /** The image's MIME type, e.g. `image/jpeg` or `image/png`. */
  mediaType: string;
}

/**
 * A downscaled screenshot plus the factor it was scaled by. `scaleFactor` is the
 * downscaled-to-original ratio in (0, 1] - e.g. 0.5 means the image was halved in
 * each dimension - and is exactly what the coordinate remapper divides by to map a
 * model coordinate in downscaled space back to real screenshot-pixel space
 * (ADR-0005). A passthrough (no resize) reports 1.0.
 */
export interface DownscaledScreenshot {
  base64Data: string;
  mediaType: string;
  scaleFactor: number;
}

/**
 * Downscales one screenshot moderately before it is sent to the Reasoning model,
 * to help latency/memory without wrecking grounding accuracy (ADR-0005). Injected
 * so the provider's coordinate-remapping logic is tested with a known factor and
 * the real `sharp`-backed resize stays a thin, untested edge.
 */
export type DownscaleScreenshot = (screenshot: Screenshot) => Promise<DownscaledScreenshot>;
