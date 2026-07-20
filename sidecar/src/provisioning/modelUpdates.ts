import {
  PROVISIONING_MANIFEST,
  type ProvisionableRuntime,
  type ProvisionableRuntimeId,
} from "./manifest.js";
import type { InstalledPinStore } from "./pinStore.js";
import {
  compareVersions,
  findLatestCatalogUpdate,
  MODEL_UPDATE_CATALOG,
  type CatalogModelUpdate,
} from "./updateCatalog.js";

/**
 * Deciding which model updates to surface (issue 11, spec user stories 40-42).
 *
 * An update is offered for a Runtime only when both hold:
 *   1. the catalog knows a version newer than the currently-pinned one, and
 *   2. that Runtime is actually provisioned (you only "update" something installed).
 *
 * This is deliberately a pure comparison over the static catalog and the persisted
 * pin - it never touches the network and never starts a download. That is exactly
 * what lets the app tell the user "an update exists" without fetching it: the fetch
 * only happens when the user explicitly opts in via the apply flow.
 */

/** One surfaced, not-yet-applied update the user can opt into. */
export interface ModelUpdateAvailability {
  runtimeId: ProvisionableRuntimeId;
  /** Human-readable Runtime name for the UI. */
  displayName: string;
  /** The version currently pinned and in use. */
  installedVersion: string;
  /** The newer version the user could opt into. */
  availableVersion: string;
  /** Optional human-readable summary of what changed. */
  releaseNotes?: string;
  /** Total bytes the update would download, for a "this will download N GB" warning. */
  totalBytes: number;
}

export interface ComputeAvailableUpdatesOptions {
  catalog?: readonly CatalogModelUpdate[];
  pinStore: InstalledPinStore;
  baselineManifest?: readonly ProvisionableRuntime[];
  /** Whether a Runtime's currently-pinned weights verify on disk right now. */
  isRuntimeProvisioned: (runtimeId: ProvisionableRuntimeId) => Promise<boolean>;
}

/** Computes the updates worth surfacing to the user, without fetching anything. */
export async function computeAvailableUpdates(
  options: ComputeAvailableUpdatesOptions,
): Promise<ModelUpdateAvailability[]> {
  const catalog = options.catalog ?? MODEL_UPDATE_CATALOG;
  const baselineManifest = options.baselineManifest ?? PROVISIONING_MANIFEST;

  const availableUpdates: ModelUpdateAvailability[] = [];
  for (const runtime of baselineManifest) {
    const catalogUpdate = findLatestCatalogUpdate(runtime.id, catalog);
    if (catalogUpdate === undefined) {
      continue;
    }
    const installedVersion = options.pinStore.installedVersion(runtime.id);
    if (compareVersions(catalogUpdate.version, installedVersion) <= 0) {
      continue;
    }
    // Only offer to update a Runtime that is actually installed and verified.
    if (!(await options.isRuntimeProvisioned(runtime.id))) {
      continue;
    }
    availableUpdates.push({
      runtimeId: runtime.id,
      displayName: runtime.displayName,
      installedVersion,
      availableVersion: catalogUpdate.version,
      releaseNotes: catalogUpdate.releaseNotes,
      totalBytes: catalogUpdate.artifacts.reduce((sum, artifact) => sum + artifact.sizeBytes, 0),
    });
  }
  return availableUpdates;
}

/**
 * Builds a one-Runtime manifest for applying an update: the baseline Runtime's
 * metadata (id, display name, whether it needs LM Studio) with its artifacts
 * swapped for the catalog update's newer pinned artifacts. The Provisioning
 * orchestrator provisions this manifest, so the update rides the exact same
 * resumable, checksum-verified, managed-directory download path as a fresh install.
 * Returns undefined when the catalog has no update for the Runtime.
 */
export function buildUpdateManifest(
  runtimeId: ProvisionableRuntimeId,
  catalog: readonly CatalogModelUpdate[] = MODEL_UPDATE_CATALOG,
  baselineManifest: readonly ProvisionableRuntime[] = PROVISIONING_MANIFEST,
): ProvisionableRuntime[] | undefined {
  const catalogUpdate = findLatestCatalogUpdate(runtimeId, catalog);
  if (catalogUpdate === undefined) {
    return undefined;
  }
  const baselineRuntime = baselineManifest.find((runtime) => runtime.id === runtimeId);
  if (baselineRuntime === undefined) {
    return undefined;
  }
  return [{ ...baselineRuntime, artifacts: catalogUpdate.artifacts }];
}
