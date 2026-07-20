import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { ProvisioningController, type ProvisioningStatus } from "../src/provisioning/controller.js";
import { ProvisioningOrchestrator } from "../src/provisioning/orchestrator.js";
import { createProvisioningHttpHandlers } from "../src/provisioning/httpHandlers.js";
import { createModelUpdateHttpHandlers } from "../src/provisioning/modelUpdateHttpHandlers.js";
import { InstalledPinStore } from "../src/provisioning/pinStore.js";
import type { CatalogModelUpdate } from "../src/provisioning/updateCatalog.js";
import type { ModelUpdateAvailability } from "../src/provisioning/modelUpdates.js";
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
const KOKORO_MANAGED_PATH = `${MODELS_DIR}/kokoro/kokoro.onnx`;
// The newer version an update would fetch (different bytes -> different checksum).
const KOKORO_V11_BODY = new Uint8Array([50, 60, 70, 80, 90, 100]);
const KOKORO_V11_URL = "https://models.snappy.local/kokoro-v1.1.onnx";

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

/** A newer pinned version of the kokoro artifact the update catalog knows about. */
const TEST_CATALOG: CatalogModelUpdate[] = [
  {
    runtimeId: "kokoro",
    version: "1.1",
    releaseNotes: "Clearer voices",
    artifacts: [
      {
        id: "kokoro-82m-onnx",
        displayName: "Kokoro",
        relativePath: "kokoro/kokoro.onnx",
        url: KOKORO_V11_URL,
        sha256: sha256Hex(KOKORO_V11_BODY),
        sizeBytes: KOKORO_V11_BODY.byteLength,
        version: "1.1",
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

function boot(options?: { networkOnline?: boolean; kokoroAlreadyProvisioned?: boolean }): {
  baseURL: Promise<string>;
  controller: ProvisioningController;
  fakes: ReturnType<typeof makeFakeGateways>;
} {
  const fakes = makeFakeGateways();
  fakes.download.setBody("https://models.snappy.local/kokoro.onnx", KOKORO_BODY);
  fakes.download.setBody(KOKORO_V11_URL, KOKORO_V11_BODY);
  if (options?.networkOnline === false) {
    fakes.network.online = false;
  }
  // Seed the baseline (v1.0) weights as already installed, so update tests start
  // from a working, provisioned Runtime.
  if (options?.kokoroAlreadyProvisioned) {
    fakes.fileSystem.seedFile(KOKORO_MANAGED_PATH, KOKORO_BODY);
  }

  // The installed-pin store, backing the effective manifest the orchestrator and
  // controller verify against.
  const pinStore = new InstalledPinStore({
    fileSystem: fakes.fileSystem,
    recordPath: `${MODELS_DIR}/installed-pin.json`,
    baselineManifest: TEST_MANIFEST,
    catalog: TEST_CATALOG,
  });

  const orchestrator = new ProvisioningOrchestrator({
    gateways: fakes.gateways,
    modelsDirectoryPath: MODELS_DIR,
    manifest: () => pinStore.effectiveManifest(),
  });
  const controller = new ProvisioningController(
    orchestrator,
    () => pinStore.effectiveManifest(),
    { pinStore, catalog: TEST_CATALOG },
  );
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
    ...createModelUpdateHttpHandlers({
      controller,
      pinStore,
      catalog: TEST_CATALOG,
      baselineManifest: TEST_MANIFEST,
      isRuntimeProvisioned: (runtimeId) => orchestrator.isRuntimeProvisioned(runtimeId),
    }),
  };

  const server = createSidecarServer(handlers);
  serversToClose.push(server);
  const baseURL = new Promise<string>((resolve) => {
    // Load the persisted pin before serving, then flip readiness on for any
    // already-provisioned weights - mirroring the entry point's boot order.
    void pinStore
      .load()
      .then(() => controller.refreshReadiness())
      .then(() => {
        server.listen(0, "127.0.0.1", () =>
          resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
        );
      });
  });
  return { baseURL, controller, fakes };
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

interface ModelUpdatesResponse {
  updates: ModelUpdateAvailability[];
}

async function getModelUpdates(baseURL: string): Promise<ModelUpdateAvailability[]> {
  const body = (await (await fetch(`${baseURL}/model-updates`)).json()) as ModelUpdatesResponse;
  return body.updates;
}

describe("GET /model-updates (surface without fetching)", () => {
  it("surfaces a newer version for an installed model - and fetches nothing to do so", async () => {
    const { baseURL: baseURLPromise, fakes } = boot({ kokoroAlreadyProvisioned: true });
    const baseURL = await baseURLPromise;

    const updates = await getModelUpdates(baseURL);

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      runtimeId: "kokoro",
      installedVersion: "1.0",
      availableVersion: "1.1",
      totalBytes: KOKORO_V11_BODY.byteLength,
    });
    // The crux of "never silent": surfacing the update triggered zero downloads.
    expect(fakes.download.calls).toHaveLength(0);
  });

  it("surfaces no update for a model that isn't installed yet", async () => {
    // Not provisioned: there is nothing to update.
    const { baseURL: baseURLPromise } = boot({ kokoroAlreadyProvisioned: false });
    const baseURL = await baseURLPromise;

    expect(await getModelUpdates(baseURL)).toHaveLength(0);
  });
});

describe("POST /model-update-apply (explicit opt-in)", () => {
  it("downloads the newer version through Provisioning and advances the pin only on success", async () => {
    const { baseURL: baseURLPromise, controller, fakes } = boot({ kokoroAlreadyProvisioned: true });
    const baseURL = await baseURLPromise;

    const applyResponse = await fetch(`${baseURL}/model-update-apply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runtimeId: "kokoro" }),
    });
    expect(applyResponse.status).toBe(202);

    const settled = await waitForProvisioningToSettle(baseURL, controller);
    expect(settled.phase).toBe("succeeded");
    // The managed file now holds the newer bytes (verified, atomically swapped).
    expect(fakes.fileSystem.peek(KOKORO_MANAGED_PATH)).toEqual(KOKORO_V11_BODY);
    // The pin advanced, so the update is no longer offered and Speech stays ready.
    expect(await getModelUpdates(baseURL)).toHaveLength(0);
    const status = (await (await fetch(`${baseURL}/status`)).json()) as StatusReport;
    expect(status.speech).toMatchObject({ provider: "local", ready: true });
  });

  it("leaves the pin and the known-good weights intact when the update fails to verify", async () => {
    const { baseURL: baseURLPromise, controller, fakes } = boot({ kokoroAlreadyProvisioned: true });
    const baseURL = await baseURLPromise;

    // Serve bytes that never match the pinned checksum, so the update can't verify.
    fakes.download.setBody(KOKORO_V11_URL, new Uint8Array([1, 1, 1, 1, 1, 1]));

    await fetch(`${baseURL}/model-update-apply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runtimeId: "kokoro" }),
    });
    const settled = await waitForProvisioningToSettle(baseURL, controller);

    expect(settled.phase).toBe("failed");
    // The old known-good weights are untouched, the pin stayed at 1.0, the model is
    // still ready, and the update is still on offer for a later retry.
    expect(fakes.fileSystem.peek(KOKORO_MANAGED_PATH)).toEqual(KOKORO_BODY);
    const status = (await (await fetch(`${baseURL}/status`)).json()) as StatusReport;
    expect(status.speech).toMatchObject({ provider: "local", ready: true });
    const updates = await getModelUpdates(baseURL);
    expect(updates).toHaveLength(1);
    expect(updates[0].installedVersion).toBe("1.0");
  });

  it("rejects an apply request that names no known runtime (400)", async () => {
    const { baseURL: baseURLPromise } = boot({ kokoroAlreadyProvisioned: true });
    const baseURL = await baseURLPromise;

    const response = await fetch(`${baseURL}/model-update-apply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runtimeId: "nonsense" }),
    });
    expect(response.status).toBe(400);
  });
});
