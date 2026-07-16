# Robust Provisioning: resumable, verified, idempotent, pinned

Provisioning hides multiple gigabytes of download behind one button, so it is built to survive the boring failures. Downloads are **resumable and checksum-verified**; a **preflight** checks free disk space and network (and installs LM Studio first if missing); recovery is **idempotent per-Runtime** (re-running retries only what failed); all weights live in **one Snappy-managed models directory** in Application Support (reusing LM Studio's copy if present); and model versions are **pinned** with **explicit, never silent** updates.

## Why

The non-technical one-click promise (ADR-0002, ADR-0008) only holds if the download step degrades gracefully. Dropped wifi must resume rather than restart or corrupt; insufficient disk must warn before starting; a partial failure must not force re-downloading everything. Silent auto-updates are rejected because a surprise multi-GB download or a mid-use behavior change is worse than staying on a known-good pinned version.

## Consequences

- A Provider reports "not ready" (ADR-0006 health) until its weights verify, so a half-provisioned model is never silently used.
- One managed models directory makes reclaiming disk space and uninstalling a single obvious action.
- Users must opt into model updates explicitly; the app may surface that an update exists but will not fetch it unattended.
