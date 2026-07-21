import { describe, expect, it } from "vitest";

import { ProvisioningOrchestrator } from "../src/provisioning/orchestrator.js";
import type { ProvisionableRuntime } from "../src/provisioning/manifest.js";
import { makeFakeGateways, sha256Hex } from "./provisioningFakes.js";

/**
 * Seam-3 tests for the orchestrator (ADR-0009): idempotent per-Runtime recovery,
 * the LM Studio `lms get` model path, failure isolation, and the ready/not-ready
 * signal - all with the network/filesystem/disk/process layers stubbed.
 */

const MODELS_DIR = "/appsupport/Snappy/models";

// The LM Studio model is provisioned via `lms get` (no pinned files); Kokoro is a
// file artifact fetched by the download path.
const QWEN_MODEL_ID = "test-org/qwen3-vl";
const QWEN_ESTIMATED_BYTES = 4096;
const KOKORO_BODY = new Uint8Array([5, 6, 7, 8, 9]);

const TEST_MANIFEST: ProvisionableRuntime[] = [
  {
    id: "lmStudio",
    displayName: "Reasoning",
    requiresLmStudioApp: true,
    artifacts: [],
    lmStudioModel: {
      modelIdentifier: QWEN_MODEL_ID,
      displayName: "Qwen",
      version: "1.0",
      estimatedSizeBytes: QWEN_ESTIMATED_BYTES,
    },
  },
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

function makeOrchestrator(overrides?: Parameters<typeof makeFakeGateways>[0]) {
  const fakes = makeFakeGateways(overrides);
  fakes.download.setBody("https://models.snappy.local/kokoro.onnx", KOKORO_BODY);
  const orchestrator = new ProvisioningOrchestrator({
    gateways: fakes.gateways,
    modelsDirectoryPath: MODELS_DIR,
    manifest: TEST_MANIFEST,
  });
  return { orchestrator, ...fakes };
}

describe("ProvisioningOrchestrator.provision", () => {
  it("provisions selected Runtimes into the managed directory and reports ready", async () => {
    const { orchestrator, fileSystem } = makeOrchestrator();

    const result = await orchestrator.provision(["kokoro"]);

    expect(result.ok).toBe(true);
    expect(result.runtimes).toHaveLength(1);
    expect(result.runtimes[0]).toMatchObject({ runtimeId: "kokoro", ready: true });
    expect(fileSystem.peek(`${MODELS_DIR}/kokoro/kokoro.onnx`)).toEqual(KOKORO_BODY);
  });

  it("stops before downloading and reports the preflight failure when offline", async () => {
    const { orchestrator, network, download } = makeOrchestrator();
    network.online = false;

    const result = await orchestrator.provision(["kokoro"]);

    expect(result.ok).toBe(false);
    expect(result.preflight.failure?.reason).toBe("network-unavailable");
    expect(result.runtimes).toHaveLength(0);
    expect(download.calls).toHaveLength(0);
  });

  it("is idempotent - re-running re-downloads nothing already verified", async () => {
    const { orchestrator, download } = makeOrchestrator();

    await orchestrator.provision(["kokoro"]);
    const callsAfterFirstRun = download.calls.length;
    expect(callsAfterFirstRun).toBeGreaterThan(0);

    await orchestrator.provision(["kokoro"]);
    // Second run finds the verified file and skips the network entirely.
    expect(download.calls.length).toBe(callsAfterFirstRun);
  });

  it("provisions the LM Studio model via `lms get` and reports ready", async () => {
    const { orchestrator, lmStudio } = makeOrchestrator();

    const result = await orchestrator.provision(["lmStudio"]);

    expect(result.ok).toBe(true);
    expect(result.runtimes[0]).toMatchObject({ runtimeId: "lmStudio", ready: true });
    expect(result.runtimes[0].artifacts[0]).toMatchObject({
      artifactId: QWEN_MODEL_ID,
      outcome: "downloaded",
    });
    expect(lmStudio.downloadCalls).toEqual([QWEN_MODEL_ID]);
  });

  it("retries only the failed Runtime on re-run", async () => {
    // First run: Kokoro's body is missing from the server, so only it fails.
    const fakes = makeFakeGateways();
    // Note: kokoro body intentionally NOT set yet -> its download throws.
    const orchestrator = new ProvisioningOrchestrator({
      gateways: fakes.gateways,
      modelsDirectoryPath: MODELS_DIR,
      manifest: TEST_MANIFEST,
    });

    const firstRun = await orchestrator.provision(["lmStudio", "kokoro"]);
    expect(firstRun.ok).toBe(false);
    expect(firstRun.runtimes.find((r) => r.runtimeId === "lmStudio")?.ready).toBe(true);
    expect(firstRun.runtimes.find((r) => r.runtimeId === "kokoro")?.ready).toBe(false);

    const lmStudioDownloadsAfterFirstRun = fakes.lmStudio.downloadCalls.length;

    // Fix the server, re-run: Qwen is already held by LM Studio (skipped), only Kokoro retries.
    fakes.download.setBody("https://models.snappy.local/kokoro.onnx", KOKORO_BODY);
    const secondRun = await orchestrator.provision(["lmStudio", "kokoro"]);

    expect(secondRun.ok).toBe(true);
    // No new `lms get` for Qwen on the second run - LM Studio already holds it.
    expect(fakes.lmStudio.downloadCalls.length).toBe(lmStudioDownloadsAfterFirstRun);
  });

  it("skips the `lms get` download when LM Studio already holds the model", async () => {
    const { orchestrator, lmStudio } = makeOrchestrator();
    // LM Studio already holds the model (e.g. from a prior install).
    lmStudio.seedHeldModel(QWEN_MODEL_ID);

    const result = await orchestrator.provision(["lmStudio"]);

    expect(result.ok).toBe(true);
    expect(result.runtimes[0].artifacts[0].outcome).toBe("already-present");
    // `lms get` was never invoked.
    expect(lmStudio.downloadCalls).toHaveLength(0);
  });

  it("forwards per-artifact progress tagged with the Runtime", async () => {
    const { orchestrator } = makeOrchestrator();
    const progressRuntimeIds = new Set<string>();

    await orchestrator.provision(["kokoro"], {
      onProgress: (progress) => progressRuntimeIds.add(progress.runtimeId),
    });

    expect([...progressRuntimeIds]).toEqual(["kokoro"]);
  });

  it("reports full progress for an already-present artifact so a re-run reaches 100%", async () => {
    const { orchestrator } = makeOrchestrator();
    await orchestrator.provision(["kokoro"]);

    // Second run: nothing downloads, but progress must still account for the bytes.
    let lastDownloadedBytes = 0;
    await orchestrator.provision(["kokoro"], {
      onProgress: (progress) => {
        lastDownloadedBytes = progress.downloadedBytes;
      },
    });

    expect(lastDownloadedBytes).toBe(KOKORO_BODY.byteLength);
  });

  it("reports full progress when LM Studio already holds the model so a re-run reaches 100%", async () => {
    const { orchestrator, lmStudio } = makeOrchestrator();
    lmStudio.seedHeldModel(QWEN_MODEL_ID);

    let lastDownloadedBytes = 0;
    await orchestrator.provision(["lmStudio"], {
      onProgress: (progress) => {
        lastDownloadedBytes = progress.downloadedBytes;
      },
    });

    expect(lastDownloadedBytes).toBe(QWEN_ESTIMATED_BYTES);
  });
});

describe("ProvisioningOrchestrator.isRuntimeProvisioned", () => {
  it("is false before provisioning and true after (not ready until weights verify)", async () => {
    const { orchestrator } = makeOrchestrator();

    expect(await orchestrator.isRuntimeProvisioned("kokoro")).toBe(false);

    await orchestrator.provision(["kokoro"]);

    expect(await orchestrator.isRuntimeProvisioned("kokoro")).toBe(true);
  });

  it("is false when the on-disk file is corrupt (fails verification)", async () => {
    const { orchestrator, fileSystem } = makeOrchestrator();
    // A wrong-bytes file sitting at the managed path must not read as provisioned.
    fileSystem.seedFile(`${MODELS_DIR}/kokoro/kokoro.onnx`, new Uint8Array([0, 0, 0]));

    expect(await orchestrator.isRuntimeProvisioned("kokoro")).toBe(false);
  });

  it("tracks the LM Studio model via LM Studio's own store, not on-disk files", async () => {
    const { orchestrator, lmStudio } = makeOrchestrator();

    expect(await orchestrator.isRuntimeProvisioned("lmStudio")).toBe(false);

    lmStudio.seedHeldModel(QWEN_MODEL_ID);

    expect(await orchestrator.isRuntimeProvisioned("lmStudio")).toBe(true);
  });
});
