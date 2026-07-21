import type { FileSystemGateway } from "./gateways.js";
import {
  PROVISIONING_MANIFEST,
  type ProvisionableRuntime,
  type ProvisionableRuntimeId,
} from "./manifest.js";
import {
  findCatalogUpdateByVersion,
  MODEL_UPDATE_CATALOG,
  type CatalogModelUpdate,
} from "./updateCatalog.js";

/**
 * The persisted installed-pin store (issue 11, ADR-0009): the single source of
 * truth for which model version is currently pinned for each local Runtime.
 *
 * A fresh install is pinned to the baseline manifest. When the user opts into an
 * update and it downloads and verifies, the update flow calls `recordApplied` to
 * **advance the pin** - and only then. The advance is persisted to a small JSON
 * record in the managed models directory, so a working setup stays on its
 * known-good version across restarts and a behavior change never happens under the
 * user unattended (spec user stories 40-42).
 *
 * The store exposes an **effective manifest**: the baseline manifest with each
 * Runtime whose pin has advanced swapped to that newer version's pinned artifacts.
 * Everything downstream - the orchestrator's checksum verification, the
 * controller's readiness cache, `/status` - reads this effective manifest, so
 * "ready" always means "the currently-pinned version verifies on disk". This is
 * why the pin can only advance after a verified download: until `recordApplied`
 * runs, the effective manifest still names the old version's checksum.
 */

/** The on-disk shape of the pin record: runtime id -> currently-pinned version. */
interface InstalledPinRecord {
  applied: Partial<Record<ProvisionableRuntimeId, string>>;
}

export interface InstalledPinStoreOptions {
  fileSystem: FileSystemGateway;
  /** Absolute path of the JSON pin record in the managed models directory. */
  recordPath: string;
  /** The baseline pinned manifest a fresh install starts from. */
  baselineManifest?: readonly ProvisionableRuntime[];
  /** The known available updates the pin can advance to. */
  catalog?: readonly CatalogModelUpdate[];
}

export class InstalledPinStore {
  private readonly fileSystem: FileSystemGateway;
  private readonly recordPath: string;
  private readonly baselineManifest: readonly ProvisionableRuntime[];
  private readonly catalog: readonly CatalogModelUpdate[];

  /** In-memory copy of the persisted pin, kept in sync with disk. */
  private appliedVersionByRuntime = new Map<ProvisionableRuntimeId, string>();

  constructor(options: InstalledPinStoreOptions) {
    this.fileSystem = options.fileSystem;
    this.recordPath = options.recordPath;
    this.baselineManifest = options.baselineManifest ?? PROVISIONING_MANIFEST;
    this.catalog = options.catalog ?? MODEL_UPDATE_CATALOG;
  }

  /** Loads the persisted pin from disk. A missing or corrupt record means baseline. */
  async load(): Promise<void> {
    this.appliedVersionByRuntime = new Map();
    const recordText = await this.fileSystem.readTextFile(this.recordPath);
    if (recordText === undefined) {
      return;
    }
    const parsedRecord = parsePinRecord(recordText);
    if (parsedRecord === undefined) {
      return;
    }
    for (const [runtimeId, version] of Object.entries(parsedRecord.applied)) {
      if (typeof version === "string") {
        this.appliedVersionByRuntime.set(runtimeId as ProvisionableRuntimeId, version);
      }
    }
  }

  /**
   * The version currently pinned for a Runtime: its applied update version if one
   * has been recorded (and is still resolvable in the catalog), otherwise the
   * baseline manifest version.
   */
  installedVersion(runtimeId: ProvisionableRuntimeId): string {
    const appliedUpdate = this.resolveAppliedUpdate(runtimeId);
    if (appliedUpdate !== undefined) {
      return appliedUpdate.version;
    }
    return this.baselineVersion(runtimeId);
  }

  /**
   * The baseline manifest with each advanced Runtime swapped to its pinned newer
   * artifacts. This is the manifest all verification and readiness should use.
   */
  effectiveManifest(): readonly ProvisionableRuntime[] {
    return this.baselineManifest.map((runtime) => {
      const appliedUpdate = this.resolveAppliedUpdate(runtime.id);
      if (appliedUpdate === undefined) {
        return runtime;
      }
      return { ...runtime, artifacts: appliedUpdate.artifacts };
    });
  }

  /**
   * Advances the pin for a Runtime to `version` and persists it. Called by the
   * update flow only after the newer artifacts have downloaded and verified, so a
   * failed or partial update never advances the pin (ADR-0009).
   */
  async recordApplied(runtimeId: ProvisionableRuntimeId, version: string): Promise<void> {
    this.appliedVersionByRuntime.set(runtimeId, version);
    const record: InstalledPinRecord = { applied: Object.fromEntries(this.appliedVersionByRuntime) };
    await this.fileSystem.writeTextFileAtomically(this.recordPath, JSON.stringify(record, null, 2));
  }

  /**
   * Resolves a recorded applied version to its catalog entry, or undefined if none
   * is recorded or the recorded version is no longer in the catalog (in which case
   * callers fall back to baseline - a version we can't resolve to artifacts is not
   * a usable pin).
   */
  private resolveAppliedUpdate(runtimeId: ProvisionableRuntimeId): CatalogModelUpdate | undefined {
    const appliedVersion = this.appliedVersionByRuntime.get(runtimeId);
    if (appliedVersion === undefined) {
      return undefined;
    }
    // Resolve the artifacts for the *exact* applied version. Using the newest
    // catalog entry instead would break the moment a newer version is published:
    // the applied pin would no longer match, silently reverting the effective
    // manifest to baseline and failing the installed weights' checksum.
    return findCatalogUpdateByVersion(runtimeId, appliedVersion, this.catalog);
  }

  private baselineVersion(runtimeId: ProvisionableRuntimeId): string {
    const runtime = this.baselineManifest.find((candidate) => candidate.id === runtimeId);
    return runtime?.artifacts[0]?.version ?? "0";
  }
}

function parsePinRecord(recordText: string): InstalledPinRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(recordText);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") {
    return undefined;
  }
  const applied = (parsed as { applied?: unknown }).applied;
  if (applied === null || typeof applied !== "object") {
    return { applied: {} };
  }
  return { applied: applied as Partial<Record<ProvisionableRuntimeId, string>> };
}
