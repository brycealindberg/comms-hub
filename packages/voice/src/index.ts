export interface TtsProvider {
  synthesize(text: string, opts: { voiceId?: string; expressive?: boolean }): Promise<{
    bytes: Uint8Array;
    mimeType: string;
    durationMs: number;
    waveform: number[];
  }>;
}

export interface SttProvider {
  transcribe(bytes: Uint8Array, opts: { mimeType: string; name?: string; language?: string }): Promise<{
    text: string;
    language?: string;
    durationMs?: number;
  }>;
}

interface Endpoint {
  baseUrl?: string;
  apiKeyEnv?: string;
  apiKeyHeader?: string;
  model?: string;
}

export interface VoiceConfig {
  tts?: Endpoint & {
    provider: "none" | "http-custom" | "elevenlabs" | "openai-compatible";
    ttsUrl?: string;
    voiceId?: string;
    voiceIdEnv?: string;
  };
  stt?: Endpoint & {
    provider: "none" | "http-whisper" | "openai-compatible";
    whisperUrl?: string;
  };
  presets?: Array<{
    id: string;
    label: string;
    voiceId?: string;
    voiceIdEnv?: string;
    supportsExpressive: boolean;
  }>;
}

export interface VoiceProviders {
  tts?: TtsProvider;
  stt?: SttProvider;
}

type Env = Readonly<Record<string, string | undefined>>;

export function resolveVoiceId(config: { voiceId?: string; voiceIdEnv?: string }, env: Env) {
  if (!config.voiceIdEnv) return config.voiceId;
  const id = env[config.voiceIdEnv]?.trim();
  if (!id) throw new Error("Missing configured voice ID");
  return id;
}

function headers(cfg: Endpoint, env: Env, defaultHeader = "authorization"): Headers {
  const result = new Headers();
  if (cfg.apiKeyEnv) {
    const key = env[cfg.apiKeyEnv]?.trim();
    if (!key) throw new Error("Missing configured voice provider key");
    const header = cfg.apiKeyHeader ?? defaultHeader;
    result.set(header, header.toLowerCase() === "authorization" ? `Bearer ${key}` : key);
  }
  return result;
}

function apiBase(cfg: Endpoint, defaultHost = "https://api.openai.com"): string {
  return (cfg.baseUrl ?? defaultHost).replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1";
}

// https://www.rfc-editor.org/rfc/rfc7845#section-4
function opusDuration(bytes: Uint8Array): number {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let samples = 0;
  let preSkip = 0;
  for (let i = 0; i + 27 <= data.length && data.toString("ascii", i, i + 4) === "OggS";) {
    const count = data[i + 26]!;
    const start = i + 27 + count;
    if (start > data.length) break;
    const end = start + data.subarray(i + 27, start).reduce((a, b) => a + b, 0);
    if (end > data.length) break;
    if (start + 12 <= end && data.toString("ascii", start, start + 8) === "OpusHead") {
      preSkip = data.readUInt16LE(start + 10);
    }
    const position = data.readBigInt64LE(i + 6);
    if (position >= 0n) samples = Number(position);
    i = end;
  }
  return Math.max(0, Math.round((samples - preSkip) / 48));
}

export function createVoiceProviders(
  config: VoiceConfig,
  env: Env = process.env,
  fetchImpl: typeof fetch = fetch,
): VoiceProviders {
  const providers: VoiceProviders = {};
  const tts = config.tts;
  if (tts && tts.provider !== "none") {
    providers.tts = {
      async synthesize(text, opts) {
        const voiceId = opts.voiceId ?? resolveVoiceId(tts, env);
        const expressive = opts.expressive ?? false;
        const auth = headers(tts, env, tts.provider === "elevenlabs" ? "xi-api-key" : "authorization");
        auth.set("content-type", "application/json");
        let url: string;
        let body: object;
        switch (tts.provider) {
          case "http-custom":
            if (!tts.ttsUrl) throw new Error("Missing ttsUrl");
            url = tts.ttsUrl;
            body = { text, voiceId: voiceId ?? "", expressive, format: "ogg-opus" };
            break;
          case "elevenlabs":
            if (!voiceId) throw new Error("Missing ElevenLabs voice ID");
            url = apiBase(tts, "https://api.elevenlabs.io") +
              `/text-to-speech/${encodeURIComponent(voiceId)}?output_format=opus_48000_64`;
            body = {
              text, model_id: tts.model ?? "eleven_multilingual_v2",
              ...(expressive && { voice_settings: { style: 0.6 } }),
            };
            break;
          case "openai-compatible":
            url = apiBase(tts) + "/audio/speech";
            body = {
              input: text, model: tts.model ?? "gpt-4o-mini-tts", voice: voiceId ?? "alloy",
              response_format: "opus", ...(expressive && { instructions: "Speak expressively." }),
            };
            break;
          default:
            throw new Error("Unsupported TTS provider");
        }
        const res = await fetchImpl(url, {
          method: "POST", headers: auth, body: JSON.stringify(body),
          signal: AbortSignal.timeout(60_000), redirect: "error",
        });
        if (!res.ok) throw new Error(`TTS failed (HTTP ${res.status})`);
        const type = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
        const mimeType = !type || type === "application/octet-stream" ? "audio/ogg" : type;
        if (!mimeType.startsWith("audio/")) throw new Error("Expected an audio response");
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (!bytes.length) throw new Error("Empty TTS response");
        const duration = Number(res.headers.get("x-duration-ms"));
        const waveform: unknown = JSON.parse(res.headers.get("x-waveform") ?? "[]");
        if (!Array.isArray(waveform) || !waveform.every(Number.isFinite)) {
          throw new Error("Invalid TTS waveform");
        }
        return {
          bytes, mimeType, waveform,
          durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : opusDuration(bytes),
        };
      },
    };
  }
  const stt = config.stt;
  if (stt && stt.provider !== "none") {
    providers.stt = {
      async transcribe(bytes, opts) {
        const form = new FormData();
        form.append("file", new Blob([Uint8Array.from(bytes)], { type: opts.mimeType }), opts.name ?? "audio.ogg");
        if (opts.language) form.append("language", opts.language);
        let url: string;
        if (stt.provider === "openai-compatible") {
          url = apiBase(stt) + "/audio/transcriptions";
          form.append("model", stt.model ?? "whisper-1");
        } else if (stt.provider === "http-whisper" && stt.whisperUrl) {
          url = stt.whisperUrl;
          if (stt.model) form.append("model", stt.model);
        } else {
          throw new Error("Missing Whisper endpoint");
        }
        const res = await fetchImpl(url, {
          method: "POST", headers: headers(stt, env), body: form,
          signal: AbortSignal.timeout(60_000), redirect: "error",
        });
        if (!res.ok) throw new Error(`STT failed (HTTP ${res.status})`);
        const result = res.headers.get("content-type")?.includes("json")
          ? await res.json() as { text?: string; transcript?: string; language?: string; duration?: number; durationMs?: number }
          : { text: await res.text() };
        const text = result.text ?? result.transcript;
        if (typeof text !== "string" || !text.trim()) throw new Error("Empty STT response");
        return {
          text: text.trim(), language: result.language,
          durationMs: result.durationMs ?? (result.duration === undefined ? undefined : Math.round(result.duration * 1000)),
        };
      },
    };
  }
  return providers;
}
