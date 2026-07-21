//
//  SnappyFirstRunOnboardingView.swift
//  leanring-buddy
//
//  The jargon-free first-run experience (issue 09, ADR-0008): the first of the two
//  configuration tiers. On first launch the user sees a single either/or with no
//  model names or jargon - "Run locally and free" or "Use cloud services".
//
//  - Local: one "Set up local mode" button orchestrates Provisioning of everything
//    the all-local config needs (Speech, Transcription, Reasoning weights) behind a
//    progress bar. The app becomes usable once Provisioning completes (Providers gate
//    on "ready"), which hides this whole surface.
//  - Cloud: the user pastes API keys (stored in the Keychain) and continues,
//    functional immediately.
//
//  With no keys supplied the local path is the default and the app is fully
//  functional. The persistent Settings surface (`SnappyCapabilitySettingsView`)
//  remains the second tier for full per-Capability control afterward.
//

import SwiftUI

struct SnappyFirstRunOnboardingView: View {
    @ObservedObject var companionManager: CompanionManager

    /// Which branch of the either/or the user has stepped into, held only for this
    /// view's navigation. The durable choice lives in `CompanionManager` and is set
    /// on commit (starting local setup, or finishing cloud key entry).
    @State private var branch: OnboardingBranch = .choosing

    private enum OnboardingBranch {
        case choosing
        case localSetup
        case cloudSetup
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            switch branch {
            case .choosing:
                choiceStep
            case .localSetup:
                localSetupStep
            case .cloudSetup:
                cloudSetupStep
            }
        }
    }

    // MARK: - Step 1: the jargon-free either/or

    private var choiceStep: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Welcome to Snappy")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundColor(DS.Colors.textPrimary)
                Text("How would you like to get started?")
                    .font(.system(size: 12))
                    .foregroundColor(DS.Colors.textTertiary)
            }

            choiceCard(
                title: "Run locally and free",
                subtitle: "Everything runs on your Mac. No account, no API keys, private by default. A one-time download sets it up.",
                systemImage: "bolt.fill",
                action: { branch = .localSetup }
            )

            choiceCard(
                title: "Use cloud services",
                subtitle: "Bring your own API keys for the fastest, highest-quality responses.",
                systemImage: "cloud.fill",
                action: { branch = .cloudSetup }
            )
        }
    }

    private func choiceCard(
        title: String,
        subtitle: String,
        systemImage: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: systemImage)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundColor(DS.Colors.accentText)
                    .frame(width: 22)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundColor(DS.Colors.textPrimary)
                    Text(subtitle)
                        .font(.system(size: 11))
                        .foregroundColor(DS.Colors.textTertiary)
                        .fixedSize(horizontal: false, vertical: true)
                        .multilineTextAlignment(.leading)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(DS.Colors.textTertiary)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(Color.white.opacity(0.05))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(DS.Colors.borderSubtle, lineWidth: 0.5)
            )
        }
        .buttonStyle(.plain)
        .pointerCursor()
    }

    // MARK: - Step 2a: local setup + Provisioning progress

    private var localSetupStep: some View {
        VStack(alignment: .leading, spacing: 14) {
            stepHeader(title: "Set up local mode", showsBackButton: !companionManager.provisioningStatus.isInProgress)

            let status = companionManager.provisioningStatus

            if status.isInProgress {
                provisioningProgressView(status: status)
            } else if status.canRetry {
                provisioningFailureView(status: status)
            } else {
                // Idle: the one-click entry point.
                Text("This downloads the on-device models Snappy needs (a few gigabytes). You can keep using your Mac while it runs.")
                    .font(.system(size: 12))
                    .foregroundColor(DS.Colors.textTertiary)
                    .fixedSize(horizontal: false, vertical: true)

                primaryButton(title: "Set up local mode") {
                    companionManager.chooseLocalProviderMode()
                }
            }
        }
    }

    private func provisioningProgressView(status: SnappyProvisioningStatus) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            progressBar(fraction: status.downloadFraction)

            Text(status.progressSummary)
                .font(.system(size: 11))
                .foregroundColor(DS.Colors.textSecondary)

            Button(action: { companionManager.cancelLocalProvisioning() }) {
                Text("Cancel")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundColor(DS.Colors.textTertiary)
            }
            .buttonStyle(.plain)
            .pointerCursor()
        }
    }

    private func provisioningFailureView(status: SnappyProvisioningStatus) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 11))
                    .foregroundColor(DS.Colors.warning)
                Text(status.progressSummary)
                    .font(.system(size: 11))
                    .foregroundColor(DS.Colors.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }

            primaryButton(title: "Try again") {
                companionManager.startLocalProvisioning()
            }
        }
    }

    // MARK: - Step 2b: cloud key entry

    private var cloudSetupStep: some View {
        VStack(alignment: .leading, spacing: 14) {
            stepHeader(title: "Use cloud services", showsBackButton: true)

            Text("Paste your API keys below. They're stored in your Mac's Keychain, never in a file. You can add or change them later in Settings.")
                .font(.system(size: 11))
                .foregroundColor(DS.Colors.textTertiary)
                .fixedSize(horizontal: false, vertical: true)

            SnappyCloudKeyEntryView(companionManager: companionManager, showsRemoveButton: false)

            // Continuing needs at least the Reasoning (Anthropic) key: without it the
            // cloud path would land in a non-functional state (every cloud Provider
            // 503s). Users who don't want to add keys can go back and pick local mode.
            let canContinue = companionManager.presentCloudCredentials.contains(.anthropicApiKey)
            VStack(alignment: .leading, spacing: 6) {
                primaryButton(title: "Start using Snappy", isEnabled: canContinue) {
                    companionManager.chooseCloudProviderMode()
                }
                if !canContinue {
                    Text("Add your Anthropic key to continue, or go back to run locally for free.")
                        .font(.system(size: 10))
                        .foregroundColor(DS.Colors.textTertiary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    // MARK: - Shared building blocks

    private func stepHeader(title: String, showsBackButton: Bool) -> some View {
        HStack(spacing: 8) {
            if showsBackButton {
                Button(action: { branch = .choosing }) {
                    Image(systemName: "chevron.left")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundColor(DS.Colors.textTertiary)
                }
                .buttonStyle(.plain)
                .pointerCursor()
                .help("Back")
            }
            Text(title)
                .font(.system(size: 15, weight: .semibold))
                .foregroundColor(DS.Colors.textPrimary)
            Spacer()
        }
    }

    private func primaryButton(
        title: String,
        isEnabled: Bool = true,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12, weight: .semibold))
                .foregroundColor(DS.Colors.textOnAccent)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 8)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(DS.Colors.accent.opacity(isEnabled ? 1 : 0.4))
                )
        }
        .buttonStyle(.plain)
        .pointerCursor()
        .disabled(!isEnabled)
    }

    /// A thin rounded progress bar tinted with the accent color.
    private func progressBar(fraction: Double) -> some View {
        GeometryReader { geometry in
            ZStack(alignment: .leading) {
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(Color.white.opacity(0.08))
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(DS.Colors.accent)
                    .frame(width: max(0, geometry.size.width * fraction))
            }
        }
        .frame(height: 8)
    }
}
