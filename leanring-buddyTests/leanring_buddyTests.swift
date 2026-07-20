//
//  leanring_buddyTests.swift
//  leanring-buddyTests
//
//  Created by thorfinn on 3/2/26.
//

import Foundation
import Testing
@testable import leanring_buddy

struct leanring_buddyTests {

    @Test func firstPermissionRequestUsesSystemPromptOnly() async throws {
        let presentationDestination = WindowPositionManager.permissionRequestPresentationDestination(
            hasPermissionNow: false,
            hasAttemptedSystemPrompt: false
        )

        #expect(presentationDestination == .systemPrompt)
    }

    @Test func repeatedPermissionRequestOpensSystemSettings() async throws {
        let presentationDestination = WindowPositionManager.permissionRequestPresentationDestination(
            hasPermissionNow: false,
            hasAttemptedSystemPrompt: true
        )

        #expect(presentationDestination == .systemSettings)
    }

    @Test func knownGrantedScreenRecordingPermissionSkipsTheGate() async throws {
        let shouldTreatPermissionAsGranted = WindowPositionManager.shouldTreatScreenRecordingPermissionAsGrantedForSessionLaunch(
            hasScreenRecordingPermissionNow: false,
            hasPreviouslyConfirmedScreenRecordingPermission: true
        )

        #expect(shouldTreatPermissionAsGranted)
    }

    @Test func endpointBaseURLDefaultsToLocalSidecarWhenUnconfigured() async throws {
        let resolvedForNil = SnappyEndpointConfiguration.resolveBaseURL(configuredValue: nil)
        let resolvedForEmpty = SnappyEndpointConfiguration.resolveBaseURL(configuredValue: "")
        let resolvedForWhitespace = SnappyEndpointConfiguration.resolveBaseURL(configuredValue: "   \n ")

        #expect(resolvedForNil == SnappyEndpointConfiguration.defaultLocalSidecarBaseURL)
        #expect(resolvedForEmpty == SnappyEndpointConfiguration.defaultLocalSidecarBaseURL)
        #expect(resolvedForWhitespace == SnappyEndpointConfiguration.defaultLocalSidecarBaseURL)
        #expect(SnappyEndpointConfiguration.defaultLocalSidecarBaseURL == "http://127.0.0.1:8765")
    }

    @Test func endpointBaseURLUsesConfiguredCloudWorkerURL() async throws {
        let configuredCloudWorkerURL = "https://your-worker-name.your-subdomain.workers.dev"

        let resolvedBaseURL = SnappyEndpointConfiguration.resolveBaseURL(configuredValue: configuredCloudWorkerURL)

        #expect(resolvedBaseURL == configuredCloudWorkerURL)
    }

    // MARK: - Routing configuration codec (must match the Sidecar's JSON schema)

    @Test func routingConfigurationRoundTripsThroughJSON() async throws {
        let originalConfiguration = SnappyRoutingConfiguration(
            reasoning: SnappyCapabilitySelection(provider: .cloud, modelSlot: "claude-opus-4-6", voice: nil),
            transcription: SnappyCapabilitySelection(provider: .local, modelSlot: "large-v3-turbo", voice: nil),
            speech: SnappyCapabilitySelection(provider: .cloud, modelSlot: "eleven_flash_v2_5", voice: "voice-xyz")
        )

        let jsonData = try originalConfiguration.encodedJSONData()
        let decodedConfiguration = try SnappyRoutingConfiguration.decoded(from: jsonData)

        #expect(decodedConfiguration == originalConfiguration)
    }

    @Test func routingConfigurationDecodesTheSidecarSchemaShape() async throws {
        // This is exactly the shape the Sidecar's `parseRoutingConfig` produces and
        // consumes; the two sides must agree on these keys.
        let sidecarShapedJSON = """
        {
          "reasoning": { "provider": "cloud", "modelSlot": "claude-sonnet-4-6" },
          "transcription": { "provider": "cloud", "modelSlot": "u3-rt-pro" },
          "speech": { "provider": "local", "modelSlot": "kokoro-82m", "voice": "af_heart" }
        }
        """
        let decodedConfiguration = try SnappyRoutingConfiguration.decoded(from: Data(sidecarShapedJSON.utf8))

        #expect(decodedConfiguration.reasoning.provider == .cloud)
        #expect(decodedConfiguration.speech.provider == .local)
        #expect(decodedConfiguration.speech.voice == "af_heart")
    }

    @Test func encodedRoutingConfigurationUsesTheExpectedJSONKeys() async throws {
        let jsonData = try SnappyRoutingConfiguration.cloudDefaults.encodedJSONData()
        let jsonText = String(decoding: jsonData, as: UTF8.self)

        #expect(jsonText.contains("\"reasoning\""))
        #expect(jsonText.contains("\"transcription\""))
        #expect(jsonText.contains("\"speech\""))
        #expect(jsonText.contains("\"provider\""))
        #expect(jsonText.contains("\"modelSlot\""))
    }

    // MARK: - Config store save/load

    @Test func configurationStoreRoundTripsToDisk() async throws {
        let temporaryBase = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("snappy-config-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: temporaryBase) }

        let store = await SnappyConfigurationStore(applicationSupportBaseOverride: temporaryBase)

        // Before anything is written, load falls back to the cloud-green defaults.
        let loadedBeforeSave = await store.load()
        #expect(loadedBeforeSave == SnappyRoutingConfiguration.cloudDefaults)

        let configurationToSave = SnappyRoutingConfiguration.cloudDefaults
            .setting(
                SnappyCapabilitySelection(provider: .cloud, modelSlot: "claude-opus-4-6", voice: nil),
                for: .reasoning
            )
        try await store.save(configurationToSave)
        let loadedAfterSave = await store.load()

        #expect(loadedAfterSave == configurationToSave)
    }

    @Test func configurationFilePathLivesUnderTheSnappyApplicationSupportDirectory() async throws {
        let store = await SnappyConfigurationStore()
        let path = await store.configurationFileURL.path

        #expect(path.hasSuffix("Snappy/config.json"))
    }

    // MARK: - Credentials-gating

    @Test func cloudProviderIsUnselectableUntilItsKeyIsPresent() async throws {
        let noCredentials: Set<SnappyCloudCredential> = []
        #expect(!SnappyProviderAvailability.isSelectable(.cloud, for: .reasoning, presentCredentials: noCredentials))

        let withAnthropicKey: Set<SnappyCloudCredential> = [.anthropicApiKey]
        #expect(SnappyProviderAvailability.isSelectable(.cloud, for: .reasoning, presentCredentials: withAnthropicKey))
        // A key for one Capability does not unlock another Capability's cloud option.
        #expect(!SnappyProviderAvailability.isSelectable(.cloud, for: .speech, presentCredentials: withAnthropicKey))
    }

    @Test func everyCapabilityHasASelectableLocalProviderWithNoKeys() async throws {
        // Issue 05 wires local Speech (Kokoro), issue 07 wires local Transcription
        // (whisper), and issue 08 wires local Reasoning (Qwen via LM Studio). All
        // three are selectable with no keys - which is what lets first-run "Run
        // locally and free" (issue 09) route every Capability on-device.
        #expect(SnappyProviderAvailability.isSelectable(.local, for: .speech, presentCredentials: []))
        #expect(SnappyProviderAvailability.isSelectable(.local, for: .reasoning, presentCredentials: []))
        #expect(SnappyProviderAvailability.isSelectable(.local, for: .transcription, presentCredentials: []))
    }

    // MARK: - Memory budget warning

    @Test func allCloudConfigurationNeverWarns() async throws {
        let thirtyTwoGigabytes: UInt64 = 32 * 1024 * 1024 * 1024
        #expect(!SnappyMemoryBudget.shouldWarn(for: .cloudDefaults, physicalMemoryBytes: thirtyTwoGigabytes))
        #expect(SnappyMemoryBudget.warningMessage(for: .cloudDefaults, physicalMemoryBytes: thirtyTwoGigabytes) == nil)
    }

    @Test func heavyLocalCombinationWarnsButDoesNotBlock() async throws {
        let thirtyTwoGigabytes: UInt64 = 32 * 1024 * 1024 * 1024
        // 30B Reasoning + all-local approaches ~22GB and crowds a 32GB machine.
        let heavyConfiguration = SnappyRoutingConfiguration(
            reasoning: SnappyCapabilitySelection(provider: .local, modelSlot: "qwen3-vl-30b-a3b", voice: nil),
            transcription: SnappyCapabilitySelection(provider: .local, modelSlot: "large-v3-turbo", voice: nil),
            speech: SnappyCapabilitySelection(provider: .local, modelSlot: "kokoro-82m", voice: "af_heart")
        )

        #expect(SnappyMemoryBudget.shouldWarn(for: heavyConfiguration, physicalMemoryBytes: thirtyTwoGigabytes))
        #expect(SnappyMemoryBudget.warningMessage(for: heavyConfiguration, physicalMemoryBytes: thirtyTwoGigabytes) != nil)
    }

    @Test func modestLocalCombinationFitsComfortably() async throws {
        let thirtyTwoGigabytes: UInt64 = 32 * 1024 * 1024 * 1024
        // Qwen3-VL 8B all-local is ~13GB total, comfortable on a 32GB machine.
        let modestConfiguration = SnappyRoutingConfiguration(
            reasoning: SnappyCapabilitySelection(provider: .local, modelSlot: "qwen3-vl-8b", voice: nil),
            transcription: SnappyCapabilitySelection(provider: .local, modelSlot: "large-v3-turbo", voice: nil),
            speech: SnappyCapabilitySelection(provider: .local, modelSlot: "kokoro-82m", voice: "af_heart")
        )

        #expect(!SnappyMemoryBudget.shouldWarn(for: modestConfiguration, physicalMemoryBytes: thirtyTwoGigabytes))
    }

    // MARK: - Sentence-streaming chunker (issue 05)

    @Test func chunkerEmitsSentencesOnlyOnceTheyComplete() async throws {
        var chunker = SpeechSentenceChunker()

        // Incomplete sentence yields nothing yet.
        #expect(chunker.ingest(accumulatedText: "Hello there").isEmpty)
        // Completing the sentence (punctuation + following space) emits it once.
        #expect(chunker.ingest(accumulatedText: "Hello there. How are") == ["Hello there."])
        // Re-ingesting the same prefix doesn't re-emit the already-spoken sentence.
        #expect(chunker.ingest(accumulatedText: "Hello there. How are you").isEmpty)
        #expect(chunker.ingest(accumulatedText: "Hello there. How are you? Great") == ["How are you?"])
    }

    @Test func chunkerHandlesMultipleSentencesInOneIngest() async throws {
        var chunker = SpeechSentenceChunker()
        let sentences = chunker.ingest(accumulatedText: "One. Two! Three? four")
        #expect(sentences == ["One.", "Two!", "Three?"])
    }

    @Test func chunkerNeverSpeaksThePointTag() async throws {
        var chunker = SpeechSentenceChunker()
        // The point tag arrives at the very end; it must never be emitted or spoken.
        let sentences = chunker.ingest(accumulatedText: "Click the save button. [POINT:640,360:save button]")
        #expect(sentences == ["Click the save button."])

        let remaining = chunker.flushRemaining(accumulatedText: "Click the save button. [POINT:640,360:save button]")
        #expect(remaining == nil)
    }

    @Test func chunkerFlushesTrailingSentenceWithoutPunctuation() async throws {
        var chunker = SpeechSentenceChunker()
        _ = chunker.ingest(accumulatedText: "First sentence. Second unfinished")
        let remaining = chunker.flushRemaining(accumulatedText: "First sentence. Second unfinished [POINT:none]")
        #expect(remaining == "Second unfinished")
    }

    @Test func chunkerDoesNotSplitOnDecimalPoints() async throws {
        var chunker = SpeechSentenceChunker()
        // "3.14" must not be split; only the real sentence end is a boundary.
        let sentences = chunker.ingest(accumulatedText: "Pi is about 3.14 today. Next")
        #expect(sentences == ["Pi is about 3.14 today."])
    }

    @Test func chunkerWithOnlyAPointTagEmitsNothing() async throws {
        var chunker = SpeechSentenceChunker()
        #expect(chunker.ingest(accumulatedText: "[POINT:none]").isEmpty)
        #expect(chunker.flushRemaining(accumulatedText: "[POINT:none]") == nil)
    }

    // MARK: - Local whisper Transcription path (issue 07)

    @Test func localWhisperTranscriptionProviderNeedsNoKeyAndNoSpeechPermission() async throws {
        let provider = SnappyLocalWhisperTranscriptionProvider(endpointBaseURL: "http://127.0.0.1:8765")
        // On-device transcription has no API key and doesn't use Apple's Speech
        // recognizer, so it's always "configured" and needs no speech permission.
        #expect(provider.isConfigured)
        #expect(provider.unavailableExplanation == nil)
        #expect(!provider.requiresSpeechRecognitionPermission)
        #expect(provider.displayName == "On-device (Whisper)")
    }

    @Test func factoryPicksLocalWhisperWhenTranscriptionIsRoutedLocal() async throws {
        let localProvider = BuddyTranscriptionProviderFactory.makeProvider(
            useLocalTranscription: true,
            endpointBaseURL: "http://127.0.0.1:8765"
        )
        #expect(localProvider is SnappyLocalWhisperTranscriptionProvider)
        // The cloud/Apple path stays intact and is NOT the local whisper provider.
        let cloudProvider = BuddyTranscriptionProviderFactory.makeProvider(
            useLocalTranscription: false,
            endpointBaseURL: "http://127.0.0.1:8765"
        )
        #expect(!(cloudProvider is SnappyLocalWhisperTranscriptionProvider))
    }

    // MARK: - First-run two-tier onboarding (issue 09)

    @Test func localDefaultsRouteEveryCapabilityOnDevice() async throws {
        // "Run locally and free" writes this config; every Capability must be local
        // so the app is fully functional with no API keys.
        let localConfiguration = SnappyRoutingConfiguration.localDefaults
        #expect(localConfiguration.reasoning.provider == .local)
        #expect(localConfiguration.transcription.provider == .local)
        #expect(localConfiguration.speech.provider == .local)
        // The Speech Voice defaults to Kokoro's fallback so synthesis has a Voice.
        #expect(localConfiguration.speech.voice == SnappyKokoroVoices.defaultVoice)
    }

    @Test func provisioningStatusDecodesTheSidecarRunningShape() async throws {
        // Exactly the payload the Sidecar's controller serializes for a run in
        // flight (`runtimes` is present but the Shell ignores it; `preflightFailure`
        // is omitted while there's no failure).
        let sidecarRunningJSON = """
        {
          "phase": "running",
          "totalBytes": 7957000000,
          "downloadedBytes": 3200000000,
          "runtimes": [
            { "runtimeId": "kokoro", "ready": false, "artifacts": [] }
          ]
        }
        """
        let status = try JSONDecoder().decode(SnappyProvisioningStatus.self, from: Data(sidecarRunningJSON.utf8))

        #expect(status.phase == .running)
        #expect(status.totalBytes == 7_957_000_000)
        #expect(status.downloadedBytes == 3_200_000_000)
        #expect(status.preflightFailure == nil)
        #expect(status.isInProgress)
        #expect(!status.isComplete)
    }

    @Test func provisioningStatusDecodesAPreflightFailure() async throws {
        let sidecarFailureJSON = """
        {
          "phase": "failed",
          "totalBytes": 0,
          "downloadedBytes": 0,
          "runtimes": [],
          "preflightFailure": {
            "reason": "insufficient-disk",
            "detail": "Not enough free disk space to download the models.",
            "requiredBytes": 9957000000,
            "availableBytes": 1000000000
          }
        }
        """
        let status = try JSONDecoder().decode(SnappyProvisioningStatus.self, from: Data(sidecarFailureJSON.utf8))

        #expect(status.phase == .failed)
        #expect(status.canRetry)
        #expect(status.preflightFailure?.reason == "insufficient-disk")
        // A preflight failure's own detail is the most actionable status line.
        #expect(status.progressSummary == "Not enough free disk space to download the models.")
    }

    @Test func provisioningDownloadFractionClampsAndGuardsZeroTotal() async throws {
        let idle = SnappyProvisioningStatus.idle
        // Zero total bytes must not divide by zero.
        #expect(idle.downloadFraction == 0)

        let halfway = SnappyProvisioningStatus(phase: .running, totalBytes: 1000, downloadedBytes: 500, preflightFailure: nil)
        #expect(halfway.downloadFraction == 0.5)

        // A downloaded count that briefly exceeds the estimate clamps to 1.
        let overshoot = SnappyProvisioningStatus(phase: .running, totalBytes: 1000, downloadedBytes: 1200, preflightFailure: nil)
        #expect(overshoot.downloadFraction == 1)
    }

    @Test func provisioningPhaseHelpersMatchTheLifecycle() async throws {
        let succeeded = SnappyProvisioningStatus(phase: .succeeded, totalBytes: 100, downloadedBytes: 100, preflightFailure: nil)
        #expect(succeeded.isComplete)
        #expect(!succeeded.isInProgress)
        #expect(!succeeded.canRetry)

        let cancelled = SnappyProvisioningStatus(phase: .cancelled, totalBytes: 100, downloadedBytes: 40, preflightFailure: nil)
        #expect(cancelled.canRetry)
        #expect(!cancelled.isComplete)
    }

    @Test func endpointBaseURLNormalizesTrailingSlashAndSurroundingWhitespace() async throws {
        let resolvedForTrailingSlash = SnappyEndpointConfiguration.resolveBaseURL(
            configuredValue: "https://your-worker-name.your-subdomain.workers.dev/"
        )
        let resolvedForPaddedValue = SnappyEndpointConfiguration.resolveBaseURL(
            configuredValue: "  https://your-worker-name.your-subdomain.workers.dev  "
        )

        // A trailing slash is stripped so "\(baseURL)/chat" never produces "//chat".
        #expect(resolvedForTrailingSlash == "https://your-worker-name.your-subdomain.workers.dev")
        #expect(resolvedForPaddedValue == "https://your-worker-name.your-subdomain.workers.dev")
    }

}
