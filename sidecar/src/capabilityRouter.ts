import type { EndpointContractHandlers } from "./server.js";
import {
  desiredLocalRuntimes,
  loadRoutingConfig,
  type LocalRuntimeId,
  type ProviderId,
  type SnappyRoutingConfig,
} from "./snappyConfig.js";

/**
 * The config-driven router (ADR-0008, ADR-0001). It turns each Endpoint Contract
 * request into a lookup: read the current routing config for that Capability,
 * find the selected Provider in the registry, and delegate. Because it reads the
 * config live on every request, changing the config file reconciles routing with
 * no restart - the reconciliation the spec requires when a Setting changes.
 *
 * Only cloud Providers are registered today; selecting `local` for a Capability
 * that has no local Provider yet yields a clean "not ready" 503 rather than a
 * hang, so a later slice adds a local Provider by registering it here - not by
 * touching routing.
 */

/** `/chat` Provider: streaming SSE Reasoning answer in the canonical wire shape. */
export type ChatProviderHandler = (requestBody: string) => Promise<Response>;

/** `/transcribe-token` Provider: a short-lived cloud Transcription token. */
export type TranscribeTokenProviderHandler = () => Promise<Response>;

/**
 * `/tts` Provider: synthesized Speech audio. Receives the selected Voice from the
 * routing config so the Provider synthesizes with the user's chosen Voice.
 */
export type SpeechProviderHandler = (
  requestBody: string,
  selectedVoice: string | undefined,
) => Promise<Response>;

/**
 * The Providers available for each Capability, keyed by Provider kind. A missing
 * entry means that Provider kind isn't wired for that Capability yet (e.g. no
 * local Provider exists in the cloud-green baseline), and the router reports it
 * as not ready.
 */
export interface ProviderRegistry {
  reasoning: Partial<Record<ProviderId, ChatProviderHandler>>;
  transcription: Partial<Record<ProviderId, TranscribeTokenProviderHandler>>;
  speech: Partial<Record<ProviderId, SpeechProviderHandler>>;
}

/**
 * Holds the current routing config and reloads it from disk on demand. The
 * router reads through `current()` so a `reload()` (triggered by the Shell
 * rewriting the config file) is immediately reflected in routing. `reload()`
 * returns the set of local Runtimes the new config wants running, so the caller
 * can reconcile the process tree (start/stop Runtimes) - a no-op today with only
 * cloud Providers, but the seam later local slices hook into.
 */
export class RoutingConfigStore {
  private currentConfig: SnappyRoutingConfig;

  constructor(
    initialConfig: SnappyRoutingConfig,
    private readonly configFilePath: string | undefined,
    private readonly readFileText: (path: string) => string,
  ) {
    this.currentConfig = initialConfig;
  }

  current(): SnappyRoutingConfig {
    return this.currentConfig;
  }

  /** Re-reads the config file and returns the local Runtimes the new config wants running. */
  reload(): Set<LocalRuntimeId> {
    this.currentConfig = loadRoutingConfig(this.configFilePath, this.readFileText);
    return desiredLocalRuntimes(this.currentConfig);
  }
}

/**
 * The three routing handlers the router produces. Readiness (`/status`) and
 * Provisioning handlers are composed in separately by the entry point, since they
 * report state rather than route Capability requests.
 */
export type RouteHandlers = Pick<
  EndpointContractHandlers,
  "handleChat" | "handleTextToSpeech" | "handleTranscribeToken"
>;

/**
 * Builds the route handlers the HTTP server serves, dispatching each route to the
 * Provider the current config selects. `getRoutingConfig` is read on every
 * request so routing tracks config changes without rebuilding handlers.
 */
export function createRoutingHandlers(options: {
  getRoutingConfig: () => SnappyRoutingConfig;
  providers: ProviderRegistry;
}): RouteHandlers {
  const { getRoutingConfig, providers } = options;

  return {
    handleChat: (requestBody: string) => {
      const selection = getRoutingConfig().reasoning;
      const provider = providers.reasoning[selection.provider];
      if (provider === undefined) {
        return Promise.resolve(providerNotReadyResponse("reasoning", selection.provider));
      }
      return provider(requestBody);
    },

    handleTextToSpeech: (requestBody: string) => {
      const selection = getRoutingConfig().speech;
      const provider = providers.speech[selection.provider];
      if (provider === undefined) {
        return Promise.resolve(providerNotReadyResponse("speech", selection.provider));
      }
      return provider(requestBody, selection.voice);
    },

    handleTranscribeToken: () => {
      const selection = getRoutingConfig().transcription;
      const provider = providers.transcription[selection.provider];
      if (provider === undefined) {
        return Promise.resolve(providerNotReadyResponse("transcription", selection.provider));
      }
      return provider();
    },
  };
}

/**
 * A Capability routed to a Provider that isn't available (e.g. `local` before
 * its Runtime exists) answers 503, mirroring credentials-gating so the Shell can
 * surface "not ready" instead of hanging on a Provider that will never respond.
 */
function providerNotReadyResponse(capability: string, providerId: ProviderId): Response {
  return new Response(
    JSON.stringify({ error: `No '${providerId}' provider is available for ${capability}` }),
    { status: 503, headers: { "content-type": "application/json" } },
  );
}
