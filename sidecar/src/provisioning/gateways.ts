/**
 * The Seam-3 boundaries of Provisioning (spec Testing Decisions, Seam 3): the
 * network, filesystem, and process layers are expressed as injectable gateways so
 * Provisioning logic - resume, checksum verification, idempotent recovery,
 * preflight - is tested deterministically with these stubbed, and no real
 * multi-gigabyte download, disk, or LM Studio install is touched.
 *
 * Each gateway is the *only* way Provisioning reaches the outside world, so a
 * fake gateway in a test fully controls what Provisioning sees. The real,
 * Node-backed implementations live in `nodeGateways.ts`.
 */

/** A byte range already-present on disk, so a download can resume from `fromByte`. */
export interface ResumeFrom {
  fromByte: number;
}

/**
 * Streams the bytes of a URL, optionally resuming from a byte offset via an HTTP
 * Range request. Yields chunks so the caller can write incrementally and report
 * progress. Implementations must throw if the server ignores a Range request
 * (returns 200 instead of 206) so the caller never silently corrupts a resumed
 * file by appending a full body to a partial one.
 */
export interface RangeDownloadGateway {
  /**
   * @param url         the pinned artifact URL
   * @param resumeFrom  when set, requests `Range: bytes=<fromByte>-` and expects 206
   * @returns an async iterable of byte chunks, plus the total size the server reports
   */
  openDownload(url: string, resumeFrom?: ResumeFrom): Promise<DownloadStream>;
}

/** An in-progress download: the chunk stream plus the total content length. */
export interface DownloadStream {
  /** Total bytes of the *complete* artifact (not just the resumed remainder). */
  totalBytes: number;
  /** The bytes, streamed. For a resumed download these are only the remaining bytes. */
  chunks: AsyncIterable<Uint8Array>;
}

/**
 * The filesystem operations Provisioning needs. Deliberately small and
 * append/rename oriented so resume (append to a `.part` file) and atomic finalize
 * (rename `.part` -> final) are expressible without exposing all of `fs`.
 */
export interface FileSystemGateway {
  /** Bytes already written to `path`, or 0 if it doesn't exist. Drives resume. */
  existingSize(path: string): Promise<number>;
  /** Whether a file exists at `path`. */
  exists(path: string): Promise<boolean>;
  /** Creates a directory (and parents) if absent. */
  ensureDirectory(path: string): Promise<void>;
  /** Appends bytes to `path`, creating it if needed. Used to grow the `.part` file. */
  appendBytes(path: string, bytes: Uint8Array): Promise<void>;
  /** Deletes `path` if present (e.g. discarding a corrupted partial). */
  remove(path: string): Promise<void>;
  /** Atomically renames `fromPath` to `toPath` (the finalize step). */
  rename(fromPath: string, toPath: string): Promise<void>;
  /** Streams a finished file's bytes for checksum verification without buffering it all. */
  readForHashing(path: string): AsyncIterable<Uint8Array>;
  /**
   * Reads a small text file whole (UTF-8), or returns undefined if it doesn't
   * exist. Used to load the persisted installed-pin record (which model version is
   * currently pinned) - small JSON, not a multi-gigabyte weight, so reading it
   * whole is fine.
   */
  readTextFile(path: string): Promise<string | undefined>;
  /**
   * Writes a small text file atomically (write-to-temp then rename), so a crash
   * mid-write never leaves a truncated pin record. Used to advance the pin only
   * after an update verifies (ADR-0009).
   */
  writeTextFileAtomically(path: string, contents: string): Promise<void>;
}

/** Reports free disk space so the preflight can refuse before starting. */
export interface DiskSpaceProbe {
  /** Free bytes available on the volume backing `path`. */
  freeBytes(path: string): Promise<number>;
}

/** Reports whether the network is reachable, so preflight fails clearly offline. */
export interface NetworkProbe {
  isOnline(): Promise<boolean>;
}

/** Coarse progress for an `lms get` download (it announces no byte total up front). */
export interface LmStudioDownloadProgress {
  downloadedBytes: number;
  totalBytes: number;
}

export interface LmStudioDownloadOptions {
  /** Reports coarse progress so the shared provisioning progress bar can advance. */
  onProgress?: (progress: LmStudioDownloadProgress) => void;
  /** Polled between steps so a cancelled run can stop starting new work. */
  isCancelled?: () => boolean;
  /**
   * The manifest's estimated model size, so the gateway (which `lms get` never
   * gives a byte total) can report progress against a stable denominator.
   */
  estimatedTotalBytes?: number;
}

/**
 * Detects and installs the LM Studio vendor app (ADR-0002), and drives its own
 * model downloader (`lms get`). Provisioning installs the app only if missing, and
 * downloads a model only if LM Studio doesn't already hold it - so gigabytes already
 * on disk aren't re-fetched (ADR-0009). Unlike file artifacts, an LM Studio model is
 * a multi-file MLX directory LM Studio manages itself, so it is fetched by
 * `downloadModel` and its presence is checked by `hasModel` rather than by pinning
 * and checksum-verifying individual files.
 */
export interface LmStudioGateway {
  /** Whether the LM Studio app is already installed. */
  isInstalled(): Promise<boolean>;
  /** Installs LM Studio. Called only when `isInstalled()` is false. */
  install(): Promise<void>;
  /** Whether LM Studio already holds the given model (so the download can be skipped). */
  hasModel(modelIdentifier: string): Promise<boolean>;
  /** Downloads a model via LM Studio's own downloader (`lms get`). */
  downloadModel(modelIdentifier: string, options?: LmStudioDownloadOptions): Promise<void>;
}

/** All the gateways Provisioning depends on, injected together. */
export interface ProvisioningGateways {
  download: RangeDownloadGateway;
  fileSystem: FileSystemGateway;
  diskSpace: DiskSpaceProbe;
  network: NetworkProbe;
  lmStudio: LmStudioGateway;
}
