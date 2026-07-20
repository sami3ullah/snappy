/**
 * Snappy Sidecar entry point.
 *
 * Reads its configuration from the environment, loads the routing config file
 * (Provider + Model Slot + Voice per Capability), wires the cloud Providers to
 * the platform's real `fetch`, and starts the Endpoint Contract HTTP server
 * behind the config-driven router. It watches the routing config file so a
 * change the Shell writes (the user editing Settings) reconciles routing - and,
 * in later slices, the running Runtimes - with no restart. When launched by the
 * Shell it arms the parent-death watchdog so the Sidecar never outlives a crashed
 * Shell.
 *
 * Local Providers and their Runtimes are added in later slices by registering
 * them in the Provider registry below; routing already follows the config.
 */
import fs from "node:fs";
import path from "node:path";

import { readConfigFromEnvironment } from "./config.js";
import { createCloudProviders } from "./providers/cloudProviders.js";
import { createLocalSpeechProvider } from "./providers/localSpeechProvider.js";
import { createKokoroSpeechEngine } from "./runtimes/kokoroSpeechEngine.js";
import {
  createRoutingHandlers,
  RoutingConfigStore,
  type ProviderRegistry,
} from "./capabilityRouter.js";
import { loadRoutingConfig, type LocalRuntimeId } from "./snappyConfig.js";
import { createStatusReporter } from "./statusReporter.js";
import { ProvisioningController } from "./provisioning/controller.js";
import { ProvisioningOrchestrator } from "./provisioning/orchestrator.js";
import { PROVISIONING_MANIFEST } from "./provisioning/manifest.js";
import { createNodeProvisioningGateways } from "./provisioning/nodeGateways.js";
import { createProvisioningHttpHandlers } from "./provisioning/httpHandlers.js";
import { startParentDeathWatchdog } from "./parentWatchdog.js";
import { createSidecarServer, type EndpointContractHandlers } from "./server.js";

/** Reads a config file synchronously as UTF-8 text, for the routing config loader. */
function readFileText(filePath: string): string {
  return fs.readFileSync(filePath, "utf-8");
}

/**
 * The one Snappy-managed models directory (ADR-0009). It sits next to the routing
 * config file (both under Application Support/Snappy), so reclaiming disk or
 * uninstalling is a single obvious action. Falls back to a directory beside this
 * process when no config path is set (standalone dev runs).
 */
function resolveModelsDirectoryPath(configFilePath: string | undefined): string {
  const snappyDirectory = configFilePath !== undefined ? path.dirname(configFilePath) : process.cwd();
  return path.join(snappyDirectory, "models");
}

function main(): void {
  const config = readConfigFromEnvironment(process.env);

  // Load the routing config once at boot, then keep it in a store the router
  // reads live and a file-watch reloads on change.
  const initialRoutingConfig = loadRoutingConfig(config.configFilePath, readFileText);
  const routingConfigStore = new RoutingConfigStore(initialRoutingConfig, config.configFilePath, readFileText);

  // Provisioning (issue 06): downloads and verifies the pinned model weights into
  // one managed directory, and caches per-Runtime readiness so a Provider reports
  // "not ready" until its weights verify (ADR-0009).
  const modelsDirectoryPath = resolveModelsDirectoryPath(config.configFilePath);
  const provisioningOrchestrator = new ProvisioningOrchestrator({
    gateways: createNodeProvisioningGateways(),
    modelsDirectoryPath,
  });
  const provisioningController = new ProvisioningController(provisioningOrchestrator, PROVISIONING_MANIFEST);

  // The local Speech Runtime (Kokoro). Its readiness follows Provisioning; the
  // real onnxruntime-node synthesis is a follow-up, so `/tts` local still answers
  // "not ready" until that engine is wired (see kokoroSpeechEngine.ts).
  const kokoroSpeechEngine = createKokoroSpeechEngine(() => provisioningController.isRuntimeReady("kokoro"));

  // Cloud Providers plus the one local Provider wired so far (Speech / Kokoro).
  // Later slices register local Reasoning and Transcription under the `local` key.
  const cloudProviders = createCloudProviders(config, globalThis.fetch);
  const providers: ProviderRegistry = {
    reasoning: { cloud: cloudProviders.handleChat },
    transcription: { cloud: cloudProviders.handleTranscribeToken },
    speech: {
      cloud: cloudProviders.handleTextToSpeech,
      local: createLocalSpeechProvider(kokoroSpeechEngine),
    },
  };

  const routeHandlers = createRoutingHandlers({
    getRoutingConfig: () => routingConfigStore.current(),
    providers,
  });
  const reportStatus = createStatusReporter({
    getRoutingConfig: () => routingConfigStore.current(),
    config,
    isLocalSpeechReady: () => provisioningController.isRuntimeReady("kokoro"),
  });
  const provisioningHandlers = createProvisioningHttpHandlers(provisioningController, PROVISIONING_MANIFEST);
  const handlers: EndpointContractHandlers = { ...routeHandlers, reportStatus, ...provisioningHandlers };
  const server = createSidecarServer(handlers);

  // Learn which weights are already on disk so readiness is correct from boot.
  void provisioningController.refreshReadiness();

  server.listen(config.port, "127.0.0.1", () => {
    console.log(`[sidecar] Listening on http://127.0.0.1:${config.port}`);
  });

  const stopWatchingConfig = startConfigFileReconciliation(config.configFilePath, routingConfigStore);

  let stopWatchdog: (() => void) | undefined;

  // The Shell passes its own pid so the Sidecar can detect a Shell crash and
  // tear itself down (ADR-0006). Absent (e.g. standalone dev runs), we simply
  // skip the watchdog.
  const shellProcessId = Number.parseInt(process.env.SNAPPY_SHELL_PID ?? "", 10);
  if (!Number.isNaN(shellProcessId) && shellProcessId > 0) {
    stopWatchdog = startParentDeathWatchdog(shellProcessId, () => server.close());
  }

  const shutDownCleanly = () => {
    stopWatchingConfig();
    stopWatchdog?.();
    server.close(() => process.exit(0));
  };

  // Respond to the Shell's clean-quit signals by closing the server.
  process.on("SIGTERM", shutDownCleanly);
  process.on("SIGINT", shutDownCleanly);
}

/**
 * Watches for changes to the routing config file and reloads the store when it
 * changes, so the user editing Settings reconciles the Sidecar with no restart.
 * Returns a function that stops watching. When no config file is configured there
 * is nothing to watch, so this is a no-op.
 *
 * It watches the file's *directory*, not the file itself: the Shell writes the
 * config atomically (write-to-temp then rename), which swaps the file's inode and
 * would leave a file-bound `fs.watch` stale after the first change. A directory
 * watch survives the rename and keeps firing.
 */
function startConfigFileReconciliation(
  configFilePath: string | undefined,
  routingConfigStore: RoutingConfigStore,
): () => void {
  if (configFilePath === undefined) {
    return () => {};
  }

  const configDirectory = path.dirname(configFilePath);
  const configFileName = path.basename(configFilePath);

  let watcher: fs.FSWatcher | undefined;
  try {
    // `fs.watch` can fire multiple events for one write; reloading is cheap and
    // idempotent, so we simply reload on each relevant event rather than debouncing.
    watcher = fs.watch(configDirectory, (_eventType, changedFileName) => {
      // Some platforms report a null filename; when in doubt, reload.
      if (changedFileName !== null && changedFileName !== configFileName) {
        return;
      }
      const desiredRuntimes = routingConfigStore.reload();
      reportReconciliation(desiredRuntimes);
    });
  } catch (error) {
    // The directory may not exist yet at boot; that's fine - the store already
    // holds the defaults and the Shell writes the file before changing Settings.
    console.warn(`[sidecar] Not watching routing config (${String(error)})`);
    return () => {};
  }

  return () => watcher?.close();
}

/**
 * Logs which local Runtimes the reconciled config wants running. Actually
 * starting and stopping those Runtimes is a later slice; today, with only cloud
 * Providers, this set is empty unless the user selected a not-yet-wired local
 * Provider.
 */
function reportReconciliation(desiredLocalRuntimes: Set<LocalRuntimeId>): void {
  if (desiredLocalRuntimes.size === 0) {
    console.log("[sidecar] Routing config changed; no local Runtimes required");
    return;
  }
  console.log(`[sidecar] Routing config changed; desired local Runtimes: ${[...desiredLocalRuntimes].join(", ")}`);
}

main();
