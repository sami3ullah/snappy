import { describe, expect, it } from "vitest";

import { adaptQwenSseToCanonicalSse } from "../src/reasoning/qwenSseAdapter.js";
import { identityRemap, remapForScaleFactor } from "../src/reasoning/pointTagCanonicalizer.js";

/**
 * Seam 2 unit tests for the Qwen transport adapter: given an OpenAI-compatible SSE
 * stream (what LM Studio emits), it produces the canonical Anthropic SSE the Swift
 * parser consumes - repairing and remapping the trailing Point Tag along the way.
 */

/** Builds a ReadableStream of the given OpenAI SSE text, optionally split into chunks. */
function openAiSseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[index]));
      index += 1;
    },
  });
}

/** Builds one OpenAI streaming content-delta SSE line. */
function contentDelta(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
}

/** Reads the whole canonical SSE stream into a string. */
async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const response = new Response(stream);
  return response.text();
}

/** Extracts the concatenated `text_delta` text from a canonical Anthropic SSE string. */
function extractDeltaText(canonicalSse: string): string {
  let text = "";
  for (const line of canonicalSse.split("\n")) {
    if (!line.startsWith("data:")) {
      continue;
    }
    const payload = line.slice("data:".length).trim();
    try {
      const parsed = JSON.parse(payload) as {
        type?: string;
        delta?: { type?: string; text?: string };
      };
      if (parsed.type === "content_block_delta" && parsed.delta?.type === "text_delta") {
        text += parsed.delta.text ?? "";
      }
    } catch {
      // Non-JSON data line (there shouldn't be any) - ignore.
    }
  }
  return text;
}

describe("adaptQwenSseToCanonicalSse", () => {
  it("emits the canonical message_start / content_block_delta / message_stop shape", async () => {
    const stream = openAiSseStream([
      `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\n\n`,
      contentDelta("html is the skeleton of a web page."),
      "data: [DONE]\n\n",
    ]);

    const canonical = await readAll(adaptQwenSseToCanonicalSse(stream, identityRemap));

    expect(canonical).toContain(`"type":"message_start"`);
    expect(canonical).toContain(`"type":"content_block_delta"`);
    expect(canonical).toContain(`"type":"text_delta"`);
    expect(canonical).toContain(`"type":"message_stop"`);
    expect(extractDeltaText(canonical)).toBe("html is the skeleton of a web page.");
  });

  it("produces the same canonical tag output cloud Claude would, from the same content", async () => {
    // The model streams the exact canonical tag; the adapter must preserve it
    // verbatim so local Qwen and cloud Claude are indistinguishable to the Shell.
    const stream = openAiSseStream([
      contentDelta("see that source control menu up top? "),
      contentDelta("[POINT:285,11:source control]"),
      "data: [DONE]\n\n",
    ]);

    const canonical = await readAll(adaptQwenSseToCanonicalSse(stream, identityRemap));
    expect(extractDeltaText(canonical)).toBe(
      "see that source control menu up top? [POINT:285,11:source control]",
    );
  });

  it("repairs a malformed Point Tag from a sloppy local model into canonical form", async () => {
    const stream = openAiSseStream([
      contentDelta("you'll want the save button. "),
      contentDelta("[ point : 640 , 360 - Save Button ]"),
      "data: [DONE]\n\n",
    ]);

    const canonical = await readAll(adaptQwenSseToCanonicalSse(stream, identityRemap));
    expect(extractDeltaText(canonical)).toBe(
      "you'll want the save button. [POINT:640,360:Save Button]",
    );
  });

  it("remaps downscaled-space coordinates back to real screen space, incl. multi-screen", async () => {
    // The model saw a half-size screenshot, so its coordinates are in that space;
    // the adapter must scale them back up. The screenN is preserved unchanged.
    const stream = openAiSseStream([
      contentDelta("that's over on your other monitor. "),
      contentDelta("[POINT:200,150:terminal:screen2]"),
      "data: [DONE]\n\n",
    ]);

    const canonical = await readAll(
      adaptQwenSseToCanonicalSse(stream, remapForScaleFactor(0.5)),
    );
    expect(extractDeltaText(canonical)).toBe(
      "that's over on your other monitor. [POINT:400,300:terminal:screen2]",
    );
  });

  it("repairs a tag split across many small deltas", async () => {
    const stream = openAiSseStream([
      contentDelta("here "),
      contentDelta("[POINT:"),
      contentDelta("100,"),
      contentDelta("200:"),
      contentDelta("menu]"),
      "data: [DONE]\n\n",
    ]);

    const canonical = await readAll(adaptQwenSseToCanonicalSse(stream, remapForScaleFactor(0.5)));
    expect(extractDeltaText(canonical)).toBe("here [POINT:200,400:menu]");
  });

  it("passes through a [POINT:none] answer", async () => {
    const stream = openAiSseStream([
      contentDelta("html stands for hypertext markup language. "),
      contentDelta("[POINT:none]"),
      "data: [DONE]\n\n",
    ]);

    const canonical = await readAll(adaptQwenSseToCanonicalSse(stream, identityRemap));
    expect(extractDeltaText(canonical)).toBe(
      "html stands for hypertext markup language. [POINT:none]",
    );
  });
});
