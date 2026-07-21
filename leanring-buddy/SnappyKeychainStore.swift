//
//  SnappyKeychainStore.swift
//  leanring-buddy
//
//  Stores the cloud Provider API keys in the macOS Keychain rather than the
//  plaintext config file (ADR-0008, spec user story 38). The keys are read back
//  here and forwarded to the Sidecar via the environment when it is spawned
//  (`SidecarProcessManager`), so the Sidecar never persists a secret itself.
//
//  Only the three secrets live here. Non-secret selections (Provider, Model Slot,
//  Voice) live in the config file (`SnappyConfigurationStore`).
//

import Foundation
import Security

/// The cloud credentials Snappy can hold, one per cloud Provider.
enum SnappyCloudCredential: String, CaseIterable {
    case anthropicApiKey
    case assemblyAiApiKey
    case elevenLabsApiKey

    /// The environment variable name the Sidecar reads this credential from. The
    /// Shell reads the Keychain and forwards these to the Sidecar at spawn.
    var sidecarEnvironmentName: String {
        switch self {
        case .anthropicApiKey: return "ANTHROPIC_API_KEY"
        case .assemblyAiApiKey: return "ASSEMBLYAI_API_KEY"
        case .elevenLabsApiKey: return "ELEVENLABS_API_KEY"
        }
    }
}

/// A thin wrapper over the macOS Keychain for Snappy's cloud credentials. Reads,
/// writes, and deletes generic-password items keyed by the credential name under
/// a single Snappy service, so all secrets are grouped and easy to reason about.
@MainActor
final class SnappyKeychainStore {
    /// Keychain service all Snappy credentials are stored under.
    static let keychainService = "com.snappy.credentials"

    /// Returns the stored value for a credential, or `nil` if none is present.
    func value(for credential: SnappyCloudCredential) -> String? {
        var query = baseQuery(for: credential)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess,
              let data = result as? Data,
              let value = String(data: data, encoding: .utf8) else {
            return nil
        }
        let trimmedValue = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmedValue.isEmpty ? nil : trimmedValue
    }

    /// Stores (or clears, when `value` is `nil` or blank) a credential. Uses
    /// upsert semantics: update in place if present, add otherwise.
    func setValue(_ value: String?, for credential: SnappyCloudCredential) {
        let trimmedValue = value?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let trimmedValue, !trimmedValue.isEmpty else {
            SecItemDelete(baseQuery(for: credential) as CFDictionary)
            return
        }

        let valueData = Data(trimmedValue.utf8)
        let existingItemQuery = baseQuery(for: credential)
        let updateStatus = SecItemUpdate(
            existingItemQuery as CFDictionary,
            [kSecValueData as String: valueData] as CFDictionary
        )

        if updateStatus == errSecItemNotFound {
            var insertQuery = baseQuery(for: credential)
            insertQuery[kSecValueData as String] = valueData
            SecItemAdd(insertQuery as CFDictionary, nil)
        }
    }

    /// Which credentials currently have a value, used to drive credentials-gating.
    func presentCredentials() -> Set<SnappyCloudCredential> {
        Set(SnappyCloudCredential.allCases.filter { value(for: $0) != nil })
    }

    private func baseQuery(for credential: SnappyCloudCredential) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.keychainService,
            kSecAttrAccount as String: credential.rawValue,
        ]
    }
}
