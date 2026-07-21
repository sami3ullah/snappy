//
//  SnappyConfigurationStore.swift
//  leanring-buddy
//
//  Reads and writes the routing configuration file (ADR-0008). The file is a
//  single human-readable JSON document in Application Support that holds the
//  Provider + Model Slot + Voice per Capability. The Shell writes it whenever the
//  user changes a Setting; the Sidecar watches it and reconciles routing with no
//  restart. API keys are NOT stored here - they live in the Keychain
//  (`SnappyKeychainStore`).
//
//  The path is also what the Shell forwards to the Sidecar as `SNAPPY_CONFIG_PATH`
//  so both agree on the one config file.
//

import Foundation

@MainActor
final class SnappyConfigurationStore {
    /// Subdirectory under Application Support that holds all Snappy-managed files.
    /// A single obvious directory keeps uninstall/cleanup simple (spec: "one
    /// managed directory").
    static let applicationSupportDirectoryName = "Snappy"

    /// Filename of the routing configuration document.
    static let configurationFileName = "config.json"

    private let fileManager: FileManager

    /// An override for the Application Support base directory, used by tests to
    /// redirect the config file into a temporary directory. In production this is
    /// `nil` and the real Application Support location is used.
    private let applicationSupportBaseOverride: URL?

    init(fileManager: FileManager = .default, applicationSupportBaseOverride: URL? = nil) {
        self.fileManager = fileManager
        self.applicationSupportBaseOverride = applicationSupportBaseOverride
    }

    /// Absolute URL of the routing configuration file the Shell writes and the
    /// Sidecar reads. Creating the containing directory is deferred to `save`.
    var configurationFileURL: URL {
        applicationSupportDirectoryURL.appendingPathComponent(Self.configurationFileName)
    }

    /// The Snappy-managed directory inside the user's Application Support.
    private var applicationSupportDirectoryURL: URL {
        let applicationSupportURL = applicationSupportBaseOverride
            ?? fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
        return applicationSupportURL.appendingPathComponent(Self.applicationSupportDirectoryName, isDirectory: true)
    }

    /// Loads the routing configuration from disk, falling back to the cloud-green
    /// defaults when the file is absent (first run) or unreadable/corrupt. Being
    /// forgiving here mirrors the Sidecar, which also defaults rather than failing,
    /// so the two never disagree about what "no valid file" means.
    func load() -> SnappyRoutingConfiguration {
        guard let jsonData = try? Data(contentsOf: configurationFileURL),
              let configuration = try? SnappyRoutingConfiguration.decoded(from: jsonData) else {
            return .cloudDefaults
        }
        return configuration
    }

    /// Writes the routing configuration to disk, creating the managed directory if
    /// needed. Throws so callers can surface a write failure rather than silently
    /// leaving the Sidecar on a stale config.
    func save(_ configuration: SnappyRoutingConfiguration) throws {
        try fileManager.createDirectory(
            at: applicationSupportDirectoryURL,
            withIntermediateDirectories: true
        )
        let jsonData = try configuration.encodedJSONData()
        try jsonData.write(to: configurationFileURL, options: .atomic)
    }
}
