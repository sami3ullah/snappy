/**
 * Lazy, per-Provider child-Runtime supervision (ADR-0006). Some local Providers
 * delegate to a separate on-device process - whisper.cpp for Transcription now,
 * LM Studio for Reasoning later - and something must own those processes so they
 * start only when the current config needs them and never linger or hang the app.
 *
 * The supervisor reconciles a *desired* set of child Runtimes (derived from the
 * routing config) against what is running: it starts the ones that should run,
 * stops the ones that shouldn't, and health-checks each so the Sidecar can report
 * "not ready" instead of hanging on a dead Runtime. Kokoro is deliberately not
 * here - it runs in-process (ADR-0010), so it has no child process to supervise.
 *
 * All process I/O goes through the injected `ChildRuntimeGateway`, the one Seam-3
 * boundary the tests stub, so reconcile/health logic is exercised without spawning
 * anything real.
 */

/** The child-process Runtimes the supervisor can own (in-process Kokoro is excluded). */
export type ChildRuntimeId = "whisper" | "lmStudio";

/**
 * A child Runtime's lifecycle state, surfaced to `/status`:
 *   stopped  - not running (not currently desired).
 *   starting - start requested, health not yet confirmed.
 *   ready    - running and health-checks pass; safe to route to.
 *   failed   - start or health-check failed; the Provider reports "not ready".
 */
export type ChildRuntimeState = "stopped" | "starting" | "ready" | "failed";

/**
 * The process boundary: how to actually start, stop, and health-check a child
 * Runtime. Injected so the supervisor's reconcile/health logic is testable with a
 * fake, and so the real Node implementation (`nodeChildRuntimeGateway.ts`) stays
 * a thin, untested edge.
 */
export interface ChildRuntimeGateway {
  /** Spawns the Runtime's process. Rejects if it cannot be launched. */
  start(runtimeId: ChildRuntimeId): Promise<void>;
  /** Terminates the Runtime's process. Safe to call when already stopped. */
  stop(runtimeId: ChildRuntimeId): Promise<void>;
  /** Whether the Runtime is up and answering health checks. */
  isHealthy(runtimeId: ChildRuntimeId): Promise<boolean>;
}

export class ChildRuntimeSupervisor {
  private readonly gateway: ChildRuntimeGateway;
  private readonly stateByRuntime = new Map<ChildRuntimeId, ChildRuntimeState>();

  constructor(gateway: ChildRuntimeGateway) {
    this.gateway = gateway;
  }

  /** The last known state of a Runtime; "stopped" until it is first reconciled. */
  state(runtimeId: ChildRuntimeId): ChildRuntimeState {
    return this.stateByRuntime.get(runtimeId) ?? "stopped";
  }

  /** Whether a Runtime is running and healthy, so a Provider may route to it. */
  isReady(runtimeId: ChildRuntimeId): boolean {
    return this.state(runtimeId) === "ready";
  }

  /**
   * Reconciles running Runtimes against the desired set: starts (and health-checks)
   * each desired Runtime that isn't already ready, and stops each running Runtime
   * that is no longer desired. Lazy - a Runtime absent from `desiredRuntimeIds` is
   * never started. Idempotent - reconciling to the same set re-verifies health
   * without needless restarts.
   *
   * Desired Runtimes are started *concurrently*, not one after another. A slow or
   * hanging start (e.g. LM Studio waiting out its health timeout because its model
   * isn't downloaded yet) must never delay an unrelated Runtime that is ready to go
   * (e.g. whisper, which comes up in ~1s). Each `ensureRuntimeReady` isolates its
   * own failure, so running them together is safe.
   */
  async reconcile(desiredRuntimeIds: ReadonlySet<ChildRuntimeId>): Promise<void> {
    // Stop anything running that is no longer desired (e.g. Transcription switched
    // back to cloud), freeing its memory. Stops run concurrently for the same reason
    // starts do: one Runtime's slow teardown shouldn't hold up the others.
    const runtimesToStop = [...this.stateByRuntime]
      .filter(([runtimeId, state]) => state !== "stopped" && !desiredRuntimeIds.has(runtimeId))
      .map(([runtimeId]) => runtimeId);
    await Promise.all(runtimesToStop.map((runtimeId) => this.stopRuntime(runtimeId)));

    // Start (or re-verify) each desired Runtime concurrently so a slow one can't
    // starve the others.
    await Promise.all([...desiredRuntimeIds].map((runtimeId) => this.ensureRuntimeReady(runtimeId)));
  }

  /** Re-checks a running Runtime's health and updates its state; useful before routing. */
  async refreshHealth(runtimeId: ChildRuntimeId): Promise<ChildRuntimeState> {
    if (this.state(runtimeId) === "stopped") {
      return "stopped";
    }
    const healthy = await this.gateway.isHealthy(runtimeId).catch(() => false);
    this.stateByRuntime.set(runtimeId, healthy ? "ready" : "failed");
    return this.state(runtimeId);
  }

  /** Stops every running Runtime (called on Sidecar shutdown). */
  async stopAll(): Promise<void> {
    for (const [runtimeId, state] of this.stateByRuntime) {
      if (state !== "stopped") {
        await this.stopRuntime(runtimeId);
      }
    }
  }

  private async ensureRuntimeReady(runtimeId: ChildRuntimeId): Promise<void> {
    // Already ready: just re-verify health so a Runtime that died is caught.
    if (this.state(runtimeId) === "ready") {
      await this.refreshHealth(runtimeId);
      return;
    }

    this.stateByRuntime.set(runtimeId, "starting");
    try {
      await this.gateway.start(runtimeId);
      const healthy = await this.gateway.isHealthy(runtimeId);
      this.stateByRuntime.set(runtimeId, healthy ? "ready" : "failed");
    } catch (error) {
      console.error(`[runtime:${runtimeId}] failed to start:`, error);
      this.stateByRuntime.set(runtimeId, "failed");
    }
  }

  private async stopRuntime(runtimeId: ChildRuntimeId): Promise<void> {
    try {
      await this.gateway.stop(runtimeId);
    } catch (error) {
      console.error(`[runtime:${runtimeId}] failed to stop:`, error);
    }
    this.stateByRuntime.set(runtimeId, "stopped");
  }
}
