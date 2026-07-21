import type { SidecarConfig } from "./config.js";
import type { Capability, ProviderId, SnappyRoutingConfig } from "./snappyConfig.js";

/**
 * Reports per-Capability readiness so the Shell can surface "ready" / "not ready"
 * in the UI instead of hanging on a Provider that will never respond (spec
 * ADR-0006, issue 05: "The Provider reports ready/not-ready state to the UI").
 *
 * Readiness is reported for the Provider each Capability is *currently routed to*,
 * because that is what the user's setup actually depends on:
 *   - cloud   -> ready when its API key is present (credentials-gating).
 *   - local Speech -> ready when the Kokoro Runtime's weights are provisioned and
 *     verified (ADR-0009: not ready until weights verify).
 *   - local Transcription -> ready when the whisper Runtime is provisioned and its
 *     supervised child process is healthy (ADR-0006).
 *   - local Reasoning -> ready when the LM Studio Runtime is provisioned and its
 *     headless server is healthy (ADR-0002, ADR-0006).
 */

/** Readiness of one Capability's currently-selected Provider. */
export interface CapabilityStatus {
  provider: ProviderId;
  ready: boolean;
  /** Short human-readable reason, present when not ready. */
  detail?: string;
}

/** Readiness across all three Capabilities. */
export type StatusReport = Record<Capability, CapabilityStatus>;

/**
 * Builds a status handler for `GET /status`. Reads the live routing config so the
 * report always reflects the current selection, and consults the injected config
 * (for cloud keys) and Kokoro engine (for local Speech readiness).
 */
export function createStatusReporter(options: {
  getRoutingConfig: () => SnappyRoutingConfig;
  config: SidecarConfig;
  /** Whether the local Speech (Kokoro) weights are provisioned and verified. */
  isLocalSpeechReady: () => boolean;
  /** Whether the local Transcription (whisper) Runtime is provisioned and healthy. */
  isLocalTranscriptionReady: () => boolean;
  /** Whether the local Reasoning (LM Studio) Runtime is provisioned and healthy. Defaults to not ready. */
  isLocalReasoningReady?: () => boolean;
}): () => Promise<Response> {
  const {
    getRoutingConfig,
    config,
    isLocalSpeechReady,
    isLocalTranscriptionReady,
    isLocalReasoningReady = () => false,
  } = options;

  return () => {
    const routingConfig = getRoutingConfig();
    const report: StatusReport = {
      reasoning: reasoningStatus(routingConfig.reasoning.provider, config, isLocalReasoningReady),
      transcription: transcriptionStatus(routingConfig.transcription.provider, config, isLocalTranscriptionReady),
      speech: speechStatus(routingConfig.speech.provider, config, isLocalSpeechReady),
    };
    return Promise.resolve(
      new Response(JSON.stringify(report), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
}

function reasoningStatus(
  provider: ProviderId,
  config: SidecarConfig,
  isLocalReasoningReady: () => boolean,
): CapabilityStatus {
  if (provider === "cloud") {
    return cloudStatus(provider, config.anthropicApiKey !== undefined, "Anthropic");
  }
  // Local Reasoning (Qwen via LM Studio): ready once its weights are provisioned
  // and the headless LM Studio server is healthy (ADR-0002, ADR-0006).
  if (isLocalReasoningReady()) {
    return { provider, ready: true };
  }
  return { provider, ready: false, detail: "On-device reasoning (Qwen via LM Studio) is not ready" };
}

function transcriptionStatus(
  provider: ProviderId,
  config: SidecarConfig,
  isLocalTranscriptionReady: () => boolean,
): CapabilityStatus {
  if (provider === "cloud") {
    return cloudStatus(provider, config.assemblyAiApiKey !== undefined, "AssemblyAI");
  }
  // Local Transcription (whisper): ready once its weights are provisioned and the
  // supervised child process is healthy (ADR-0003, ADR-0006).
  if (isLocalTranscriptionReady()) {
    return { provider, ready: true };
  }
  return { provider, ready: false, detail: "On-device transcription (whisper) is not ready" };
}

function speechStatus(
  provider: ProviderId,
  config: SidecarConfig,
  isLocalSpeechReady: () => boolean,
): CapabilityStatus {
  if (provider === "cloud") {
    return cloudStatus(provider, config.elevenLabsApiKey !== undefined, "ElevenLabs");
  }
  // Local Speech (Kokoro): ready once Provisioning has downloaded and verified its
  // weights (ADR-0009: not ready until weights verify).
  if (isLocalSpeechReady()) {
    return { provider, ready: true };
  }
  return { provider, ready: false, detail: "Kokoro voice model is not installed yet" };
}

function cloudStatus(provider: ProviderId, hasKey: boolean, providerName: string): CapabilityStatus {
  if (hasKey) {
    return { provider, ready: true };
  }
  return { provider, ready: false, detail: `${providerName} API key is not configured` };
}
