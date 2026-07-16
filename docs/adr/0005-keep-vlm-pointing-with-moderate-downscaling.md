# Keep VLM-grounded cursor pointing, with moderate screenshot downscaling

Snappy keeps clicky's signature feature as-is for v1: the Reasoning model emits `[POINT:x,y:label:screenN]` tags and the overlay animates the cursor to them. Screenshots are downscaled **moderately** before being sent to the model - enough to help latency/memory, but not so much that grounding accuracy suffers - and the returned coordinates are remapped back to real screen space.

## Why

Free-form visual grounding (outputting accurate pixel coordinates for "the Save button") is much harder than image description, and a 4-bit 8B VLM is not guaranteed to be as sharp at it as cloud Claude. We accept possibly-rough grounding in v1 rather than add complexity up front, because the pluggable design gives us two clean upgrade paths if it disappoints.

## Considered Options

- **Accessibility-assisted grounding** - have the model pick from UI elements detected via the macOS Accessibility API (which already exposes exact element frames), so the OS supplies coordinates and the model only chooses *which* element. Much more accurate, but more engineering and a different prompt/response shape. Deferred, not rejected.
- **Drop pointing in local mode** - simplest, but discards the most distinctive feature. Rejected.

## Consequences

- If grounding is too loose at 8B, the known triggers are: bump the Reasoning Model Slot to Qwen3-VL 30B-A3B (stronger grounding), or add the Accessibility-assisted path above - neither touches the Swift front-end's tag-parsing.
- Downscale factor is a tunable: too aggressive hurts accuracy, too little hurts latency. It needs empirical tuning against real screenshots.
