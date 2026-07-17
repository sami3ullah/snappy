//
//  SnappyEndpointConfiguration.swift
//  leanring-buddy
//
//  Resolves the base URL the Shell uses for the Endpoint Contract
//  (`/chat`, `/tts`, `/transcribe-token`). By default the Shell points at the
//  local Sidecar; the built app can override this to point at the deployed
//  cloud Worker instead, without any other front-end change. (ADR-0012 step 3)
//

import Foundation

enum SnappyEndpointConfiguration {
    /// Port the local Sidecar listens on. The Shell and the Sidecar must agree
    /// on this value; it is the single place the Shell records that agreement.
    static let defaultLocalSidecarPort = 8765

    /// Optional Info.plist key the built app can set to override the endpoint
    /// base URL - e.g. the deployed cloud Worker URL. When absent or empty,
    /// the Shell falls back to the local Sidecar.
    static let baseURLInfoPlistKey = "SnappyEndpointBaseURL"

    /// Base URL of the local Sidecar, used when no override is configured.
    static let defaultLocalSidecarBaseURL = "http://127.0.0.1:\(defaultLocalSidecarPort)"

    /// The base URL every Endpoint Contract request is built on, read from
    /// configuration. Callers append the endpoint path (e.g. "\(baseURL)/chat").
    static var baseURL: String {
        resolveBaseURL(configuredValue: AppBundleConfiguration.stringValue(forKey: baseURLInfoPlistKey))
    }

    /// Whether the Shell is pointed at the local Sidecar rather than an external
    /// endpoint (e.g. the deployed cloud Worker). The Shell only owns and spawns
    /// the Sidecar process when this is true; a build configured to talk to the
    /// remote Worker has no local process to manage.
    static var isConfiguredForLocalSidecar: Bool {
        baseURL == defaultLocalSidecarBaseURL
    }

    /// Resolves the endpoint base URL from an optionally-configured value,
    /// falling back to the local Sidecar when nothing usable is configured.
    ///
    /// Pure (no `Bundle` access) so the fallback and normalization rules can be
    /// unit-tested directly. A trailing slash is stripped so that callers
    /// building "\(baseURL)/chat" never produce a doubled "//chat".
    static func resolveBaseURL(configuredValue: String?) -> String {
        guard let trimmedConfiguredValue = configuredValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmedConfiguredValue.isEmpty else {
            return defaultLocalSidecarBaseURL
        }

        if trimmedConfiguredValue.hasSuffix("/") {
            return String(trimmedConfiguredValue.dropLast())
        }

        return trimmedConfiguredValue
    }
}
