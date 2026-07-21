import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import dns from "node:dns/promises";

import type {
  DiskSpaceProbe,
  DownloadStream,
  FileSystemGateway,
  LmStudioDownloadOptions,
  LmStudioGateway,
  NetworkProbe,
  ProvisioningGateways,
  RangeDownloadGateway,
  ResumeFrom,
} from "./gateways.js";
import { ensureLmStudioInitialized, resolveLmsExecutablePath } from "../runtimes/lmStudioCli.js";

/**
 * The real, Node-backed implementations of the Provisioning gateways. These are
 * the production counterparts to the Seam-3 fakes: the actual filesystem, HTTP
 * range downloads, disk-space probe, network probe, and LM Studio detection. They
 * are intentionally thin - all Provisioning logic lives above this boundary - so
 * they need no unit tests of their own; the logic is tested against the fakes.
 */

/** HTTP range downloads via the platform `fetch`. */
class NodeRangeDownloadGateway implements RangeDownloadGateway {
  async openDownload(url: string, resumeFrom?: ResumeFrom): Promise<DownloadStream> {
    const headers: Record<string, string> = {};
    if (resumeFrom !== undefined && resumeFrom.fromByte > 0) {
      headers["range"] = `bytes=${resumeFrom.fromByte}-`;
    }

    const response = await fetch(url, { headers });
    if (!response.ok || response.body === null) {
      throw new Error(`Download failed for ${url}: HTTP ${response.status}`);
    }

    // If we asked to resume but the server sent the whole file (200, not 206),
    // appending would corrupt the partial file - refuse rather than corrupt.
    if (resumeFrom !== undefined && resumeFrom.fromByte > 0 && response.status !== 206) {
      throw new Error(`Server ignored range request for ${url} (status ${response.status})`);
    }

    const totalBytes = totalBytesFromHeaders(response, resumeFrom);
    return { totalBytes, chunks: streamWebBody(response.body) };
  }
}

/** Resolves the full artifact size from a 206 Content-Range or a plain Content-Length. */
function totalBytesFromHeaders(response: Response, resumeFrom?: ResumeFrom): number {
  const contentRange = response.headers.get("content-range");
  if (contentRange !== null) {
    // Format: "bytes <start>-<end>/<total>"
    const total = Number.parseInt(contentRange.split("/")[1] ?? "", 10);
    if (!Number.isNaN(total)) {
      return total;
    }
  }
  const contentLength = Number.parseInt(response.headers.get("content-length") ?? "", 10);
  const remainderBytes = Number.isNaN(contentLength) ? 0 : contentLength;
  return remainderBytes + (resumeFrom?.fromByte ?? 0);
}

async function* streamWebBody(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value !== undefined) {
        yield value;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

class NodeFileSystemGateway implements FileSystemGateway {
  async existingSize(filePath: string): Promise<number> {
    try {
      return (await fs.stat(filePath)).size;
    } catch {
      return 0;
    }
  }

  async exists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  async ensureDirectory(directoryPath: string): Promise<void> {
    await fs.mkdir(directoryPath, { recursive: true });
  }

  async appendBytes(filePath: string, bytes: Uint8Array): Promise<void> {
    await fs.appendFile(filePath, bytes);
  }

  async remove(filePath: string): Promise<void> {
    await fs.rm(filePath, { force: true });
  }

  async rename(fromPath: string, toPath: string): Promise<void> {
    await fs.rename(fromPath, toPath);
  }

  async *readForHashing(filePath: string): AsyncIterable<Uint8Array> {
    for await (const chunk of createReadStream(filePath)) {
      yield chunk as Uint8Array;
    }
  }

  async readTextFile(filePath: string): Promise<string | undefined> {
    try {
      return await fs.readFile(filePath, "utf-8");
    } catch {
      return undefined;
    }
  }

  async writeTextFileAtomically(filePath: string, contents: string): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    // Write to a temp sibling then rename, so a crash mid-write can't leave a
    // truncated pin record that would misreport the installed version.
    const temporaryPath = `${filePath}.tmp`;
    await fs.writeFile(temporaryPath, contents, "utf-8");
    await fs.rename(temporaryPath, filePath);
  }
}

class NodeDiskSpaceProbe implements DiskSpaceProbe {
  async freeBytes(forPath: string): Promise<number> {
    // statfs reports the volume backing the path; bavail is blocks available to
    // an unprivileged user, which is the number that actually matters here.
    const stats = await fs.statfs(forPath).catch(() => fs.statfs(os.homedir()));
    return stats.bavail * stats.bsize;
  }
}

class NodeNetworkProbe implements NetworkProbe {
  async isOnline(): Promise<boolean> {
    // A DNS lookup of a well-known always-up host is a cheap connectivity check;
    // it fails fast when offline. We probe a stable public host rather than the
    // model CDN so the check reflects general reachability, not one host's uptime.
    try {
      await dns.lookup("apple.com");
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Detects, installs, and drives LM Studio and its model store (ADR-0002). Like the
 * other node gateways this is an intentionally thin edge over real effects (app
 * detection, a Homebrew cask install, and the `lms` CLI) with no unit tests of its
 * own - the Provisioning logic above it is tested against the fakes.
 *
 * LM Studio keeps downloaded models under `~/.lmstudio/models/<owner>/<repo>/`, so
 * `hasModel` checks for that directory rather than pinning/checksumming files, and
 * `downloadModel` shells out to `lms get` (LM Studio's own downloader).
 */
class NodeLmStudioGateway implements LmStudioGateway {
  private readonly lmStudioModelsDirectory = path.join(os.homedir(), ".lmstudio", "models");

  async isInstalled(): Promise<boolean> {
    const candidatePaths = [
      "/Applications/LM Studio.app",
      path.join(os.homedir(), "Applications", "LM Studio.app"),
    ];
    for (const candidatePath of candidatePaths) {
      try {
        await fs.access(candidatePath);
        return true;
      } catch {
        // keep checking
      }
    }
    return false;
  }

  async install(): Promise<void> {
    // Homebrew's cask is the most reliable non-interactive install and is present on
    // most macOS developer machines. If it isn't available, fail with a clear,
    // actionable message rather than leaving a half-installed state.
    if (!(await commandExists("brew"))) {
      throw new Error(
        "Automatic LM Studio install requires Homebrew. Install LM Studio from lmstudio.ai, then retry.",
      );
    }
    await runCommandToCompletion("brew", ["install", "--cask", "lm-studio"]);
  }

  async hasModel(modelIdentifier: string): Promise<boolean> {
    // LM Studio stores a model under models/<owner>/<repo>/. Derive <owner>/<repo>
    // from the identifier, which may be a full HF URL or a bare "owner/repo".
    const pathSegments = modelIdentifier
      .split("/")
      .filter((segment) => segment.length > 0 && !segment.includes(":"));
    const ownerRepo = pathSegments.slice(-2);
    if (ownerRepo.length < 2) {
      return false;
    }
    const modelDirectory = path.join(this.lmStudioModelsDirectory, ...ownerRepo);
    try {
      const entries = await fs.readdir(modelDirectory);
      // A download in progress leaves `downloading_*.part` files - not yet usable.
      if (entries.some((entry) => entry.startsWith("downloading_"))) {
        return false;
      }
      // A GGUF is a single self-contained file, so its presence alone means complete.
      if (entries.some((entry) => entry.endsWith(".gguf"))) {
        return true;
      }
      // A safetensors model is NOT loadable from weight shards alone: LM Studio needs
      // its `config.json` (and tokenizer/index) to index and load it. An interrupted
      // download that fetched only the shards must count as not-present - otherwise it
      // reports "ready" and then fails at request time (HTTP 400), and a re-download is
      // wrongly skipped. Require both a weight file and `config.json`.
      const hasWeightShard = entries.some((entry) => entry.endsWith(".safetensors"));
      const hasConfig = entries.includes("config.json");
      return hasWeightShard && hasConfig;
    } catch {
      return false;
    }
  }

  async downloadModel(modelIdentifier: string, options?: LmStudioDownloadOptions): Promise<void> {
    const estimatedTotalBytes = options?.estimatedTotalBytes ?? 0;
    options?.onProgress?.({ downloadedBytes: 0, totalBytes: estimatedTotalBytes });

    // LM Studio must be run once before any `lms` command works; do that invisibly.
    await ensureLmStudioInitialized();

    // `lms get <repo> --yes` downloads and indexes the model non-interactively.
    // `lms get` prints a percentage as it runs; parse it best-effort to advance the
    // shared progress bar against the manifest's estimated size (its only stable
    // denominator, since `lms get` never announces a byte total).
    await runLmsGet(modelIdentifier, {
      isCancelled: options?.isCancelled,
      onPercent: (percent) => {
        options?.onProgress?.({
          downloadedBytes: Math.round((percent / 100) * estimatedTotalBytes),
          totalBytes: estimatedTotalBytes,
        });
      },
    });

    options?.onProgress?.({ downloadedBytes: estimatedTotalBytes, totalBytes: estimatedTotalBytes });
  }
}

/** Whether an executable is resolvable on PATH (used to gate the Homebrew install). */
async function commandExists(command: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("command", ["-v", command], { stdio: "ignore", shell: true });
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  });
}

/** Runs a command to completion, rejecting on a non-zero exit or spawn error. */
async function runCommandToCompletion(command: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} ${args.join(" ")} exited with code ${code ?? "unknown"}`));
      }
    });
  });
}

/**
 * Runs `lms get <modelIdentifier> --yes`, forwarding parsed progress percentages and
 * killing the child if the run is cancelled. Rejects on a non-zero exit.
 */
async function runLmsGet(
  modelIdentifier: string,
  options: { isCancelled?: () => boolean; onPercent?: (percent: number) => void },
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    // Resolve the `lms` binary directly (in-bundle if not bootstrapped) so the
    // download works headless right after install, with no GUI launch.
    const child = spawn(resolveLmsExecutablePath(), ["get", modelIdentifier, "--yes"], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    // Poll for cancellation and terminate the download child if the run is aborted.
    const cancellationTimer = setInterval(() => {
      if (options.isCancelled?.()) {
        child.kill("SIGTERM");
      }
    }, 500);

    // Keep the tail of the child's output so a non-zero exit reports *why* it
    // failed (e.g. "daemon is not running") instead of just an opaque exit code.
    let outputTail = "";
    const captureOutput = (chunk: Buffer) => {
      outputTail = (outputTail + chunk.toString()).slice(-2000);
    };
    const parsePercent = (chunk: Buffer) => {
      const match = /(\d{1,3})(?:\.\d+)?%/.exec(chunk.toString());
      if (match !== null) {
        options.onPercent?.(Math.min(100, Number.parseInt(match[1], 10)));
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      captureOutput(chunk);
      parsePercent(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      captureOutput(chunk);
      parsePercent(chunk);
    });

    child.on("error", (error) => {
      clearInterval(cancellationTimer);
      reject(error);
    });
    child.on("exit", (code) => {
      clearInterval(cancellationTimer);
      if (code === 0) {
        resolve();
      } else {
        // Strip ANSI escapes/spinner noise so the surfaced error is readable.
        const cleanedOutput = outputTail.replace(/\[[0-9;?]*[A-Za-z]/g, "").replace(/[⧗⠙⠦⠧⠹⠸⠇⠏⠋⠴⠼⠶]/g, "").trim();
        reject(
          new Error(
            `lms get ${modelIdentifier} exited with code ${code ?? "unknown"}${cleanedOutput ? `: ${cleanedOutput.slice(-500)}` : ""}`,
          ),
        );
      }
    });
  });
}

/** Assembles the real gateway set for production use in the Sidecar entry point. */
export function createNodeProvisioningGateways(): ProvisioningGateways {
  return {
    download: new NodeRangeDownloadGateway(),
    fileSystem: new NodeFileSystemGateway(),
    diskSpace: new NodeDiskSpaceProbe(),
    network: new NodeNetworkProbe(),
    lmStudio: new NodeLmStudioGateway(),
  };
}
