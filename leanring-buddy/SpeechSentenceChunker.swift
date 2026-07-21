//
//  SpeechSentenceChunker.swift
//  leanring-buddy
//
//  Splits the Reasoning model's streaming output into complete sentences so each
//  can be synthesized and played while the next is still being generated
//  (sentence-streaming, ADR-0004 / issue 05). This is the pure logic behind that
//  pipeline: feed it the accumulated response text as it grows, and it returns
//  each newly-completed sentence exactly once.
//
//  The `[POINT:...]` tag the model appends at the very end of a response is not
//  speech, so anything from the first "[" onward is held back and never spoken;
//  `flushRemaining` drops it entirely.
//

import Foundation

struct SpeechSentenceChunker {
    /// How many leading characters of the accumulated text have already been
    /// returned as sentences, so each sentence is emitted exactly once as the
    /// text grows.
    private var emittedCharacterCount = 0

    /// Given the full accumulated response text so far, returns any sentences that
    /// have become complete since the last call. The accumulated text only ever
    /// grows, so callers can pass the latest snapshot each time.
    mutating func ingest(accumulatedText: String) -> [String] {
        let characters = Array(accumulatedText)

        // Never speak the trailing point tag: treat everything from the first "["
        // as off-limits, since it may be the start of "[POINT:...]".
        let speakableEnd = characters.firstIndex(of: "[") ?? characters.count
        guard emittedCharacterCount < speakableEnd else { return [] }

        var sentences: [String] = []
        var sentenceStart = emittedCharacterCount
        var scanIndex = emittedCharacterCount

        while scanIndex < speakableEnd {
            let character = characters[scanIndex]
            if Self.isSentenceEndingPunctuation(character),
               !Self.isDecimalPoint(character, at: scanIndex, in: characters) {
                // Absorb any closing quotes/brackets that belong to this sentence.
                var sentenceEnd = scanIndex + 1
                while sentenceEnd < speakableEnd, Self.isTrailingPunctuation(characters[sentenceEnd]) {
                    sentenceEnd += 1
                }
                // A sentence is complete only if what follows is whitespace or the
                // end of the speakable region - otherwise the punctuation is mid-word.
                let followedByBoundary = sentenceEnd >= speakableEnd || characters[sentenceEnd].isWhitespace
                if followedByBoundary {
                    let sentence = String(characters[sentenceStart..<sentenceEnd])
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if !sentence.isEmpty {
                        sentences.append(sentence)
                    }
                    sentenceStart = sentenceEnd
                    scanIndex = sentenceEnd
                    continue
                }
            }
            scanIndex += 1
        }

        emittedCharacterCount = sentenceStart
        return sentences
    }

    /// Returns whatever speakable text remains after the last complete sentence
    /// (a final sentence with no trailing punctuation, e.g. "See that button"),
    /// dropping the point tag. Call once when the stream is finished.
    mutating func flushRemaining(accumulatedText: String) -> String? {
        let characters = Array(accumulatedText)
        let speakableEnd = characters.firstIndex(of: "[") ?? characters.count
        defer { emittedCharacterCount = characters.count }

        guard emittedCharacterCount < speakableEnd else { return nil }
        let remaining = String(characters[emittedCharacterCount..<speakableEnd])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return remaining.isEmpty ? nil : remaining
    }

    private static func isSentenceEndingPunctuation(_ character: Character) -> Bool {
        character == "." || character == "!" || character == "?"
    }

    private static func isTrailingPunctuation(_ character: Character) -> Bool {
        character == "\"" || character == "'" || character == ")" || character == "]"
            || character == "”" || character == "’" || character == "…"
    }

    /// True when a "." sits between two digits (e.g. "3.14"), so it isn't a
    /// sentence boundary. Numbers like this are rare given the spoken-style prompt,
    /// but guarding keeps a decimal from being split mid-number.
    private static func isDecimalPoint(_ character: Character, at index: Int, in characters: [Character]) -> Bool {
        guard character == ".", index > 0, index + 1 < characters.count else { return false }
        return characters[index - 1].isNumber && characters[index + 1].isNumber
    }
}
