//
//  SnappyCloudKeyEntryView.swift
//  leanring-buddy
//
//  The shared cloud API-key entry rows used by both first-run onboarding
//  (`SnappyFirstRunOnboardingView`, the "Use cloud services" step) and the
//  persistent Settings surface (`SnappyCapabilitySettingsView`). Keeping one
//  implementation avoids two copies of the SecureField + Save/Update + Keychain
//  wiring drifting apart.
//
//  Keys are held only as in-progress drafts here and committed to the macOS Keychain
//  through `CompanionManager.setCloudCredential`; nothing sensitive is persisted in
//  this view.
//

import SwiftUI

struct SnappyCloudKeyEntryView: View {
    @ObservedObject var companionManager: CompanionManager

    /// Whether each saved key shows a trash button to remove it. The persistent
    /// Settings surface wants it; the leaner first-run step does not.
    var showsRemoveButton: Bool

    /// Draft text for each cloud API key field, before the user saves it into the
    /// Keychain. Never persisted here.
    @State private var draftCredentialInputs: [SnappyCloudCredential: String] = [:]

    var body: some View {
        VStack(spacing: 8) {
            ForEach(SnappyCloudCredential.allCases, id: \.self) { credential in
                cloudKeyRow(for: credential)
            }
        }
    }

    private func cloudKeyRow(for credential: SnappyCloudCredential) -> some View {
        let isPresent = companionManager.presentCloudCredentials.contains(credential)
        return HStack(spacing: 8) {
            SecureField(
                isPresent ? "•••••••• (saved)" : "Paste \(displayName(for: credential)) key",
                text: draftBinding(for: credential)
            )
            .textFieldStyle(.plain)
            .font(.system(size: 11))
            .foregroundColor(DS.Colors.textSecondary)
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: 5, style: .continuous)
                    .fill(Color.white.opacity(0.06))
            )

            Button(action: { saveDraftCredential(credential) }) {
                Text(isPresent ? "Update" : "Save")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(DS.Colors.textOnAccent)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(DS.Colors.accent))
            }
            .buttonStyle(.plain)
            .pointerCursor()
            .disabled((draftCredentialInputs[credential] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

            if showsRemoveButton && isPresent {
                Button(action: { companionManager.setCloudCredential(nil, for: credential) }) {
                    Image(systemName: "trash")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundColor(DS.Colors.textTertiary)
                }
                .buttonStyle(.plain)
                .pointerCursor()
                .help("Remove this key")
            }
        }
    }

    private func saveDraftCredential(_ credential: SnappyCloudCredential) {
        let draftValue = (draftCredentialInputs[credential] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !draftValue.isEmpty else { return }
        companionManager.setCloudCredential(draftValue, for: credential)
        draftCredentialInputs[credential] = ""
    }

    private func draftBinding(for credential: SnappyCloudCredential) -> Binding<String> {
        Binding(
            get: { draftCredentialInputs[credential] ?? "" },
            set: { draftCredentialInputs[credential] = $0 }
        )
    }

    private func displayName(for credential: SnappyCloudCredential) -> String {
        switch credential {
        case .anthropicApiKey: return "Anthropic"
        case .assemblyAiApiKey: return "AssemblyAI"
        case .elevenLabsApiKey: return "ElevenLabs"
        }
    }
}
