import { describe, expect, it } from "vitest";

import { runPreflight } from "../src/provisioning/preflight.js";
import type { ProvisionableRuntime } from "../src/provisioning/manifest.js";
import {
  FakeDiskSpaceProbe,
  FakeLmStudioGateway,
  FakeNetworkProbe,
} from "./provisioningFakes.js";

/**
 * Seam-3 tests for the preflight (ADR-0009): network / disk / LM Studio-install
 * gating before any download, with all probes stubbed.
 */

const LM_STUDIO_RUNTIME: ProvisionableRuntime = {
  id: "lmStudio",
  displayName: "Reasoning",
  requiresLmStudioApp: true,
  artifacts: [
    {
      id: "qwen3-vl-8b",
      displayName: "Qwen",
      relativePath: "lmstudio/qwen.gguf",
      url: "https://models.snappy.local/qwen.gguf",
      sha256: "abc",
      sizeBytes: 6_000_000_000,
      version: "1.0",
    },
  ],
};

const KOKORO_RUNTIME: ProvisionableRuntime = {
  id: "kokoro",
  displayName: "Speech",
  requiresLmStudioApp: false,
  artifacts: [
    {
      id: "kokoro-82m-onnx",
      displayName: "Kokoro",
      relativePath: "kokoro/kokoro.onnx",
      url: "https://models.snappy.local/kokoro.onnx",
      sha256: "def",
      sizeBytes: 330_000_000,
      version: "1.0",
    },
  ],
};

describe("runPreflight", () => {
  it("fails clearly when the network is unavailable, without touching disk", async () => {
    const result = await runPreflight({
      runtimes: [KOKORO_RUNTIME],
      modelsDirectoryPath: "/models",
      diskSpace: new FakeDiskSpaceProbe(1_000_000_000_000),
      network: new FakeNetworkProbe(false),
      lmStudio: new FakeLmStudioGateway(),
    });

    expect(result.ok).toBe(false);
    expect(result.failure?.reason).toBe("network-unavailable");
  });

  it("fails clearly when free disk is below the download size plus margin", async () => {
    const result = await runPreflight({
      runtimes: [KOKORO_RUNTIME], // 330MB + 2GB margin required
      modelsDirectoryPath: "/models",
      diskSpace: new FakeDiskSpaceProbe(1_000_000_000), // only 1GB free
      network: new FakeNetworkProbe(true),
      lmStudio: new FakeLmStudioGateway(),
    });

    expect(result.ok).toBe(false);
    expect(result.failure?.reason).toBe("insufficient-disk");
    expect(result.failure?.requiredBytes).toBeGreaterThan(result.failure!.availableBytes!);
  });

  it("passes and installs LM Studio when a selected Runtime needs it and it's missing", async () => {
    const lmStudio = new FakeLmStudioGateway({ installed: false });
    const result = await runPreflight({
      runtimes: [LM_STUDIO_RUNTIME],
      modelsDirectoryPath: "/models",
      diskSpace: new FakeDiskSpaceProbe(1_000_000_000_000),
      network: new FakeNetworkProbe(true),
      lmStudio,
    });

    expect(result.ok).toBe(true);
    expect(lmStudio.installCallCount).toBe(1);
    expect(lmStudio.installed).toBe(true);
  });

  it("does not install LM Studio when it is already present", async () => {
    const lmStudio = new FakeLmStudioGateway({ installed: true });
    await runPreflight({
      runtimes: [LM_STUDIO_RUNTIME],
      modelsDirectoryPath: "/models",
      diskSpace: new FakeDiskSpaceProbe(1_000_000_000_000),
      network: new FakeNetworkProbe(true),
      lmStudio,
    });

    expect(lmStudio.installCallCount).toBe(0);
  });

  it("does not install LM Studio when no selected Runtime needs it", async () => {
    const lmStudio = new FakeLmStudioGateway({ installed: false });
    const result = await runPreflight({
      runtimes: [KOKORO_RUNTIME],
      modelsDirectoryPath: "/models",
      diskSpace: new FakeDiskSpaceProbe(1_000_000_000_000),
      network: new FakeNetworkProbe(true),
      lmStudio,
    });

    expect(result.ok).toBe(true);
    expect(lmStudio.installCallCount).toBe(0);
  });
});
