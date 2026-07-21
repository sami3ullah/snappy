//
//  SpeechStreamPlayer.swift
//  leanring-buddy
//
//  Plays a response as it is generated: each sentence is sent to the Endpoint
//  Contract `/tts` route and played in order, while later sentences are still
//  being synthesized (sentence-streaming, ADR-0004 / issue 05). This replaces the
//  previous "wait for the whole answer, then speak it once" behaviour so first
//  audio starts sooner.
//
//  It is Provider-agnostic: `/tts` is answered by whichever Speech Provider the
//  Sidecar has configured (local Kokoro or cloud ElevenLabs), so this client is
//  identical for both.
//

import AVFoundation
import Foundation

@MainActor
final class SpeechStreamPlayer: NSObject, AVAudioPlayerDelegate {
    private let proxyURL: URL
    private let session: URLSession

    /// One synthesis task per enqueued sentence, in speaking order. Each starts
    /// fetching audio as soon as the sentence is enqueued (pipelining); the
    /// playback loop consumes them strictly in order.
    private var sentenceSynthesisTasks: [Task<Data, Error>] = []
    private var nextSentenceIndexToPlay = 0
    private var noMoreSentences = false

    private var playbackLoopTask: Task<Void, Never>?
    private var currentAudioPlayer: AVAudioPlayer?
    private var currentClipFinished: CheckedContinuation<Void, Never>?

    /// Called on the main actor the moment the first clip begins playing, so the
    /// caller can switch its UI to the "responding" state.
    var onFirstAudioStarted: (() -> Void)?

    /// Whether any clip actually played during this response. Lets the caller fall
    /// back to system speech when nothing was heard (e.g. the Speech Provider was
    /// not ready and every clip 503'd).
    private(set) var didPlayAnyAudio = false

    init(proxyURL: String) {
        self.proxyURL = URL(string: proxyURL)!

        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = 30
        configuration.timeoutIntervalForResource = 60
        self.session = URLSession(configuration: configuration)
        super.init()
    }

    /// Clears all state for a new response. Call before enqueuing the first sentence.
    func reset() {
        stop()
        sentenceSynthesisTasks = []
        nextSentenceIndexToPlay = 0
        noMoreSentences = false
        didPlayAnyAudio = false
    }

    /// Queues one sentence: begins synthesizing it immediately and ensures the
    /// playback loop is running so it plays after any earlier sentences.
    func enqueue(_ sentence: String) {
        let trimmedSentence = sentence.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedSentence.isEmpty else { return }

        let synthesisTask = Task { try await self.synthesizeAudio(for: trimmedSentence) }
        sentenceSynthesisTasks.append(synthesisTask)
        startPlaybackLoopIfNeeded()
    }

    /// Signals that no further sentences will be enqueued, so the playback loop can
    /// finish once it has drained the queue.
    func finish() {
        noMoreSentences = true
    }

    /// Stops playback and cancels all pending synthesis (barge-in / interruption).
    func stop() {
        playbackLoopTask?.cancel()
        playbackLoopTask = nil
        for synthesisTask in sentenceSynthesisTasks {
            synthesisTask.cancel()
        }
        currentAudioPlayer?.stop()
        currentAudioPlayer = nil
        // Release any awaiter so the loop's continuation never leaks.
        currentClipFinished?.resume()
        currentClipFinished = nil
    }

    /// Whether audio is playing or more is queued/synthesizing.
    var isPlaying: Bool {
        playbackLoopTask != nil || (currentAudioPlayer?.isPlaying ?? false)
    }

    // MARK: - Playback loop

    private func startPlaybackLoopIfNeeded() {
        guard playbackLoopTask == nil else { return }

        playbackLoopTask = Task { [weak self] in
            while true {
                guard let self else { return }
                if Task.isCancelled { return }

                if self.nextSentenceIndexToPlay >= self.sentenceSynthesisTasks.count {
                    // Drained everything enqueued so far.
                    if self.noMoreSentences { break }
                    // Wait briefly for the next sentence to be enqueued.
                    try? await Task.sleep(nanoseconds: 50_000_000)
                    continue
                }

                let synthesisTask = self.sentenceSynthesisTasks[self.nextSentenceIndexToPlay]
                self.nextSentenceIndexToPlay += 1

                do {
                    let audioData = try await synthesisTask.value
                    if Task.isCancelled { return }
                    try await self.playClipAndWait(audioData)
                } catch {
                    // A failed or not-ready clip (e.g. Sidecar 503) is skipped so
                    // one bad sentence doesn't stall the rest of the response.
                    print("⚠️ Speech: skipping a sentence clip: \(error)")
                }
            }

            self?.playbackLoopTask = nil
        }
    }

    /// Plays one audio clip and suspends until it finishes. Building the player can
    /// throw on malformed audio; `didPlayAnyAudio` / `onFirstAudioStarted` fire only
    /// after `play()` actually starts, so the caller's "nothing was heard" fallback
    /// stays accurate and the UI flips to "responding" the moment audio begins.
    private func playClipAndWait(_ audioData: Data) async throws {
        let audioPlayer = try AVAudioPlayer(data: audioData)
        audioPlayer.delegate = self
        currentAudioPlayer = audioPlayer

        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            currentClipFinished = continuation
            audioPlayer.play()
            if !didPlayAnyAudio {
                didPlayAnyAudio = true
                onFirstAudioStarted?()
            }
        }
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in
            self.currentClipFinished?.resume()
            self.currentClipFinished = nil
        }
    }

    // MARK: - Synthesis

    /// Sends one sentence to `/tts` and returns the audio bytes. Throws on a
    /// non-2xx response (e.g. a 503 when the local Runtime isn't ready), which the
    /// playback loop treats as a skipped clip.
    private func synthesizeAudio(for sentence: String) async throws -> Data {
        var request = URLRequest(url: proxyURL)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("audio/mpeg", forHTTPHeaderField: "Accept")

        let requestBody: [String: Any] = [
            "text": sentence,
            "model_id": "eleven_flash_v2_5",
            "voice_settings": [
                "stability": 0.5,
                "similarity_boost": 0.75,
            ],
        ]
        request.httpBody = try JSONSerialization.data(withJSONObject: requestBody)

        let (data, response) = try await session.data(for: request)
        try Task.checkCancellation()

        guard let httpResponse = response as? HTTPURLResponse else {
            throw NSError(domain: "SpeechStreamPlayer", code: -1,
                          userInfo: [NSLocalizedDescriptionKey: "Invalid TTS response"])
        }
        guard (200...299).contains(httpResponse.statusCode) else {
            let errorBody = String(data: data, encoding: .utf8) ?? "Unknown error"
            throw NSError(domain: "SpeechStreamPlayer", code: httpResponse.statusCode,
                          userInfo: [NSLocalizedDescriptionKey: "TTS error (\(httpResponse.statusCode)): \(errorBody)"])
        }
        return data
    }
}
