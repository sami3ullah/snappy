import path from "node:path";

/**
 * A macOS app launched from the Finder/Dock (as the Shell is) inherits a minimal
 * `PATH` - typically just `/usr/bin:/bin:/usr/sbin:/sbin` - not the rich PATH a
 * login shell has. The Shell spawns the Sidecar as a child, so the Sidecar inherits
 * that same minimal PATH, and its own child processes (`brew` to install LM Studio,
 * `lms` to download and serve the model) then fail with ENOENT even though those
 * tools are installed.
 *
 * So the Sidecar repairs its PATH at startup to include the standard locations those
 * tools live in. This is deliberately done in the Sidecar rather than relying on the
 * launcher, so it holds however the Sidecar is started (dev Shell, packaged .app, or
 * a bare `node` run).
 */

/** Standard tool directories a GUI-launched process is typically missing from PATH. */
export function toolBinDirectories(homeDirectory: string): string[] {
  return [
    "/opt/homebrew/bin", // Homebrew on Apple Silicon (brew, cmake)
    "/opt/homebrew/sbin",
    "/usr/local/bin", // Homebrew on Intel / general local installs
    path.join(homeDirectory, ".lmstudio", "bin"), // LM Studio's `lms` CLI
  ];
}

/**
 * Returns `currentPath` with the tool directories prepended, de-duplicated and
 * preserving the original entries. Prepending (not appending) means the well-known
 * tool locations win, which is what we want for resolving `brew`/`lms`.
 */
export function augmentPathForTools(currentPath: string | undefined, homeDirectory: string): string {
  const existingEntries = (currentPath ?? "").split(path.delimiter).filter((entry) => entry.length > 0);
  const orderedEntries = [...toolBinDirectories(homeDirectory), ...existingEntries];

  const seenEntries = new Set<string>();
  const dedupedEntries = orderedEntries.filter((entry) => {
    if (seenEntries.has(entry)) {
      return false;
    }
    seenEntries.add(entry);
    return true;
  });

  return dedupedEntries.join(path.delimiter);
}
