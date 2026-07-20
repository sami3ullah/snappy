import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import {
  ChildRuntimeSupervisor,
  type ChildRuntimeGateway,
  type ChildRuntimeId,
} from "../src/runtimes/childRuntimeSupervisor.js";
import { createLocalTranscriptionProvider } from "../src/providers/localTranscriptionProvider.js";
import { createStatusReporter, type StatusReport } from "../src/statusReporter.js";
import { createSidecarServer, type EndpointContractHandlers } from "../src/server.js";
import type { SidecarConfig } from "../src/config.js";
import { DEFAULT_ROUTING_CONFIG, type SnappyRoutingConfig } from "../src/snappyConfig.js";

/**
 * Integration test tying the child-Runtime supervisor's readiness to the local
 * Transcription surface: `/status` and `/transcribe` must both reflect whether the
 * whisper Runtime is provisioned and healthy (ADR-0003, ADR-0006). The process and
 * Runtime boundaries are stubbed.
 */

const LOCAL_TRANSCRIPTION_CONFIG: SnappyRoutingConfig = {
  ...DEFAULT_ROUTING_CONFIG,
  transcription: { provider: "local", modelSlot: "large-v3-turbo" },
};

class FakeChildRuntimeGateway implements ChildRuntimeGateway {
  async start(_runtimeId: ChildRuntimeId): Promise<void> {}
  async stop(_runtimeId: ChildRuntimeId): Promise<void> {}
  async isHealthy(_runtimeId: ChildRuntimeId): Promise<boolean> {
    return true;
  }
}

const serversToClose: Server[] = [];
afterEach(async () => {
  while (serversToClose.length > 0) {
    await new Promise<void>((resolve) => serversToClose.pop()!.close(() => resolve()));
  }
});

async function boot(options: {
  supervisor: ChildRuntimeSupervisor;
  whisperProvisioned: boolean;
}): Promise<string> {
  const config: SidecarConfig = { port: 0 };
  const isLocalTranscriptionReady = () =>
    options.whisperProvisioned && options.supervisor.isReady("whisper");

  const handleTranscribe = createLocalTranscriptionProvider({
    isRuntimeReady: isLocalTranscriptionReady,
    transcribe: async () => ({ text: "recognized text" }),
  });
  const reportStatus = createStatusReporter({
    getRoutingConfig: () => LOCAL_TRANSCRIPTION_CONFIG,
    config,
    isLocalSpeechReady: () => false,
    isLocalTranscriptionReady,
  });
  const stub = () => Promise.resolve(new Response("{}", { status: 200 }));
  const handlers: EndpointContractHandlers = {
    handleChat: stub,
    handleTextToSpeech: stub,
    handleTranscribeToken: stub,
    handleTranscribe,
    reportStatus,
    startProvisioning: stub,
    reportProvisioningStatus: stub,
    cancelProvisioning: stub,
  };
  const server = createSidecarServer(handlers);
  serversToClose.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("local Transcription readiness", () => {
  it("reports not ready and 503s /transcribe until the whisper Runtime is up and provisioned", async () => {
    const supervisor = new ChildRuntimeSupervisor(new FakeChildRuntimeGateway());
    // Provisioned but the child process hasn't been started yet.
    const baseURL = await boot({ supervisor, whisperProvisioned: true });

    const status = (await (await fetch(`${baseURL}/status`)).json()) as StatusReport;
    expect(status.transcription).toMatchObject({ provider: "local", ready: false });

    const transcribeResponse = await fetch(`${baseURL}/transcribe`, {
      method: "POST",
      body: new Uint8Array([1, 2, 3]),
    });
    expect(transcribeResponse.status).toBe(503);
  });

  it("reports ready and transcribes once the whisper Runtime is reconciled healthy", async () => {
    const supervisor = new ChildRuntimeSupervisor(new FakeChildRuntimeGateway());
    const baseURL = await boot({ supervisor, whisperProvisioned: true });

    // Selecting local Transcription starts the whisper child Runtime.
    await supervisor.reconcile(new Set<ChildRuntimeId>(["whisper"]));

    const status = (await (await fetch(`${baseURL}/status`)).json()) as StatusReport;
    expect(status.transcription).toEqual({ provider: "local", ready: true });

    const transcribeResponse = await fetch(`${baseURL}/transcribe`, {
      method: "POST",
      body: new Uint8Array([1, 2, 3]),
    });
    expect(transcribeResponse.status).toBe(200);
    expect(((await transcribeResponse.json()) as { text: string }).text).toBe("recognized text");
  });

  it("stays not ready when the Runtime is healthy but the weights are not provisioned", async () => {
    const supervisor = new ChildRuntimeSupervisor(new FakeChildRuntimeGateway());
    await supervisor.reconcile(new Set<ChildRuntimeId>(["whisper"]));
    // Runtime healthy, but weights absent.
    const baseURL = await boot({ supervisor, whisperProvisioned: false });

    const status = (await (await fetch(`${baseURL}/status`)).json()) as StatusReport;
    expect(status.transcription.ready).toBe(false);
  });
});
