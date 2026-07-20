import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { ProvisioningController, type ProvisioningStatus } from "../src/provisioning/controller.js";
import { ProvisioningOrchestrator } from "../src/provisioning/orchestrator.js";
import { createProvisioningHttpHandlers } from "../src/provisioning/httpHandlers.js";
import { createStatusReporter, type StatusReport } from "../src/statusReporter.js";
import {
  createRoutingHandlers,
  type ProviderRegistry,
} from "../src/capabilityRouter.js";
import { createLocalSpeechProvider } from "../src/providers/localSpeechProvider.js";
import { createCloudProviders } from "../src/providers/cloudProviders.js";
import { createKokoroSpeechEngine } from "../src/runtimes/kokoroSpeechEngine.js";
import { createSidecarServer, type EndpointContractHandlers } from "../src/server.js";
import type { SidecarConfig } from "../src/config.js";
import type { ProvisionableRuntime } from "../src/provisioning/manifest.js";
import { DEFAULT_ROUTING_CONFIG, type SnappyRoutingConfig } from "../src/snappyConfig.js";
import { makeFakeGateways, sha256Hex } from "./provisioningFakes.js";

/**
 * Seam-3 + HTTP tests for the Provisioning surface: the real Sidecar server driving
 * the real controller/orchestrator, with the network/filesystem/etc. stubbed. Also
 * covers the readiness loop - `GET /status` reports local Speech "not ready" until
 * the Kokoro weights provision and verify (ADR-0009).
 */

const MODELS_DIR = "/appsupport/Snappy/models";
const KOKORO_BODY = new Uint8Array([5, 6, 7, 8, 9]);

const TEST_MANIFEST: ProvisionableRuntime[] = [
  {
    id: "kokoro",
    displayName: "Speech",
    requiresLmStudioApp: false,
    artifacts: [
      {
        id: "kokoro-82m-onnx",
        displayName: "Kokoro",
        relativePath: "kokoro/kokoro.onnx",
        url: "https://models.snappy.local/kokoro.onnx",
        sha256: sha256Hex(KOKORO_BODY),
        sizeBytes: KOKORO_BODY.byteLength,
        version: "1.0",
      },
    ],
  },
];

const LOCAL_SPEECH_CONFIG: SnappyRoutingConfig = {
  ...DEFAULT_ROUTING_CONFIG,
  speech: { provider: "local", modelSlot: "kokoro-82m", voice: "am_michael" },
};

const serversToClose: Server[] = [];
const controllersToDrain: ProvisioningController[] = [];

afterEach(async () => {
  // Let any in-flight run settle so it doesn't leak into the next test.
  for (const controller of controllersToDrain.splice(0)) {
    await controller.awaitCurrentRun();
  }
  while (serversToClose.length > 0) {
    await new Promise<void>((resolve) => serversToClose.pop()!.close(() => resolve()));
  }
});

function boot(options?: { networkOnline?: boolean }): {
  baseURL: Promise<string>;
  controller: ProvisioningController;
} {
  const fakes = makeFakeGateways();
  fakes.download.setBody("https://models.snappy.local/kokoro.onnx", KOKORO_BODY);
  if (options?.networkOnline === false) {
    fakes.network.online = false;
  }

  const orchestrator = new ProvisioningOrchestrator({
    gateways: fakes.gateways,
    modelsDirectoryPath: MODELS_DIR,
    manifest: TEST_MANIFEST,
  });
  const controller = new ProvisioningController(orchestrator, TEST_MANIFEST);
  controllersToDrain.push(controller);

  const config: SidecarConfig = { port: 0 };
  const cloud = createCloudProviders(config, async () => new Response("", { status: 200 }));
  const engine = createKokoroSpeechEngine(() => controller.isRuntimeReady("kokoro"));
  const providers: ProviderRegistry = {
    reasoning: { cloud: cloud.handleChat },
    transcription: { cloud: cloud.handleTranscribeToken },
    speech: { cloud: cloud.handleTextToSpeech, local: createLocalSpeechProvider(engine) },
  };
  const routeHandlers = createRoutingHandlers({
    getRoutingConfig: () => LOCAL_SPEECH_CONFIG,
    providers,
  });
  const reportStatus = createStatusReporter({
    getRoutingConfig: () => LOCAL_SPEECH_CONFIG,
    config,
    isLocalSpeechReady: () => controller.isRuntimeReady("kokoro"),
    isLocalTranscriptionReady: () => false,
  });
  const handlers: EndpointContractHandlers = {
    ...routeHandlers,
    reportStatus,
    handleTranscribe: () => Promise.resolve(new Response("{}", { status: 200 })),
    ...createProvisioningHttpHandlers(controller, TEST_MANIFEST),
  };

  const server = createSidecarServer(handlers);
  serversToClose.push(server);
  const baseURL = new Promise<string>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
  return { baseURL, controller };
}

// Polls /provision-status until the run leaves the "running" phase.
async function waitForProvisioningToSettle(baseURL: string, controller: ProvisioningController): Promise<ProvisioningStatus> {
  await controller.awaitCurrentRun();
  return (await (await fetch(`${baseURL}/provision-status`)).json()) as ProvisioningStatus;
}

describe("POST /provision", () => {
  it("starts a run (202) and provisions to success, flipping /status to ready", async () => {
    const { baseURL: baseURLPromise, controller } = boot();
    const baseURL = await baseURLPromise;

    // Before provisioning: local Speech is not ready.
    const before = (await (await fetch(`${baseURL}/status`)).json()) as StatusReport;
    expect(before.speech).toMatchObject({ provider: "local", ready: false });

    const startResponse = await fetch(`${baseURL}/provision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runtimes: ["kokoro"] }),
    });
    expect(startResponse.status).toBe(202);

    const settled = await waitForProvisioningToSettle(baseURL, controller);
    expect(settled.phase).toBe("succeeded");
    expect(settled.downloadedBytes).toBe(KOKORO_BODY.byteLength);
    expect(settled.totalBytes).toBe(KOKORO_BODY.byteLength);

    // After provisioning: local Speech reports ready (weights verified).
    const after = (await (await fetch(`${baseURL}/status`)).json()) as StatusReport;
    expect(after.speech).toMatchObject({ provider: "local", ready: true });
  });

  it("reports the preflight failure when offline", async () => {
    const { baseURL: baseURLPromise, controller } = boot({ networkOnline: false });
    const baseURL = await baseURLPromise;

    await fetch(`${baseURL}/provision`, { method: "POST" });
    const settled = await waitForProvisioningToSettle(baseURL, controller);

    expect(settled.phase).toBe("failed");
    expect(settled.preflightFailure?.reason).toBe("network-unavailable");
  });
});

describe("GET /provision-status", () => {
  it("is idle before any run is started", async () => {
    const { baseURL: baseURLPromise } = boot();
    const baseURL = await baseURLPromise;

    const status = (await (await fetch(`${baseURL}/provision-status`)).json()) as ProvisioningStatus;
    expect(status.phase).toBe("idle");
  });
});

describe("POST /provision-cancel", () => {
  it("is accepted and returns the current status", async () => {
    const { baseURL: baseURLPromise } = boot();
    const baseURL = await baseURLPromise;

    const response = await fetch(`${baseURL}/provision-cancel`, { method: "POST" });
    expect(response.status).toBe(200);
    const status = (await response.json()) as ProvisioningStatus;
    expect(status).toHaveProperty("phase");
  });
});
