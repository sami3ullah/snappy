import { spawn } from "node:child_process";
import { once } from "node:events";
import sharp from "sharp";

import type { ChildRuntimeGateway, ChildRuntimeId } from "./childRuntimeSupervisor.js";
import type {
  DownscaleScreenshot,
  DownscaledScreenshot,
  OpenAiChatRequest,
  Screenshot,
  StreamChatCompletion,
} from "./lmStudioReasoning.js";

/**
 * The real Node-backed LM Studio Runtime (ADR-0002): it drives LM Studio
 * *headlessly* via the `lms` CLI so the user never opens it, and talks to its
 * OpenAI-compatible HTTP endpoint to stream Qwen3-VL completions.
 *
 * Like `nodeWhisperRuntime.ts` this is an intentionally thin edge with no unit
 * tests of its own - the translation, SSE adaptation, Point Tag repair, and
 * coordinate remapping above it are all tested against stubs. Three real effects
 * live here: starting/stopping/health-checking `lms server`, POSTing a completion,
 * and downscaling a screenshot with `sharp`. LM Studio and the weights come from
 * Provisioning (issue 06); until they exist `start` fails and the supervisor
 * reports the Runtime "not ready", so `/chat` answers 503 rather than hanging.
 */

/** LM Studio's default local server address (its OpenAI-compatible endpoint). */
const LM_STUDIO_BASE_URL = "http://127.0.0.1:1234";

/** How long to wait for `lms server` to answer before giving up. */
const STARTUP_HEALTH_TIMEOUT_MS = 30_000;
const STARTUP_HEALTH_POLL_INTERVAL_MS = 500;
const HEALTH_PROBE_TIMEOUT_MS = 2_000;

/**
 * The uniform factor screenshots are downscaled by before being sent to the model
 * (ADR-0005: "downscaled moderately"). Halving each dimension roughly quarters the
 * pixel count - a meaningful latency/memory win - while keeping enough detail for
 * grounding. This is the empirically-tunable knob the ADR calls out; the inverse
 * remap that scales the model's coordinates back up is derived from this factor.
 */
const SCREENSHOT_DOWNSCALE_FACTOR = 0.5;

export interface NodeLmStudioRuntimeOptions {
  /** The Model Slot (LM Studio model id) to ensure is loaded, e.g. "qwen3-vl-8b". */
  modelSlot: string;
}

/**
 * Builds the LM Studio half of the child-Runtime gateway plus the completion and
 * downscale seams. The returned gateway only handles `lmStudio`; `whisper` is the
 * other gateway's job and throws here.
 */
export function createNodeLmStudioRuntime(options: NodeLmStudioRuntimeOptions): {
  gateway: ChildRuntimeGateway;
  streamChatCompletion: StreamChatCompletion;
  downscaleScreenshot: DownscaleScreenshot;
} {
  const gateway: ChildRuntimeGateway = {
    async start(runtimeId: ChildRuntimeId): Promise<void> {
      if (runtimeId !== "lmStudio") {
        throw new Error(`nodeLmStudioRuntime does not manage the ${runtimeId} Runtime`);
      }
      // Start LM Studio's headless server. `lms server start` is idempotent - if a
      // server is already running it returns promptly - so we don't track a child
      // process handle the way whisper does; LM Studio owns its own daemon.
      await runLmsCommand(["server", "start"]);
      // Load the selected Model Slot so the first `/chat` doesn't pay a cold JIT
      // load inside the request. Best-effort: if the model is already loaded (or
      // JIT loading is enabled) this is a quick no-op.
      await runLmsCommand(["load", options.modelSlot]).catch((error) => {
        console.warn(`[runtime:lmStudio] could not preload ${options.modelSlot}:`, error);
      });
      await waitUntilHealthy();
    },

    async stop(runtimeId: ChildRuntimeId): Promise<void> {
      if (runtimeId !== "lmStudio") {
        return;
      }
      await runLmsCommand(["server", "stop"]).catch((error) => {
        console.error("[runtime:lmStudio] failed to stop server:", error);
      });
    },

    async isHealthy(runtimeId: ChildRuntimeId): Promise<boolean> {
      if (runtimeId !== "lmStudio") {
        return false;
      }
      return probeHealth();
    },
  };

  const streamChatCompletion: StreamChatCompletion = async (
    request: OpenAiChatRequest,
  ): Promise<ReadableStream<Uint8Array>> => {
    const response = await fetch(`${LM_STUDIO_BASE_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    if (!response.ok || response.body === null) {
      throw new Error(`LM Studio chat completion failed: HTTP ${response.status}`);
    }
    return response.body;
  };

  const downscaleScreenshot: DownscaleScreenshot = async (
    screenshot: Screenshot,
  ): Promise<DownscaledScreenshot> => {
    try {
      const originalBytes = Buffer.from(screenshot.base64Data, "base64");
      const image = sharp(originalBytes);
      const metadata = await image.metadata();
      const originalWidth = metadata.width;
      if (originalWidth === undefined) {
        return passthrough(screenshot);
      }
      const targetWidth = Math.max(1, Math.round(originalWidth * SCREENSHOT_DOWNSCALE_FACTOR));
      const resizedBytes = await image.resize({ width: targetWidth }).toBuffer();
      return {
        base64Data: resizedBytes.toString("base64"),
        mediaType: screenshot.mediaType,
        scaleFactor: SCREENSHOT_DOWNSCALE_FACTOR,
      };
    } catch (error) {
      // A resize failure must never drop the screenshot: fall back to the original
      // bytes at factor 1 so pointing degrades to full-res rather than breaking.
      console.warn("[runtime:lmStudio] screenshot downscale failed, sending full-res:", error);
      return passthrough(screenshot);
    }
  };

  return { gateway, streamChatCompletion, downscaleScreenshot };
}

/** Sends the original screenshot through unchanged (scaleFactor 1 -> no remap). */
function passthrough(screenshot: Screenshot): DownscaledScreenshot {
  return { base64Data: screenshot.base64Data, mediaType: screenshot.mediaType, scaleFactor: 1 };
}

/** Runs an `lms` CLI command to completion, rejecting on a non-zero exit. */
async function runLmsCommand(args: string[]): Promise<void> {
  const child = spawn("lms", args, { stdio: "ignore" });
  const [exitCode] = (await once(child, "exit")) as [number | null];
  if (exitCode !== 0) {
    throw new Error(`lms ${args.join(" ")} exited with code ${exitCode ?? "unknown"}`);
  }
}

/** A single health probe of LM Studio's OpenAI endpoint, bounded so it can't hang. */
async function probeHealth(): Promise<boolean> {
  try {
    const response = await fetch(`${LM_STUDIO_BASE_URL}/v1/models`, {
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** Polls `/v1/models` until it passes or the startup budget is exhausted (then throws). */
async function waitUntilHealthy(): Promise<void> {
  const deadline = Date.now() + STARTUP_HEALTH_TIMEOUT_MS;
  for (;;) {
    if (await probeHealth()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error("LM Studio server did not become healthy within the startup timeout");
    }
    await new Promise((resolve) => setTimeout(resolve, STARTUP_HEALTH_POLL_INTERVAL_MS));
  }
}
