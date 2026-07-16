# macOS now, Electron/React later; thin shell, fat Sidecar

Snappy ships as a macOS (Apple Silicon) app now, with the intent to become a cross-platform Electron/React app later. To make that future migration a front-end-only project, all business logic lives in the Node Sidecar; the front-end **Shell** stays dumb.

## The discipline

The Shell (Swift today, Electron/React later) does only irreducibly shell-specific work: capture screen, capture mic, play audio, render the cursor overlay, draw settings UI, and own the process tree. Everything else - provider selection, the canonical prompt, SSE canonicalization, Point Tag repair, lifecycle orchestration, config schema, Provisioning logic - lives in the Sidecar. No business logic in the Shell.

## Why

The seam between Shell and Sidecar is the HTTP/SSE Endpoint Contract, and the Sidecar is already portable. If the Shell stays thin, the Electron/React version reuses the Sidecar wholesale and only re-implements the shell; if logic leaks into Swift, that logic gets re-ported and the migration cost is paid twice.

## Consequences

- The parts that genuinely won't port and must be re-done in Electron regardless: ScreenCaptureKit → `desktopCapturer`, the native cursor overlay, global hotkey/Accessibility, and the Metal/MLX runtimes. The discipline exists to keep that list from growing.
- **Reconciles ADR-0006:** "Swift owns the process tree" generalizes to "the Shell owns the process tree" - Swift now, Electron's main process later.
- During the fork bootstrap (ADR-0012), any logic clicky kept in Swift should be moved down into the Sidecar rather than preserved in place.
