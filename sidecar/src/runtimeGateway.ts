/**
 * The one internal seam of the cloud Provider path: how a Provider reaches its
 * upstream Runtime.
 *
 * For the cloud Providers ported from clicky's Worker, the "Runtime" is the
 * remote cloud API (Anthropic / ElevenLabs / AssemblyAI) and this is just a
 * `fetch`. Modelling it as an injectable function is what lets the Endpoint
 * Contract integration tests (Seam 1) stub the Runtime boundary and stay
 * deterministic without real API keys or network access. In production the
 * injected value is the platform's global `fetch`.
 */
export type UpstreamFetch = (url: string, requestInit?: RequestInit) => Promise<Response>;
