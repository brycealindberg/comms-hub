import assert from "node:assert/strict";
import test from "node:test";
import { createVoiceProviders } from "../src/index.ts";

const clip = Uint8Array.of(0, 3, 5, 255);

test("no drivers are active by default or for explicitly disabled providers", () => {
  assert.deepEqual(createVoiceProviders({}), {});
  assert.deepEqual(createVoiceProviders({ tts: { provider: "none" }, stt: { provider: "none" } }), {});
});

test("custom TTS sends the exact script and options and preserves preview bytes and metadata", async () => {
  const { tts } = createVoiceProviders({
    tts: { provider: "http-custom", ttsUrl: "https://example.test/tts", apiKeyEnv: "KEY", voiceIdEnv: "VOICE" },
  }, { KEY: "fixture", VOICE: "sample" }, async (url, init) => {
    assert.equal(url, "https://example.test/tts");
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture");
    assert.deepEqual(JSON.parse(String(init.body)), { text: "hello ", voiceId: "sample", expressive: true, format: "ogg-opus" });
    return new Response(clip, { headers: {
      "content-type": "audio/ogg; codecs=opus", "x-duration-ms": "640", "x-waveform": "[2,6]",
    } });
  });
  assert.deepEqual(await tts!.synthesize("hello ", { expressive: true }), {
    bytes: clip, mimeType: "audio/ogg", durationMs: 640, waveform: [2, 6],
  });
});

for (const provider of ["elevenlabs", "openai-compatible"] as const) {
  test(`${provider} selects Opus, authenticates and reads duration from the last Ogg page`, async () => {
    const { tts } = createVoiceProviders({ tts: { provider, apiKeyEnv: "KEY" } }, { KEY: "fixture" }, async (url, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body));
      if (provider === "elevenlabs") {
        assert.equal(url, "https://api.elevenlabs.io/v1/text-to-speech/sample%2Fvoice?output_format=opus_48000_64");
        assert.equal(headers.get("xi-api-key"), "fixture");
        assert.equal(body.text, "Hello");
      } else {
        assert.equal(url, "https://api.openai.com/v1/audio/speech");
        assert.equal(headers.get("authorization"), "Bearer fixture");
        assert.equal(body.input, "Hello");
        assert.equal(body.response_format, "opus");
      }
      const page = Buffer.alloc(27);
      page.write("OggS");
      page.writeBigInt64LE(48_000n, 6);
      return new Response(page);
    });
    assert.equal((await tts!.synthesize("Hello", { voiceId: "sample/voice" })).durationMs, 1000);
  });
}

for (const provider of ["http-whisper", "openai-compatible"] as const) {
  test(`${provider} uploads a binary file as multipart and normalizes transcription`, async () => {
    const { stt } = createVoiceProviders({ stt: {
      provider, baseUrl: "https://example.test/v1/", whisperUrl: "https://example.test/whisper",
      apiKeyEnv: "KEY", apiKeyHeader: "X-API-Key",
    } }, { KEY: "fixture" }, async (url, init) => {
      assert.equal(new Headers(init?.headers).get("x-api-key"), "fixture");
      assert.ok(init?.body instanceof FormData);
      const file = init.body.get("file");
      assert.ok(file instanceof File);
      assert.equal(file.name, "voice.ogg");
      assert.deepEqual(new Uint8Array(await file.arrayBuffer()), clip);
      if (provider === "http-whisper") {
        assert.equal(url, "https://example.test/whisper");
        return new Response(" hello ");
      }
      assert.equal(url, "https://example.test/v1/audio/transcriptions");
      assert.equal(init.body.get("model"), "whisper-1");
      return Response.json({ text: "hello", language: "en", duration: 1.5 });
    });
    const result = await stt!.transcribe(clip, { mimeType: "audio/ogg", name: "voice.ogg" });
    assert.equal(result.text, "hello");
    if (provider === "openai-compatible") assert.equal(result.durationMs, 1500);
  });
}

test("missing credentials, failed STT, non-audio and empty responses fail closed", async () => {
  const { tts, stt } = createVoiceProviders({
    tts: { provider: "openai-compatible", apiKeyEnv: "EMPTY" }, stt: { provider: "openai-compatible" },
  }, {}, async () => new Response(null, { status: 503 }));
  await assert.rejects(tts!.synthesize("hello", {}), /key/);
  await assert.rejects(stt!.transcribe(clip, { mimeType: "audio/ogg" }), /503/);
  for (const response of [new Response(null), new Response("invalid"), new Response(null, { status: 429 })]) {
    const providers = createVoiceProviders({ tts: { provider: "openai-compatible" } }, {}, async () => response);
    await assert.rejects(providers.tts!.synthesize("hello", {}), /audio|Empty|429/);
  }
});
