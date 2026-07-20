//
//  SnappyModelUpdates.swift
//  leanring-buddy
//
//  The Shell's model of the Sidecar's `GET /model-updates` response (issue 11,
//  ADR-0009): the newer pinned model versions that are *available* for an installed
//  local Runtime but have not been fetched. Surfacing one is purely informational -
//  the app tells the user an update exists and never downloads it until the user
//  explicitly opts in via `POST /model-update-apply`. Matches the Sidecar's
//  `ModelUpdateAvailability` (`sidecar/src/provisioning/modelUpdates.ts`).
//

import Foundation

/// One available, not-yet-applied model update the user can choose to install.
struct SnappyModelUpdate: Codable, Equatable, Identifiable {
    /// The local Runtime this update is for (e.g. "kokoro", "whisper", "lmStudio").
    let runtimeId: String
    /// Human-readable Runtime name for the UI.
    let displayName: String
    /// The version currently pinned and in use.
    let installedVersion: String
    /// The newer version the user could opt into.
    let availableVersion: String
    /// Optional human-readable summary of what changed.
    let releaseNotes: String?
    /// Total bytes the update would download, for a "this will download N" note.
    let totalBytes: Int64

    /// A Runtime has at most one available update, so its id is a stable identity.
    var id: String { runtimeId }
}

/// The `GET /model-updates` envelope: the list of updates worth surfacing.
struct SnappyModelUpdatesResponse: Codable, Equatable {
    let updates: [SnappyModelUpdate]
}
