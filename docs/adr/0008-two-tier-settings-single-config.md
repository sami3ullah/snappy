# Two-tier settings with a persistent configuration surface

Snappy presents configuration in two tiers. **First run** is a single either/or - "Run locally and free" (one "Set up local mode" button triggering Provisioning) or "Use cloud services" (paste keys) - with no model names or jargon. **The app's Settings** then permanently exposes the full per-Capability configuration: a Provider choice (Local / Cloud, cloud disabled until a key exists), a Model Slot picker, and a Voice picker for Speech. Configuration is not first-run-only; it is always reachable and editable in Settings.

## Why

The non-technical goal demands that first use be one click with opinionated defaults, while the pluggability from ADR-0001 demands full per-Capability control. Two tiers serve both: defaults hide complexity, and the persistent Settings surface exposes every Provider/Model Slot/Voice choice for anyone who wants it - not just once at onboarding.

## Consequences

- **Single source of truth:** one human-readable config file in Application Support holds the Provider + Model Slot + Voice per Capability; API keys live in the macOS Keychain, not the file. The Sidecar reads this config to decide which Runtimes to start (see ADR-0006) and which transport adapters to use.
- Changing a selection in Settings must reconcile the running process tree - e.g. selecting cloud Speech stops Kokoro; selecting a heavier Model Slot may trigger the memory warning from ADR-0006.
