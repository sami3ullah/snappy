import http from "node:http";

/**
 * The Endpoint Contract the Shell talks to, expressed as three handlers. Each
 * handler returns a web `Response` - the same shape whether the answer comes
 * from a cloud Provider (this slice) or, later, a local Provider delegating to
 * an on-device Runtime. The server below is a pure transport: it maps HTTP
 * requests onto these handlers and writes their `Response` back to the socket,
 * so all Provider logic stays out of the wire layer.
 */
export interface EndpointContractHandlers {
  /** `POST /chat` - streaming SSE Reasoning answer (canonical shape the Swift parser consumes). */
  handleChat(requestBody: string): Promise<Response>;
  /** `POST /tts` - synthesized Speech audio for the selected Voice. */
  handleTextToSpeech(requestBody: string): Promise<Response>;
  /** `POST /transcribe-token` - a short-lived cloud Transcription token. */
  handleTranscribeToken(): Promise<Response>;
  /**
   * `POST /transcribe` - local batch Transcription: the raw recorded audio clip in,
   * one transcript out (ADR-0003). Distinct from the cloud `/transcribe-token`
   * path; the request body is binary audio, not JSON.
   */
  handleTranscribe(audio: Uint8Array): Promise<Response>;
  /** `GET /status` - per-Capability ready/not-ready state for the Shell's UI. */
  reportStatus(): Promise<Response>;
  /** `POST /provision` - starts (or reports) a background Provisioning run. */
  startProvisioning(requestBody: string): Promise<Response>;
  /** `GET /provision-status` - live Provisioning progress + per-Runtime state. */
  reportProvisioningStatus(): Promise<Response>;
  /** `POST /provision-cancel` - requests cancellation of the in-flight run. */
  cancelProvisioning(): Promise<Response>;
  /**
   * `GET /model-updates` - which pinned models have a newer version available. A
   * pure comparison; never fetches anything (issue 11).
   */
  reportModelUpdates(): Promise<Response>;
  /**
   * `POST /model-update-apply` - explicit, user-opted-in update of one Runtime,
   * downloaded through the Provisioning path. Body: `{ "runtimeId": "..." }`.
   */
  applyModelUpdate(requestBody: string): Promise<Response>;
}

/**
 * Creates the Sidecar HTTP server. The server owns routing and transport only;
 * it delegates every request to the injected handlers. This keeps the wire
 * format (SSE pass-through, status/header forwarding) in one place and makes the
 * handlers themselves trivially testable in isolation.
 */
export function createSidecarServer(handlers: EndpointContractHandlers): http.Server {
  return http.createServer((request, response) => {
    handleRequest(handlers, request, response).catch((error) => {
      // A handler that throws is a Sidecar bug, not an upstream error; report it
      // as a 500 rather than letting the socket hang.
      console.error(`[${request.url}] Unhandled Sidecar error:`, error);
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "application/json" });
      }
      response.end(JSON.stringify({ error: String(error) }));
    });
  });
}

async function handleRequest(
  handlers: EndpointContractHandlers,
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  const requestPath = new URL(request.url ?? "/", "http://127.0.0.1").pathname;

  // Read-only GETs the Shell polls for readiness / Provisioning progress / updates.
  if (
    requestPath === "/status" ||
    requestPath === "/provision-status" ||
    requestPath === "/model-updates"
  ) {
    if (request.method !== "GET") {
      response.writeHead(405, { "content-type": "text/plain" });
      response.end("Method not allowed");
      return;
    }
    const webResponse = await reportGetRoute(handlers, requestPath);
    await writeWebResponse(webResponse, response);
    return;
  }

  // The remaining routes are POST, matching clicky's Worker.
  if (request.method !== "POST") {
    response.writeHead(405, { "content-type": "text/plain" });
    response.end("Method not allowed");
    return;
  }

  if (requestPath === "/provision") {
    const requestBody = await readRequestBody(request);
    await writeWebResponse(await handlers.startProvisioning(requestBody), response);
    return;
  }

  if (requestPath === "/provision-cancel") {
    await writeWebResponse(await handlers.cancelProvisioning(), response);
    return;
  }

  if (requestPath === "/model-update-apply") {
    const requestBody = await readRequestBody(request);
    await writeWebResponse(await handlers.applyModelUpdate(requestBody), response);
    return;
  }

  if (requestPath === "/chat") {
    const requestBody = await readRequestBody(request);
    await writeWebResponse(await handlers.handleChat(requestBody), response);
    return;
  }

  if (requestPath === "/tts") {
    const requestBody = await readRequestBody(request);
    await writeWebResponse(await handlers.handleTextToSpeech(requestBody), response);
    return;
  }

  if (requestPath === "/transcribe-token") {
    await writeWebResponse(await handlers.handleTranscribeToken(), response);
    return;
  }

  if (requestPath === "/transcribe") {
    // The body is the raw recorded audio clip (binary), not JSON, so read it as bytes.
    const audio = await readRequestBodyBytes(request);
    await writeWebResponse(await handlers.handleTranscribe(audio), response);
    return;
  }

  response.writeHead(404, { "content-type": "text/plain" });
  response.end("Not found");
}

/** Dispatches the read-only GET routes the Shell polls to their handlers. */
function reportGetRoute(handlers: EndpointContractHandlers, requestPath: string): Promise<Response> {
  if (requestPath === "/status") {
    return handlers.reportStatus();
  }
  if (requestPath === "/model-updates") {
    return handlers.reportModelUpdates();
  }
  return handlers.reportProvisioningStatus();
}

/** Buffers the full request body as a UTF-8 string. */
function readRequestBody(request: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    request.on("error", reject);
  });
}

/** Buffers the full request body as raw bytes (for binary payloads like audio). */
function readRequestBodyBytes(request: http.IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
    request.on("error", reject);
  });
}

/**
 * Writes a web `Response` to a Node `http.ServerResponse`, streaming the body
 * chunk-by-chunk. Streaming (rather than buffering) is what preserves the
 * progressive SSE behaviour `/chat` depends on - the Shell must see tokens as
 * they arrive, not all at once at the end.
 */
async function writeWebResponse(webResponse: Response, response: http.ServerResponse): Promise<void> {
  const outgoingHeaders: Record<string, string> = {};
  webResponse.headers.forEach((value, key) => {
    outgoingHeaders[key] = value;
  });

  response.writeHead(webResponse.status, outgoingHeaders);

  if (webResponse.body === null) {
    response.end();
    return;
  }

  const bodyReader = webResponse.body.getReader();
  try {
    for (;;) {
      const { done, value } = await bodyReader.read();
      if (done) {
        break;
      }
      response.write(Buffer.from(value));
    }
  } finally {
    bodyReader.releaseLock();
  }
  response.end();
}
