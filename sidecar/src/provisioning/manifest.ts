/**
 * The pinned Provisioning manifest (ADR-0009): exactly which artifacts each local
 * Runtime needs, pinned to a specific version with an expected size and checksum.
 *
 * Pinning is deliberate - a working setup stays working, and updates are explicit,
 * never a silent background download (ADR-0009, spec user stories 40-42). The
 * checksum is what lets a corrupted download be detected and re-fetched, and the
 * size feeds the disk preflight and the progress bar before a byte is fetched.
 *
 * All artifacts are downloaded into one Snappy-managed models directory so
 * reclaiming disk or uninstalling is a single obvious action (ADR-0009). LM Studio
 * itself is a vendor app installed separately (ADR-0002), not a downloaded weight.
 */

/** The local Runtimes Provisioning can set up (matches `snappyConfig.ts`). */
export type ProvisionableRuntimeId = "lmStudio" | "whisper" | "kokoro";

/** One pinned, downloadable file (model weights, voice pack, etc.). */
export interface PinnedArtifact {
  /** Stable id, unique within the manifest (e.g. "qwen3-vl-8b"). */
  id: string;
  /** Human-readable name for progress UI. */
  displayName: string;
  /** Path, relative to the managed models directory, where the finished file lives. */
  relativePath: string;
  /** Pinned download URL for this exact version. */
  url: string;
  /** Expected lowercase-hex SHA-256 of the finished file; the verification anchor. */
  sha256: string;
  /** Expected size in bytes - drives the disk preflight and progress totals. */
  sizeBytes: number;
  /**
   * Pinned version string (ADR-0009: versions are pinned). Carried for display in
   * a later slice (issue 09) and to make an explicit version bump legible in the
   * manifest; the actual pin is enforced by the `url` + `sha256`.
   */
  version: string;
}

/** A local Runtime plus the pinned artifacts it needs to be usable. */
export interface ProvisionableRuntime {
  id: ProvisionableRuntimeId;
  displayName: string;
  /**
   * Whether this Runtime needs the LM Studio vendor app installed before its
   * artifacts are usable (only Reasoning/LM Studio). Preflight installs it if
   * missing (ADR-0002); the others run inside the Sidecar or a bundled binary.
   */
  requiresLmStudioApp: boolean;
  artifacts: PinnedArtifact[];
}

/**
 * The v1 pinned manifest. URLs/checksums are the pinned artifacts Provisioning
 * fetches; bumping any of these is an explicit, opt-in update (ADR-0009), not an
 * automatic one. Sizes are approximate resident download sizes used for preflight
 * and progress.
 */
export const PROVISIONING_MANIFEST: readonly ProvisionableRuntime[] = [
  {
    id: "lmStudio",
    displayName: "Reasoning (Qwen3-VL 8B)",
    requiresLmStudioApp: true,
    artifacts: [
      {
        id: "qwen3-vl-8b",
        displayName: "Qwen3-VL 8B (4-bit MLX)",
        relativePath: "lmstudio/qwen3-vl-8b-mlx-4bit.gguf",
        url: "https://models.snappy.local/qwen3-vl-8b/v1.0/qwen3-vl-8b-mlx-4bit.gguf",
        sha256: "0000000000000000000000000000000000000000000000000000000000000000",
        sizeBytes: 6_000_000_000,
        version: "1.0",
      },
    ],
  },
  {
    id: "whisper",
    displayName: "Transcription (whisper large-v3-turbo)",
    requiresLmStudioApp: false,
    artifacts: [
      {
        id: "whisper-large-v3-turbo",
        displayName: "whisper large-v3-turbo (Metal)",
        relativePath: "whisper/ggml-large-v3-turbo.bin",
        url: "https://models.snappy.local/whisper/large-v3-turbo/v1.0/ggml-large-v3-turbo.bin",
        sha256: "1111111111111111111111111111111111111111111111111111111111111111",
        sizeBytes: 1_600_000_000,
        version: "1.0",
      },
    ],
  },
  {
    id: "kokoro",
    displayName: "Speech (Kokoro-82M)",
    requiresLmStudioApp: false,
    artifacts: [
      {
        id: "kokoro-82m-onnx",
        displayName: "Kokoro-82M (ONNX)",
        relativePath: "kokoro/kokoro-82m.onnx",
        url: "https://models.snappy.local/kokoro/v1.0/kokoro-82m.onnx",
        sha256: "2222222222222222222222222222222222222222222222222222222222222222",
        sizeBytes: 330_000_000,
        version: "1.0",
      },
      {
        id: "kokoro-voices",
        displayName: "Kokoro voices",
        relativePath: "kokoro/voices.bin",
        url: "https://models.snappy.local/kokoro/v1.0/voices.bin",
        sha256: "3333333333333333333333333333333333333333333333333333333333333333",
        sizeBytes: 27_000_000,
        version: "1.0",
      },
    ],
  },
];

/** Every artifact across all Runtimes, flattened - handy for totals and lookups. */
export function allArtifacts(manifest: readonly ProvisionableRuntime[] = PROVISIONING_MANIFEST): PinnedArtifact[] {
  return manifest.flatMap((runtime) => runtime.artifacts);
}

/** Finds a Runtime in a manifest by id. */
export function findRuntime(
  runtimeId: ProvisionableRuntimeId,
  manifest: readonly ProvisionableRuntime[] = PROVISIONING_MANIFEST,
): ProvisionableRuntime | undefined {
  return manifest.find((runtime) => runtime.id === runtimeId);
}

/** Resolves a list of Runtime ids to their manifest entries, dropping unknown ids. */
export function resolveRuntimes(
  runtimeIds: readonly ProvisionableRuntimeId[],
  manifest: readonly ProvisionableRuntime[] = PROVISIONING_MANIFEST,
): ProvisionableRuntime[] {
  return runtimeIds
    .map((runtimeId) => findRuntime(runtimeId, manifest))
    .filter((runtime): runtime is ProvisionableRuntime => runtime !== undefined);
}

/** Total bytes to download for a set of Runtimes - the disk-space preflight input. */
export function totalDownloadBytes(runtimes: readonly ProvisionableRuntime[]): number {
  return runtimes.reduce(
    (sum, runtime) => sum + runtime.artifacts.reduce((runtimeSum, artifact) => runtimeSum + artifact.sizeBytes, 0),
    0,
  );
}
