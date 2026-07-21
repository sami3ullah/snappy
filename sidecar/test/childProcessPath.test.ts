import { describe, expect, it } from "vitest";

import { augmentPathForTools, toolBinDirectories } from "../src/childProcessPath.js";

/**
 * Unit tests for the PATH repair a Finder-launched Sidecar needs so its child
 * processes (`brew`, `lms`) resolve.
 */

describe("augmentPathForTools", () => {
  it("prepends the tool directories so they win over the inherited PATH", () => {
    const result = augmentPathForTools("/usr/bin:/bin", "/Users/me");
    const entries = result.split(":");
    expect(entries.slice(0, 4)).toEqual(toolBinDirectories("/Users/me"));
    expect(entries).toContain("/usr/bin");
    expect(entries).toContain("/bin");
  });

  it("de-duplicates entries already present in the inherited PATH", () => {
    const result = augmentPathForTools("/opt/homebrew/bin:/usr/bin", "/Users/me");
    const homebrewOccurrences = result.split(":").filter((entry) => entry === "/opt/homebrew/bin");
    expect(homebrewOccurrences).toHaveLength(1);
  });

  it("handles an empty or undefined inherited PATH", () => {
    expect(augmentPathForTools(undefined, "/Users/me")).toBe(toolBinDirectories("/Users/me").join(":"));
    expect(augmentPathForTools("", "/Users/me")).toBe(toolBinDirectories("/Users/me").join(":"));
  });

  it("includes the LM Studio CLI directory under the user's home", () => {
    expect(toolBinDirectories("/Users/me")).toContain("/Users/me/.lmstudio/bin");
  });
});
