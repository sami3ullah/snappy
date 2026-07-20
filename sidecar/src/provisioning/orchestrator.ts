import { downloadArtifact, type DownloadProgress } from "./download.js";
import type { ProvisioningGateways } from "./gateways.js";
import {
  findRuntime,
  PROVISIONING_MANIFEST,
  resolveRuntimes,
  type PinnedArtifact,
  type ProvisionableRuntime,
  type ProvisionableRuntimeId,
} from "./manifest.js";
import { runPreflight, type PreflightResult } from "./preflight.js";
import { isArtifactVerified } from "./verify.js";

/**
 * The Provisioning orchestrator (ADR-0009): runs the preflight, then provisions
 * each selected Runtime's pinned artifacts into the one managed models directory.
 *
 * It is **idempotent per-Runtime**: an artifact that already exists and verifies
 * is skipped, and a Runtime whose weights LM Studio already holds is reused rather
 * than re-downloaded - so re-running after a partial failure retries only what
 * actually failed, never the gigabytes already on disk. A failure in one Runtime
 * is isolated: the others still provision, and the failed one can be retried by
 * re-running. A Runtime is "ready" only once every one of its artifacts verifies,
 * so a half-provisioned model is never reported ready (ADR-0006 health).
 */

/** How a single artifact ended up satisfied (or not). */
export type ArtifactOutcome = "downloaded" | "already-present" | "reused" | "failed";

export interface ArtifactResult {
  artifactId: string;
  outcome: ArtifactOutcome;
  /** Absolute path to the usable file when satisfied. */
  resolvedPath?: string;
  /** Present when `outcome` is "failed". */
  error?: string;
}

export interface RuntimeResult {
  runtimeId: ProvisionableRuntimeId;
  /** True only when every artifact verified (downloaded, already present, or reused). */
  ready: boolean;
  artifacts: ArtifactResult[];
}

export interface ProvisioningResult {
  preflight: PreflightResult;
  /** Per selected Runtime; empty when preflight failed (nothing was attempted). */
  runtimes: RuntimeResult[];
  /** True when preflight passed and every selected Runtime is ready. */
  ok: boolean;
}

/** Aggregate progress across the run, forwarded per artifact chunk. */
export interface ProvisioningProgress extends DownloadProgress {
  runtimeId: ProvisionableRuntimeId;
}

export type ProvisioningProgressCallback = (progress: ProvisioningProgress) => void;

/**
 * The per-run hooks that travel together through the whole run: progress
 * reporting and cancellation polling. Bundled so they aren't threaded as a
 * separate pair of positional parameters through every internal method.
 */
export interface ProvisioningRunContext {
  onProgress?: ProvisioningProgressCallback;
  isCancelled?: () => boolean;
}

/**
 * The manifest the orchestrator provisions against. It can be a fixed array or a
 * getter - the getter form lets the manifest track the *effective pinned* version
 * live (issue 11): once a model update advances the pin, the getter returns the
 * newer version's artifacts, so verification and readiness immediately check
 * against the version now in use.
 */
export type ManifestProvider =
  | readonly ProvisionableRuntime[]
  | (() => readonly ProvisionableRuntime[]);

export function resolveManifestProvider(
  provider: ManifestProvider | undefined,
): () => readonly ProvisionableRuntime[] {
  if (provider === undefined) {
    return () => PROVISIONING_MANIFEST;
  }
  return typeof provider === "function" ? provider : () => provider;
}

export interface ProvisioningOrchestratorOptions {
  gateways: ProvisioningGateways;
  /** The one Snappy-managed models directory all downloads land under. */
  modelsDirectoryPath: string;
  /** Overrideable for tests; defaults to the pinned v1 manifest. Array or live getter. */
  manifest?: ManifestProvider;
}

export class ProvisioningOrchestrator {
  private readonly gateways: ProvisioningGateways;
  private readonly modelsDirectoryPath: string;
  private readonly getManifest: () => readonly ProvisionableRuntime[];

  constructor(options: ProvisioningOrchestratorOptions) {
    this.gateways = options.gateways;
    this.modelsDirectoryPath = options.modelsDirectoryPath;
    this.getManifest = resolveManifestProvider(options.manifest);
  }

  /**
   * Provisions the selected Runtimes. Runs the preflight first; if it fails
   * (offline, insufficient disk) nothing is downloaded and the failure is returned
   * for the UI. Otherwise each Runtime is provisioned independently so one
   * failure doesn't block the rest.
   */
  async provision(
    selectedRuntimeIds: readonly ProvisionableRuntimeId[],
    runContext: ProvisioningRunContext = {},
    manifestOverride?: readonly ProvisionableRuntime[],
  ): Promise<ProvisioningResult> {
    // A manifest override lets the update flow provision a *newer* pinned version
    // than the currently-installed one through this same path (issue 11); without
    // one we provision the currently-pinned (effective) manifest.
    const manifest = manifestOverride ?? this.getManifest();
    const selectedRuntimes = resolveRuntimes(selectedRuntimeIds, manifest);

    const preflight = await runPreflight({
      runtimes: selectedRuntimes,
      modelsDirectoryPath: this.modelsDirectoryPath,
      diskSpace: this.gateways.diskSpace,
      network: this.gateways.network,
      lmStudio: this.gateways.lmStudio,
    });

    if (!preflight.ok) {
      return { preflight, runtimes: [], ok: false };
    }

    const runtimeResults: RuntimeResult[] = [];
    for (const runtime of selectedRuntimes) {
      // Stop starting new Runtimes once cancelled; in-flight downloads also stop
      // themselves between chunks (leaving partials for resume).
      if (runContext.isCancelled?.()) {
        break;
      }
      runtimeResults.push(await this.provisionRuntime(runtime, runContext));
    }

    return {
      preflight,
      runtimes: runtimeResults,
      ok: runtimeResults.length === selectedRuntimes.length && runtimeResults.every((result) => result.ready),
    };
  }

  /**
   * Whether a Runtime is fully provisioned right now: every one of its artifacts
   * verifies at its managed path (or a reused LM Studio copy). This is the signal
   * a Provider consults to report ready / not-ready (ADR-0006, ADR-0009).
   */
  async isRuntimeProvisioned(runtimeId: ProvisionableRuntimeId): Promise<boolean> {
    const runtime = findRuntime(runtimeId, this.getManifest());
    if (runtime === undefined) {
      return false;
    }
    for (const artifact of runtime.artifacts) {
      if ((await this.resolveVerifiedArtifactPath(runtime, artifact)) === undefined) {
        return false;
      }
    }
    return true;
  }

  private async provisionRuntime(
    runtime: ProvisionableRuntime,
    runContext: ProvisioningRunContext,
  ): Promise<RuntimeResult> {
    const artifactResults: ArtifactResult[] = [];

    for (const artifact of runtime.artifacts) {
      artifactResults.push(await this.provisionArtifact(runtime, artifact, runContext));
    }

    return {
      runtimeId: runtime.id,
      ready: artifactResults.every((result) => result.outcome !== "failed"),
      artifacts: artifactResults,
    };
  }

  private async provisionArtifact(
    runtime: ProvisionableRuntime,
    artifact: PinnedArtifact,
    runContext: ProvisioningRunContext,
  ): Promise<ArtifactResult> {
    const managedPath = this.managedPathFor(artifact);

    try {
      // Already downloaded and valid? Skip (idempotent re-run) - but still report
      // its bytes so a re-run's progress bar reaches 100% rather than stalling.
      if (await isArtifactVerified(this.gateways.fileSystem, managedPath, artifact)) {
        this.reportArtifactComplete(runtime, artifact, runContext);
        return { artifactId: artifact.id, outcome: "already-present", resolvedPath: managedPath };
      }

      // Reuse an existing LM Studio copy rather than re-downloading gigabytes.
      const reusedPath = await this.locateReusableCopy(runtime, artifact);
      if (reusedPath !== undefined) {
        this.reportArtifactComplete(runtime, artifact, runContext);
        return { artifactId: artifact.id, outcome: "reused", resolvedPath: reusedPath };
      }

      await downloadArtifact({
        artifact,
        destinationPath: managedPath,
        download: this.gateways.download,
        fileSystem: this.gateways.fileSystem,
        isCancelled: runContext.isCancelled,
        onProgress: runContext.onProgress
          ? (progress) => runContext.onProgress!({ ...progress, runtimeId: runtime.id })
          : undefined,
      });
      return { artifactId: artifact.id, outcome: "downloaded", resolvedPath: managedPath };
    } catch (error) {
      return { artifactId: artifact.id, outcome: "failed", error: String(error) };
    }
  }

  /**
   * Emits a full-progress event for an artifact that was satisfied without a
   * download (already present or reused), so the aggregate progress still accounts
   * for its bytes and reaches 100%.
   */
  private reportArtifactComplete(
    runtime: ProvisionableRuntime,
    artifact: PinnedArtifact,
    runContext: ProvisioningRunContext,
  ): void {
    runContext.onProgress?.({
      runtimeId: runtime.id,
      artifactId: artifact.id,
      downloadedBytes: artifact.sizeBytes,
      totalBytes: artifact.sizeBytes,
    });
  }

  /**
   * Resolves the usable, verified path for an artifact, or undefined if it isn't
   * provisioned. Checks the managed copy first, then a reusable LM Studio copy.
   */
  private async resolveVerifiedArtifactPath(
    runtime: ProvisionableRuntime,
    artifact: PinnedArtifact,
  ): Promise<string | undefined> {
    const managedPath = this.managedPathFor(artifact);
    if (await isArtifactVerified(this.gateways.fileSystem, managedPath, artifact)) {
      return managedPath;
    }
    return this.locateReusableCopy(runtime, artifact);
  }

  /**
   * If this Runtime uses LM Studio and LM Studio already holds a copy of the
   * artifact that verifies against the pinned checksum, returns its path so
   * Provisioning can reuse it instead of downloading (ADR-0009). Only LM Studio
   * Runtimes have an external copy to reuse.
   */
  private async locateReusableCopy(
    runtime: ProvisionableRuntime,
    artifact: PinnedArtifact,
  ): Promise<string | undefined> {
    if (!runtime.requiresLmStudioApp) {
      return undefined;
    }
    const existingCopyPath = await this.gateways.lmStudio.locateExistingCopy(artifact.id);
    if (existingCopyPath === undefined) {
      return undefined;
    }
    if (await isArtifactVerified(this.gateways.fileSystem, existingCopyPath, artifact)) {
      return existingCopyPath;
    }
    return undefined;
  }

  private managedPathFor(artifact: PinnedArtifact): string {
    return `${this.modelsDirectoryPath}/${artifact.relativePath}`;
  }
}
