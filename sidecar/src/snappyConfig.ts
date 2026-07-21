/**
 * The Sidecar's routing configuration: which Provider answers each Capability,
 * and with which Model Slot / Voice.
 *
 * This is the "single source of truth" config file from ADR-0008. It is
 * human-readable JSON living in Application Support, written by the Shell when
 * the user changes a Setting and read here to decide how to route each Endpoint
 * Contract request. It deliberately holds NO secrets: API keys live in the macOS
 * Keychain and reach the Sidecar through the environment (see `config.ts`), never
 * this file.
 *
 * With only cloud Providers wired so far (issue 03's cloud-green baseline), the
 * defaults route every Capability to its cloud Provider. Selecting `local` is
 * already representable here - the router simply reports "not ready" until a
 * local Provider is registered in a later slice - so wiring a local Provider
 * becomes a registration change, not a routing rewrite. (spec ADR-0008, ADR-0001)
 */

/** The three AI Capabilities Snappy routes, each independently configurable. */
export type Capability = "reasoning" | "transcription" | "speech";

/** The Provider kinds a Capability can be routed to. */
export type ProviderId = "local" | "cloud";

/** The on-device Runtimes a local Provider delegates to (spec ADR-0002/0003/0004). */
export type LocalRuntimeId = "lmStudio" | "whisper" | "kokoro";

/**
 * One Capability's selection: which Provider serves it, which Model Slot that
 * Provider should load, and - for Speech - which Voice to synthesize with.
 */
export interface CapabilitySelection {
  provider: ProviderId;
  /** Provider-specific model identifier (e.g. a Claude model id, or a local Slot name). */
  modelSlot: string;
  /** Speech only: the Voice to synthesize with (an ElevenLabs voice id, or a Kokoro voice name). */
  voice?: string;
}

/** The full routing configuration: one selection per Capability. */
export interface SnappyRoutingConfig {
  reasoning: CapabilitySelection;
  transcription: CapabilitySelection;
  speech: CapabilitySelection;
}

/**
 * The cloud-green defaults used when no config file exists yet. Every Capability
 * routes to its cloud Provider, preserving clicky's original behaviour until the
 * user (or a later local slice) selects otherwise. The Model Slots mirror the
 * defaults clicky shipped with.
 */
export const DEFAULT_ROUTING_CONFIG: SnappyRoutingConfig = {
  reasoning: { provider: "cloud", modelSlot: "claude-sonnet-4-6" },
  transcription: { provider: "cloud", modelSlot: "u3-rt-pro" },
  speech: { provider: "cloud", modelSlot: "eleven_flash_v2_5" },
};

/** The Capabilities in a stable order, for iterating without hardcoding the list repeatedly. */
export const ALL_CAPABILITIES: readonly Capability[] = ["reasoning", "transcription", "speech"];

/**
 * The local Runtime each Capability's local Provider delegates to. This is the
 * reconciliation seam: `desiredLocalRuntimes` maps a routing config onto the set
 * of Runtimes that should be running, which a later slice uses to actually start
 * and stop them. Cloud Providers need no local Runtime, so a Capability routed
 * to the cloud contributes nothing to the set.
 */
const LOCAL_RUNTIME_FOR_CAPABILITY: Record<Capability, LocalRuntimeId> = {
  reasoning: "lmStudio",
  transcription: "whisper",
  speech: "kokoro",
};

/**
 * The set of on-device Runtimes that should be running for a given routing
 * config: exactly the local Runtimes backing the Capabilities currently routed
 * to their local Provider. Lazy, per-Provider startup (ADR-0006) means Runtimes
 * for cloud-routed Capabilities are never launched. Pure, so reconciliation
 * decisions are unit-testable without touching any real process.
 */
export function desiredLocalRuntimes(config: SnappyRoutingConfig): Set<LocalRuntimeId> {
  const runtimes = new Set<LocalRuntimeId>();
  for (const capability of ALL_CAPABILITIES) {
    if (config[capability].provider === "local") {
      runtimes.add(LOCAL_RUNTIME_FOR_CAPABILITY[capability]);
    }
  }
  return runtimes;
}

/**
 * Parses the routing config from the file's raw JSON text, merging it over the
 * cloud-green defaults so a partial or slightly malformed file still yields a
 * complete, usable config rather than crashing the Sidecar. Any field that is
 * missing or fails validation falls back to its default; a file that isn't even
 * valid JSON yields the defaults wholesale. Being tolerant here matters because
 * this file is user-facing and the Sidecar must keep routing regardless.
 */
export function parseRoutingConfig(rawJson: string): SnappyRoutingConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return cloneDefaultRoutingConfig();
  }

  if (parsed === null || typeof parsed !== "object") {
    return cloneDefaultRoutingConfig();
  }

  const parsedObject = parsed as Record<string, unknown>;
  return {
    reasoning: mergeCapabilitySelection(parsedObject.reasoning, DEFAULT_ROUTING_CONFIG.reasoning),
    transcription: mergeCapabilitySelection(parsedObject.transcription, DEFAULT_ROUTING_CONFIG.transcription),
    speech: mergeCapabilitySelection(parsedObject.speech, DEFAULT_ROUTING_CONFIG.speech),
  };
}

/**
 * Loads the routing config from a file path using an injected file reader, so
 * the load-and-fallback behaviour is testable without a real filesystem. A
 * missing or unreadable file (e.g. before the Shell has written one) yields the
 * cloud-green defaults rather than an error.
 */
export function loadRoutingConfig(
  configFilePath: string | undefined,
  readFileText: (path: string) => string,
): SnappyRoutingConfig {
  if (configFilePath === undefined || configFilePath.trim().length === 0) {
    return cloneDefaultRoutingConfig();
  }

  let rawJson: string;
  try {
    rawJson = readFileText(configFilePath);
  } catch {
    return cloneDefaultRoutingConfig();
  }

  return parseRoutingConfig(rawJson);
}

/** Validates and merges one Capability's selection over its default. */
function mergeCapabilitySelection(
  candidate: unknown,
  defaultSelection: CapabilitySelection,
): CapabilitySelection {
  if (candidate === null || typeof candidate !== "object") {
    return { ...defaultSelection };
  }

  const candidateObject = candidate as Record<string, unknown>;

  const provider = candidateObject.provider === "local" || candidateObject.provider === "cloud"
    ? candidateObject.provider
    : defaultSelection.provider;

  const modelSlot = typeof candidateObject.modelSlot === "string" && candidateObject.modelSlot.trim().length > 0
    ? candidateObject.modelSlot
    : defaultSelection.modelSlot;

  const voice = typeof candidateObject.voice === "string" && candidateObject.voice.trim().length > 0
    ? candidateObject.voice
    : defaultSelection.voice;

  return voice === undefined ? { provider, modelSlot } : { provider, modelSlot, voice };
}

/** A deep-ish copy of the defaults so callers never mutate the shared constant. */
function cloneDefaultRoutingConfig(): SnappyRoutingConfig {
  return {
    reasoning: { ...DEFAULT_ROUTING_CONFIG.reasoning },
    transcription: { ...DEFAULT_ROUTING_CONFIG.transcription },
    speech: { ...DEFAULT_ROUTING_CONFIG.speech },
  };
}
