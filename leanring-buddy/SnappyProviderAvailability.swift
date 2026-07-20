//
//  SnappyProviderAvailability.swift
//  leanring-buddy
//
//  The pure credentials-gating rules (ADR-0004, spec user story 31): which
//  Provider a user can actually select for each Capability, given which cloud
//  keys are present and which local Providers have been wired. Settings uses this
//  to grey out unavailable options - a cloud Provider whose key is missing, or a
//  local Provider that doesn't exist yet in the cloud-green baseline.
//
//  This is deliberately a pure value type over its inputs so the gating rules are
//  unit-testable without a Keychain or the UI.
//

import Foundation

/// Whether each Provider kind can be selected for a given Capability, and why not
/// when it can't.
struct SnappyCapabilityAvailability: Equatable {
    /// The cloud Provider requires its API key to be present.
    let isCloudSelectable: Bool
    /// The local Provider requires its on-device Runtime to be wired (a later slice).
    let isLocalSelectable: Bool
}

enum SnappyProviderAvailability {
    /// The cloud credential each Capability's cloud Provider requires.
    static func requiredCloudCredential(for capability: SnappyCapability) -> SnappyCloudCredential {
        switch capability {
        case .reasoning: return .anthropicApiKey
        case .transcription: return .assemblyAiApiKey
        case .speech: return .elevenLabsApiKey
        }
    }

    /// Whether a local Provider is implemented for a Capability yet. Each local
    /// slice flips its Capability to `true` here; issue 05 wires local Speech
    /// (Kokoro), issue 07 wires local Transcription (whisper), and issue 08 wires
    /// local Reasoning (Qwen via LM Studio). All three Capabilities now have a local
    /// Provider, which is what lets first-run "Run locally and free" (issue 09) route
    /// every Capability on-device. Keeping this as one obvious switch makes "wire the
    /// local Provider" a localized change.
    ///
    /// Being implemented means the Provider is selectable; whether its Runtime is
    /// *ready* (weights installed) is a separate, dynamic signal reported via
    /// `GET /status` (see `SnappySidecarStatus`).
    static func isLocalProviderImplemented(for capability: SnappyCapability) -> Bool {
        switch capability {
        case .reasoning: return true
        case .transcription: return true
        case .speech: return true
        }
    }

    /// Computes what a user can select for one Capability, given the credentials
    /// currently present in the Keychain.
    static func availability(
        for capability: SnappyCapability,
        presentCredentials: Set<SnappyCloudCredential>
    ) -> SnappyCapabilityAvailability {
        let isCloudSelectable = presentCredentials.contains(requiredCloudCredential(for: capability))
        let isLocalSelectable = isLocalProviderImplemented(for: capability)
        return SnappyCapabilityAvailability(
            isCloudSelectable: isCloudSelectable,
            isLocalSelectable: isLocalSelectable
        )
    }

    /// Whether a specific Provider kind can be selected for a Capability.
    static func isSelectable(
        _ providerKind: SnappyProviderKind,
        for capability: SnappyCapability,
        presentCredentials: Set<SnappyCloudCredential>
    ) -> Bool {
        let capabilityAvailability = availability(for: capability, presentCredentials: presentCredentials)
        switch providerKind {
        case .cloud: return capabilityAvailability.isCloudSelectable
        case .local: return capabilityAvailability.isLocalSelectable
        }
    }
}
