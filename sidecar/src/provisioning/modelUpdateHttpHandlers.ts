import {
  PROVISIONING_MANIFEST,
  type ProvisionableRuntime,
  type ProvisionableRuntimeId,
} from "./manifest.js";
import type { ProvisioningController } from "./controller.js";
import { computeAvailableUpdates, type ModelUpdateAvailability } from "./modelUpdates.js";
import type { InstalledPinStore } from "./pinStore.js";
import { MODEL_UPDATE_CATALOG, type CatalogModelUpdate } from "./updateCatalog.js";

/**
 * The HTTP surface for explicit model updates (issue 11), kept separate from the
 * fresh-install Provisioning routes so the two concerns stay legible:
 *
 *   - `GET /model-updates` surfaces which updates exist. It only compares the
 *     static catalog against the persisted pin - it never fetches anything, which
 *     is what lets the app tell the user "an update is available" without spending
 *     bandwidth (spec user story 42).
 *   - `POST /model-update-apply` (body `{ "runtimeId": "..." }`) is the explicit
 *     opt-in: it starts downloading the newer version through the shared
 *     Provisioning path. Progress is reported on the existing `GET /provision-status`
 *     (it is literally the same background run), and the pin advances only on a
 *     verified success.
 */

export interface ModelUpdateHttpHandlers {
  reportModelUpdates(): Promise<Response>;
  applyModelUpdate(requestBody: string): Promise<Response>;
}

export interface ModelUpdateHttpHandlerOptions {
  controller: ProvisioningController;
  pinStore: InstalledPinStore;
  catalog?: readonly CatalogModelUpdate[];
  baselineManifest?: readonly ProvisionableRuntime[];
  /** Whether a Runtime's currently-pinned weights verify on disk (from the orchestrator). */
  isRuntimeProvisioned: (runtimeId: ProvisionableRuntimeId) => Promise<boolean>;
}

export function createModelUpdateHttpHandlers(
  options: ModelUpdateHttpHandlerOptions,
): ModelUpdateHttpHandlers {
  const catalog = options.catalog ?? MODEL_UPDATE_CATALOG;
  const baselineManifest = options.baselineManifest ?? PROVISIONING_MANIFEST;
  const knownRuntimeIds = new Set(baselineManifest.map((runtime) => runtime.id));

  return {
    reportModelUpdates: async () => {
      const updates: ModelUpdateAvailability[] = await computeAvailableUpdates({
        catalog,
        pinStore: options.pinStore,
        baselineManifest,
        isRuntimeProvisioned: options.isRuntimeProvisioned,
      });
      return jsonResponse({ updates }, 200);
    },

    applyModelUpdate: (requestBody: string) => {
      const runtimeId = parseRequestedRuntimeId(requestBody, knownRuntimeIds);
      if (runtimeId === undefined) {
        return Promise.resolve(
          jsonResponse({ error: "Request must name a known runtimeId to update." }, 400),
        );
      }
      // Explicit, user-initiated: start the update download through Provisioning.
      const status = options.controller.startUpdate(runtimeId);
      return Promise.resolve(jsonResponse(status, 202));
    },
  };
}

/** Reads `{ "runtimeId": "..." }`, returning it only if it names a known Runtime. */
function parseRequestedRuntimeId(
  requestBody: string,
  knownRuntimeIds: ReadonlySet<ProvisionableRuntimeId>,
): ProvisionableRuntimeId | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(requestBody);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") {
    return undefined;
  }
  const runtimeId = (parsed as { runtimeId?: unknown }).runtimeId;
  if (typeof runtimeId === "string" && knownRuntimeIds.has(runtimeId as ProvisionableRuntimeId)) {
    return runtimeId as ProvisionableRuntimeId;
  }
  return undefined;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
