import { describe, expect, it } from "vitest";

import type { CatalogModelUpdate } from "../src/provisioning/updateCatalog.js";
import type { ProvisionableRuntime, PinnedArtifact } from "../src/provisioning/manifest.js";
import { InstalledPinStore } from "../src/provisioning/pinStore.js";
import { FakeFileSystem } from "./provisioningFakes.js";

/**
 * Unit tests for the persisted installed-pin store (issue 11): which model version
 * is currently pinned per Runtime, and the "effective manifest" that overlays an
 * applied update onto the baseline. The pin advances only when `recordApplied` is
 * called (which the update flow does only after a verified download), and it
 * survives a reload from disk.
 */

const RECORD_PATH = "/models/installed-pin.json";

function artifact(id: string, version: string, sha256: string): PinnedArtifact {
  return {
    id,
    displayName: id,
    relativePath: `runtime/${id}.bin`,
    url: `https://models.snappy.local/${id}/v${version}/${id}.bin`,
    sha256,
    sizeBytes: 100,
    version,
  };
}

const BASELINE: ProvisionableRuntime[] = [
  {
    id: "whisper",
    displayName: "Transcription",
    requiresLmStudioApp: false,
    artifacts: [artifact("whisper-model", "1.0", "aaaa")],
  },
];

const CATALOG: CatalogModelUpdate[] = [
  {
    runtimeId: "whisper",
    version: "1.1",
    artifacts: [artifact("whisper-model", "1.1", "bbbb")],
  },
];

function newStore(fileSystem = new FakeFileSystem()): InstalledPinStore {
  return new InstalledPinStore({
    fileSystem,
    recordPath: RECORD_PATH,
    baselineManifest: BASELINE,
    catalog: CATALOG,
  });
}

describe("InstalledPinStore", () => {
  it("defaults to the baseline version when no record exists", async () => {
    const store = newStore();
    await store.load();

    expect(store.installedVersion("whisper")).toBe("1.0");
    expect(store.effectiveManifest()[0].artifacts[0].sha256).toBe("aaaa");
  });

  it("advances the pin and rewrites the effective manifest after recordApplied", async () => {
    const fileSystem = new FakeFileSystem();
    const store = newStore(fileSystem);
    await store.load();

    await store.recordApplied("whisper", "1.1");

    expect(store.installedVersion("whisper")).toBe("1.1");
    // The effective manifest now carries the newer artifact's pinned checksum, so
    // readiness/verification everywhere downstream checks against the new version.
    expect(store.effectiveManifest()[0].artifacts[0].sha256).toBe("bbbb");
    // Persisted so it survives a restart.
    expect(await fileSystem.readTextFile(RECORD_PATH)).not.toBe(undefined);
  });

  it("reloads the advanced pin from disk", async () => {
    const fileSystem = new FakeFileSystem();
    const writer = newStore(fileSystem);
    await writer.load();
    await writer.recordApplied("whisper", "1.1");

    const reader = newStore(fileSystem);
    await reader.load();

    expect(reader.installedVersion("whisper")).toBe("1.1");
    expect(reader.effectiveManifest()[0].artifacts[0].sha256).toBe("bbbb");
  });

  it("keeps the applied version pinned even when a newer version is later published", async () => {
    const fileSystem = new FakeFileSystem();
    const writer = newStore(fileSystem);
    await writer.load();
    await writer.recordApplied("whisper", "1.1");

    // Later, the catalog gains an even newer 1.2 entry. The applied 1.1 pin must
    // stay resolved to 1.1's artifacts, not silently revert to baseline (which
    // would break the installed 1.1 weights' checksum).
    const catalogWithNewer: CatalogModelUpdate[] = [
      ...CATALOG,
      { runtimeId: "whisper", version: "1.2", artifacts: [artifact("whisper-model", "1.2", "cccc")] },
    ];
    const reader = new InstalledPinStore({
      fileSystem,
      recordPath: RECORD_PATH,
      baselineManifest: BASELINE,
      catalog: catalogWithNewer,
    });
    await reader.load();

    expect(reader.installedVersion("whisper")).toBe("1.1");
    expect(reader.effectiveManifest()[0].artifacts[0].sha256).toBe("bbbb");
  });

  it("ignores a recorded version that is not in the catalog and falls back to baseline", async () => {
    const fileSystem = new FakeFileSystem();
    await fileSystem.writeTextFileAtomically(
      RECORD_PATH,
      JSON.stringify({ applied: { whisper: "9.9" } }),
    );

    const store = newStore(fileSystem);
    await store.load();

    // A recorded version the catalog no longer knows about can't be resolved to
    // artifacts, so we degrade safely to the known-good baseline rather than a
    // half-defined pin.
    expect(store.installedVersion("whisper")).toBe("1.0");
    expect(store.effectiveManifest()[0].artifacts[0].sha256).toBe("aaaa");
  });

  it("tolerates a corrupt record file by using the baseline", async () => {
    const fileSystem = new FakeFileSystem();
    await fileSystem.writeTextFileAtomically(RECORD_PATH, "{ not json");

    const store = newStore(fileSystem);
    await store.load();

    expect(store.installedVersion("whisper")).toBe("1.0");
  });
});
