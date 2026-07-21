/**
 * The Qwen transport adapter (Seam 2, ADR-0007): it translates LM Studio's
 * OpenAI-compatible SSE stream into the canonical Anthropic SSE wire format
 * clicky's Swift parser consumes. It adapts *transport only* - the persona, the
 * Point Tag grammar, and the meaning all come from the canonical prompt; this
 * layer just reshapes the bytes and repairs/remaps the trailing Point Tag on the
 * way out (via `PointTagStreamGuard`).
 *
 * Input, per OpenAI's chat-completion streaming shape:
 *   data: {"choices":[{"delta":{"content":"..."}}]}
 *   data: [DONE]
 *
 * Output, the canonical Anthropic shape the Shell expects (the Swift parser reads
 * the `data:` lines, keying on `content_block_delta` / `text_delta`):
 *   event: message_start
 *   data: {"type":"message_start","message":{"id":"...","role":"assistant"}}
 *
 *   event: content_block_delta
 *   data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"..."}}
 *
 *   event: message_stop
 *   data: {"type":"message_stop"}
 */
import { PointTagStreamGuard, type RemapCoordinate } from "./pointTagCanonicalizer.js";

/** Serializes one canonical Anthropic SSE event (an `event:`/`data:` pair). */
function serializeSseEvent(eventType: string, data: unknown): string {
  return `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** A canonical `content_block_delta` carrying a chunk of answer text. */
function serializeTextDeltaEvent(text: string): string {
  return serializeSseEvent("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text },
  });
}

/**
 * Reads a byte stream as an async iterable of complete text lines, buffering any
 * partial trailing line across chunk boundaries so an SSE event split mid-line is
 * never mis-parsed.
 */
async function* iterateLines(byteStream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = byteStream.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      pending += decoder.decode(value, { stream: true });
      let newlineIndex = pending.indexOf("\n");
      while (newlineIndex !== -1) {
        yield pending.slice(0, newlineIndex);
        pending = pending.slice(newlineIndex + 1);
        newlineIndex = pending.indexOf("\n");
      }
    }
    // Flush any final line without a trailing newline.
    if (pending.length > 0) {
      yield pending;
    }
  } finally {
    // Runs on normal completion AND when the consumer ends early (e.g. Barge-in
    // cancelling `/chat`, which calls the generator's `return`). Cancelling the
    // reader tears down the upstream LM Studio generation rather than leaving it
    // running, and also releases the lock.
    await reader.cancel().catch(() => {});
  }
}

/**
 * Yields the text content of each OpenAI streaming delta, skipping the role-only
 * first delta, the `[DONE]` sentinel, and any keep-alive/non-data lines.
 */
async function* iterateOpenAiContentDeltas(
  openAiSse: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  for await (const line of iterateLines(openAiSse)) {
    const trimmedLine = line.trim();
    if (!trimmedLine.startsWith("data:")) {
      continue;
    }
    const payload = trimmedLine.slice("data:".length).trim();
    if (payload.length === 0 || payload === "[DONE]") {
      continue;
    }

    let parsed: { choices?: Array<{ delta?: { content?: unknown } }> };
    try {
      parsed = JSON.parse(payload);
    } catch {
      // A malformed data line is skipped rather than aborting the whole answer.
      continue;
    }

    const content = parsed.choices?.[0]?.delta?.content;
    if (typeof content === "string" && content.length > 0) {
      yield content;
    }
  }
}

/**
 * Adapts an OpenAI-compatible SSE stream (from LM Studio running Qwen) into a
 * canonical Anthropic SSE stream. `remap` inverts the screenshot downscale so the
 * Point Tag's coordinates come out in real screenshot-pixel space (ADR-0005);
 * pass the identity remap when no downscaling was applied.
 */
export function adaptQwenSseToCanonicalSse(
  openAiSse: ReadableStream<Uint8Array>,
  remap: RemapCoordinate,
): ReadableStream<Uint8Array> {
  const pointTagGuard = new PointTagStreamGuard(remap);
  const encoder = new TextEncoder();

  async function* generateCanonicalEvents(): AsyncGenerator<string> {
    yield serializeSseEvent("message_start", {
      type: "message_start",
      message: { id: "msg_local", role: "assistant" },
    });

    for await (const content of iterateOpenAiContentDeltas(openAiSse)) {
      const emittableText = pointTagGuard.push(content);
      if (emittableText.length > 0) {
        yield serializeTextDeltaEvent(emittableText);
      }
    }

    // Emit the held-back tail (the repaired, remapped Point Tag lives here).
    const finalizedTail = pointTagGuard.finalize();
    if (finalizedTail.length > 0) {
      yield serializeTextDeltaEvent(finalizedTail);
    }

    yield serializeSseEvent("message_stop", { type: "message_stop" });
  }

  const eventIterator = generateCanonicalEvents();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await eventIterator.next();
      if (done) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(value));
    },
    async cancel() {
      // Propagate downstream cancellation (e.g. Barge-in aborting `/chat`) so the
      // upstream OpenAI stream is torn down rather than left reading.
      await eventIterator.return?.(undefined);
    },
  });
}
