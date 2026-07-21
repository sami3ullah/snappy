//
//  SnappyKokoroVoices.swift
//  leanring-buddy
//
//  The Shell's list of Kokoro's 54 built-in Voices, shown in the Settings Voice
//  picker when Speech is routed to the local Provider (issue 05). This mirrors the
//  Sidecar's `KOKORO_VOICES` (`sidecar/src/runtimes/kokoroSpeechEngine.ts`); the
//  two MUST stay in sync, so any change here must be made there too.
//
//  Human-readable labels are derived from the voice id's naming convention
//  (`<language><gender>_<name>`, e.g. `af_heart` = American English, female,
//  "Heart") rather than hand-maintained, so adding a voice needs only its id.
//

import Foundation

enum SnappyKokoroVoices {
    /// All 54 Kokoro voice ids, matching the Sidecar's list exactly.
    static let all: [String] = [
        // American English
        "af_heart", "af_alloy", "af_aoede", "af_bella", "af_jessica", "af_kore",
        "af_nicole", "af_nova", "af_river", "af_sarah", "af_sky",
        "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam", "am_michael",
        "am_onyx", "am_puck", "am_santa",
        // British English
        "bf_alice", "bf_emma", "bf_isabella", "bf_lily",
        "bm_daniel", "bm_fable", "bm_george", "bm_lewis",
        // Japanese
        "jf_alpha", "jf_gongitsune", "jf_nezumi", "jf_tebukuro", "jm_kumo",
        // Mandarin Chinese
        "zf_xiaobei", "zf_xiaoni", "zf_xiaoxiao", "zf_xiaoyi",
        "zm_yunjian", "zm_yunxi", "zm_yunxia", "zm_yunyang",
        // Spanish
        "ef_dora", "em_alex", "em_santa",
        // French
        "ff_siwis",
        // Hindi
        "hf_alpha", "hf_beta", "hm_omega", "hm_psi",
        // Italian
        "if_sara", "im_nicola",
        // Brazilian Portuguese
        "pf_dora", "pm_alex", "pm_santa",
    ]

    /// The default Voice, matching the Sidecar's `DEFAULT_KOKORO_VOICE`.
    static let defaultVoice = "af_heart"

    /// A human-readable label for a voice id, e.g. "af_heart" -> "Heart · US English (F)".
    /// Falls back to the raw id for anything that doesn't follow the convention.
    static func displayName(for voiceID: String) -> String {
        let components = voiceID.split(separator: "_", maxSplits: 1)
        guard components.count == 2, components[0].count == 2 else {
            return voiceID
        }

        let prefix = components[0]
        let name = components[1].prefix(1).uppercased() + components[1].dropFirst()

        let languageCode = prefix.first!
        let genderCode = prefix.last!

        let language = languageName(for: languageCode)
        let gender = genderCode == "f" ? "F" : "M"

        return "\(name) · \(language) (\(gender))"
    }

    private static func languageName(for code: Character) -> String {
        switch code {
        case "a": return "US English"
        case "b": return "UK English"
        case "j": return "Japanese"
        case "z": return "Mandarin"
        case "e": return "Spanish"
        case "f": return "French"
        case "h": return "Hindi"
        case "i": return "Italian"
        case "p": return "Portuguese"
        default: return "Other"
        }
    }
}
