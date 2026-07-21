import { describe, expect, it } from "vitest";

import {
  buildOpenAiChatRequest,
  extractScreenshots,
  parseAnthropicChatRequest,
} from "../src/reasoning/anthropicToOpenAiTranslation.js";
import { CANONICAL_SYSTEM_PROMPT } from "../src/reasoning/canonicalSystemPrompt.js";
import type { DownscaledScreenshot, OpenAiContentPart } from "../src/runtimes/lmStudioReasoning.js";

/**
 * Unit tests for the Anthropic -> OpenAI request translation: the transport
 * adaptation that lets the local Reasoning path feed the Shell's Claude-shaped
 * request to LM Studio's OpenAI-compatible endpoint, including the downscale
 * substitution and stated-dimension rewrite.
 */

/** A representative Shell request: history, a screenshot with a dimensioned label, and the question. */
const SAMPLE_REQUEST = JSON.stringify({
  model: "claude-sonnet-4-6",
  max_tokens: 1024,
  stream: true,
  system: "persona and point grammar",
  messages: [
    { role: "user", content: "earlier question" },
    { role: "assistant", content: "earlier answer" },
    {
      role: "user",
      content: [
        {
          type: "image",
          source: { type: "base64", media_type: "image/jpeg", data: "ORIGINALBYTES" },
        },
        { type: "text", text: "primary focus (image dimensions: 1280x800 pixels)" },
        { type: "text", text: "how do i save this file?" },
      ],
    },
  ],
});

describe("parseAnthropicChatRequest / extractScreenshots", () => {
  it("pulls out system, messages, and the screenshots in order", () => {
    const parsed = parseAnthropicChatRequest(SAMPLE_REQUEST);
    expect(parsed.system).toBe("persona and point grammar");
    expect(parsed.messages).toHaveLength(3);

    const screenshots = extractScreenshots(parsed);
    expect(screenshots).toEqual([{ base64Data: "ORIGINALBYTES", mediaType: "image/jpeg" }]);
  });

  it("throws on a body with no messages array", () => {
    expect(() => parseAnthropicChatRequest(JSON.stringify({ system: "x" }))).toThrow();
  });
});

describe("buildOpenAiChatRequest", () => {
  it("maps system, history, and the current turn into OpenAI shape", () => {
    const parsed = parseAnthropicChatRequest(SAMPLE_REQUEST);
    const downscaled: DownscaledScreenshot[] = [
      { base64Data: "SMALLBYTES", mediaType: "image/jpeg", scaleFactor: 0.5 },
    ];

    const openAiRequest = buildOpenAiChatRequest({
      request: parsed,
      downscaledScreenshots: downscaled,
      modelSlot: "qwen3-vl-8b",
    });

    expect(openAiRequest.model).toBe("qwen3-vl-8b");
    expect(openAiRequest.stream).toBe(true);
    expect(openAiRequest.messages[0]).toEqual({ role: "system", content: "persona and point grammar" });
    // Conversation history carries through as plain-string messages.
    expect(openAiRequest.messages[1]).toEqual({ role: "user", content: "earlier question" });
    expect(openAiRequest.messages[2]).toEqual({ role: "assistant", content: "earlier answer" });
  });

  it("substitutes the downscaled image as a data URL and rewrites the stated dimensions", () => {
    const parsed = parseAnthropicChatRequest(SAMPLE_REQUEST);
    const downscaled: DownscaledScreenshot[] = [
      { base64Data: "SMALLBYTES", mediaType: "image/jpeg", scaleFactor: 0.5 },
    ];

    const openAiRequest = buildOpenAiChatRequest({
      request: parsed,
      downscaledScreenshots: downscaled,
      modelSlot: "qwen3-vl-8b",
    });

    const currentTurn = openAiRequest.messages[3];
    const parts = currentTurn.content as OpenAiContentPart[];
    expect(parts[0]).toEqual({
      type: "image_url",
      image_url: { url: "data:image/jpeg;base64,SMALLBYTES" },
    });
    // The label's dimensions are halved to match the downscaled image the model sees.
    expect(parts[1]).toEqual({
      type: "text",
      text: "primary focus (image dimensions: 640x400 pixels)",
    });
    expect(parts[2]).toEqual({ type: "text", text: "how do i save this file?" });
  });

  it("leaves stated dimensions unchanged when no downscaling was applied", () => {
    const parsed = parseAnthropicChatRequest(SAMPLE_REQUEST);
    const downscaled: DownscaledScreenshot[] = [
      { base64Data: "ORIGINALBYTES", mediaType: "image/jpeg", scaleFactor: 1 },
    ];

    const openAiRequest = buildOpenAiChatRequest({
      request: parsed,
      downscaledScreenshots: downscaled,
      modelSlot: "qwen3-vl-8b",
    });

    const parts = openAiRequest.messages[3].content as OpenAiContentPart[];
    expect(parts[1]).toEqual({
      type: "text",
      text: "primary focus (image dimensions: 1280x800 pixels)",
    });
  });

  it("falls back to the Sidecar's canonical prompt when the request omits system", () => {
    const parsed = parseAnthropicChatRequest(
      JSON.stringify({ stream: true, messages: [{ role: "user", content: "hi" }] }),
    );
    const openAiRequest = buildOpenAiChatRequest({
      request: parsed,
      downscaledScreenshots: [],
      modelSlot: "qwen3-vl-8b",
    });
    expect(openAiRequest.messages[0]).toEqual({ role: "system", content: CANONICAL_SYSTEM_PROMPT });
  });
});
