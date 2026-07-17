//
//  SnappyMemoryBudget.swift
//  leanring-buddy
//
//  The memory-warning rule (ADR-0006, spec user story 37): selecting a
//  memory-heavy combination - e.g. the 30B Reasoning model with everything local
//  on a 32GB machine (~22GB resident) - warns the user before applying rather
//  than hard-blocking it. This is the pure estimator behind that warning: it maps
//  a proposed routing configuration onto an estimated resident-memory footprint
//  and decides whether it crowds the machine enough to warn.
//
//  Only local Providers consume this budget; a Capability routed to the cloud
//  contributes nothing. With no local Providers wired yet the estimate is
//  effectively zero, but the rule is the prefactor a later local slice relies on.
//

import Foundation

enum SnappyMemoryBudget {
    /// Estimated resident memory (in bytes) each local Model Slot needs when
    /// loaded. Cloud selections cost nothing locally, so only local Slots appear.
    /// Values follow the spec's "Further Notes" memory budget (Qwen3-VL 8B ~10GB,
    /// 30B-A3B ~18GB, whisper large-v3-turbo and Kokoro comparatively small).
    static let estimatedResidentBytesByLocalModelSlot: [String: UInt64] = [
        // Reasoning (LM Studio / Qwen). Chosen so all-local 8B (~9GB total) matches
        // the spec's "~10GB resident" and all-local 30B (~21GB) matches "~22GB".
        "qwen3-vl-8b": gigabytes(6),
        "qwen3-vl-30b-a3b": gigabytes(18),
        // Transcription (whisper.cpp large-v3-turbo).
        "large-v3-turbo": gigabytes(2),
        // Speech (Kokoro-82M ONNX, in-process).
        "kokoro-82m": gigabytes(1),
    ]

    /// Headroom (in bytes) to leave for macOS itself plus the user's browser and
    /// other apps. A configuration whose local footprint would leave less than
    /// this free is what triggers the warning. Tuned so all-local 8B stays quiet
    /// on a 32GB Mac while all-local 30B warns, matching ADR-0006's example.
    static let reservedSystemHeadroomBytes: UInt64 = gigabytes(12)

    /// Estimated resident memory the local Providers in a configuration would use.
    static func estimatedLocalResidentBytes(for configuration: SnappyRoutingConfiguration) -> UInt64 {
        var totalBytes: UInt64 = 0
        for capability in SnappyCapability.allCases {
            let selection = configuration.selection(for: capability)
            guard selection.provider == .local else { continue }
            totalBytes += estimatedResidentBytesByLocalModelSlot[selection.modelSlot] ?? 0
        }
        return totalBytes
    }

    /// Whether a proposed configuration should warn before being applied: it warns
    /// when the estimated local footprint plus the reserved system headroom would
    /// exceed physical memory. It never blocks - the caller decides to proceed.
    static func shouldWarn(
        for configuration: SnappyRoutingConfiguration,
        physicalMemoryBytes: UInt64
    ) -> Bool {
        let localFootprint = estimatedLocalResidentBytes(for: configuration)
        if localFootprint == 0 {
            return false
        }
        return localFootprint + reservedSystemHeadroomBytes > physicalMemoryBytes
    }

    /// A short, human-readable warning for a configuration that crosses the budget,
    /// or `nil` when no warning is warranted. The UI shows this in a confirm-or-
    /// cancel dialog.
    static func warningMessage(
        for configuration: SnappyRoutingConfiguration,
        physicalMemoryBytes: UInt64
    ) -> String? {
        guard shouldWarn(for: configuration, physicalMemoryBytes: physicalMemoryBytes) else {
            return nil
        }
        let estimatedGigabytes = Double(estimatedLocalResidentBytes(for: configuration)) / Double(gigabytes(1))
        let physicalGigabytes = Double(physicalMemoryBytes) / Double(gigabytes(1))
        return String(
            format: "This combination needs about %.0f GB of memory on your %.0f GB Mac, which may slow other apps down. You can still apply it.",
            estimatedGigabytes,
            physicalGigabytes
        )
    }

    /// Bytes in `count` gigabytes, using the 1024-based unit resident memory is measured in.
    private static func gigabytes(_ count: UInt64) -> UInt64 {
        count * 1024 * 1024 * 1024
    }
}
