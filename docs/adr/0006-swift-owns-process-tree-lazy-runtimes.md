# Swift owns the process tree; Runtimes start lazily per active Provider

The Swift app is the lifecycle owner. On launch it spawns the Node Sidecar as a child process; the Sidecar starts only the local Runtimes needed by the **currently-selected** local Providers, and health-checks them. On quit or crash, the whole process tree is torn down so no Runtime lingers holding RAM.

## Why

Local mode involves several cooperating processes (Node Sidecar, LM Studio/`lms` server, whisper.cpp, Kokoro). Something must own their lifecycle or they leak memory and orphan on crash; the Swift app is the natural root since it is what the user launches and quits. Lazy, per-Provider startup keeps the 32GB budget comfortable: all-local at Qwen3-VL 8B is ~10GB resident, and if Speech is set to cloud ElevenLabs, Kokoro is never launched at all.

## Consequences

- Memory only gets tight if the Reasoning Model Slot is bumped to Qwen3-VL 30B-A3B (~18GB), where all-local approaches ~22GB and starts crowding macOS + browser. This is a warning to attach to that Slot, not a v1 concern.
- **Default:** warn before selecting a Model Slot combination that would exceed a safe memory budget (e.g. 30B + all-local), rather than hard-blocking it. Revisit if it proves annoying.
- The Sidecar surfaces per-Runtime health to the UI ("not ready") instead of letting the app hang on a dead Runtime.
