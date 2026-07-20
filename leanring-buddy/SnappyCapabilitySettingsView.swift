//
//  SnappyCapabilitySettingsView.swift
//  leanring-buddy
//
//  The persistent Settings surface (ADR-0008, spec user story 33): per-Capability
//  control over Provider (Local / Cloud), Model Slot, and - for Speech - Voice,
//  always reachable from the menu bar panel rather than only at first run. Cloud
//  Providers are greyed out until their key is present (credentials-gating), and a
//  memory-heavy selection warns before it is applied rather than being blocked.
//
//  The view is a thin shell over `CompanionManager`, which owns the routing
//  configuration, the Keychain, and reconciliation. All the gating and memory
//  rules live in pure, unit-tested types (`SnappyProviderAvailability`,
//  `SnappyMemoryBudget`); this view only renders them.
//

import SwiftUI

struct SnappyCapabilitySettingsView: View {
    @ObservedObject var companionManager: CompanionManager

    /// Draft text for the Speech Voice field, committed on submit rather than on
    /// every keystroke so a config write (and the Sidecar's reconcile) happens once
    /// per edit, not per character.
    @State private var speechVoiceDraft: String = ""

    /// A selection awaiting the user's confirmation because it crossed the memory
    /// budget, plus the warning to show. Applying is the user's call (ADR-0006).
    @State private var pendingMemoryWarning: PendingMemoryWarning?

    /// Model updates the Sidecar reports as available for installed local models
    /// (issue 11). Surfacing them is read-only - nothing downloads until the user
    /// taps "Update", which is the explicit opt-in.
    @State private var availableModelUpdates: [SnappyModelUpdate] = []

    /// The Runtime whose update is currently downloading, so its button shows
    /// progress and the others stay disabled while one update runs.
    @State private var applyingUpdateRuntimeId: String?

    private struct PendingMemoryWarning: Identifiable {
        let id = UUID()
        let capability: SnappyCapability
        let selection: SnappyCapabilitySelection
        let message: String
    }

    /// The two model-update routes live behind their own client, pointed at the same
    /// local Sidecar the rest of the app talks to.
    private var modelUpdatesClient: SnappyModelUpdatesClient {
        SnappyModelUpdatesClient(endpointBaseURL: SnappyEndpointConfiguration.baseURL)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            capabilitiesSection
            Divider().background(DS.Colors.borderSubtle)
            modelUpdatesSection
            Divider().background(DS.Colors.borderSubtle)
            cloudKeysSection
        }
        .task { await companionManager.refreshSidecarStatus() }
        .task { await refreshAvailableModelUpdates() }
        .alert(item: $pendingMemoryWarning) { warning in
            Alert(
                title: Text("Memory-heavy selection"),
                message: Text(warning.message),
                primaryButton: .default(Text("Apply anyway")) {
                    companionManager.updateSelection(warning.selection, for: warning.capability)
                },
                secondaryButton: .cancel(Text("Cancel"))
            )
        }
    }

    // MARK: - Per-Capability selection

    private var capabilitiesSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            sectionHeader("CAPABILITIES")
            ForEach(SnappyCapability.allCases, id: \.self) { capability in
                capabilityRow(for: capability)
            }
        }
    }

    private func capabilityRow(for capability: SnappyCapability) -> some View {
        let selection = companionManager.routingConfiguration.selection(for: capability)
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(displayName(for: capability))
                    .font(.system(size: 13, weight: .medium))
                    .foregroundColor(DS.Colors.textSecondary)
                Spacer()
                providerPicker(for: capability, selection: selection)
            }

            if let modelOrVoiceControl = secondaryControl(for: capability, selection: selection) {
                modelOrVoiceControl
            }

            if let readinessNote = readinessNote(for: capability, selection: selection) {
                readinessNote
            }
        }
        .padding(.vertical, 2)
    }

    /// The Local / Cloud picker. Each option is disabled unless it is selectable:
    /// cloud needs its key present, local needs its Runtime wired (not yet).
    private func providerPicker(for capability: SnappyCapability, selection: SnappyCapabilitySelection) -> some View {
        HStack(spacing: 0) {
            providerOptionButton(.local, for: capability, selection: selection)
            providerOptionButton(.cloud, for: capability, selection: selection)
        }
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Color.white.opacity(0.06))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .stroke(DS.Colors.borderSubtle, lineWidth: 0.5)
        )
    }

    private func providerOptionButton(
        _ providerKind: SnappyProviderKind,
        for capability: SnappyCapability,
        selection: SnappyCapabilitySelection
    ) -> some View {
        let isSelected = selection.provider == providerKind
        let isSelectable = companionManager.isProviderSelectable(providerKind, for: capability)
        return Button(action: {
            selectProvider(providerKind, for: capability)
        }) {
            Text(providerKind == .local ? "Local" : "Cloud")
                .font(.system(size: 11, weight: .medium))
                .foregroundColor(providerOptionColor(isSelected: isSelected, isSelectable: isSelectable))
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .fill(isSelected ? Color.white.opacity(0.1) : Color.clear)
                )
        }
        .buttonStyle(.plain)
        .disabled(!isSelectable)
        .pointerCursor()
        .help(isSelectable ? "" : unavailableReason(for: providerKind))
    }

    /// The Model Slot / Voice control beneath a Capability row, where choices
    /// exist: Sonnet/Opus for cloud Reasoning, a Voice field for cloud Speech.
    private func secondaryControl(
        for capability: SnappyCapability,
        selection: SnappyCapabilitySelection
    ) -> AnyView? {
        if capability == .reasoning, selection.provider == .cloud {
            return AnyView(reasoningModelSlotPicker(selection: selection))
        }
        // Local Reasoning has a single provisionable Model Slot in v1 (Qwen3-VL 8B),
        // so it needs no Slot picker; the heavier 30B Slot is deferred (spec).
        if capability == .speech {
            // Local Kokoro has 54 named Voices to pick from; cloud ElevenLabs takes
            // a free-form voice id.
            if selection.provider == .local {
                return AnyView(kokoroVoicePicker(selection: selection))
            }
            return AnyView(speechVoiceField(selection: selection))
        }
        return nil
    }

    /// A dropdown of Kokoro's 54 Voices, shown when Speech is routed locally.
    private func kokoroVoicePicker(selection: SnappyCapabilitySelection) -> some View {
        HStack(spacing: 8) {
            Text("Voice")
                .font(.system(size: 11))
                .foregroundColor(DS.Colors.textTertiary)

            Picker("", selection: Binding(
                get: { selection.voice ?? SnappyKokoroVoices.defaultVoice },
                set: { newVoice in
                    var updatedSelection = selection
                    updatedSelection.voice = newVoice
                    applySelection(updatedSelection, for: .speech)
                }
            )) {
                ForEach(SnappyKokoroVoices.all, id: \.self) { voiceID in
                    Text(SnappyKokoroVoices.displayName(for: voiceID)).tag(voiceID)
                }
            }
            .labelsHidden()
            .pickerStyle(.menu)
            .font(.system(size: 11))
            .pointerCursor()

            Spacer()
        }
    }

    /// A "not ready" note for a Capability whose selected Provider's Runtime isn't
    /// available yet (e.g. local Kokoro before its voice model is installed), read
    /// from the Sidecar's `GET /status`.
    private func readinessNote(
        for capability: SnappyCapability,
        selection: SnappyCapabilitySelection
    ) -> AnyView? {
        guard let status = capabilityStatus(for: capability),
              status.provider == selection.provider.rawValue,
              !status.ready else {
            return nil
        }
        return AnyView(
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 9))
                    .foregroundColor(DS.Colors.warning)
                Text(status.detail ?? "Not ready")
                    .font(.system(size: 10))
                    .foregroundColor(DS.Colors.warning)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer()
            }
        )
    }

    private func capabilityStatus(for capability: SnappyCapability) -> SnappyCapabilityStatus? {
        switch capability {
        case .reasoning: return companionManager.sidecarStatus?.reasoning
        case .transcription: return companionManager.sidecarStatus?.transcription
        case .speech: return companionManager.sidecarStatus?.speech
        }
    }

    private func reasoningModelSlotPicker(selection: SnappyCapabilitySelection) -> some View {
        HStack(spacing: 8) {
            Text("Model")
                .font(.system(size: 11))
                .foregroundColor(DS.Colors.textTertiary)
            HStack(spacing: 0) {
                modelSlotButton(label: "Sonnet", modelSlot: "claude-sonnet-4-6", selection: selection)
                modelSlotButton(label: "Opus", modelSlot: "claude-opus-4-6", selection: selection)
            }
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(0.06))
            )
            Spacer()
        }
    }

    private func modelSlotButton(label: String, modelSlot: String, selection: SnappyCapabilitySelection) -> some View {
        let isSelected = selection.modelSlot == modelSlot
        return Button(action: {
            var updatedSelection = selection
            updatedSelection.modelSlot = modelSlot
            applySelection(updatedSelection, for: .reasoning)
        }) {
            Text(label)
                .font(.system(size: 11, weight: .medium))
                .foregroundColor(isSelected ? DS.Colors.textPrimary : DS.Colors.textTertiary)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .fill(isSelected ? Color.white.opacity(0.1) : Color.clear)
                )
        }
        .buttonStyle(.plain)
        .pointerCursor()
    }

    private func speechVoiceField(selection: SnappyCapabilitySelection) -> some View {
        HStack(spacing: 8) {
            Text("Voice")
                .font(.system(size: 11))
                .foregroundColor(DS.Colors.textTertiary)
            TextField("Voice id", text: $speechVoiceDraft)
                .textFieldStyle(.plain)
                .font(.system(size: 11))
                .foregroundColor(DS.Colors.textSecondary)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .fill(Color.white.opacity(0.06))
                )
                .onAppear { speechVoiceDraft = selection.voice ?? "" }
                .onSubmit { commitSpeechVoice(from: selection) }
        }
    }

    /// Commits the drafted Speech Voice into the routing config (once, on submit).
    private func commitSpeechVoice(from selection: SnappyCapabilitySelection) {
        let trimmedVoice = speechVoiceDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        var updatedSelection = selection
        updatedSelection.voice = trimmedVoice.isEmpty ? nil : trimmedVoice
        applySelection(updatedSelection, for: .speech)
    }

    // MARK: - Cloud API keys

    private var cloudKeysSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            sectionHeader("CLOUD API KEYS")
            Text("Stored in your Keychain, never in a file. A cloud option unlocks once its key is saved.")
                .font(.system(size: 10))
                .foregroundColor(DS.Colors.textTertiary)
                .fixedSize(horizontal: false, vertical: true)
            // Shared with first-run onboarding; Settings keeps the remove button so a
            // saved key can be cleared here.
            SnappyCloudKeyEntryView(companionManager: companionManager, showsRemoveButton: true)
        }
    }

    // MARK: - Model updates

    /// Lists any available model updates with an explicit "Update" button each, or a
    /// quiet "up to date" note. Model versions are pinned and never updated silently
    /// (ADR-0009); this is the only place the user opts into a newer version.
    private var modelUpdatesSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            sectionHeader("MODEL UPDATES")
            if availableModelUpdates.isEmpty {
                Text("Your models are pinned and up to date. Updates are always optional and never download on their own.")
                    .font(.system(size: 10))
                    .foregroundColor(DS.Colors.textTertiary)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                ForEach(availableModelUpdates) { update in
                    modelUpdateRow(for: update)
                }
            }
        }
    }

    private func modelUpdateRow(for update: SnappyModelUpdate) -> some View {
        let isApplyingThisUpdate = applyingUpdateRuntimeId == update.runtimeId
        let isAnyUpdateApplying = applyingUpdateRuntimeId != nil
        return VStack(alignment: .leading, spacing: 4) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(update.displayName)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundColor(DS.Colors.textSecondary)
                    Text("\(update.installedVersion) → \(update.availableVersion) · \(formattedDownloadSize(update.totalBytes))")
                        .font(.system(size: 10))
                        .foregroundColor(DS.Colors.textTertiary)
                }
                Spacer()
                Button(action: { applyUpdate(update) }) {
                    Text(isApplyingThisUpdate ? "Updating…" : "Update")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundColor(DS.Colors.textPrimary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 5)
                        .background(
                            RoundedRectangle(cornerRadius: 5, style: .continuous)
                                .fill(Color.white.opacity(0.1))
                        )
                }
                .buttonStyle(.plain)
                .disabled(isAnyUpdateApplying)
                .pointerCursor()
            }
            if let releaseNotes = update.releaseNotes {
                Text(releaseNotes)
                    .font(.system(size: 10))
                    .foregroundColor(DS.Colors.textTertiary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 2)
    }

    /// Fetches the currently-available updates. Read-only - it never downloads.
    private func refreshAvailableModelUpdates() async {
        guard SnappyEndpointConfiguration.isConfiguredForLocalSidecar else { return }
        availableModelUpdates = (try? await modelUpdatesClient.fetchAvailableUpdates()) ?? []
    }

    /// The explicit opt-in: starts the update download through Provisioning, waits
    /// for it to finish, then refreshes the list (the applied update drops off it).
    private func applyUpdate(_ update: SnappyModelUpdate) {
        guard applyingUpdateRuntimeId == nil else { return }
        applyingUpdateRuntimeId = update.runtimeId
        Task {
            defer { applyingUpdateRuntimeId = nil }
            do {
                _ = try await modelUpdatesClient.applyUpdate(runtimeId: update.runtimeId)
                try await waitForUpdateDownloadToSettle()
            } catch {
                // A failed apply leaves the pin on the known-good version; the update
                // simply stays on offer for a retry after we refresh below.
            }
            await refreshAvailableModelUpdates()
            await companionManager.refreshSidecarStatus()
        }
    }

    /// Polls the shared Provisioning status until the update run leaves "running",
    /// since an update rides the same background download as a fresh install.
    private func waitForUpdateDownloadToSettle() async throws {
        let provisioningClient = SnappyProvisioningClient(endpointBaseURL: SnappyEndpointConfiguration.baseURL)
        while true {
            let status = try await provisioningClient.fetchProvisioningStatus()
            if status.phase != .running {
                return
            }
            try await Task.sleep(nanoseconds: 500_000_000)
        }
    }

    /// A compact human-readable download size for the update row.
    private func formattedDownloadSize(_ totalBytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: totalBytes, countStyle: .file)
    }

    // MARK: - Actions

    private func selectProvider(_ providerKind: SnappyProviderKind, for capability: SnappyCapability) {
        var updatedSelection = companionManager.routingConfiguration.selection(for: capability)
        guard updatedSelection.provider != providerKind else { return }
        updatedSelection.provider = providerKind
        // A cloud Model Slot (a Claude id) is meaningless to a local Runtime and
        // vice versa, so switching Provider resets the Slot to that Provider's
        // default. This also keeps the memory-budget estimate accurate, since it
        // keys off the Model Slot. The Voice is Provider-independent, so it stays.
        updatedSelection.modelSlot = Self.defaultModelSlot(for: capability, providerKind: providerKind)
        applySelection(updatedSelection, for: capability)
    }

    /// The Model Slot a Capability defaults to for a given Provider, mirroring the
    /// Sidecar's `DEFAULT_ROUTING_CONFIG` (cloud) and the local Model Slots each
    /// local Runtime loads.
    private static func defaultModelSlot(
        for capability: SnappyCapability,
        providerKind: SnappyProviderKind
    ) -> String {
        switch (capability, providerKind) {
        case (.reasoning, .cloud): return "claude-sonnet-4-6"
        case (.reasoning, .local): return "qwen3-vl-8b"
        case (.transcription, .cloud): return "u3-rt-pro"
        case (.transcription, .local): return "large-v3-turbo"
        case (.speech, .cloud): return "eleven_flash_v2_5"
        case (.speech, .local): return "kokoro-82m"
        }
    }

    /// The single path every selection control (Provider, Model Slot, Voice) goes
    /// through, so the memory-budget check is never bypassed: a heavy combination
    /// prompts a confirm-or-cancel alert rather than being blocked (ADR-0006);
    /// anything else applies immediately.
    private func applySelection(_ selection: SnappyCapabilitySelection, for capability: SnappyCapability) {
        guard selection != companionManager.routingConfiguration.selection(for: capability) else { return }

        let proposedConfiguration = companionManager.routingConfiguration.setting(selection, for: capability)
        if let warningMessage = companionManager.memoryWarning(for: proposedConfiguration) {
            pendingMemoryWarning = PendingMemoryWarning(
                capability: capability,
                selection: selection,
                message: warningMessage
            )
            return
        }
        companionManager.updateSelection(selection, for: capability)
        // Readiness is reported per selected Provider, so re-check after switching.
        Task { await companionManager.refreshSidecarStatus() }
    }

    // MARK: - Display helpers

    private func sectionHeader(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 10, weight: .semibold, design: .rounded))
            .foregroundColor(DS.Colors.textTertiary)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func providerOptionColor(isSelected: Bool, isSelectable: Bool) -> Color {
        if !isSelectable {
            return DS.Colors.textTertiary.opacity(0.4)
        }
        return isSelected ? DS.Colors.textPrimary : DS.Colors.textTertiary
    }

    private func unavailableReason(for providerKind: SnappyProviderKind) -> String {
        switch providerKind {
        case .cloud: return "Add this Provider's API key to enable the cloud option."
        case .local: return "The on-device option isn't available yet."
        }
    }

    private func displayName(for capability: SnappyCapability) -> String {
        switch capability {
        case .reasoning: return "Reasoning"
        case .transcription: return "Transcription"
        case .speech: return "Speech"
        }
    }
}
