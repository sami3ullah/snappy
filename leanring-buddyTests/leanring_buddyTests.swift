//
//  leanring_buddyTests.swift
//  leanring-buddyTests
//
//  Created by thorfinn on 3/2/26.
//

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
