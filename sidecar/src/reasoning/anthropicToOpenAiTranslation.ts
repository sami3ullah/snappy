/**
 * Translates the Anthropic-shaped `/chat` request the Shell sends into the
 * OpenAI-compatible chat-completion request LM Studio (Qwen3-VL) expects. This is
 * pure transport adaptation (ADR-0007): the persona, the Point Tag grammar, and
 * the meaning are unchanged; only the wire shape differs.
 *
 * The Shell's request is exactly what clicky built for Claude's Messages API:
 *   { model, max_tokens, stream, system, messages: [...] }
 * where a message's `content` is either a plain string (conversation history) or
 * an array of blocks (the current turn's screenshots + text). This module reshapes
 * that into OpenAI's `messages` array, turning each base64 image block into a
 * `data:` image URL and folding `system` into a leading system message.
 *
 * Downscaling (ADR-0005) is applied by the caller before translation: the caller
 * downscales each screenshot and passes the results in order, and this module
 * both substitutes the downscaled image bytes and rewrites the pixel dimensions
 * stated in the text labels so the coordinate space the model is told about matches
 * the (smaller) image it actually sees. The inverse remap that scales the model's
 * returned coordinates back up lives in `pointTagCanonicalizer.ts`.
 */
import { CANONICAL_SYSTEM_PROMPT } from "./canonicalSystemPrompt.js";
import type {
  DownscaledScreenshot,
  OpenAiChatMessage,
  OpenAiChatRequest,
  OpenAiContentPart,
  Screenshot,
} from "../runtimes/lmStudioReasoning.js";

/** An Anthropic base64 image content block. */
interface AnthropicImageBlock {
  type: "image";
  source: { type: "base64"; media_type: string; data: string };
}

/** An Anthropic text content block. */
interface AnthropicTextBlock {
  type: "text";
  text: string;
}

type AnthropicContentBlock = AnthropicImageBlock | AnthropicTextBlock;

interface AnthropicMessage {
  role: string;
  content: string | AnthropicContentBlock[];
}

/** The parts of the Anthropic request the local Reasoning path needs. */
export interface ParsedAnthropicChatRequest {
  system?: string;
  messages: AnthropicMessage[];
  maxTokens?: number;
}

function isImageBlock(block: AnthropicContentBlock): block is AnthropicImageBlock {
  return block.type === "image";
}

/**
 * Parses the raw `/chat` request JSON into the pieces the local path needs.
 * Throws if the body isn't the expected shape, so the provider can answer a clean
 * error rather than mis-routing a malformed request.
 */
export function parseAnthropicChatRequest(rawJson: string): ParsedAnthropicChatRequest {
  const parsed = JSON.parse(rawJson) as {
    system?: unknown;
    messages?: unknown;
    max_tokens?: unknown;
  };

  if (!Array.isArray(parsed.messages)) {
    throw new Error("Chat request is missing a messages array");
  }

  return {
    system: typeof parsed.system === "string" ? parsed.system : undefined,
    messages: parsed.messages as AnthropicMessage[],
    maxTokens: typeof parsed.max_tokens === "number" ? parsed.max_tokens : undefined,
  };
}

/** Every screenshot in the request, in the order the messages present them. */
export function extractScreenshots(request: ParsedAnthropicChatRequest): Screenshot[] {
  const screenshots: Screenshot[] = [];
  for (const message of request.messages) {
    if (typeof message.content === "string") {
      continue;
    }
    for (const block of message.content) {
      if (isImageBlock(block)) {
        screenshots.push({ base64Data: block.source.data, mediaType: block.source.media_type });
      }
    }
  }
  return screenshots;
}

/**
 * Rewrites the "WxH pixels" dimensions stated in a label so they match the
 * downscaled image the model receives. Only rewrites when the image was actually
 * downscaled (`scaleFactor` < 1); at factor 1 the label is returned unchanged.
 */
function rewriteStatedDimensions(labelText: string, scaleFactor: number): string {
  if (scaleFactor >= 1) {
    return labelText;
  }
  return labelText.replace(
    /(\d+)\s*x\s*(\d+)(\s*pixels)/gi,
    (_whole, width: string, height: string, suffix: string) => {
      const scaledWidth = Math.round(Number.parseInt(width, 10) * scaleFactor);
      const scaledHeight = Math.round(Number.parseInt(height, 10) * scaleFactor);
      return `${scaledWidth}x${scaledHeight}${suffix}`;
    },
  );
}

/** The OpenAI role for an Anthropic role (anything non-assistant maps to user). */
function toOpenAiRole(anthropicRole: string): "user" | "assistant" {
  return anthropicRole === "assistant" ? "assistant" : "user";
}

/**
 * Builds the OpenAI chat request from the parsed Anthropic request, substituting
 * the pre-downscaled images (consumed in order) and rewriting the stated
 * dimensions to the downscale factor. `modelSlot` is the LM Studio model id to
 * load (the Reasoning Model Slot). The system prompt is the one the request
 * carries, falling back to the Sidecar's canonical prompt when absent.
 */
export function buildOpenAiChatRequest(options: {
  request: ParsedAnthropicChatRequest;
  downscaledScreenshots: DownscaledScreenshot[];
  modelSlot: string;
}): OpenAiChatRequest {
  const { request, downscaledScreenshots, modelSlot } = options;
  // All screenshots share one uniform downscale factor, so the dimension rewrite
  // uses the same factor as the image substitution.
  const scaleFactor = downscaledScreenshots[0]?.scaleFactor ?? 1;

  const messages: OpenAiChatMessage[] = [
    { role: "system", content: request.system ?? CANONICAL_SYSTEM_PROMPT },
  ];

  let nextImageIndex = 0;
  for (const anthropicMessage of request.messages) {
    if (typeof anthropicMessage.content === "string") {
      messages.push({
        role: toOpenAiRole(anthropicMessage.role),
        content: anthropicMessage.content,
      });
      continue;
    }

    const contentParts: OpenAiContentPart[] = [];
    for (const block of anthropicMessage.content) {
      if (isImageBlock(block)) {
        const downscaled = downscaledScreenshots[nextImageIndex];
        nextImageIndex += 1;
        // Fall back to the original bytes if (defensively) no downscaled image was
        // provided for this block, so a mismatch never drops the screenshot.
        const mediaType = downscaled?.mediaType ?? block.source.media_type;
        const base64Data = downscaled?.base64Data ?? block.source.data;
        contentParts.push({
          type: "image_url",
          image_url: { url: `data:${mediaType};base64,${base64Data}` },
        });
      } else {
        contentParts.push({ type: "text", text: rewriteStatedDimensions(block.text, scaleFactor) });
      }
    }

    messages.push({ role: toOpenAiRole(anthropicMessage.role), content: contentParts });
  }

  return {
    model: modelSlot,
    stream: true,
    max_tokens: request.maxTokens ?? 1024,
    messages,
  };
}
