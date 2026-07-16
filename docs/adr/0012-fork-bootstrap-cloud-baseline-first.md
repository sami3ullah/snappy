# Fork bootstrap: cloud-green baseline first, then swap Providers incrementally

Snappy is bootstrapped by forking clicky and reaching a working cloud baseline *before* introducing any local model, then replacing Providers one Capability at a time.

## Sequence

1. **Clone clicky in, preserving upstream** - keep clicky's git history and add its GitHub as an `upstream` remote for later fixes; our `CONTEXT.md` + `docs/adr/` live alongside.
2. **Rename at the edges only** - app name, bundle ID, menu-bar label become Snappy; internal types/files are *not* mass-renamed, to keep upstream diffs mergeable.
3. **One seam change** - replace the hardcoded Cloudflare Worker URL in the Swift app with a configurable base URL defaulting to the local Sidecar (`http://127.0.0.1:<port>`).
4. **Sidecar as cloud stub** - port the Worker's three handlers into the Node Sidecar, initially wired to the cloud Providers (Anthropic/AssemblyAI/ElevenLabs via keys), proving the fork works end-to-end.
5. **Incremental local swap** - Speech (Kokoro, lowest risk) → Transcription (whisper batch) → Reasoning (Qwen via LM Studio, highest risk), each behind per-Capability selection.

## Why

Swapping all three services at once means debugging a dark screen with three simultaneous unknowns. A known-good cloud baseline isolates each local Provider's bring-up to one variable, and per-Capability selection means a broken local Provider never blocks the others. Ordering by ascending risk gets confidence early.

## Consequences

- Cloud keys are useful during development even if the shipped default is fully local, since the baseline path depends on them.
- Preserving upstream and avoiding mass-renames costs some naming inconsistency (internals say "clicky") in exchange for mergeable upstream fixes.
