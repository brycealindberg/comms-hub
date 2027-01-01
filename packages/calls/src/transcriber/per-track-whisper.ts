import type { CallTranscriber, Recording, Segment, SpeakerTranscript, Transcript } from "../contracts.ts";

export interface WhisperOptions {
  endpoint: string;
  model?: string;
  apiKey?: string;
  fetch?: typeof fetch;
}

function timestamp(seconds: number) {
  const pad = (n: number) => String(Math.floor(n)).padStart(2, "0");
  return "[" + pad(seconds / 60) + ":" + pad(seconds % 60) + "]";
}

export class PerTrackWhisperTranscriber implements CallTranscriber {
  private readonly options: WhisperOptions;
  constructor(options: WhisperOptions) {
    this.options = options;
  }

  async transcribeTrack(track: Recording): Promise<SpeakerTranscript> {
    if (!track.speaker || track.name === "call.ogg") throw new Error("Expected a speaker track");
    const { endpoint, apiKey, model, fetch: send = fetch } = this.options;
    const form = new FormData();
    form.set("file", track.audio, track.name);
    form.set("model", model ?? "whisper-1");
    form.set("response_format", "verbose_json");
    const response = await send(endpoint, {
      method: "POST", body: form, redirect: "error", signal: AbortSignal.timeout(300000),
      headers: apiKey ? { Authorization: "Bearer " + apiKey } : {},
    });
    if (!response.ok) throw new Error("Whisper failed: " + response.status);
    const { segments, text } = await response.json();
    if (segments != null && !Array.isArray(segments)) throw new Error("Invalid Whisper segments");
    const parsed: Segment[] = [];
    for (const { start, end, text } of segments ?? []) {
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start ||
        typeof text !== "string") throw new Error("Invalid Whisper segment");
      if (text.trim()) parsed.push({ start, end, text: text.trim() });
    }
    if (!parsed.length && typeof text === "string" && text.trim()) {
      parsed.push({ start: 0, end: 0, text: text.trim() });
    } else if (segments == null && typeof text !== "string") {
      throw new Error("Missing transcript");
    }
    return { speaker: track.speaker, segments: parsed };
  }

  mergeSpeakerTranscripts(tracks: SpeakerTranscript[]): Transcript {
    const turns = tracks.flatMap(({ speaker, segments }) =>
      segments.map(segment => ({ ...segment, speaker }))).sort((a, b) => a.start - b.start);
    const text = turns.map(turn => timestamp(turn.start) + " " + turn.speaker + ": " + turn.text).join("\n");
    return { turns, text };
  }
}
