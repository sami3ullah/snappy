import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { createCloudProviders } from "../src/providers/cloudProviders.js";
import { createSidecarServer } from "../src/server.js";
import type { SidecarConfig } from "../src/config.js";
import type { UpstreamFetch } from "../src/runtimeGateway.js";

/**
 * These are the Endpoint Contract integration tests (Seam 1 in the spec).
 *
 * They boot the REAL Sidecar HTTP server with a given config and fire REAL
 * HTTP requests at `/chat`, `/tts`, and `/transcribe-token`. The one internal
 * seam - the Provider -> Runtime call - is stubbed: instead of reaching the real
 * cloud APIs, a fake `UpstreamFetch` returns canned upstream responses. This
 * keeps the tests deterministic and free of real API keys while still exercising
 * the actual porting logic (header wiring, status forwarding, SSE pass-through).
 */

// A recorded outbound call the Sidecar made to its (stubbed) Runtime.
interface RecordedUpstreamCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

// Canned Anthropic-style SSE stream carrying a text answer that embeds a Point
// Tag, exactly as clicky's Swift parser expects to consume it.
const CANNED_ANTHROPIC_SSE = [
  `event: message_start`,
  `data: {"type":"message_start","message":{"id":"msg_1","role":"assistant"}}`,
  ``,
  `event: content_block_delta`,
  `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Look here "}}`,
  ``,
  `event: content_block_delta`,
  `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"[POINT:640,360:the Save button:screen1]"}}`,
  ``,
  `event: message_stop`,
  `data: {"type":"message_stop"}`,
  ``,
  ``,
].join("\n");

const CANNED_TTS_AUDIO_BYTES = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x11, 0x22]);
const CANNED_ASSEMBLYAI_TOKEN_JSON = JSON.stringify({ token: "temp-token-abc", expires_in_seconds: 480 });

// Builds a fake Runtime boundary that records every call and returns canned
// responses routed by upstream host. Optional overrides let a test force a
// specific upstream status/body (e.g. to prove error forwarding).
function makeStubUpstreamFetch(options?: {
  anthropicStatus?: number;
  anthropicBody?: string;
}): { upstreamFetch: UpstreamFetch; recordedCalls: RecordedUpstreamCall[] } {
  const recordedCalls: RecordedUpstreamCall[] = [];

  const upstreamFetch: UpstreamFetch = async (url, requestInit) => {
    const headerRecord: Record<string, string> = {};
    const headers = new Headers(requestInit?.headers);
    headers.forEach((value, key) => {
      headerRecord[key] = value;
    });

    recordedCalls.push({
      url,
      method: requestInit?.method ?? "GET",
      headers: headerRecord,
      body: typeof requestInit?.body === "string" ? requestInit.body : null,
    });

    if (url.includes("api.anthropic.com")) {
      const status = options?.anthropicStatus ?? 200;
      const body = options?.anthropicBody ?? CANNED_ANTHROPIC_SSE;
      return new Response(body, {
        status,
        headers: { "content-type": status === 200 ? "text/event-stream" : "application/json" },
      });
    }

    if (url.includes("elevenlabs.io")) {
      return new Response(CANNED_TTS_AUDIO_BYTES, {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    }

    if (url.includes("streaming.assemblyai.com")) {
      return new Response(CANNED_ASSEMBLYAI_TOKEN_JSON, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    throw new Error(`Unexpected upstream URL in test stub: ${url}`);
  };

  return { upstreamFetch, recordedCalls };
}

const FULLY_KEYED_CONFIG: SidecarConfig = {
  port: 0,
  anthropicApiKey: "test-anthropic-key",
  assemblyAiApiKey: "test-assemblyai-key",
  elevenLabsApiKey: "test-elevenlabs-key",
  elevenLabsVoiceId: "test-voice-id",
};

const serversToCloseAfterEachTest: Server[] = [];

afterEach(async () => {
  while (serversToCloseAfterEachTest.length > 0) {
    const server = serversToCloseAfterEachTest.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// Boots the real Sidecar on an ephemeral port, registers it for teardown after
// the test, and hands back its base URL to fire real HTTP requests at.
async function boot(config: SidecarConfig, upstreamFetch: UpstreamFetch): Promise<string> {
  const handlers = createCloudProviders(config, upstreamFetch);
  const server = createSidecarServer(handlers);
  serversToCloseAfterEachTest.push(server);

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

describe("/chat", () => {
  it("streams the canonical SSE shape the Swift parser consumes, Point Tag included", async () => {
    const { upstreamFetch } = makeStubUpstreamFetch();
    const baseURL = await boot(FULLY_KEYED_CONFIG, upstreamFetch);

    const response = await fetch(`${baseURL}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, system: "persona", messages: [] }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const streamedText = await response.text();
    expect(streamedText).toContain(`"type":"content_block_delta"`);
    expect(streamedText).toContain(`"type":"text_delta"`);
    expect(streamedText).toContain("[POINT:640,360:the Save button:screen1]");
  });

  it("forwards the request body verbatim and authenticates with the Anthropic key", async () => {
    const { upstreamFetch, recordedCalls } = makeStubUpstreamFetch();
    const baseURL = await boot(FULLY_KEYED_CONFIG, upstreamFetch);

    const requestBody = JSON.stringify({ model: "claude-opus-4-6", stream: true, messages: [{ role: "user", content: "hi" }] });
    await fetch(`${baseURL}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: requestBody,
    });

    expect(recordedCalls).toHaveLength(1);
    const [call] = recordedCalls;
    expect(call.url).toContain("api.anthropic.com/v1/messages");
    expect(call.method).toBe("POST");
    expect(call.headers["x-api-key"]).toBe("test-anthropic-key");
    expect(call.headers["anthropic-version"]).toBe("2023-06-01");
    expect(call.body).toBe(requestBody);
  });

  it("forwards a non-2xx upstream status and error body to the Shell", async () => {
    const { upstreamFetch } = makeStubUpstreamFetch({
      anthropicStatus: 401,
      anthropicBody: JSON.stringify({ error: { message: "invalid key" } }),
    });
    const baseURL = await boot(FULLY_KEYED_CONFIG, upstreamFetch);

    const response = await fetch(`${baseURL}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });

    expect(response.status).toBe(401);
    const errorText = await response.text();
    expect(errorText).toContain("invalid key");
  });

  it("returns 503 without ever calling the Runtime when the Anthropic key is absent", async () => {
    const { upstreamFetch, recordedCalls } = makeStubUpstreamFetch();
    const configWithoutAnthropicKey: SidecarConfig = { ...FULLY_KEYED_CONFIG, anthropicApiKey: undefined };
    const baseURL = await boot(configWithoutAnthropicKey, upstreamFetch);

    const response = await fetch(`${baseURL}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });

    expect(response.status).toBe(503);
    expect(recordedCalls).toHaveLength(0);
  });
});

describe("/tts", () => {
  it("returns audio for the selected Voice, forwarding the request body", async () => {
    const { upstreamFetch, recordedCalls } = makeStubUpstreamFetch();
    const baseURL = await boot(FULLY_KEYED_CONFIG, upstreamFetch);

    const requestBody = JSON.stringify({ text: "Hello there", model_id: "eleven_flash_v2_5" });
    const response = await fetch(`${baseURL}/tts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: requestBody,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("audio/mpeg");

    const audioBytes = Buffer.from(await response.arrayBuffer());
    expect(audioBytes.equals(CANNED_TTS_AUDIO_BYTES)).toBe(true);

    expect(recordedCalls).toHaveLength(1);
    const [call] = recordedCalls;
    expect(call.url).toContain("api.elevenlabs.io/v1/text-to-speech/test-voice-id");
    expect(call.headers["xi-api-key"]).toBe("test-elevenlabs-key");
    expect(call.body).toBe(requestBody);
  });

  it("returns 503 without calling the Runtime when the ElevenLabs key is absent", async () => {
    const { upstreamFetch, recordedCalls } = makeStubUpstreamFetch();
    const configWithoutElevenLabsKey: SidecarConfig = { ...FULLY_KEYED_CONFIG, elevenLabsApiKey: undefined };
    const baseURL = await boot(configWithoutElevenLabsKey, upstreamFetch);

    const response = await fetch(`${baseURL}/tts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });

    expect(response.status).toBe(503);
    expect(recordedCalls).toHaveLength(0);
  });
});

describe("/transcribe-token", () => {
  it("brokers a short-lived AssemblyAI token as JSON", async () => {
    const { upstreamFetch, recordedCalls } = makeStubUpstreamFetch();
    const baseURL = await boot(FULLY_KEYED_CONFIG, upstreamFetch);

    const response = await fetch(`${baseURL}/transcribe-token`, { method: "POST" });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");

    const tokenPayload = (await response.json()) as { token: string };
    expect(tokenPayload.token).toBe("temp-token-abc");

    expect(recordedCalls).toHaveLength(1);
    const [call] = recordedCalls;
    expect(call.url).toContain("streaming.assemblyai.com/v3/token");
    expect(call.headers["authorization"]).toBe("test-assemblyai-key");
  });

  it("returns 503 without calling the Runtime when the AssemblyAI key is absent", async () => {
    const { upstreamFetch, recordedCalls } = makeStubUpstreamFetch();
    const configWithoutAssemblyAiKey: SidecarConfig = { ...FULLY_KEYED_CONFIG, assemblyAiApiKey: undefined };
    const baseURL = await boot(configWithoutAssemblyAiKey, upstreamFetch);

    const response = await fetch(`${baseURL}/transcribe-token`, { method: "POST" });

    expect(response.status).toBe(503);
    expect(recordedCalls).toHaveLength(0);
  });
});

describe("routing", () => {
  it("rejects non-POST requests with 405", async () => {
    const { upstreamFetch } = makeStubUpstreamFetch();
    const baseURL = await boot(FULLY_KEYED_CONFIG, upstreamFetch);

    const response = await fetch(`${baseURL}/chat`, { method: "GET" });
    expect(response.status).toBe(405);
  });

  it("returns 404 for an unknown route", async () => {
    const { upstreamFetch } = makeStubUpstreamFetch();
    const baseURL = await boot(FULLY_KEYED_CONFIG, upstreamFetch);

    const response = await fetch(`${baseURL}/does-not-exist`, { method: "POST" });
    expect(response.status).toBe(404);
  });
});
