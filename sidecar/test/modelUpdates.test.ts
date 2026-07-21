import { describe, expect, it } from "vitest";

import type { CatalogModelUpdate } from "../src/provisioning/updateCatalog.js";
import type { ProvisionableRuntime, PinnedArtifact, ProvisionableRuntimeId } from "../src/provisioning/manifest.js";
import { InstalledPinStore } from "../src/provisioning/pinStore.js";
import { buildUpdateManifest, computeAvailableUpdates } from "../src/provisioning/modelUpdates.js";
import { FakeFileSystem } from "./provisioningFakes.js";

/**
 * Unit tests for computing which model updates to surface (issue 11): an update is
 * offered only when the catalog holds a version newer than the currently-pinned
 * one AND that Runtime is actually installed (you can only update something you
 * have). Computing this touches no network and starts no download - it is pure
 * comparison, which is what keeps updates from ever being fetched unattended.
 */

function artifact(id: string, version: string): PinnedArtifact {
  return {
    id,
    displayName: id,
    relativePath: `runtime/${id}.bin`,
    url: `https://models.snappy.local/${id}/v${version}/${id}.bin`,
    sha256: `${version}-sha`,
    sizeBytes: 500,
    version,
  };
}

const BASELINE: ProvisionableRuntime[] = [
  {
    id: "whisper",
    displayName: "Transcription (whisper)",
    requiresLmStudioApp: false,
    artifacts: [artifact("whisper-model", "1.0")],
  },
];

const CATALOG: CatalogModelUpdate[] = [
  {
    runtimeId: "whisper",
    version: "1.1",
    releaseNotes: "Better accuracy",
    artifacts: [artifact("whisper-model", "1.1")],
  },
];

async function newPinStore(): Promise<InstalledPinStore> {
  const store = new InstalledPinStore({
    fileSystem: new FakeFileSystem(),
    recordPath: "/models/pin.json",
    baselineManifest: BASELINE,
    catalog: CATALOG,
  });
  await store.load();
  return store;
}

describe("computeAvailableUpdates", () => {
  it("surfaces an update when the catalog is newer than the installed version and the Runtime is provisioned", async () => {
    const pinStore = await newPinStore();
    const updates = await computeAvailableUpdates({
      catalog: CATALOG,
      pinStore,
      baselineManifest: BASELINE,
      isRuntimeProvisioned: async () => true,
    });

    expect(updates.length).toBe(1);
    expect(updates[0].runtimeId).toBe("whisper");
    expect(updates[0].installedVersion).toBe("1.0");
    expect(updates[0].availableVersion).toBe("1.1");
    expect(updates[0].totalBytes).toBe(500);
    expect(updates[0].releaseNotes).toBe("Better accuracy");
  });

  it("offers no update for a Runtime that isn't installed (nothing to update)", async () => {
    const pinStore = await newPinStore();
    const updates = await computeAvailableUpdates({
      catalog: CATALOG,
      pinStore,
      baselineManifest: BASELINE,
      isRuntimeProvisioned: async () => false,
    });

    expect(updates).toEqual([]);
  });

  it("offers no update once the pin has advanced to the catalog version", async () => {
    const pinStore = await newPinStore();
    await pinStore.recordApplied("whisper", "1.1");

    const updates = await computeAvailableUpdates({
      catalog: CATALOG,
      pinStore,
      baselineManifest: BASELINE,
      isRuntimeProvisioned: async () => true,
    });

    expect(updates).toEqual([]);
  });

  it("offers no update when the catalog version is not newer than installed", async () => {
    const pinStore = await newPinStore();
    const sameVersionCatalog: CatalogModelUpdate[] = [
      { runtimeId: "whisper", version: "1.0", artifacts: [artifact("whisper-model", "1.0")] },
    ];

    const updates = await computeAvailableUpdates({
      catalog: sameVersionCatalog,
      pinStore,
      baselineManifest: BASELINE,
      isRuntimeProvisioned: async () => true,
    });

    expect(updates).toEqual([]);
  });
});

describe("buildUpdateManifest", () => {
  it("swaps the baseline Runtime's artifacts for the catalog update's pinned artifacts", () => {
    const manifest = buildUpdateManifest("whisper" as ProvisionableRuntimeId, CATALOG, BASELINE);

    expect(manifest).not.toBe(undefined);
    expect(manifest!.length).toBe(1);
    expect(manifest![0].id).toBe("whisper");
    // Runtime-level metadata is preserved from baseline...
    expect(manifest![0].requiresLmStudioApp).toBe(false);
    // ...but the artifacts are the newer pinned version.
    expect(manifest![0].artifacts[0].version).toBe("1.1");
    expect(manifest![0].artifacts[0].sha256).toBe("1.1-sha");
  });

  it("returns undefined when no catalog update exists for the Runtime", () => {
    const manifest = buildUpdateManifest("kokoro" as ProvisionableRuntimeId, CATALOG, BASELINE);
    expect(manifest).toBe(undefined);
  });
});
