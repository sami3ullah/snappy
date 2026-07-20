/**
 * The local Speech Runtime: Kokoro-82M synthesizing audio in-process (ADR-0004,
 * ADR-0010). Kokoro is the one local Provider whose "Runtime" is the Sidecar
 * itself - it runs via `onnxruntime-node` in-process rather than as a child
 * process - but it still sits behind an injectable seam so the Endpoint Contract
 * tests can stub it (spec Seam 1) without shipping multi-gigabyte weights.
 *
 * This slice wires the seam and the deferred (not-ready) engine; the real
 * onnxruntime-node inference lands with Provisioning (issue 06), which downloads
 * and verifies the Kokoro weights. Until then `isReady()` is false and the
 * Provider answers "not ready", exactly as it must for a Runtime whose weights
 * are absent (spec ADR-0006, ADR-0009).
 */

/** A request to synthesize one chunk of text (typically one sentence). */
export interface SpeechSynthesisRequest {
  /** The text to speak. */
  text: string;
  /** The Kokoro Voice to synthesize with (one of `KOKORO_VOICES`). */
  voice: string;
}

/** Synthesized audio plus the MIME type the Shell should play it as. */
export interface SpeechSynthesisResult {
  audio: Uint8Array;
  contentType: string;
}

/**
 * The Provider -> Runtime seam for local Speech. A real implementation loads the
 * Kokoro ONNX model and voice embeddings; the deferred implementation below
 * reports not-ready. The Provider (`localSpeechProvider.ts`) depends only on this
 * interface, so swapping in the real engine is a construction change.
 */
export interface KokoroSpeechEngine {
  /** Whether the model weights are present and loaded so synthesis can run. */
  isReady(): boolean;
  /** Synthesizes audio for the request. Rejects with `SpeechEngineNotReadyError` when not ready. */
  synthesize(request: SpeechSynthesisRequest): Promise<SpeechSynthesisResult>;
}

/** Thrown when synthesis is attempted before the Runtime's weights are ready. */
export class SpeechEngineNotReadyError extends Error {
  constructor(message = "Kokoro Speech Runtime is not ready") {
    super(message);
    this.name = "SpeechEngineNotReadyError";
  }
}

/**
 * Kokoro's 54 built-in Voices (hexgrad/Kokoro-82M v1.0), grouped by language.
 * The user picks among these in Settings; the Shell mirrors this list. Kept in
 * one place so voice validation and the default are unambiguous.
 */
export const KOKORO_VOICES: readonly string[] = [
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
];

/** The default Voice when none is selected: Kokoro's flagship "af_heart". */
export const DEFAULT_KOKORO_VOICE = "af_heart";

/** Whether a Voice name is one of Kokoro's built-in Voices. */
export function isKnownKokoroVoice(voice: string): boolean {
  return KOKORO_VOICES.includes(voice);
}

/**
 * The engine shipped in this slice: always not-ready. It stands in for the real
 * onnxruntime-node engine until Provisioning (issue 06) downloads the weights, so
 * local `/tts` answers "not ready" rather than pretending to synthesize.
 */
export function createDeferredKokoroSpeechEngine(): KokoroSpeechEngine {
  return createKokoroSpeechEngine(() => false);
}

/**
 * A Kokoro engine whose readiness is driven by whether its weights are provisioned
 * and verified (ADR-0009), so `/tts` and `/status` agree on one signal. The actual
 * onnxruntime-node synthesis is still a follow-up: `synthesize` rejects with
 * `SpeechEngineNotReadyError` until that engine is wired, so a request never
 * pretends to produce audio. `isReady` flips to true only once the weights verify.
 */
export function createKokoroSpeechEngine(isReady: () => boolean): KokoroSpeechEngine {
  return {
    isReady,
    synthesize: () => Promise.reject(new SpeechEngineNotReadyError()),
  };
}
