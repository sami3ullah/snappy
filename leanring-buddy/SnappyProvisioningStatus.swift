//
//  SnappyProvisioningStatus.swift
//  leanring-buddy
//
//  The Shell's model of the Sidecar's Provisioning status (`POST /provision`,
//  `GET /provision-status`, `POST /provision-cancel`), issue 09 / ADR-0009. First-run
//  onboarding's "Set up local mode" button starts a run and then polls this to drive
//  a progress bar; the app becomes usable only once the run succeeds (Providers gate
//  on "ready").
//
//  The JSON shape here MUST match the Sidecar's `ProvisioningStatus`
//  (`sidecar/src/provisioning/controller.ts`) and `PreflightResult.failure`
//  (`sidecar/src/provisioning/preflight.ts`). The presentation helpers are pure over
//  the decoded status so they can be unit-tested without the network.
//

import Foundation

/// Where a Provisioning run currently is, mirroring the Sidecar's `ProvisioningPhase`.
enum SnappyProvisioningPhase: String, Codable, Equatable {
    case idle
    case running
    case succeeded
    case failed
    case cancelled
}

/// Why a preflight refused to start the run (offline / not enough disk / LM Studio
/// install failed), so the UI can tell the user exactly what to fix. Matches the
/// Sidecar's `PreflightResult.failure`.
struct SnappyPreflightFailure: Codable, Equatable {
    let reason: String
    let detail: String
    let requiredBytes: Int64?
    let availableBytes: Int64?
}

/// A snapshot of the Provisioning run, as returned by all three Provisioning routes.
/// Only the fields the onboarding UI needs are modeled; the Sidecar's richer
/// per-Runtime/per-artifact breakdown is intentionally decoded loosely (see
/// `CodingKeys`) so a shape addition on the Sidecar side never fails decoding here.
struct SnappyProvisioningStatus: Codable, Equatable {
    let phase: SnappyProvisioningPhase
    /// Total bytes to download for the selected Runtimes (the progress-bar denominator).
    let totalBytes: Int64
    /// Bytes downloaded so far across all artifacts in this run.
    let downloadedBytes: Int64
    /// Present only when preflight failed before any download started.
    let preflightFailure: SnappyPreflightFailure?

    // The Sidecar's payload also carries a per-Runtime `runtimes` array; the Shell
    // reads readiness from `GET /status` instead, so it is deliberately not modeled
    // here. Listing the keys explicitly keeps decoding tolerant of that extra field.
    enum CodingKeys: String, CodingKey {
        case phase
        case totalBytes
        case downloadedBytes
        case preflightFailure
    }
}

extension SnappyProvisioningStatus {
    /// The idle status shown before any run has started.
    static let idle = SnappyProvisioningStatus(
        phase: .idle,
        totalBytes: 0,
        downloadedBytes: 0,
        preflightFailure: nil
    )

    /// Fraction downloaded so far, clamped to `0...1`. Zero total bytes (idle, or
    /// before the manifest size is known) reports `0` rather than dividing by zero.
    var downloadFraction: Double {
        guard totalBytes > 0 else { return 0 }
        let fraction = Double(downloadedBytes) / Double(totalBytes)
        return min(max(fraction, 0), 1)
    }

    /// Whether a run is currently in flight (a progress bar should be shown and the
    /// "Set up" button should be disabled).
    var isInProgress: Bool {
        phase == .running
    }

    /// Whether the local models are fully provisioned - the point at which the app
    /// becomes usable locally (Providers report "ready").
    var isComplete: Bool {
        phase == .succeeded
    }

    /// Whether the last run ended without success and the user can retry: an
    /// explicit failure, a preflight refusal, or a cancellation.
    var canRetry: Bool {
        phase == .failed || phase == .cancelled
    }

    /// A short human-readable status line for the onboarding UI, e.g. while
    /// downloading, on success, or on a preflight/failure. Pure so it is unit-tested.
    var progressSummary: String {
        switch phase {
        case .idle:
            return "Ready to set up local mode."
        case .running:
            if totalBytes > 0 {
                return "Downloading models… \(SnappyProvisioningStatus.formatBytes(downloadedBytes)) of \(SnappyProvisioningStatus.formatBytes(totalBytes))"
            }
            return "Preparing…"
        case .succeeded:
            return "Local mode is ready."
        case .cancelled:
            return "Setup cancelled. You can resume any time."
        case .failed:
            // A preflight failure carries the most specific, actionable message.
            if let preflightFailure = preflightFailure {
                return preflightFailure.detail
            }
            return "Setup didn't finish. Check your connection and try again."
        }
    }

    /// Formats a byte count into a compact, human-readable size (GB/MB) for the
    /// progress line. Uses decimal units to match how download sizes are advertised.
    static func formatBytes(_ byteCount: Int64) -> String {
        let formatter = ByteCountFormatter()
        formatter.countStyle = .decimal
        formatter.allowedUnits = [.useGB, .useMB]
        return formatter.string(fromByteCount: byteCount)
    }
}
