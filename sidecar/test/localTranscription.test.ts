import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { createLocalTranscriptionProvider } from "../src/providers/localTranscriptionProvider.js";
import { createSidecarServer, type EndpointContractHandlers } from "../src/server.js";
import type { TranscribeAudio } from "../src/runtimes/whisperTranscription.js";

/**
 * Endpoint Contract tests (Seam 1) for the local Transcription path (ADR-0003).
 * The Provider -> Runtime call (the whisper.cpp child) is stubbed, so `/transcribe`
 * behaviour is exercised without a whisper binary or model weights. This is the
 * record -> POST -> transcript path that diverges from the cloud token path.
 */

const CANNED_AUDIO = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02, 0x03]); // "RIFF.."

const serversToClose: Server[] = [];
afterEach(async () => {
  while (serversToClose.length > 0) {
    await new Promise<void>((resolve) => serversToClose.pop()!.close(() => resolve()));
  }
});

// Boots the real Sidecar server with only the local transcription handler wired;
// the other routes are stubbed since these tests only exercise `/transcribe`.
async function boot(options: {
  isRuntimeReady: () => boolean;
  transcribe: TranscribeAudio;
}): Promise<string> {
  const handleTranscribe = createLocalTranscriptionProvider(options);
  const stub = () => Promise.resolve(new Response("{}", { status: 200 }));
  const handlers: EndpointContractHandlers = {
    handleChat: stub,
    handleTextToSpeech: stub,
    handleTranscribeToken: stub,
    handleTranscribe,
    reportStatus: stub,
    startProvisioning: stub,
    reportProvisioningStatus: stub,
    cancelProvisioning: stub,
  };
  const server = createSidecarServer(handlers);
  serversToClose.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("POST /transcribe (local batch-on-release)", () => {
  it("transcribes the posted clip in one shot and returns the transcript", async () => {
    const receivedAudioLengths: number[] = [];
    const transcribe: TranscribeAudio = async (audio) => {
      receivedAudioLengths.push(audio.byteLength);
      return { text: "hello from whisper" };
    };
    const baseURL = await boot({ isRuntimeReady: () => true, transcribe });

    const response = await fetch(`${baseURL}/transcribe`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: CANNED_AUDIO,
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { text: string };
    expect(body.text).toBe("hello from whisper");
    // The whole clip reached the Runtime exactly once (batch, not streaming).
    expect(receivedAudioLengths).toEqual([CANNED_AUDIO.byteLength]);
  });

  it("returns 503 without calling the Runtime when whisper is not ready", async () => {
    let transcribeCalls = 0;
    const transcribe: TranscribeAudio = async () => {
      transcribeCalls += 1;
      return { text: "" };
    };
    const baseURL = await boot({ isRuntimeReady: () => false, transcribe });

    const response = await fetch(`${baseURL}/transcribe`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: CANNED_AUDIO,
    });

    expect(response.status).toBe(503);
    expect(transcribeCalls).toBe(0);
  });

  it("returns 400 for an empty audio clip", async () => {
    let transcribeCalls = 0;
    const transcribe: TranscribeAudio = async () => {
      transcribeCalls += 1;
      return { text: "" };
    };
    const baseURL = await boot({ isRuntimeReady: () => true, transcribe });

    const response = await fetch(`${baseURL}/transcribe`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array(0),
    });

    expect(response.status).toBe(400);
    expect(transcribeCalls).toBe(0);
  });

  it("returns an empty transcript for silence (valid audio, no speech)", async () => {
    const transcribe: TranscribeAudio = async () => ({ text: "" });
    const baseURL = await boot({ isRuntimeReady: () => true, transcribe });

    const response = await fetch(`${baseURL}/transcribe`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: CANNED_AUDIO,
    });

    expect(response.status).toBe(200);
    expect(((await response.json()) as { text: string }).text).toBe("");
  });
});
