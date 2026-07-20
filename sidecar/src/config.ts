/**
 * Sidecar configuration.
 *
 * For the cloud-green baseline (issue 03) the Sidecar is wired to the cloud
 * Providers, and their credentials arrive through the environment - the same
 * secret model clicky's Worker used, just read from `process.env` instead of
 * Cloudflare secrets. Moving these into the macOS Keychain and a per-Capability
 * config file is issue 04's job, behind this same shape.
 */
export interface SidecarConfig {
  /** TCP port the Sidecar listens on. The Shell and Sidecar agree on this value. */
  port: number;
  /** Anthropic key for cloud Reasoning (`/chat`). Absent -> `/chat` is not offered. */
  anthropicApiKey?: string;
  /** AssemblyAI key for cloud Transcription (`/transcribe-token`). Absent -> not offered. */
  assemblyAiApiKey?: string;
  /** ElevenLabs key for cloud Speech (`/tts`). Absent -> not offered. */
  elevenLabsApiKey?: string;
  /** ElevenLabs Voice the `/tts` route synthesizes with. */
  elevenLabsVoiceId?: string;
  /**
   * Absolute path to the human-readable routing config file (Provider + Model
   * Slot + Voice per Capability) the Shell writes into Application Support. Absent
   * (e.g. standalone dev runs before the Shell writes one) -> the Sidecar uses the
   * cloud-green defaults. This file holds NO secrets - keys stay in the Keychain
   * and arrive as the fields above. (spec ADR-0008)
   */
  configFilePath?: string;
  /**
   * Absolute path to the bundled `whisper-server` binary used by the local
   * Transcription Runtime (ADR-0003). Provided by the Shell/packaging (issue 10);
   * absent in dev, where the whisper Runtime simply reports "not ready".
   */
  whisperServerBinaryPath?: string;
}

/** Default port. Must match `SnappyEndpointConfiguration.defaultLocalSidecarPort` in the Shell. */
export const DEFAULT_SIDECAR_PORT = 8765;

/**
 * Reads the Sidecar configuration from a process environment. Pure over its
 * `environment` argument (no direct `process.env` access) so it can be unit
 * tested. Empty-string values are treated as absent, so an unset Cloudflare-style
 * secret and an empty one behave identically.
 */
export function readConfigFromEnvironment(environment: NodeJS.ProcessEnv): SidecarConfig {
  return {
    port: parsePort(environment.SNAPPY_SIDECAR_PORT) ?? DEFAULT_SIDECAR_PORT,
    anthropicApiKey: nonEmptyOrUndefined(environment.ANTHROPIC_API_KEY),
    assemblyAiApiKey: nonEmptyOrUndefined(environment.ASSEMBLYAI_API_KEY),
    elevenLabsApiKey: nonEmptyOrUndefined(environment.ELEVENLABS_API_KEY),
    elevenLabsVoiceId: nonEmptyOrUndefined(environment.ELEVENLABS_VOICE_ID),
    configFilePath: nonEmptyOrUndefined(environment.SNAPPY_CONFIG_PATH),
    whisperServerBinaryPath: nonEmptyOrUndefined(environment.SNAPPY_WHISPER_SERVER_PATH),
  };
}

function nonEmptyOrUndefined(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmedValue = value.trim();
  return trimmedValue.length > 0 ? trimmedValue : undefined;
}

function parsePort(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsedPort = Number.parseInt(value, 10);
  if (Number.isNaN(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    return undefined;
  }
  return parsedPort;
}
