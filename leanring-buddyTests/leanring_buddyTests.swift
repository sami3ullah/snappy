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

    @Test func localProviderIsNotSelectableInTheCloudGreenBaseline() async throws {
        for capability in SnappyCapability.allCases {
            #expect(!SnappyProviderAvailability.isSelectable(.local, for: capability, presentCredentials: []))
        }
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
