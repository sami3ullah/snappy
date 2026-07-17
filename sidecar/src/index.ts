/**
 * Snappy Sidecar entry point.
 *
 * Reads its configuration from the environment, wires the cloud Providers to the
 * platform's real `fetch`, starts the Endpoint Contract HTTP server, and - when
 * launched by the Shell - arms the parent-death watchdog so the Sidecar never
 * outlives a crashed Shell.
 *
 * This is the cloud-green baseline (issue 03): the full tutor loop runs through
 * this local Sidecar using cloud keys. Local Providers and their Runtimes are
 * added in later slices behind the same Endpoint Contract.
 */
import { readConfigFromEnvironment } from "./config.js";
import { createCloudProviders } from "./providers/cloudProviders.js";
import { startParentDeathWatchdog } from "./parentWatchdog.js";
import { createSidecarServer } from "./server.js";

function main(): void {
  const config = readConfigFromEnvironment(process.env);
  const handlers = createCloudProviders(config, globalThis.fetch);
  const server = createSidecarServer(handlers);

  server.listen(config.port, "127.0.0.1", () => {
    console.log(`[sidecar] Listening on http://127.0.0.1:${config.port}`);
  });

  let stopWatchdog: (() => void) | undefined;

  // The Shell passes its own pid so the Sidecar can detect a Shell crash and
  // tear itself down (ADR-0006). Absent (e.g. standalone dev runs), we simply
  // skip the watchdog.
  const shellProcessId = Number.parseInt(process.env.SNAPPY_SHELL_PID ?? "", 10);
  if (!Number.isNaN(shellProcessId) && shellProcessId > 0) {
    stopWatchdog = startParentDeathWatchdog(shellProcessId, () => server.close());
  }

  const shutDownCleanly = () => {
    stopWatchdog?.();
    server.close(() => process.exit(0));
  };

  // Respond to the Shell's clean-quit signals by closing the server.
  process.on("SIGTERM", shutDownCleanly);
  process.on("SIGINT", shutDownCleanly);
}

main();
