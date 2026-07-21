import { describe, expect, it } from "vitest";

import {
  DEFAULT_ROUTING_CONFIG,
  desiredLocalRuntimes,
  loadRoutingConfig,
  parseRoutingConfig,
} from "../src/snappyConfig.js";

/**
 * Unit tests for the routing config file model (ADR-0008). These cover the pure
 * parse/merge/load behaviour the Sidecar relies on to keep routing regardless of
 * what the (user-facing) config file contains, plus the reconciliation seam that
 * maps a config onto the local Runtimes that should be running.
 */

describe("parseRoutingConfig", () => {
  it("parses a complete, valid config verbatim", () => {
    const rawJson = JSON.stringify({
      reasoning: { provider: "cloud", modelSlot: "claude-opus-4-6" },
      transcription: { provider: "local", modelSlot: "large-v3-turbo" },
      speech: { provider: "cloud", modelSlot: "eleven_flash_v2_5", voice: "voice-xyz" },
    });

    expect(parseRoutingConfig(rawJson)).toEqual({
      reasoning: { provider: "cloud", modelSlot: "claude-opus-4-6" },
      transcription: { provider: "local", modelSlot: "large-v3-turbo" },
      speech: { provider: "cloud", modelSlot: "eleven_flash_v2_5", voice: "voice-xyz" },
    });
  });

  it("fills missing Capabilities from the cloud-green defaults", () => {
    const rawJson = JSON.stringify({
      speech: { provider: "local", modelSlot: "kokoro-82m", voice: "af_heart" },
    });

    const config = parseRoutingConfig(rawJson);
    expect(config.reasoning).toEqual(DEFAULT_ROUTING_CONFIG.reasoning);
    expect(config.transcription).toEqual(DEFAULT_ROUTING_CONFIG.transcription);
    expect(config.speech).toEqual({ provider: "local", modelSlot: "kokoro-82m", voice: "af_heart" });
  });

  it("falls back per-field when a selection is partial or invalid", () => {
    const rawJson = JSON.stringify({
      reasoning: { provider: "nonsense", modelSlot: "" },
      speech: { provider: "cloud" },
    });

    const config = parseRoutingConfig(rawJson);
    // Invalid provider and empty modelSlot both fall back to the reasoning default.
    expect(config.reasoning).toEqual(DEFAULT_ROUTING_CONFIG.reasoning);
    // A valid provider with a missing modelSlot keeps the provider, defaults the slot.
    expect(config.speech.provider).toBe("cloud");
    expect(config.speech.modelSlot).toBe(DEFAULT_ROUTING_CONFIG.speech.modelSlot);
  });

  it("returns the defaults wholesale when the file is not valid JSON", () => {
    expect(parseRoutingConfig("this is not json")).toEqual(DEFAULT_ROUTING_CONFIG);
  });

  it("returns the defaults when the JSON is not an object", () => {
    expect(parseRoutingConfig("42")).toEqual(DEFAULT_ROUTING_CONFIG);
    expect(parseRoutingConfig("null")).toEqual(DEFAULT_ROUTING_CONFIG);
  });

  it("does not let a parsed result mutate the shared defaults constant", () => {
    const config = parseRoutingConfig("{}");
    config.reasoning.modelSlot = "mutated";
    expect(DEFAULT_ROUTING_CONFIG.reasoning.modelSlot).toBe("claude-sonnet-4-6");
  });
});

describe("loadRoutingConfig", () => {
  it("reads and parses the file at the given path", () => {
    const fileContentsByPath: Record<string, string> = {
      "/config.json": JSON.stringify({ reasoning: { provider: "local", modelSlot: "qwen3-vl-8b" } }),
    };
    const config = loadRoutingConfig("/config.json", (path) => fileContentsByPath[path]);

    expect(config.reasoning).toEqual({ provider: "local", modelSlot: "qwen3-vl-8b" });
  });

  it("returns the defaults when no path is configured", () => {
    const config = loadRoutingConfig(undefined, () => {
      throw new Error("reader should not be called");
    });
    expect(config).toEqual(DEFAULT_ROUTING_CONFIG);
  });

  it("returns the defaults when the file cannot be read", () => {
    const config = loadRoutingConfig("/missing.json", () => {
      throw new Error("ENOENT");
    });
    expect(config).toEqual(DEFAULT_ROUTING_CONFIG);
  });
});

describe("desiredLocalRuntimes", () => {
  it("is empty when every Capability is routed to the cloud", () => {
    expect(desiredLocalRuntimes(DEFAULT_ROUTING_CONFIG).size).toBe(0);
  });

  it("includes exactly the Runtimes backing the locally-routed Capabilities", () => {
    const runtimes = desiredLocalRuntimes({
      reasoning: { provider: "local", modelSlot: "qwen3-vl-8b" },
      transcription: { provider: "cloud", modelSlot: "u3-rt-pro" },
      speech: { provider: "local", modelSlot: "kokoro-82m", voice: "af_heart" },
    });

    expect([...runtimes].sort()).toEqual(["kokoro", "lmStudio"]);
  });
});
