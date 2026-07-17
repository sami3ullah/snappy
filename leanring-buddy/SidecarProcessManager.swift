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

    /// Absolute path to the Sidecar's entry script (`index.js`). Overrides the
    /// bundled copy; primarily for running against a checkout during development.
    private static let scriptPathInfoPlistKey = "SnappySidecarScriptPath"

    /// Environment variable names (cloud API keys plus the ElevenLabs voice id)
    /// forwarded to the Sidecar for the cloud-green baseline (issue 03). Sourcing
    /// the keys from the macOS Keychain is issue 04's job; until then the Shell
    /// passes through whatever is present in its own environment.
    private static let forwardedCloudConfigurationEnvironmentNames = [
        "ANTHROPIC_API_KEY",
        "ASSEMBLYAI_API_KEY",
        "ELEVENLABS_API_KEY",
        "ELEVENLABS_VOICE_ID",
    ]

    /// How long to wait for a graceful SIGTERM shutdown before escalating to SIGKILL.
    private static let gracefulShutdownTimeout: TimeInterval = 3.0

    private var sidecarProcess: Process?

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

    // MARK: - Environment

    private func buildSidecarEnvironment() -> [String: String] {
        var environment = ProcessInfo.processInfo.environment

        // The Sidecar and Shell must agree on the port; the Shell is the source of truth.
        environment["SNAPPY_SIDECAR_PORT"] = String(SnappyEndpointConfiguration.defaultLocalSidecarPort)

        // Hand the Sidecar our pid so its watchdog can detect a Shell crash and
        // tear itself down even when the Shell can't run any cleanup.
        environment["SNAPPY_SHELL_PID"] = String(ProcessInfo.processInfo.processIdentifier)

        // Cloud configuration for the cloud-green baseline is forwarded from the
        // Shell's environment as-is; any absent keys simply leave the corresponding
        // cloud Provider credentials-gated off in the Sidecar.
        for configurationEnvironmentName in Self.forwardedCloudConfigurationEnvironmentNames {
            if let value = ProcessInfo.processInfo.environment[configurationEnvironmentName] {
                environment[configurationEnvironmentName] = value
            }
        }

        return environment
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
    /// (development), then the bundled compiled copy in the app's Resources.
    private func resolveSidecarScriptURL() -> URL? {
        if let overridePath = AppBundleConfiguration.stringValue(forKey: Self.scriptPathInfoPlistKey),
           FileManager.default.fileExists(atPath: overridePath) {
            return URL(fileURLWithPath: overridePath)
        }

        if let bundledScriptURL = Bundle.main.url(forResource: "index", withExtension: "js", subdirectory: "Sidecar"),
           FileManager.default.fileExists(atPath: bundledScriptURL.path) {
            return bundledScriptURL
        }

        return nil
    }
}
