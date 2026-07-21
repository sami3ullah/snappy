import {
  PROVISIONING_MANIFEST,
  type ProvisionableRuntime,
  type ProvisionableRuntimeId,
} from "./manifest.js";
import type { ProvisioningController } from "./controller.js";

/**
 * The HTTP surface for Provisioning: thin adapters that turn `POST /provision`,
 * `GET /provision-status`, and `POST /provision-cancel` into controller calls. The
 * Shell (issue 09's onboarding UI) drives Provisioning through these; here they are
 * just transport, so all the machinery stays in the controller/orchestrator.
 */

export interface ProvisioningHttpHandlers {
  startProvisioning(requestBody: string): Promise<Response>;
  reportProvisioningStatus(): Promise<Response>;
  cancelProvisioning(): Promise<Response>;
}

export function createProvisioningHttpHandlers(
  controller: ProvisioningController,
  manifest: readonly ProvisionableRuntime[] = PROVISIONING_MANIFEST,
): ProvisioningHttpHandlers {
  const knownRuntimeIds = new Set(manifest.map((runtime) => runtime.id));

  return {
    startProvisioning: (requestBody: string) => {
      // The body may name which Runtimes to provision; absent/empty means all of
      // them (the "Set up local mode" one-click default).
      const requestedRuntimeIds = parseRequestedRuntimeIds(requestBody, knownRuntimeIds)
        ?? manifest.map((runtime) => runtime.id);

      const status = controller.start(requestedRuntimeIds);
      return Promise.resolve(jsonResponse(status, 202));
    },

    reportProvisioningStatus: () => Promise.resolve(jsonResponse(controller.status(), 200)),

    cancelProvisioning: () => {
      controller.cancel();
      return Promise.resolve(jsonResponse(controller.status(), 200));
    },
  };
}

/**
 * Reads an optional `{ "runtimes": ["kokoro", ...] }` selection from the request
 * body, keeping only known Runtime ids. Returns undefined when the body is absent,
 * empty, unparseable, or specifies no valid Runtimes, so the caller can default to
 * "all".
 */
function parseRequestedRuntimeIds(
  requestBody: string,
  knownRuntimeIds: ReadonlySet<ProvisionableRuntimeId>,
): ProvisionableRuntimeId[] | undefined {
  if (requestBody.trim().length === 0) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(requestBody);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || !Array.isArray((parsed as { runtimes?: unknown }).runtimes)) {
    return undefined;
  }
  const requestedRuntimeIds = (parsed as { runtimes: unknown[] }).runtimes.filter(
    (runtimeId): runtimeId is ProvisionableRuntimeId =>
      typeof runtimeId === "string" && knownRuntimeIds.has(runtimeId as ProvisionableRuntimeId),
  );
  return requestedRuntimeIds.length > 0 ? requestedRuntimeIds : undefined;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
