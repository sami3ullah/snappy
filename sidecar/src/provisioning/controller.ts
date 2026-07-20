import {
  resolveRuntimes,
  totalDownloadBytes,
  type ProvisionableRuntime,
  type ProvisionableRuntimeId,
} from "./manifest.js";
import {
  resolveManifestProvider,
  type ManifestProvider,
  type ProvisioningOrchestrator,
  type ProvisioningProgress,
  type RuntimeResult,
} from "./orchestrator.js";
import type { PreflightResult } from "./preflight.js";
import type { InstalledPinStore } from "./pinStore.js";
import { buildUpdateManifest } from "./modelUpdates.js";
import { findLatestCatalogUpdate, MODEL_UPDATE_CATALOG, type CatalogModelUpdate } from "./updateCatalog.js";

/**
 * Drives one Provisioning run in the background and exposes its live state, so the
 * Shell can start Provisioning with one call and poll a progress bar (the actual
 * onboarding UI is issue 09). It also caches each Runtime's verified/ready state -
 * refreshed at startup and after every run - so the Sidecar's `/status` can report
 * a Provider "not ready" until its weights verify (ADR-0006, ADR-0009) without a
 * filesystem check on every status request.
 */

export type ProvisioningPhase = "idle" | "running" | "succeeded" | "failed" | "cancelled";

export interface ProvisioningStatus {
  phase: ProvisioningPhase;
  /** Total bytes to download for the selected Runtimes (for the progress bar). */
  totalBytes: number;
  /** Bytes downloaded so far across all artifacts in this run. */
  downloadedBytes: number;
  /** Per-Runtime outcome from the last run, empty while idle or before completion. */
  runtimes: RuntimeResult[];
  /** Present when preflight failed (offline / insufficient disk). */
  preflightFailure?: PreflightResult["failure"];
}

/**
 * Optional wiring for the explicit model-update flow (issue 11). When present, the
 * controller can advance the pin after a verified update download. Absent (e.g. in
 * baseline-provisioning tests), `startUpdate` is simply a no-op.
 */
export interface ProvisioningUpdateOptions {
  pinStore: InstalledPinStore;
  catalog: readonly CatalogModelUpdate[];
}

export class ProvisioningController {
  private readonly orchestrator: ProvisioningOrchestrator;
  private readonly getManifest: () => readonly ProvisionableRuntime[];
  private readonly updateOptions: ProvisioningUpdateOptions | undefined;

  private phase: ProvisioningPhase = "idle";
  private totalBytes = 0;
  private lastRuntimeResults: RuntimeResult[] = [];
  private preflightFailure: PreflightResult["failure"];
  /** Live per-artifact downloaded bytes for the current/last run. */
  private downloadedBytesByArtifact = new Map<string, number>();

  private cancelRequested = false;
  private currentRun: Promise<void> | undefined;

  /** Cached "weights verified" state per Runtime, powering `/status` readiness. */
  private readonly readyRuntimeIds = new Set<ProvisionableRuntimeId>();

  constructor(
    orchestrator: ProvisioningOrchestrator,
    manifest: ManifestProvider,
    updateOptions?: ProvisioningUpdateOptions,
  ) {
    this.orchestrator = orchestrator;
    this.getManifest = resolveManifestProvider(manifest);
    this.updateOptions = updateOptions;
  }

  /** Whether a Runtime's weights are currently verified (cached; call `refreshReadiness`). */
  isRuntimeReady(runtimeId: ProvisionableRuntimeId): boolean {
    return this.readyRuntimeIds.has(runtimeId);
  }

  /** Re-checks every Runtime's on-disk weights and updates the cached readiness. */
  async refreshReadiness(): Promise<void> {
    for (const runtime of this.getManifest()) {
      const provisioned = await this.orchestrator.isRuntimeProvisioned(runtime.id);
      if (provisioned) {
        this.readyRuntimeIds.add(runtime.id);
      } else {
        this.readyRuntimeIds.delete(runtime.id);
      }
    }
  }

  /**
   * Starts provisioning the selected Runtimes in the background. If a run is
   * already in flight this is a no-op that returns the current status, so a
   * double-click can't launch two runs.
   */
  start(selectedRuntimeIds: readonly ProvisionableRuntimeId[]): ProvisioningStatus {
    if (this.phase === "running") {
      return this.status();
    }

    const selectedRuntimes = resolveRuntimes(selectedRuntimeIds, this.getManifest());

    this.phase = "running";
    this.cancelRequested = false;
    this.preflightFailure = undefined;
    this.lastRuntimeResults = [];
    this.downloadedBytesByArtifact = new Map();
    this.totalBytes = totalDownloadBytes(selectedRuntimes);

    this.currentRun = this.run(selectedRuntimes.map((runtime) => runtime.id));
    return this.status();
  }

  /**
   * Starts applying an explicit, user-opted-in model update for one Runtime (issue
   * 11). This is the *only* path that downloads a newer version, and it only runs
   * when the user asks - never automatically. The newer pinned artifacts are
   * fetched through the exact same Provisioning path as a fresh install (resumable,
   * checksum-verified, into the managed models directory), and the pin advances
   * **only after** every artifact verifies. A failed or cancelled update leaves the
   * pin - and the on-disk known-good weights - untouched.
   *
   * A no-op that returns the current status if a run is already in flight, no
   * update wiring is configured, or the catalog has no update for the Runtime.
   */
  startUpdate(runtimeId: ProvisionableRuntimeId): ProvisioningStatus {
    if (this.phase === "running") {
      return this.status();
    }
    if (this.updateOptions === undefined) {
      return this.status();
    }

    const catalogUpdate = findLatestCatalogUpdate(runtimeId, this.updateOptions.catalog);
    const updateManifest = buildUpdateManifest(
      runtimeId,
      this.updateOptions.catalog,
      this.getManifest(),
    );
    if (catalogUpdate === undefined || updateManifest === undefined) {
      return this.status();
    }

    this.phase = "running";
    this.cancelRequested = false;
    this.preflightFailure = undefined;
    this.lastRuntimeResults = [];
    this.downloadedBytesByArtifact = new Map();
    this.totalBytes = totalDownloadBytes(updateManifest);

    this.currentRun = this.runUpdate(runtimeId, catalogUpdate.version, updateManifest);
    return this.status();
  }

  /** Requests cancellation of the in-flight run; partial downloads are kept for resume. */
  cancel(): void {
    if (this.phase === "running") {
      this.cancelRequested = true;
    }
  }

  /** A snapshot of the current run state, safe to serialize for `GET /provision-status`. */
  status(): ProvisioningStatus {
    let downloadedBytes = 0;
    for (const artifactBytes of this.downloadedBytesByArtifact.values()) {
      downloadedBytes += artifactBytes;
    }
    return {
      phase: this.phase,
      totalBytes: this.totalBytes,
      downloadedBytes,
      runtimes: this.lastRuntimeResults,
      preflightFailure: this.preflightFailure,
    };
  }

  /** Resolves when the current run (if any) has finished. Used by tests and shutdown. */
  async awaitCurrentRun(): Promise<void> {
    await this.currentRun;
  }

  private async run(selectedRuntimeIds: readonly ProvisionableRuntimeId[]): Promise<void> {
    try {
      const result = await this.orchestrator.provision(selectedRuntimeIds, {
        onProgress: (progress: ProvisioningProgress) => {
          this.downloadedBytesByArtifact.set(progress.artifactId, progress.downloadedBytes);
        },
        isCancelled: () => this.cancelRequested,
      });

      this.lastRuntimeResults = result.runtimes;
      this.preflightFailure = result.preflight.failure;

      if (this.cancelRequested) {
        this.phase = "cancelled";
      } else if (result.ok) {
        this.phase = "succeeded";
      } else {
        this.phase = "failed";
      }
    } catch (error) {
      // An unexpected throw (not a clean per-Runtime failure) still ends the run.
      console.error("[provisioning] run failed:", error);
      this.phase = this.cancelRequested ? "cancelled" : "failed";
    } finally {
      // Refresh readiness so `/status` reflects whatever verified during the run.
      await this.refreshReadiness();
    }
  }

  /**
   * Runs one model update: provisions the newer pinned artifacts via the same
   * orchestrator path (passing the update manifest as an override), and advances
   * the persisted pin only if the whole runtime verified. On failure/cancel the pin
   * stays where it was, so the app keeps running the known-good version.
   */
  private async runUpdate(
    runtimeId: ProvisionableRuntimeId,
    version: string,
    updateManifest: readonly ProvisionableRuntime[],
  ): Promise<void> {
    try {
      const result = await this.orchestrator.provision(
        [runtimeId],
        {
          onProgress: (progress: ProvisioningProgress) => {
            this.downloadedBytesByArtifact.set(progress.artifactId, progress.downloadedBytes);
          },
          isCancelled: () => this.cancelRequested,
        },
        updateManifest,
      );

      this.lastRuntimeResults = result.runtimes;
      this.preflightFailure = result.preflight.failure;

      if (this.cancelRequested) {
        this.phase = "cancelled";
      } else if (result.ok) {
        // Verified successfully - advance the pin (the one place it advances).
        await this.updateOptions?.pinStore.recordApplied(runtimeId, version);
        this.phase = "succeeded";
      } else {
        this.phase = "failed";
      }
    } catch (error) {
      console.error("[provisioning] update failed:", error);
      this.phase = this.cancelRequested ? "cancelled" : "failed";
    } finally {
      // Readiness is recomputed against the effective manifest, which now reflects
      // the advanced pin only if recordApplied ran.
      await this.refreshReadiness();
    }
  }
}
