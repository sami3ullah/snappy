import { describe, expect, it } from "vitest";

import { DEFAULT_SIDECAR_PORT, readConfigFromEnvironment } from "../src/config.js";

describe("readConfigFromEnvironment", () => {
  it("reads keys, voice, and port from the environment", () => {
    const config = readConfigFromEnvironment({
      SNAPPY_SIDECAR_PORT: "9000",
      ANTHROPIC_API_KEY: "anthropic",
      ASSEMBLYAI_API_KEY: "assemblyai",
      ELEVENLABS_API_KEY: "elevenlabs",
      ELEVENLABS_VOICE_ID: "voice",
      SNAPPY_CONFIG_PATH: "/Library/Application Support/Snappy/config.json",
    });

    expect(config).toEqual({
      port: 9000,
      anthropicApiKey: "anthropic",
      assemblyAiApiKey: "assemblyai",
      elevenLabsApiKey: "elevenlabs",
      elevenLabsVoiceId: "voice",
      configFilePath: "/Library/Application Support/Snappy/config.json",
    });
  });

  it("falls back to the default port when none is configured", () => {
    const config = readConfigFromEnvironment({});
    expect(config.port).toBe(DEFAULT_SIDECAR_PORT);
  });

  it("treats empty-string keys as absent so cloud Providers stay credentials-gated", () => {
    const config = readConfigFromEnvironment({
      ANTHROPIC_API_KEY: "",
      ELEVENLABS_API_KEY: "   ",
    });

    expect(config.anthropicApiKey).toBeUndefined();
    expect(config.elevenLabsApiKey).toBeUndefined();
  });

  it("ignores an unparseable or out-of-range port and uses the default", () => {
    expect(readConfigFromEnvironment({ SNAPPY_SIDECAR_PORT: "not-a-number" }).port).toBe(DEFAULT_SIDECAR_PORT);
    expect(readConfigFromEnvironment({ SNAPPY_SIDECAR_PORT: "70000" }).port).toBe(DEFAULT_SIDECAR_PORT);
  });
});
