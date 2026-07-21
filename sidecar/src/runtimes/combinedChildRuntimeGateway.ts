import type { ChildRuntimeGateway, ChildRuntimeId } from "./childRuntimeSupervisor.js";

/**
 * Composes the per-Runtime child gateways (whisper, LM Studio) into the single
 * `ChildRuntimeGateway` the supervisor drives, dispatching each call to the gateway
 * that owns that Runtime. This keeps each real Runtime edge (`nodeWhisperRuntime`,
 * `nodeLmStudioRuntime`) focused on its own process while the supervisor sees one
 * uniform boundary.
 */
export function combineChildRuntimeGateways(
  gatewaysByRuntime: Record<ChildRuntimeId, ChildRuntimeGateway>,
): ChildRuntimeGateway {
  return {
    start(runtimeId: ChildRuntimeId): Promise<void> {
      return gatewaysByRuntime[runtimeId].start(runtimeId);
    },
    stop(runtimeId: ChildRuntimeId): Promise<void> {
      return gatewaysByRuntime[runtimeId].stop(runtimeId);
    },
    isHealthy(runtimeId: ChildRuntimeId): Promise<boolean> {
      return gatewaysByRuntime[runtimeId].isHealthy(runtimeId);
    },
  };
}
