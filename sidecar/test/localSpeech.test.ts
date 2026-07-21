import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import {
  createRoutingHandlers,
  type ProviderRegistry,
} from "../src/capabilityRouter.js";
import { createCloudProviders } from "../src/providers/cloudProviders.js";
import { createLocalSpeechProvider } from "../src/providers/localSpeechProvider.js";
import {
  createDeferredKokoroSpeechEngine,
  DEFAULT_KOKORO_VOICE,
  type KokoroSpeechEngine,
  type SpeechSynthesisRequest,
} from "../src/runtimes/kokoroSpeechEngine.js";
import { createStatusReporter, type StatusReport } from "../src/statusReporter.js";
import { createSidecarServer, type EndpointContractHandlers } from "../src/server.js";
import type { SidecarConfig } from "../src/config.js";
import type { UpstreamFetch } from "../src/runtimeGateway.js";
import { DEFAULT_ROUTING_CONFIG, type SnappyRoutingConfig } from "../src/snappyConfig.js";

/**
 * Endpoint Contract tests (Seam 1) for the local Speech Provider (Kokoro). The
 * Provider -> Runtime seam (the in-process ONNX call) is stubbed with a fake
 * engine, exactly as the spec's test strategy prescribes, so `/tts` behaviour is
 * exercised without shipping model weights.
 */

const CANNED_KOKORO_WAV = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x11]); // "RIFF.."

// A stub Kokoro engine that is ready and records what it was asked to synthesize.
function makeReadyStubEngine(): { engine: KokoroSpeechEngine; calls: SpeechSynthesisRequest[] } {
  const calls: SpeechSynthesisRequest[] = [];
  const engine: KokoroSpeechEngine = {
    isReady: () => true,
    synthesize: async (request) => {
      calls.push(request);
      return { audio: new Uint8Array(CANNED_KOKORO_WAV), contentType: "audio/wav" };
    },
  };
  return { engine, calls };
}

// A never-called upstream fetch: local Speech must not touch the network.
const failingUpstreamFetch: UpstreamFetch = async () => {
  throw new Error("local Speech must not reach any cloud Runtime");
};

const NO_KEYS_CONFIG: SidecarConfig = { port: 0 };

const serversToClose: Server[] = [];
afterEach(async () => {
  while (serversToClose.length > 0) {
    const server = serversToClose.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function boot(options: {
  routingConfig: SnappyRoutingConfig;
  engine: KokoroSpeechEngine;
  config?: SidecarConfig;
}): Promise<string> {
  const config = options.config ?? NO_KEYS_CONFIG;
  const cloud = createCloudProviders(config, failingUpstreamFetch);
  const providers: ProviderRegistry = {
    reasoning: { cloud: cloud.handleChat },
    transcription: { cloud: cloud.handleTranscribeToken },
    speech: { cloud: cloud.handleTextToSpeech, local: createLocalSpeechProvider(options.engine) },
  };
  const routeHandlers = createRoutingHandlers({
    getRoutingConfig: () => options.routingConfig,
    providers,
  });
  const reportStatus = createStatusReporter({
    getRoutingConfig: () => options.routingConfig,
    config,
    // Mirror the engine's readiness so the status tests still exercise both states.
    isLocalSpeechReady: () => options.engine.isReady(),
    isLocalTranscriptionReady: () => false,
  });
  const handlers: EndpointContractHandlers = {
    ...routeHandlers,
    reportStatus,
    // These tests don't drive local Transcription or Provisioning; stub them.
    handleTranscribe: () => Promise.resolve(new Response("{}", { status: 200 })),
    startProvisioning: () => Promise.resolve(new Response("{}", { status: 202 })),
    reportProvisioningStatus: () => Promise.resolve(new Response("{}", { status: 200 })),
    cancelProvisioning: () => Promise.resolve(new Response("{}", { status: 200 })),
  };
  const server = createSidecarServer(handlers);
  serversToClose.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const LOCAL_SPEECH_CONFIG: SnappyRoutingConfig = {
  ...DEFAULT_ROUTING_CONFIG,
  speech: { provider: "local", modelSlot: "kokoro-82m", voice: "am_michael" },
};

describe("local /tts with no API key", () => {
  it("synthesizes on-device and returns audio, honoring the selected Voice", async () => {
    const { engine, calls } = makeReadyStubEngine();
    const baseURL = await boot({ routingConfig: LOCAL_SPEECH_CONFIG, engine });

    const response = await fetch(`${baseURL}/tts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Hello from Kokoro" }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("audio/wav");
    const audioBytes = Buffer.from(await response.arrayBuffer());
    expect(audioBytes.equals(CANNED_KOKORO_WAV)).toBe(true);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ text: "Hello from Kokoro", voice: "am_michael" });
  });

  it("falls back to the default Voice when the configured Voice is unknown", async () => {
    const { engine, calls } = makeReadyStubEngine();
    const configWithUnknownVoice: SnappyRoutingConfig = {
      ...DEFAULT_ROUTING_CONFIG,
      speech: { provider: "local", modelSlot: "kokoro-82m", voice: "not_a_real_voice" },
    };
    const baseURL = await boot({ routingConfig: configWithUnknownVoice, engine });

    await fetch(`${baseURL}/tts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });

    expect(calls[0].voice).toBe(DEFAULT_KOKORO_VOICE);
  });

  it("returns 400 when there is no text to synthesize", async () => {
    const { engine, calls } = makeReadyStubEngine();
    const baseURL = await boot({ routingConfig: LOCAL_SPEECH_CONFIG, engine });

    const response = await fetch(`${baseURL}/tts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "   " }),
    });

    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe("local /tts when the Runtime is not ready", () => {
  it("returns 503 without attempting synthesis (deferred engine, no weights yet)", async () => {
    const baseURL = await boot({
      routingConfig: LOCAL_SPEECH_CONFIG,
      engine: createDeferredKokoroSpeechEngine(),
    });

    const response = await fetch(`${baseURL}/tts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });

    expect(response.status).toBe(503);
  });
});

describe("GET /status", () => {
  it("reports local Speech as not ready when the Kokoro Runtime has no weights", async () => {
    const baseURL = await boot({
      routingConfig: LOCAL_SPEECH_CONFIG,
      engine: createDeferredKokoroSpeechEngine(),
    });

    const response = await fetch(`${baseURL}/status`);
    expect(response.status).toBe(200);
    const report = (await response.json()) as StatusReport;
    expect(report.speech.provider).toBe("local");
    expect(report.speech.ready).toBe(false);
    expect(report.speech.detail).toBeTruthy();
  });

  it("reports local Speech as ready when the Kokoro Runtime is loaded", async () => {
    const { engine } = makeReadyStubEngine();
    const baseURL = await boot({ routingConfig: LOCAL_SPEECH_CONFIG, engine });

    const report = (await (await fetch(`${baseURL}/status`)).json()) as StatusReport;
    expect(report.speech).toEqual({ provider: "local", ready: true });
  });

  it("reports a cloud Capability as not ready when its key is absent", async () => {
    const { engine } = makeReadyStubEngine();
    // All-cloud defaults, but NO_KEYS_CONFIG has no keys.
    const baseURL = await boot({ routingConfig: DEFAULT_ROUTING_CONFIG, engine });

    const report = (await (await fetch(`${baseURL}/status`)).json()) as StatusReport;
    expect(report.reasoning).toEqual({
      provider: "cloud",
      ready: false,
      detail: "Anthropic API key is not configured",
    });
  });

  it("rejects a non-GET /status with 405", async () => {
    const { engine } = makeReadyStubEngine();
    const baseURL = await boot({ routingConfig: LOCAL_SPEECH_CONFIG, engine });

    const response = await fetch(`${baseURL}/status`, { method: "POST" });
    expect(response.status).toBe(405);
  });
});
