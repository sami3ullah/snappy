import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { createLocalReasoningProvider } from "../src/providers/localReasoningProvider.js";
import { createRoutingHandlers, type ProviderRegistry } from "../src/capabilityRouter.js";
import { createSidecarServer, type EndpointContractHandlers } from "../src/server.js";
import { DEFAULT_ROUTING_CONFIG, type SnappyRoutingConfig } from "../src/snappyConfig.js";
import type {
  DownscaleScreenshot,
  OpenAiChatRequest,
  OpenAiContentPart,
  StreamChatCompletion,
} from "../src/runtimes/lmStudioReasoning.js";

/**
 * Endpoint Contract tests (Seam 1) for the local Reasoning path (ADR-0002/0007).
 * The two Provider -> Runtime seams - the LM Studio completion stream and the
 * screenshot downscale - are stubbed, so `/chat` behaviour is exercised without a
 * running LM Studio, model weights, or a real image resize. These prove the local
 * path emits the canonical SSE the Shell expects, repairs and remaps Point Tags,
 * and is gated on Runtime readiness.
 */

/** An OpenAI streaming content-delta SSE line. */
function contentDelta(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
}

/** Builds a ReadableStream emitting the given OpenAI SSE lines then [DONE]. */
function cannedOpenAiStream(lines: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const payload = [...lines, "data: [DONE]\n\n"];
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= payload.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(payload[index]));
      index += 1;
    },
  });
}

/** A downscale stub that halves each screenshot (scaleFactor 0.5). */
const halvingDownscale: DownscaleScreenshot = async (screenshot) => ({
  base64Data: `SMALL(${screenshot.base64Data})`,
  mediaType: screenshot.mediaType,
  scaleFactor: 0.5,
});

/** Extracts the concatenated answer text from a canonical Anthropic SSE string. */
function extractDeltaText(canonicalSse: string): string {
  let text = "";
  for (const line of canonicalSse.split("\n")) {
    if (!line.startsWith("data:")) {
      continue;
    }
    try {
      const parsed = JSON.parse(line.slice("data:".length).trim()) as {
        type?: string;
        delta?: { type?: string; text?: string };
      };
      if (parsed.type === "content_block_delta" && parsed.delta?.type === "text_delta") {
        text += parsed.delta.text ?? "";
      }
    } catch {
      // ignore non-JSON data lines
    }
  }
  return text;
}

const serversToClose: Server[] = [];
afterEach(async () => {
  while (serversToClose.length > 0) {
    await new Promise<void>((resolve) => serversToClose.pop()!.close(() => resolve()));
  }
});

/** Boots the real Sidecar with reasoning routed local through the config-driven router. */
async function boot(options: {
  isRuntimeReady: () => boolean;
  streamChatCompletion: StreamChatCompletion;
  downscaleScreenshot?: DownscaleScreenshot;
}): Promise<string> {
  const routingConfig: SnappyRoutingConfig = {
    ...DEFAULT_ROUTING_CONFIG,
    reasoning: { provider: "local", modelSlot: "qwen3-vl-8b" },
  };

  const providers: ProviderRegistry = {
    reasoning: {
      local: createLocalReasoningProvider({
        isRuntimeReady: options.isRuntimeReady,
        streamChatCompletion: options.streamChatCompletion,
        downscaleScreenshot: options.downscaleScreenshot ?? halvingDownscale,
        getModelSlot: () => routingConfig.reasoning.modelSlot,
      }),
    },
    transcription: {},
    speech: {},
  };

  const routeHandlers = createRoutingHandlers({ getRoutingConfig: () => routingConfig, providers });
  const stub = () => Promise.resolve(new Response("{}", { status: 200 }));
  const handlers: EndpointContractHandlers = {
    ...routeHandlers,
    handleTranscribe: stub,
    reportStatus: stub,
    startProvisioning: stub,
    reportProvisioningStatus: stub,
    cancelProvisioning: stub,
  };
  const server = createSidecarServer(handlers);
  serversToClose.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A representative Shell request with one dimensioned screenshot. */
function chatRequestBody(): string {
  return JSON.stringify({
    model: "claude-sonnet-4-6",
    max_tokens: 1024,
    stream: true,
    system: "persona and grammar",
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "BYTES" } },
          { type: "text", text: "primary focus (image dimensions: 1280x800 pixels)" },
          { type: "text", text: "how do i save?" },
        ],
      },
    ],
  });
}

describe("POST /chat routed to local Reasoning", () => {
  it("streams the canonical SSE shape the Swift parser consumes", async () => {
    const baseURL = await boot({
      isRuntimeReady: () => true,
      streamChatCompletion: async () =>
        cannedOpenAiStream([contentDelta("you can save from the file menu.")]),
    });

    const response = await fetch(`${baseURL}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chatRequestBody(),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const canonical = await response.text();
    expect(canonical).toContain(`"type":"content_block_delta"`);
    expect(canonical).toContain(`"type":"text_delta"`);
    expect(extractDeltaText(canonical)).toBe("you can save from the file menu.");
  });

  it("builds an OpenAI request with the downscaled image, config Model Slot, and canonical system prompt", async () => {
    let capturedRequest: OpenAiChatRequest | undefined;
    const baseURL = await boot({
      isRuntimeReady: () => true,
      streamChatCompletion: async (request) => {
        capturedRequest = request;
        return cannedOpenAiStream([contentDelta("ok.")]);
      },
    });

    await fetch(`${baseURL}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chatRequestBody(),
    });

    expect(capturedRequest).toBeDefined();
    expect(capturedRequest!.model).toBe("qwen3-vl-8b");
    expect(capturedRequest!.messages[0]).toEqual({ role: "system", content: "persona and grammar" });
    const parts = capturedRequest!.messages[1].content as OpenAiContentPart[];
    expect(parts[0]).toEqual({
      type: "image_url",
      image_url: { url: "data:image/jpeg;base64,SMALL(BYTES)" },
    });
    // The downscale (0.5) is reflected in the stated dimensions the model is told about.
    expect(parts[1]).toEqual({ type: "text", text: "primary focus (image dimensions: 640x400 pixels)" });
  });

  it("repairs a malformed Point Tag and remaps its downscaled coordinates to real screen space", async () => {
    const baseURL = await boot({
      isRuntimeReady: () => true,
      streamChatCompletion: async () =>
        cannedOpenAiStream([
          contentDelta("that's the save button. "),
          // Sloppy tag in downscaled (half) space: 320,180 -> real 640,360.
          contentDelta("[ point : 320 , 180 - save button : screen1 ]"),
        ]),
    });

    const response = await fetch(`${baseURL}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chatRequestBody(),
    });

    const canonical = await response.text();
    expect(extractDeltaText(canonical)).toBe(
      "that's the save button. [POINT:640,360:save button:screen1]",
    );
  });

  it("produces the same canonical tag output the cloud path would, from identical content", async () => {
    // No downscaling here (identity), and the model emits the exact canonical tag,
    // so the Shell cannot tell local Qwen from cloud Claude.
    const baseURL = await boot({
      isRuntimeReady: () => true,
      downscaleScreenshot: async (screenshot) => ({ ...screenshot, scaleFactor: 1 }),
      streamChatCompletion: async () =>
        cannedOpenAiStream([contentDelta("see that menu? [POINT:285,11:source control]")]),
    });

    const response = await fetch(`${baseURL}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chatRequestBody(),
    });

    expect(extractDeltaText(await response.text())).toBe(
      "see that menu? [POINT:285,11:source control]",
    );
  });

  it("returns 503 without calling the Runtime when LM Studio is not ready", async () => {
    let streamCalls = 0;
    const baseURL = await boot({
      isRuntimeReady: () => false,
      streamChatCompletion: async () => {
        streamCalls += 1;
        return cannedOpenAiStream([contentDelta("should not happen")]);
      },
    });

    const response = await fetch(`${baseURL}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: chatRequestBody(),
    });

    expect(response.status).toBe(503);
    expect(streamCalls).toBe(0);
  });
});
