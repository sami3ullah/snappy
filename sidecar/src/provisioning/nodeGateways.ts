import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import dns from "node:dns/promises";

import type {
  DiskSpaceProbe,
  DownloadStream,
  FileSystemGateway,
  LmStudioGateway,
  NetworkProbe,
  ProvisioningGateways,
  RangeDownloadGateway,
  ResumeFrom,
} from "./gateways.js";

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
 * Detects LM Studio and its model directory. Installing LM Studio programmatically
 * is a packaging concern (ADR-0002/0010) not yet wired; until then `install()`
 * throws a clear, actionable error so the failure is legible rather than silent.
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
    throw new Error(
      "Automatic LM Studio install is not available yet - install LM Studio from lmstudio.ai, then retry.",
    );
  }

  async locateExistingCopy(artifactId: string): Promise<string | undefined> {
    // Best-effort reuse: look for a file whose name contains the artifact id under
    // LM Studio's models directory, so an existing copy isn't re-downloaded.
    try {
      const candidate = await findFileContaining(this.lmStudioModelsDirectory, artifactId);
      return candidate;
    } catch {
      return undefined;
    }
  }
}

/** Recursively finds the first file under `directory` whose name includes `fileNameFragment`. */
async function findFileContaining(directory: string, fileNameFragment: string): Promise<string | undefined> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const found = await findFileContaining(entryPath, fileNameFragment).catch(() => undefined);
      if (found !== undefined) {
        return found;
      }
    } else if (entry.name.includes(fileNameFragment)) {
      return entryPath;
    }
  }
  return undefined;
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
