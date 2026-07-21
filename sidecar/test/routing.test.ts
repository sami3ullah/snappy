import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import {
  createRoutingHandlers,
  RoutingConfigStore,
  type ProviderRegistry,
} from "../src/capabilityRouter.js";
import { createCloudProviders } from "../src/providers/cloudProviders.js";
import { createSidecarServer } from "../src/server.js";
import type { SidecarConfig } from "../src/config.js";
import type { UpstreamFetch } from "../src/runtimeGateway.js";
import { DEFAULT_ROUTING_CONFIG, type SnappyRoutingConfig } from "../src/snappyConfig.js";

/**
 * Endpoint Contract integration tests (Seam 1) for the config-driven router.
 *
 * These boot the REAL Sidecar server wired through the router and prove routing
 * follows the config: a `cloud` selection reaches the cloud Provider, a `local`
 * selection (with no local Provider registered yet) answers a clean "not ready"
 * 503 without touching the network, the selected Voice reaches `/tts`, and a
 * config reload reconciles routing live with no restart. The one internal seam -
 * the Provider -> Runtime call - is stubbed via a fake `UpstreamFetch`.
 */

interface RecordedUpstreamCall {
  url: string;
  method: string;
  body: string | null;
}

const CANNED_ANTHROPIC_SSE = [
  `event: content_block_delta`,
  `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Look here [POINT:640,360:the Save button:screen1]"}}`,
  ``,
  `event: message_stop`,
  `data: {"type":"message_stop"}`,
  ``,
  ``,
].join("\n");

const CANNED_TTS_AUDIO_BYTES = Buffer.from([0x49, 0x44, 0x33, 0x04]);

function makeStubUpstreamFetch(): { upstreamFetch: UpstreamFetch; recordedCalls: RecordedUpstreamCall[] } {
  const recordedCalls: RecordedUpstreamCall[] = [];

  const upstreamFetch: UpstreamFetch = async (url, requestInit) => {
    recordedCalls.push({
      url,
      method: requestInit?.method ?? "GET",
      body: typeof requestInit?.body === "string" ? requestInit.body : null,
    });

    if (url.includes("api.anthropic.com")) {
      return new Response(CANNED_ANTHROPIC_SSE, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url.includes("elevenlabs.io")) {
      return new Response(CANNED_TTS_AUDIO_BYTES, {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    }
    if (url.includes("streaming.assemblyai.com")) {
      return new Response(JSON.stringify({ token: "temp-token-abc" }), {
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
  elevenLabsVoiceId: "env-fallback-voice",
};

const serversToCloseAfterEachTest: Server[] = [];

afterEach(async () => {
  while (serversToCloseAfterEachTest.length > 0) {
    const server = serversToCloseAfterEachTest.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// Boots the real Sidecar wired through the router. `getRoutingConfig` is what a
// test varies to drive routing; only cloud Providers are registered, matching
// the cloud-green baseline.
async function boot(
  getRoutingConfig: () => SnappyRoutingConfig,
  upstreamFetch: UpstreamFetch,
): Promise<string> {
  const cloud = createCloudProviders(FULLY_KEYED_CONFIG, upstreamFetch);
  const providers: ProviderRegistry = {
    reasoning: { cloud: cloud.handleChat },
    transcription: { cloud: cloud.handleTranscribeToken },
    speech: { cloud: cloud.handleTextToSpeech },
  };
  const handlers = createRoutingHandlers({ getRoutingConfig, providers });
  const server = createSidecarServer(handlers);
  serversToCloseAfterEachTest.push(server);

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

describe("cloud routing", () => {
  it("routes /chat to the cloud Provider when Reasoning is set to cloud", async () => {
    const { upstreamFetch, recordedCalls } = makeStubUpstreamFetch();
    const baseURL = await boot(() => DEFAULT_ROUTING_CONFIG, upstreamFetch);

    const response = await fetch(`${baseURL}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("[POINT:640,360:the Save button:screen1]");
    expect(recordedCalls[0].url).toContain("api.anthropic.com");
  });

  it("passes the config's selected Voice to /tts", async () => {
    const { upstreamFetch, recordedCalls } = makeStubUpstreamFetch();
    const configWithChosenVoice: SnappyRoutingConfig = {
      ...DEFAULT_ROUTING_CONFIG,
      speech: { provider: "cloud", modelSlot: "eleven_flash_v2_5", voice: "chosen-voice-id" },
    };
    const baseURL = await boot(() => configWithChosenVoice, upstreamFetch);

    const response = await fetch(`${baseURL}/tts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });

    expect(response.status).toBe(200);
    expect(recordedCalls[0].url).toContain("text-to-speech/chosen-voice-id");
  });
});

describe("local routing before a local Provider exists", () => {
  it("answers 503 not-ready for /chat set to local, without calling the Runtime", async () => {
    const { upstreamFetch, recordedCalls } = makeStubUpstreamFetch();
    const localReasoning: SnappyRoutingConfig = {
      ...DEFAULT_ROUTING_CONFIG,
      reasoning: { provider: "local", modelSlot: "qwen3-vl-8b" },
    };
    const baseURL = await boot(() => localReasoning, upstreamFetch);

    const response = await fetch(`${baseURL}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });

    expect(response.status).toBe(503);
    const errorBody = (await response.json()) as { error: string };
    expect(errorBody.error).toContain("reasoning");
    expect(recordedCalls).toHaveLength(0);
  });

  it("answers 503 not-ready for /tts set to local", async () => {
    const { upstreamFetch, recordedCalls } = makeStubUpstreamFetch();
    const localSpeech: SnappyRoutingConfig = {
      ...DEFAULT_ROUTING_CONFIG,
      speech: { provider: "local", modelSlot: "kokoro-82m", voice: "af_heart" },
    };
    const baseURL = await boot(() => localSpeech, upstreamFetch);

    const response = await fetch(`${baseURL}/tts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });

    expect(response.status).toBe(503);
    expect(recordedCalls).toHaveLength(0);
  });
});

describe("reconcile on config change", () => {
  it("routes /chat to the cloud Provider after the config flips local -> cloud", async () => {
    const { upstreamFetch, recordedCalls } = makeStubUpstreamFetch();

    // A mutable holder standing in for the config file the Shell rewrites.
    let liveConfig: SnappyRoutingConfig = {
      ...DEFAULT_ROUTING_CONFIG,
      reasoning: { provider: "local", modelSlot: "qwen3-vl-8b" },
    };
    const baseURL = await boot(() => liveConfig, upstreamFetch);

    const beforeReconcile = await fetch(`${baseURL}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(beforeReconcile.status).toBe(503);

    // The user switches Reasoning back to cloud; routing must follow with no restart.
    liveConfig = { ...liveConfig, reasoning: { provider: "cloud", modelSlot: "claude-sonnet-4-6" } };

    const afterReconcile = await fetch(`${baseURL}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(afterReconcile.status).toBe(200);
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0].url).toContain("api.anthropic.com");
  });
});

describe("RoutingConfigStore", () => {
  it("reloads the config from the file reader and reports desired local Runtimes", () => {
    let fileContents = JSON.stringify({ reasoning: { provider: "cloud", modelSlot: "claude-sonnet-4-6" } });
    const store = new RoutingConfigStore(DEFAULT_ROUTING_CONFIG, "/config.json", () => fileContents);

    expect(store.current().reasoning.provider).toBe("cloud");

    fileContents = JSON.stringify({ reasoning: { provider: "local", modelSlot: "qwen3-vl-8b" } });
    const desiredRuntimes = store.reload();

    expect(store.current().reasoning.provider).toBe("local");
    expect([...desiredRuntimes]).toEqual(["lmStudio"]);
  });
});
