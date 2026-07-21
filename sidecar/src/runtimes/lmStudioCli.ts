import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Resolves LM Studio's `lms` CLI executable.
 *
 * Installing LM Studio (via the Homebrew cask or the GUI installer) does NOT put
 * `lms` on PATH or create `~/.lmstudio/bin/lms` - that only happens after the app is
 * launched once or `lms bootstrap` is run. But the working `lms` binary already
 * ships inside the app bundle immediately after install and runs fully headless. So
 * the Sidecar drives LM Studio by resolving that binary directly, which means
 * provisioning needs no GUI launch and no bootstrap/shell-rc mutation (verified on
 * LM Studio 0.4.x).
 *
 * The in-bundle location is an internal, undocumented layout, so it is treated as
 * version-dependent: we check the bootstrapped symlink first, then the known bundle
 * path, then fall back to a PATH lookup.
 */

/** The `lms` binary's path inside a `LM Studio.app` bundle (current 0.3.x/0.4.x). */
const LMS_PATH_WITHIN_APP_BUNDLE = path.join("Contents", "Resources", "app", ".webpack", "lms");

/** Ordered candidate paths for the `lms` executable, most-preferred first. */
export function lmsCandidatePaths(homeDirectory: string): string[] {
  return [
    // Present only after `lms bootstrap` / a GUI launch, but preferred when it exists.
    path.join(homeDirectory, ".lmstudio", "bin", "lms"),
    // The binary shipped inside the app bundle - present right after install.
    path.join("/Applications", "LM Studio.app", LMS_PATH_WITHIN_APP_BUNDLE),
    path.join(homeDirectory, "Applications", "LM Studio.app", LMS_PATH_WITHIN_APP_BUNDLE),
  ];
}

/** Whether a path is an executable file. Injectable so resolution is testable. */
export function isExecutableFile(candidatePath: string): boolean {
  try {
    fs.accessSync(candidatePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns the first executable `lms` candidate, or the bare name `"lms"` as a last
 * resort (so a PATH-resolvable install still works). Sync because it is called only
 * at spawn time, rarely, and must return a concrete argv[0]. The executable check is
 * injectable so resolution can be tested without depending on what's installed.
 */
export function resolveLmsExecutablePath(
  homeDirectory: string = os.homedir(),
  isExecutable: (candidatePath: string) => boolean = isExecutableFile,
): string {
  for (const candidatePath of lmsCandidatePaths(homeDirectory)) {
    if (isExecutable(candidatePath)) {
      return candidatePath;
    }
  }
  return "lms";
}

/** The marker directory LM Studio creates on its first run; its presence means initialized. */
export function lmStudioHomeDirectory(homeDirectory: string = os.homedir()): string {
  return path.join(homeDirectory, ".lmstudio");
}

/**
 * Ensures LM Studio has been initialized so the `lms` CLI works. LM Studio refuses
 * every `lms` command (`get`, `ls`, `server start`, even `bootstrap`) until the app
 * has been run once to create `~/.lmstudio` and register the installation - there is
 * no pure-CLI way around this vendor requirement.
 *
 * So the first time it is needed, this launches LM Studio hidden and in the
 * background (`open -g -j`), which initializes `~/.lmstudio` without stealing focus
 * or showing a window, and waits for that directory to appear. It is a no-op once
 * initialized, so it is cheap to call before every `lms` invocation.
 */
export async function ensureLmStudioInitialized(homeDirectory: string = os.homedir()): Promise<void> {
  const lmStudioHome = lmStudioHomeDirectory(homeDirectory);
  if (fs.existsSync(lmStudioHome)) {
    return;
  }

  await new Promise<void>((resolve) => {
    // `-g` = don't bring to front, `-j` = launch hidden. LM Studio still initializes.
    const child = spawn("open", ["-g", "-j", "-a", "LM Studio"], { stdio: "ignore" });
    child.on("error", () => resolve());
    child.on("exit", () => resolve());
  });

  const deadline = Date.now() + LM_STUDIO_INIT_TIMEOUT_MS;
  while (!fs.existsSync(lmStudioHome)) {
    if (Date.now() >= deadline) {
      throw new Error(
        "LM Studio did not initialize (~/.lmstudio was not created after launching it). Open LM Studio once manually, then retry.",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** How long to wait for LM Studio's first-run initialization to create ~/.lmstudio. */
const LM_STUDIO_INIT_TIMEOUT_MS = 30_000;
