# Sidecar owns the canonical prompt and wire format; Providers adapt transport only

For `/chat`, the Node Sidecar owns a **single canonical system prompt** (persona + `[POINT:x,y:label:screenN]` grammar + screen geometry) and the **canonical SSE wire format** that clicky's Swift parser already expects. Each Reasoning Provider adapts only the *transport* - translating its native stream into the canonical SSE - never the meaning. Cloud Claude and local Qwen thus receive identical instructions and emit identical tag output; the Swift front-end stays provider-agnostic.

## Why

clicky's Swift app was written against Claude's SSE and its `[POINT:...]` tag convention. Swapping in Qwen3-VL (OpenAI-compatible SSE, no knowledge of the tag format) would break both the wire shape and the tag output unless something normalizes them. Centralizing the prompt and wire format in the Sidecar keeps behavior consistent across Providers and means adding a future Provider is a transport adapter, not a front-end change.

## Consequences

- Small local models follow format instructions less reliably than Claude, so the Sidecar includes a light **output sanitizer** that repairs malformed Point Tags rather than trusting the model to be perfect.
- The tradeoff of one shared prompt is that Qwen cannot be hand-tuned with a separate prompt from Claude; if that becomes necessary, per-Provider prompt overrides can be added behind the same canonical grammar.
