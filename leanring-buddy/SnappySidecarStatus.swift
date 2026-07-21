//
//  SnappySidecarStatus.swift
//  leanring-buddy
//
//  The Shell's model of the Sidecar's `GET /status` response: per-Capability
//  ready / not-ready state (issue 05). Settings uses it to tell the user when a
//  selected Provider isn't ready - e.g. the local Kokoro voice model isn't
//  installed yet - instead of letting Speech silently fail. Matches the Sidecar's
//  `StatusReport` (`sidecar/src/statusReporter.ts`).
//

import Foundation

/// Readiness of one Capability's currently-selected Provider.
struct SnappyCapabilityStatus: Codable, Equatable {
    let provider: String
    let ready: Bool
    /// Short human-readable reason, present when not ready.
    let detail: String?
}

/// Readiness across all three Capabilities, as reported by `GET /status`.
struct SnappySidecarStatus: Codable, Equatable {
    let reasoning: SnappyCapabilityStatus
    let transcription: SnappyCapabilityStatus
    let speech: SnappyCapabilityStatus
}
