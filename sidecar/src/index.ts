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
import os from "node:os";
import path from "node:path";

import { augmentPathForTools } from "./childProcessPath.js";
import { readConfigFromEnvironment } from "./config.js";
import { createCloudProviders } from "./providers/cloudProviders.js";
import { createLocalReasoningProvider } from "./providers/localReasoningProvider.js";
import { createLocalSpeechProvider } from "./providers/localSpeechProvider.js";
import { createLocalTranscriptionProvider } from "./providers/localTranscriptionProvider.js";
import {
  createNodeKokoroSpeechEngine,
  defaultKokoroModelPath,
  defaultKokoroVoicesDirectory,
} from "./runtimes/nodeKokoroSpeechEngine.js";
import {
  ChildRuntimeSupervisor,
  type ChildRuntimeId,
} from "./runtimes/childRuntimeSupervisor.js";
import { combineChildRuntimeGateways } from "./runtimes/combinedChildRuntimeGateway.js";
import {
  createNodeWhisperRuntime,
  defaultWhisperModelPath,
} from "./runtimes/nodeWhisperRuntime.js";
import { createNodeLmStudioRuntime } from "./runtimes/nodeLmStudioRuntime.js";
import {
  createRoutingHandlers,
  RoutingConfigStore,
  type ProviderRegistry,
} from "./capabilityRouter.js";
import {
  desiredLocalRuntimes,
  loadRoutingConfig,
  type SnappyRoutingConfig,
} from "./snappyConfig.js";
import { createStatusReporter } from "./statusReporter.js";
import { ProvisioningController } from "./provisioning/controller.js";
import { ProvisioningOrchestrator } from "./provisioning/orchestrator.js";
import { PROVISIONING_MANIFEST } from "./provisioning/manifest.js";
import { createNodeProvisioningGateways } from "./provisioning/nodeGateways.js";
import { createProvisioningHttpHandlers } from "./provisioning/httpHandlers.js";
import { InstalledPinStore } from "./provisioning/pinStore.js";
import { MODEL_UPDATE_CATALOG } from "./provisioning/updateCatalog.js";
import { createModelUpdateHttpHandlers } from "./provisioning/modelUpdateHttpHandlers.js";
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
  // The Shell is a Finder-launched GUI app, so it (and this child Sidecar) inherit a
  // minimal PATH. Repair it up front so the tools Provisioning shells out to - `brew`
  // (to install LM Studio) and `lms` (to download/serve the model) - are found.
  process.env.PATH = augmentPathForTools(process.env.PATH, os.homedir());

  const config = readConfigFromEnvironment(process.env);

  // Load the routing config once at boot, then keep it in a store the router
  // reads live and a file-watch reloads on change.
  const initialRoutingConfig = loadRoutingConfig(config.configFilePath, readFileText);
  const routingConfigStore = new RoutingConfigStore(initialRoutingConfig, config.configFilePath, readFileText);

  // Provisioning (issue 06): downloads and verifies the pinned model weights into
  // one managed directory, and caches per-Runtime readiness so a Provider reports
  // "not ready" until its weights verify (ADR-0009).
  const modelsDirectoryPath = resolveModelsDirectoryPath(config.configFilePath);
  const provisioningGateways = createNodeProvisioningGateways();

  // The installed-pin store (issue 11): the persisted record of which model version
  // is currently pinned per Runtime, and the "effective manifest" the orchestrator
  // verifies against. A fresh install pins the baseline; an explicit, verified
  // update advances the pin. It sits in the managed models directory beside the
  // weights it describes.
  const installedPinStore = new InstalledPinStore({
    fileSystem: provisioningGateways.fileSystem,
    recordPath: path.join(modelsDirectoryPath, "installed-pin.json"),
    baselineManifest: PROVISIONING_MANIFEST,
    catalog: MODEL_UPDATE_CATALOG,
  });

  const provisioningOrchestrator = new ProvisioningOrchestrator({
    gateways: provisioningGateways,
    modelsDirectoryPath,
    // Verify and report readiness against the currently-pinned version, which
    // tracks any applied update live.
    manifest: () => installedPinStore.effectiveManifest(),
  });
  const provisioningController = new ProvisioningController(
    provisioningOrchestrator,
    () => installedPinStore.effectiveManifest(),
    { pinStore: installedPinStore, catalog: MODEL_UPDATE_CATALOG },
  );

  // The local Speech Runtime (Kokoro): real onnxruntime-node synthesis in-process
  // over the provisioned model + voice files. Its readiness follows Provisioning, so
  // `/tts` local answers "not ready" until the weights verify (see
  // nodeKokoroSpeechEngine.ts / kokoroSynthesis.ts).
  const kokoroSpeechEngine = createNodeKokoroSpeechEngine({
    modelPath: defaultKokoroModelPath(modelsDirectoryPath),
    voicesDirectory: defaultKokoroVoicesDirectory(modelsDirectoryPath),
    isReady: () => provisioningController.isRuntimeReady("kokoro"),
  });

  // The local Transcription Runtime (whisper.cpp): a supervised child process
  // started lazily when Transcription is routed local (ADR-0003, ADR-0006). The
  // supervisor keeps only the currently-needed child Runtimes alive; the whisper
  // transcribe call is the Provider -> Runtime seam.
  const nodeWhisperRuntime = createNodeWhisperRuntime({
    serverBinaryPath: config.whisperServerBinaryPath ?? "whisper-server",
    modelPath: defaultWhisperModelPath(modelsDirectoryPath),
  });

  // The local Reasoning Runtime (Qwen3-VL via LM Studio): a headless server the
  // Sidecar drives through the `lms` CLI, started lazily when Reasoning is routed
  // local (ADR-0002, ADR-0006). The Model Slot is read live from the routing
  // config so switching Slots reloads the right model without a rewire.
  const nodeLmStudioRuntime = createNodeLmStudioRuntime({
    modelSlot: routingConfigStore.current().reasoning.modelSlot,
  });

  // One supervisor owns both child Runtimes; the combined gateway dispatches each
  // call to the Runtime that owns it.
  const childRuntimeSupervisor = new ChildRuntimeSupervisor(
    combineChildRuntimeGateways({
      whisper: nodeWhisperRuntime.gateway,
      lmStudio: nodeLmStudioRuntime.gateway,
    }),
  );
  // Local Transcription is ready only when its weights are provisioned AND the
  // supervised whisper process is healthy.
  const isLocalTranscriptionReady = () =>
    provisioningController.isRuntimeReady("whisper") && childRuntimeSupervisor.isReady("whisper");
  // Local Reasoning is ready only when LM Studio + weights are provisioned AND the
  // headless LM Studio server is healthy.
  const isLocalReasoningReady = () =>
    provisioningController.isRuntimeReady("lmStudio") && childRuntimeSupervisor.isReady("lmStudio");

  // Cloud Providers plus every local Provider wired so far (Speech / Transcription /
  // Reasoning). Reasoning is the last and highest-risk swap (ADR-0012).
  const cloudProviders = createCloudProviders(config, globalThis.fetch);
  const providers: ProviderRegistry = {
    reasoning: {
      cloud: cloudProviders.handleChat,
      local: createLocalReasoningProvider({
        isRuntimeReady: isLocalReasoningReady,
        streamChatCompletion: nodeLmStudioRuntime.streamChatCompletion,
        downscaleScreenshot: nodeLmStudioRuntime.downscaleScreenshot,
        getModelSlot: () => routingConfigStore.current().reasoning.modelSlot,
      }),
    },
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
  // Local Transcription diverges from the Endpoint Contract (record -> POST ->
  // transcript), so `/transcribe` is its own dedicated handler, not a router slot.
  const handleTranscribe = createLocalTranscriptionProvider({
    isRuntimeReady: isLocalTranscriptionReady,
    transcribe: nodeWhisperRuntime.transcribe,
  });
  const reportStatus = createStatusReporter({
    getRoutingConfig: () => routingConfigStore.current(),
    config,
    isLocalSpeechReady: () => provisioningController.isRuntimeReady("kokoro"),
    isLocalTranscriptionReady,
    isLocalReasoningReady,
  });
  const provisioningHandlers = createProvisioningHttpHandlers(provisioningController, PROVISIONING_MANIFEST);
  const modelUpdateHandlers = createModelUpdateHttpHandlers({
    controller: provisioningController,
    pinStore: installedPinStore,
    catalog: MODEL_UPDATE_CATALOG,
    baselineManifest: PROVISIONING_MANIFEST,
    isRuntimeProvisioned: (runtimeId) => provisioningOrchestrator.isRuntimeProvisioned(runtimeId),
  });
  const handlers: EndpointContractHandlers = {
    ...routeHandlers,
    handleTranscribe,
    reportStatus,
    ...provisioningHandlers,
    ...modelUpdateHandlers,
  };
  const server = createSidecarServer(handlers);

  // Load the persisted pin first (so the effective manifest is correct), then learn
  // which weights are already on disk so readiness is correct from boot, then start
  // the child Runtimes the current config needs.
  void installedPinStore
    .load()
    .then(() => provisioningController.refreshReadiness())
    .then(() => reconcileChildRuntimes(routingConfigStore.current(), childRuntimeSupervisor))
    .catch((error) => {
      // Never let a failure in one boot step silently prevent the child-Runtime
      // reconcile: log it and still attempt to bring up the child Runtimes the
      // current config needs (each start isolates its own failure).
      console.error("[sidecar] boot readiness/reconcile step failed:", error);
      void reconcileChildRuntimes(routingConfigStore.current(), childRuntimeSupervisor).catch(
        (reconcileError) => {
          console.error("[sidecar] child-Runtime reconcile failed:", reconcileError);
        },
      );
    });

  server.listen(config.port, "127.0.0.1", () => {
    console.log(`[sidecar] Listening on http://127.0.0.1:${config.port}`);
  });

  const stopWatchingConfig = startConfigFileReconciliation(
    config.configFilePath,
    routingConfigStore,
    childRuntimeSupervisor,
  );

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
    // Tear down any child Runtimes so none linger after the Sidecar exits.
    void childRuntimeSupervisor.stopAll();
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
  childRuntimeSupervisor: ChildRuntimeSupervisor,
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
      routingConfigStore.reload();
      void reconcileChildRuntimes(routingConfigStore.current(), childRuntimeSupervisor);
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
 * Reconciles the running child Runtimes with what the config needs: starts the
 * child Runtimes for locally-routed Capabilities and stops the rest (ADR-0006
 * lazy, per-Provider startup). Kokoro is excluded because it runs in-process, not
 * as a child - so a config wanting local Speech contributes no child Runtime here.
 */
async function reconcileChildRuntimes(
  routingConfig: SnappyRoutingConfig,
  childRuntimeSupervisor: ChildRuntimeSupervisor,
): Promise<void> {
  const desiredChildRuntimes = new Set<ChildRuntimeId>();
  for (const runtimeId of desiredLocalRuntimes(routingConfig)) {
    if (runtimeId === "whisper" || runtimeId === "lmStudio") {
      desiredChildRuntimes.add(runtimeId);
    }
  }
  await childRuntimeSupervisor.reconcile(desiredChildRuntimes);
}

main();
