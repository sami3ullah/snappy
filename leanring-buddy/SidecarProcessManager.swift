//
//  SidecarProcessManager.swift
//  leanring-buddy
//
//  The Shell owns the process tree (ADR-0006, ADR-0013). On launch it spawns the
//  Node Sidecar - the local server that answers the Endpoint Contract (`/chat`,
//  `/tts`, `/transcribe-token`) - as a child process, and on quit or crash it
//  tears the whole tree down so no Sidecar (and, in later slices, no local
//  Runtime the Sidecar itself spawns) lingers holding memory.
//
//  This class is deliberately thin: it does no business logic, only lifecycle.
//  Two mechanisms cooperate to guarantee teardown:
//    1. Clean quit - `applicationWillTerminate` calls `terminate()`, which sends
//       SIGTERM (then SIGKILL if the Sidecar doesn't exit in time).
//    2. Shell crash - the Shell can't run any teardown when it crashes, so the
//       Sidecar watches the Shell's process id from its own side and exits when
//       the Shell disappears (see `SNAPPY_SHELL_PID` below and the Sidecar's
//       parent-death watchdog). The Shell owns the Sidecar; the Sidecar owns any
//       Runtimes it spawns - so killing the Sidecar collapses the whole tree.
//

import Foundation

@MainActor
final class SidecarProcessManager {
    // MARK: - Info.plist override keys (for development / packaging flexibility)

    /// Absolute path to the Node executable used to run the Sidecar. When the app
    /// is packaged (issue 10) a Node binary is bundled and this is unnecessary;
    /// during development it lets a developer point at their own `node`.
    private static let nodeExecutablePathInfoPlistKey = "SnappySidecarNodePath"

    /// Absolute path to the Sidecar's entry script. Overrides the bundled copy;
    /// primarily for running against a checkout during development (point it at
    /// `sidecar/dist/index.js`).
    private static let scriptPathInfoPlistKey = "SnappySidecarScriptPath"

    /// Absolute path to the bundled `whisper-server` binary (issue 10). Overrides
    /// the copy staged into the app's Resources; primarily for pointing at a
    /// locally-built whisper.cpp binary during development.
    private static let whisperServerPathInfoPlistKey = "SnappyWhisperServerPath"

    /// Non-secret environment values still forwarded from the Shell's own
    /// environment as a development fallback. The cloud API keys are no longer
    /// forwarded from here - they come from the Keychain (issue 04). Only the
    /// ElevenLabs voice id remains, as a fallback the Sidecar uses when the routing
    /// config file doesn't specify a Speech Voice yet.
    private static let forwardedEnvironmentFallbackNames = [
        "ELEVENLABS_VOICE_ID",
    ]

    /// How long to wait for a graceful SIGTERM shutdown before escalating to SIGKILL.
    private static let gracefulShutdownTimeout: TimeInterval = 3.0

    private var sidecarProcess: Process?

    /// Reads the cloud API keys the Sidecar needs from the Keychain (issue 04). The
    /// keys never touch the config file; the Shell forwards them via the Sidecar's
    /// environment at spawn.
    private let keychainStore = SnappyKeychainStore()

    /// Locates the routing config file so the Shell can forward its path to the
    /// Sidecar and ensure it exists before the Sidecar starts watching it.
    private let configurationStore = SnappyConfigurationStore()

    // MARK: - Lifecycle

    /// Spawns the Sidecar as a child process, unless the Shell is configured to
    /// talk to a remote endpoint (the deployed cloud Worker), in which case there
    /// is no local process to own. Safe to call once at launch.
    func start() {
        guard SnappyEndpointConfiguration.isConfiguredForLocalSidecar else {
            print("🧩 Sidecar: endpoint is remote, not spawning a local Sidecar")
            return
        }

        guard sidecarProcess == nil else {
            print("🧩 Sidecar: already running, ignoring duplicate start")
            return
        }

        // Make sure a routing config file exists before the Sidecar starts
        // watching it, so a first-run launch has the cloud-green defaults on disk
        // for both sides to agree on.
        ensureConfigurationFileExists()

        guard let nodeLauncher = resolveNodeLauncher() else {
            print("⚠️ Sidecar: could not locate the Node executable; Sidecar not started")
            return
        }

        guard let sidecarScriptURL = resolveSidecarScriptURL() else {
            print("⚠️ Sidecar: could not locate the Sidecar script; Sidecar not started")
            return
        }

        let process = Process()
        process.executableURL = nodeLauncher.executableURL
        process.arguments = nodeLauncher.leadingArguments + [sidecarScriptURL.path]
        process.environment = buildSidecarEnvironment()

        process.terminationHandler = { finishedProcess in
            print("🧩 Sidecar: exited with status \(finishedProcess.terminationStatus)")
        }

        do {
            try process.run()
            sidecarProcess = process
            print("🧩 Sidecar: started (pid \(process.processIdentifier)) on port \(SnappyEndpointConfiguration.defaultLocalSidecarPort)")
        } catch {
            print("⚠️ Sidecar: failed to launch: \(error)")
        }
    }

    /// Tears the Sidecar down on a clean quit. Sends SIGTERM first so the Sidecar
    /// can close its server, then escalates to SIGKILL if it hasn't exited within
    /// the grace period. Idempotent.
    func terminate() {
        guard let process = sidecarProcess, process.isRunning else {
            sidecarProcess = nil
            return
        }

        print("🧩 Sidecar: terminating (pid \(process.processIdentifier))")
        process.terminate() // SIGTERM

        let deadline = Date().addingTimeInterval(Self.gracefulShutdownTimeout)
        while process.isRunning && Date() < deadline {
            // Briefly block the main thread on quit: the app is going away, and we
            // must not return until the child is gone so it can't be orphaned.
            Thread.sleep(forTimeInterval: 0.05)
        }

        if process.isRunning {
            print("⚠️ Sidecar: did not exit on SIGTERM, sending SIGKILL")
            kill(process.processIdentifier, SIGKILL)
        }

        sidecarProcess = nil
    }

    /// Restarts the Sidecar so a changed set of cloud credentials reaches its
    /// environment. Provider / Model Slot / Voice changes never need this - the
    /// Sidecar watches the config file for those - but keys are read from the
    /// environment at spawn, so adding or removing one is reconciled by a restart.
    func restart() {
        guard SnappyEndpointConfiguration.isConfiguredForLocalSidecar else { return }
        print("🧩 Sidecar: restarting to pick up changed credentials")
        terminate()
        start()
    }

    // MARK: - Environment

    private func buildSidecarEnvironment() -> [String: String] {
        var environment = ProcessInfo.processInfo.environment

        // The Sidecar and Shell must agree on the port; the Shell is the source of truth.
        environment["SNAPPY_SIDECAR_PORT"] = String(SnappyEndpointConfiguration.defaultLocalSidecarPort)

        // Hand the Sidecar our pid so its watchdog can detect a Shell crash and
        // tear itself down even when the Shell can't run any cleanup.
        environment["SNAPPY_SHELL_PID"] = String(ProcessInfo.processInfo.processIdentifier)

        // Tell the Sidecar where the routing config file lives so both sides read
        // the same one and the Sidecar can watch it for changes.
        environment["SNAPPY_CONFIG_PATH"] = configurationStore.configurationFileURL.path

        // Cloud API keys come from the Keychain (issue 04), never the config file.
        // An absent key simply leaves that cloud Provider credentials-gated off.
        for credential in SnappyCloudCredential.allCases {
            if let value = keychainStore.value(for: credential) {
                environment[credential.sidecarEnvironmentName] = value
            } else {
                // Ensure a stale key inherited from the Shell's own environment
                // never leaks in; the Keychain is the sole source of keys.
                environment.removeValue(forKey: credential.sidecarEnvironmentName)
            }
        }

        // Tell the Sidecar where the bundled whisper.cpp `whisper-server` binary
        // lives (issue 10) so the local Transcription Runtime can spawn it. Absent
        // (e.g. a dev build without the binary staged), the Sidecar leaves whisper
        // "not ready" rather than trying to spawn a missing binary.
        if let whisperServerPath = resolveBundledWhisperServerPath() {
            environment["SNAPPY_WHISPER_SERVER_PATH"] = whisperServerPath
        } else {
            environment.removeValue(forKey: "SNAPPY_WHISPER_SERVER_PATH")
        }

        // Non-secret dev fallbacks (e.g. the ElevenLabs voice id) pass through.
        for fallbackEnvironmentName in Self.forwardedEnvironmentFallbackNames {
            if let value = ProcessInfo.processInfo.environment[fallbackEnvironmentName] {
                environment[fallbackEnvironmentName] = value
            }
        }

        return environment
    }

    /// Writes the cloud-green default config file if none exists yet, so the
    /// Sidecar has a file to read and watch from its very first launch.
    private func ensureConfigurationFileExists() {
        let configurationFileURL = configurationStore.configurationFileURL
        guard !FileManager.default.fileExists(atPath: configurationFileURL.path) else { return }
        do {
            try configurationStore.save(.cloudDefaults)
        } catch {
            print("⚠️ Sidecar: failed to write initial routing config: \(error)")
        }
    }

    // MARK: - Resolution

    /// How to invoke Node: the executable to launch plus any arguments that must
    /// precede the script path. A directly-resolved `node` binary needs no leading
    /// arguments; the `/usr/bin/env` fallback needs `node` as its first argument
    /// so it can resolve `node` off PATH.
    private struct NodeLauncher {
        let executableURL: URL
        let leadingArguments: [String]
    }

    /// Locates how to run Node: an Info.plist override first (development), then a
    /// Node binary bundled alongside the Sidecar in the app's Resources
    /// (packaging), then `env node` on PATH as a last-resort dev fallback.
    private func resolveNodeLauncher() -> NodeLauncher? {
        if let overridePath = AppBundleConfiguration.stringValue(forKey: Self.nodeExecutablePathInfoPlistKey),
           FileManager.default.isExecutableFile(atPath: overridePath) {
            return NodeLauncher(executableURL: URL(fileURLWithPath: overridePath), leadingArguments: [])
        }

        if let bundledNodeURL = Bundle.main.url(forResource: "node", withExtension: nil, subdirectory: "Sidecar"),
           FileManager.default.isExecutableFile(atPath: bundledNodeURL.path) {
            return NodeLauncher(executableURL: bundledNodeURL, leadingArguments: [])
        }

        let envExecutableURL = URL(fileURLWithPath: "/usr/bin/env")
        if FileManager.default.isExecutableFile(atPath: envExecutableURL.path) {
            return NodeLauncher(executableURL: envExecutableURL, leadingArguments: ["node"])
        }

        return nil
    }

    /// Locates the Sidecar entry script: an Info.plist override first
    /// (development), then the bundled single-file build in the app's Resources.
    ///
    /// The packaged Sidecar is a single `snappy-sidecar.mjs` (the whole `src/`
    /// bundled by `build-sidecar-payload.sh`), run by the bundled `node` with its
    /// native addons alongside in `Sidecar/node_modules`. The older per-file
    /// `index.js` is still accepted as a fallback for a hand-staged dev build.
    private func resolveSidecarScriptURL() -> URL? {
        if let overridePath = AppBundleConfiguration.stringValue(forKey: Self.scriptPathInfoPlistKey),
           FileManager.default.fileExists(atPath: overridePath) {
            return URL(fileURLWithPath: overridePath)
        }

        if let bundledBundleURL = Bundle.main.url(forResource: "snappy-sidecar", withExtension: "mjs", subdirectory: "Sidecar"),
           FileManager.default.fileExists(atPath: bundledBundleURL.path) {
            return bundledBundleURL
        }

        if let bundledScriptURL = Bundle.main.url(forResource: "index", withExtension: "js", subdirectory: "Sidecar"),
           FileManager.default.fileExists(atPath: bundledScriptURL.path) {
            return bundledScriptURL
        }

        return nil
    }

    /// Locates the bundled `whisper-server` binary (issue 10): an Info.plist
    /// override first (pointing at a locally-built binary during development), then
    /// the copy staged into the app's Resources by the packaging build. Returns the
    /// path only when it is an executable file, so a missing binary leaves whisper
    /// "not ready" instead of handing the Sidecar a dead path.
    private func resolveBundledWhisperServerPath() -> String? {
        if let overridePath = AppBundleConfiguration.stringValue(forKey: Self.whisperServerPathInfoPlistKey),
           FileManager.default.isExecutableFile(atPath: overridePath) {
            return overridePath
        }

        if let bundledWhisperServerURL = Bundle.main.url(forResource: "whisper-server", withExtension: nil, subdirectory: "Sidecar"),
           FileManager.default.isExecutableFile(atPath: bundledWhisperServerURL.path) {
            return bundledWhisperServerURL.path
        }

        return nil
    }
}
