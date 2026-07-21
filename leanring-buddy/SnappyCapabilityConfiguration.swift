//
//  SnappyCapabilityConfiguration.swift
//  leanring-buddy
//
//  The Shell's model of the routing configuration (ADR-0008): which Provider
//  answers each Capability, with which Model Slot and - for Speech - which Voice.
//  This is the single source of truth the user edits in Settings; the Shell
//  serializes it to a human-readable JSON file in Application Support that the
//  Sidecar reads to route each request (see `SnappyConfigurationStore`).
//
//  The JSON shape here MUST match the Sidecar's `SnappyRoutingConfig`
//  (`sidecar/src/snappyConfig.ts`): an object with `reasoning`, `transcription`,
//  and `speech`, each `{ provider, modelSlot, voice? }`. It deliberately holds
//  NO secrets - API keys live in the macOS Keychain (`SnappyKeychainStore`),
//  never this file.
//

import Foundation

/// The three AI Capabilities Snappy routes, each independently configurable.
enum SnappyCapability: String, CaseIterable, Codable {
    case reasoning
    case transcription
    case speech
}

/// The Provider kinds a Capability can be routed to.
enum SnappyProviderKind: String, Codable, CaseIterable {
    case local
    case cloud
}

/// One Capability's selection: the Provider serving it, the Model Slot that
/// Provider loads, and - for Speech - the Voice to synthesize with.
struct SnappyCapabilitySelection: Equatable, Codable {
    var provider: SnappyProviderKind
    var modelSlot: String
    /// Speech only; `nil` for Capabilities that have no Voice concept.
    var voice: String?

    // Explicit keys so the on-disk JSON matches the Sidecar's expectations exactly.
    enum CodingKeys: String, CodingKey {
        case provider
        case modelSlot
        case voice
    }
}

/// The full routing configuration: one selection per Capability.
struct SnappyRoutingConfiguration: Equatable, Codable {
    var reasoning: SnappyCapabilitySelection
    var transcription: SnappyCapabilitySelection
    var speech: SnappyCapabilitySelection

    /// Reads the selection for a Capability, so UI code can iterate Capabilities
    /// generically rather than repeating the three field names.
    func selection(for capability: SnappyCapability) -> SnappyCapabilitySelection {
        switch capability {
        case .reasoning: return reasoning
        case .transcription: return transcription
        case .speech: return speech
        }
    }

    /// Returns a copy with one Capability's selection replaced.
    func setting(_ selection: SnappyCapabilitySelection, for capability: SnappyCapability) -> SnappyRoutingConfiguration {
        var updatedConfiguration = self
        switch capability {
        case .reasoning: updatedConfiguration.reasoning = selection
        case .transcription: updatedConfiguration.transcription = selection
        case .speech: updatedConfiguration.speech = selection
        }
        return updatedConfiguration
    }

    /// The cloud-green defaults, mirroring the Sidecar's `DEFAULT_ROUTING_CONFIG`.
    /// Every Capability routes to its cloud Provider until the user (or a later
    /// local slice) selects otherwise, preserving clicky's original behaviour.
    static let cloudDefaults = SnappyRoutingConfiguration(
        reasoning: SnappyCapabilitySelection(provider: .cloud, modelSlot: "claude-sonnet-4-6", voice: nil),
        transcription: SnappyCapabilitySelection(provider: .cloud, modelSlot: "u3-rt-pro", voice: nil),
        speech: SnappyCapabilitySelection(provider: .cloud, modelSlot: "eleven_flash_v2_5", voice: nil)
    )

    /// The all-local configuration first-run onboarding writes when the user picks
    /// "Run locally and free" (issue 09, ADR-0008). Every Capability routes to its
    /// on-device Provider with the Model Slot that Runtime provisions, so the app is
    /// fully functional with no API keys. The Model Slots mirror the Sidecar's local
    /// Runtimes and the defaults `SnappyCapabilitySettingsView` resets to when a
    /// Capability is switched to local.
    static let localDefaults = SnappyRoutingConfiguration(
        reasoning: SnappyCapabilitySelection(provider: .local, modelSlot: "qwen3-vl-8b", voice: nil),
        transcription: SnappyCapabilitySelection(provider: .local, modelSlot: "large-v3-turbo", voice: nil),
        speech: SnappyCapabilitySelection(provider: .local, modelSlot: "kokoro-82m", voice: SnappyKokoroVoices.defaultVoice)
    )
}

extension SnappyRoutingConfiguration {
    /// Serializes to the human-readable, pretty-printed JSON the Sidecar reads.
    /// Keys are sorted so the file is stable across writes (clean diffs, no churn).
    func encodedJSONData() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return try encoder.encode(self)
    }

    /// Parses a routing configuration from JSON data written previously. Throws on
    /// malformed data; callers decide whether to fall back to `cloudDefaults`.
    static func decoded(from jsonData: Data) throws -> SnappyRoutingConfiguration {
        try JSONDecoder().decode(SnappyRoutingConfiguration.self, from: jsonData)
    }
}
