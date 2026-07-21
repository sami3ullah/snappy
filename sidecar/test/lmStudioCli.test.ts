import { describe, expect, it } from "vitest";

import { lmsCandidatePaths, resolveLmsExecutablePath } from "../src/runtimes/lmStudioCli.js";

/**
 * Unit tests for `lms` executable resolution. The bootstrapped symlink is preferred,
 * then the in-bundle binary; the bare name is the last resort (verified indirectly:
 * with a home dir holding no candidates, resolution falls back to "lms").
 */

describe("lmsCandidatePaths", () => {
  it("prefers the bootstrapped symlink, then the app-bundle binary", () => {
    const candidates = lmsCandidatePaths("/Users/me");
    expect(candidates[0]).toBe("/Users/me/.lmstudio/bin/lms");
    expect(candidates).toContain("/Applications/LM Studio.app/Contents/Resources/app/.webpack/lms");
    expect(candidates).toContain("/Users/me/Applications/LM Studio.app/Contents/Resources/app/.webpack/lms");
  });
});

describe("resolveLmsExecutablePath", () => {
  it("falls back to the bare `lms` when no candidate is executable", () => {
    expect(resolveLmsExecutablePath("/Users/me", () => false)).toBe("lms");
  });

  it("returns the in-bundle binary when the bootstrapped symlink is absent", () => {
    const bundlePath = "/Applications/LM Studio.app/Contents/Resources/app/.webpack/lms";
    // Only the app-bundle binary is executable (not the ~/.lmstudio symlink).
    const resolved = resolveLmsExecutablePath("/Users/me", (candidate) => candidate === bundlePath);
    expect(resolved).toBe(bundlePath);
  });

  it("prefers the bootstrapped symlink when it is executable", () => {
    const resolved = resolveLmsExecutablePath("/Users/me", () => true);
    expect(resolved).toBe("/Users/me/.lmstudio/bin/lms");
  });
});
