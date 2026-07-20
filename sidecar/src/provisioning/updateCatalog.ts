import {
  type PinnedArtifact,
  type ProvisionableRuntimeId,
} from "./manifest.js";

/**
 * The model-update catalog (ADR-0009, spec user stories 40-42): the newer pinned
 * versions Snappy *knows about* for each local Runtime, declared statically in the
 * app.
 *
 * This is deliberately a static, in-repo declaration rather than something fetched
 * at runtime. Knowing an update exists must never itself trigger a network fetch or
 * a surprise multi-gigabyte download - the app surfaces "an update is available"
 * purely by comparing this catalog against the currently-pinned version, and only
 * downloads when the user explicitly opts in (see `ModelUpdateController`).
 *
 * A catalog entry is a full replacement set of pinned artifacts for a Runtime,
 * pinned exactly like the baseline manifest (url + sha256 + version). It keeps the
 * same artifact `id`s and `relativePath`s as the baseline so the update lands in
 * the same managed location and the Runtime loads it without any path rewiring;
 * only the `url` / `sha256` / `version` advance.
 *
 * In v1 there are no published updates yet, so the catalog is empty. The machinery
 * that surfaces and applies updates is fully wired and tested against injected
 * catalogs regardless - publishing an update is then just adding an entry here.
 */

/** One newer, pinned version of a Runtime's artifacts that the app knows exists. */
export interface CatalogModelUpdate {
  runtimeId: ProvisionableRuntimeId;
  /** The newer pinned version this update advances the Runtime to (e.g. "1.1"). */
  version: string;
  /** Human-readable summary shown to the user before they opt in (optional). */
  releaseNotes?: string;
  /**
   * The full set of pinned artifacts for this newer version. Same ids/relativePaths
   * as the baseline manifest, with advanced url/sha256/version.
   */
  artifacts: PinnedArtifact[];
}

/** The v1 catalog. Empty until an update is explicitly published (ADR-0009). */
export const MODEL_UPDATE_CATALOG: readonly CatalogModelUpdate[] = [];

/**
 * The newest catalog entry for a Runtime, or undefined if none is published. If a
 * Runtime somehow has several catalog entries, the one with the highest version
 * wins so the app only ever offers the latest.
 */
export function findLatestCatalogUpdate(
  runtimeId: ProvisionableRuntimeId,
  catalog: readonly CatalogModelUpdate[] = MODEL_UPDATE_CATALOG,
): CatalogModelUpdate | undefined {
  const entriesForRuntime = catalog.filter((entry) => entry.runtimeId === runtimeId);
  if (entriesForRuntime.length === 0) {
    return undefined;
  }
  return entriesForRuntime.reduce((newest, candidate) =>
    compareVersions(candidate.version, newest.version) > 0 ? candidate : newest,
  );
}

/**
 * The catalog entry for a Runtime at an exact version, or undefined if the catalog
 * doesn't hold that version. Used to resolve which pinned artifacts a currently-
 * applied version corresponds to - which must be that exact version, not merely the
 * newest one on offer (a newer entry appearing must not silently redefine what an
 * already-applied pin points at).
 */
export function findCatalogUpdateByVersion(
  runtimeId: ProvisionableRuntimeId,
  version: string,
  catalog: readonly CatalogModelUpdate[] = MODEL_UPDATE_CATALOG,
): CatalogModelUpdate | undefined {
  return catalog.find((entry) => entry.runtimeId === runtimeId && entry.version === version);
}

/**
 * Compares two dotted numeric version strings ("1.0", "1.10", "2.0").
 * Returns a negative number if `left` is older than `right`, a positive number if
 * newer, and 0 if equal. Missing components are treated as 0 so "1.1" > "1".
 * Non-numeric components compare as 0, keeping the comparison total and
 * predictable rather than throwing on an unexpected string.
 */
export function compareVersions(left: string, right: string): number {
  const leftComponents = parseVersionComponents(left);
  const rightComponents = parseVersionComponents(right);
  const componentCount = Math.max(leftComponents.length, rightComponents.length);
  for (let index = 0; index < componentCount; index += 1) {
    const leftComponent = leftComponents[index] ?? 0;
    const rightComponent = rightComponents[index] ?? 0;
    if (leftComponent !== rightComponent) {
      return leftComponent - rightComponent;
    }
  }
  return 0;
}

function parseVersionComponents(version: string): number[] {
  return version.split(".").map((component) => {
    const parsed = Number.parseInt(component, 10);
    return Number.isNaN(parsed) ? 0 : parsed;
  });
}
