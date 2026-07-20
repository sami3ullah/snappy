//
//  SnappyLocalWhisperTranscriptionProvider.swift
//  leanring-buddy
//
//  The Shell's dedicated, contained local-STT path (ADR-0003, issue 07). When
//  Transcription is routed to the local Provider, speech-to-text runs on-device
//  via whisper.cpp inside the Sidecar. This is the one Capability where the local
//  path deliberately diverges from clicky's Endpoint Contract:
//
//    - cloud path: `/transcribe-token` brokers a token, then the Shell opens a
//      WebSocket to AssemblyAI for live streaming partial transcripts.
//    - local path (this file): record -> POST the whole clip to the Sidecar's
//      `/transcribe` on hotkey release -> get one transcript back. No live
//      partials; whisper turbo transcribes a short clip in well under a second.
//
//  It implements the same `BuddyTranscriptionProvider` / session protocol the
//  cloud providers use, so the dictation pipeline is unchanged - only the backend
//  differs. Buffering-then-uploading mirrors the OpenAI upload provider; the only
//  differences are the endpoint (local Sidecar) and the raw-WAV body.
//

import AVFoundation
import Foundation

struct SnappyLocalWhisperTranscriptionError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

final class SnappyLocalWhisperTranscriptionProvider: BuddyTranscriptionProvider {
    /// Base URL of the Endpoint Contract (the local Sidecar). The `/transcribe`
    /// route is answered by whisper.cpp on-device.
    private let transcribeURL: URL

    let displayName = "On-device (Whisper)"
    let requiresSpeechRecognitionPermission = false

    init(endpointBaseURL: String) {
        self.transcribeURL = URL(string: "\(endpointBaseURL)/transcribe")!
    }

    /// The local Provider needs no API key; readiness (whether the whisper Runtime
    /// is provisioned and healthy) is surfaced separately via the Sidecar's
    /// `/status`, and a not-ready Runtime answers `/transcribe` with 503.
    var isConfigured: Bool { true }

    var unavailableExplanation: String? { nil }

    func startStreamingSession(
        keyterms: [String],
        onTranscriptUpdate: @escaping (String) -> Void,
        onFinalTranscriptReady: @escaping (String) -> Void,
        onError: @escaping (Error) -> Void
    ) async throws -> any BuddyStreamingTranscriptionSession {
        return SnappyLocalWhisperTranscriptionSession(
            transcribeURL: transcribeURL,
            onTranscriptUpdate: onTranscriptUpdate,
            onFinalTranscriptReady: onFinalTranscriptReady,
            onError: onError
        )
    }
}

/// Buffers push-to-talk audio and, on release (`requestFinalTranscript`), POSTs the
/// whole clip as WAV to the Sidecar's `/transcribe` route in one shot.
private final class SnappyLocalWhisperTranscriptionSession: BuddyStreamingTranscriptionSession {
    // whisper is local and fast, but allow generous headroom before the dictation
    // manager's fallback fires.
    let finalTranscriptFallbackDelaySeconds: TimeInterval = 8.0

    private struct TranscriptionResponse: Decodable {
        let text: String
    }

    private static let targetSampleRate = 16_000

    private let transcribeURL: URL
    private let onTranscriptUpdate: (String) -> Void
    private let onFinalTranscriptReady: (String) -> Void
    private let onError: (Error) -> Void

    private let stateQueue = DispatchQueue(label: "com.learningbuddy.localwhisper.transcription")
    private let audioPCM16Converter = BuddyPCM16AudioConverter(
        targetSampleRate: Double(targetSampleRate)
    )
    private let urlSession: URLSession

    private var bufferedPCM16AudioData = Data()
    private var hasRequestedFinalTranscript = false
    private var hasDeliveredFinalTranscript = false
    private var isCancelled = false
    private var transcriptionUploadTask: Task<Void, Never>?

    init(
        transcribeURL: URL,
        onTranscriptUpdate: @escaping (String) -> Void,
        onFinalTranscriptReady: @escaping (String) -> Void,
        onError: @escaping (Error) -> Void
    ) {
        self.transcribeURL = transcribeURL
        self.onTranscriptUpdate = onTranscriptUpdate
        self.onFinalTranscriptReady = onFinalTranscriptReady
        self.onError = onError

        let urlSessionConfiguration = URLSessionConfiguration.default
        urlSessionConfiguration.timeoutIntervalForRequest = 30
        urlSessionConfiguration.timeoutIntervalForResource = 60
        self.urlSession = URLSession(configuration: urlSessionConfiguration)
    }

    func appendAudioBuffer(_ audioBuffer: AVAudioPCMBuffer) {
        guard let audioPCM16Data = audioPCM16Converter.convertToPCM16Data(from: audioBuffer),
              !audioPCM16Data.isEmpty else {
            return
        }

        stateQueue.async {
            guard !self.hasRequestedFinalTranscript, !self.isCancelled else { return }
            self.bufferedPCM16AudioData.append(audioPCM16Data)
        }
    }

    func requestFinalTranscript() {
        stateQueue.async {
            guard !self.hasRequestedFinalTranscript, !self.isCancelled else { return }
            self.hasRequestedFinalTranscript = true

            let bufferedPCM16AudioData = self.bufferedPCM16AudioData
            self.transcriptionUploadTask = Task { [weak self] in
                await self?.transcribeBufferedAudio(bufferedPCM16AudioData)
            }
        }
    }

    func cancel() {
        stateQueue.async {
            self.isCancelled = true
            self.bufferedPCM16AudioData.removeAll(keepingCapacity: false)
        }

        transcriptionUploadTask?.cancel()
        urlSession.invalidateAndCancel()
    }

    private func transcribeBufferedAudio(_ bufferedPCM16AudioData: Data) async {
        guard !Task.isCancelled else { return }

        let audioIsEmpty = stateQueue.sync {
            isCancelled || bufferedPCM16AudioData.isEmpty
        }

        if audioIsEmpty {
            deliverFinalTranscript("")
            return
        }

        let wavAudioData = BuddyWAVFileBuilder.buildWAVData(
            fromPCM16MonoAudio: bufferedPCM16AudioData,
            sampleRate: Self.targetSampleRate
        )

        do {
            let transcriptText = try await requestTranscription(for: wavAudioData)
            guard !stateQueue.sync(execute: { isCancelled }) else { return }

            if !transcriptText.isEmpty {
                onTranscriptUpdate(transcriptText)
            }
            deliverFinalTranscript(transcriptText)
        } catch {
            guard !stateQueue.sync(execute: { isCancelled }) else { return }
            print("[Local Whisper] ❌ transcription failed (audio size: \(wavAudioData.count) bytes): \(error.localizedDescription)")
            onError(error)
        }
    }

    /// POSTs the recorded clip as a raw WAV body to the Sidecar's `/transcribe`
    /// route and returns the transcript. A 503 means the whisper Runtime isn't
    /// ready; it surfaces as an error so the caller can fall back or inform the user.
    private func requestTranscription(for wavAudioData: Data) async throws -> String {
        var request = URLRequest(url: transcribeURL)
        request.httpMethod = "POST"
        request.setValue("audio/wav", forHTTPHeaderField: "Content-Type")
        request.httpBody = wavAudioData

        let (responseData, response) = try await urlSession.data(for: request)

        guard let httpResponse = response as? HTTPURLResponse else {
            throw SnappyLocalWhisperTranscriptionError(message: "Local transcription returned an invalid response.")
        }

        guard (200...299).contains(httpResponse.statusCode) else {
            let responseText = String(data: responseData, encoding: .utf8) ?? "Unknown error"
            throw SnappyLocalWhisperTranscriptionError(
                message: "Local transcription failed (\(httpResponse.statusCode)): \(responseText)"
            )
        }

        let transcriptionResponse = try JSONDecoder().decode(TranscriptionResponse.self, from: responseData)
        return transcriptionResponse.text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func deliverFinalTranscript(_ transcriptText: String) {
        guard !hasDeliveredFinalTranscript else { return }
        hasDeliveredFinalTranscript = true
        onFinalTranscriptReady(transcriptText)
    }

    deinit {
        cancel()
    }
}
