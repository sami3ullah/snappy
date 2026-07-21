import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

import type { ChildRuntimeGateway, ChildRuntimeId } from "./childRuntimeSupervisor.js";
import type { TranscribeAudio, TranscriptionResult } from "./whisperTranscription.js";

/**
 * The real Node-backed whisper.cpp child Runtime (ADR-0003): it runs
 * `whisper-server` (large-v3-turbo, Metal) as a supervised child process on a
 * local port, and the local Transcription Provider POSTs each recorded clip to it.
 *
 * This is the production counterpart to the Seam-3 fakes - the actual process
 * spawn, health check, and HTTP call. Like `nodeGateways.ts` it is an intentionally
 * thin edge with no unit tests of its own; the supervisor and Provider logic above
 * it are tested against stubs. The binary and weights come from Provisioning
 * (issue 06); until those exist `start` fails and the supervisor reports the
 * Runtime "not ready", so `/transcribe` answers 503 rather than hanging.
 */

/** Local port the whisper-server child listens on (kept off the Sidecar's own port). */
const WHISPER_SERVER_PORT = 8771;
const WHISPER_SERVER_BASE_URL = `http://127.0.0.1:${WHISPER_SERVER_PORT}`;

/** How long to wait for whisper-server to start listening before giving up. */
const STARTUP_HEALTH_TIMEOUT_MS = 15_000;
/** How often to poll `/health` while waiting for startup. */
const STARTUP_HEALTH_POLL_INTERVAL_MS = 250;
/** Per-request timeout for a single `/health` probe, so a hung socket never blocks. */
const HEALTH_PROBE_TIMEOUT_MS = 2_000;

export interface NodeWhisperRuntimeOptions {
  /** Absolute path to the whisper-server binary (bundled in the .app, issue 10). */
  serverBinaryPath: string;
  /** Absolute path to the provisioned whisper model weights. */
  modelPath: string;
}

/**
 * Builds the whisper half of the child-Runtime gateway plus the transcribe call.
 * The returned gateway only handles `whisper`; `lmStudio` is a later slice and
 * throws until then, which the supervisor surfaces as "failed"/not-ready.
 */
export function createNodeWhisperRuntime(options: NodeWhisperRuntimeOptions): {
  gateway: ChildRuntimeGateway;
  transcribe: TranscribeAudio;
} {
  let whisperProcess: ChildProcess | undefined;

  const gateway: ChildRuntimeGateway = {
    async start(runtimeId: ChildRuntimeId): Promise<void> {
      if (runtimeId !== "whisper") {
        throw new Error(`nodeWhisperRuntime does not manage the ${runtimeId} Runtime`);
      }
      if (whisperProcess !== undefined && whisperProcess.exitCode === null) {
        return; // already running
      }
      whisperProcess = spawn(
        options.serverBinaryPath,
        ["--model", options.modelPath, "--port", String(WHISPER_SERVER_PORT), "--host", "127.0.0.1"],
        { stdio: "ignore" },
      );
      whisperProcess.on("error", (error) => {
        console.error("[runtime:whisper] process error:", error);
      });

      // `spawn` returns before the server is listening, so wait (bounded) for it
      // to answer `/health` before resolving. Without this the supervisor would
      // health-check an unbound port and immediately mark the Runtime "failed".
      // Throwing on timeout lets the supervisor record the failure legibly.
      await waitUntilHealthy();
    },

    async stop(runtimeId: ChildRuntimeId): Promise<void> {
      if (runtimeId !== "whisper" || whisperProcess === undefined) {
        return;
      }
      whisperProcess.kill("SIGTERM");
      whisperProcess = undefined;
    },

    async isHealthy(runtimeId: ChildRuntimeId): Promise<boolean> {
      if (runtimeId !== "whisper") {
        return false;
      }
      return probeHealth();
    },
  };

  /** A single `/health` probe with a timeout so a hung socket can't block. */
  async function probeHealth(): Promise<boolean> {
    try {
      const response = await fetch(`${WHISPER_SERVER_BASE_URL}/health`, {
        signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /** Polls `/health` until it passes or the startup budget is exhausted (then throws). */
  async function waitUntilHealthy(): Promise<void> {
    const deadline = Date.now() + STARTUP_HEALTH_TIMEOUT_MS;
    for (;;) {
      if (await probeHealth()) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error("whisper-server did not become healthy within the startup timeout");
      }
      await new Promise((resolve) => setTimeout(resolve, STARTUP_HEALTH_POLL_INTERVAL_MS));
    }
  }

  const transcribe: TranscribeAudio = async (audio: Uint8Array): Promise<TranscriptionResult> => {
    // whisper-server accepts the audio file as multipart form data on /inference.
    // Copy into a fresh ArrayBuffer-backed view so it is an unambiguous BlobPart.
    const audioBlobPart = new Uint8Array(audio);
    const form = new FormData();
    form.append("file", new Blob([audioBlobPart], { type: "audio/wav" }), "clip.wav");
    form.append("response_format", "json");

    const response = await fetch(`${WHISPER_SERVER_BASE_URL}/inference`, {
      method: "POST",
      body: form,
      // Bounded so a wedged Runtime surfaces as an error instead of hanging the
      // Shell's push-to-talk release.
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`whisper-server transcription failed: HTTP ${response.status}`);
    }
    const payload = (await response.json()) as { text?: unknown };
    return { text: typeof payload.text === "string" ? payload.text.trim() : "" };
  };

  return { gateway, transcribe };
}

/** Default whisper model path inside the managed models directory (matches the manifest). */
export function defaultWhisperModelPath(modelsDirectoryPath: string): string {
  return path.join(modelsDirectoryPath, "whisper", "ggml-large-v3-turbo.bin");
}
