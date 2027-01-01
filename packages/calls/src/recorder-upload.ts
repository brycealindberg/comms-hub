import { CallError, type Recording } from "./contracts.ts";

export async function parseRecorderUpload(form: FormData, id: string): Promise<Recording[]> {
  const invalid = new CallError(400, "Invalid recorder upload");
  const metadata = form.get("metadata");
  const files = form.getAll("tracks");
  const mix = form.get("mix");
  if (typeof metadata !== "string" || form.getAll("metadata").length !== 1 || !files.length ||
      form.getAll("mix").length !== 1 || !(mix instanceof Blob) || await mix.slice(0, 4).text() !== "OggS") {
    throw invalid;
  }
  let data;
  try { data = JSON.parse(metadata); } catch { throw invalid; }
  if (data?.callId !== id || data.roomName !== id || !Array.isArray(data.tracks) ||
      data.tracks.length !== files.length || (data.mixBytes !== undefined && data.mixBytes !== mix.size)) {
    throw invalid;
  }
  const byName = new Map<string, File>();
  for (const file of files) {
    if (!(file instanceof File) || byName.has(file.name)) throw invalid;
    byName.set(file.name, file);
  }
  const recordings: Recording[] = [];
  for (const track of data.tracks) {
    const audio = byName.get(track?.file);
    if (!audio || await audio.slice(0, 4).text() !== "OggS") throw invalid;
    byName.delete(audio.name);
    const speaker = track.label || track.identity;
    if (typeof speaker !== "string" || !speaker.trim() || !Number.isSafeInteger(track.startedAtMs) ||
        track.startedAtMs < 0 || (track.bytes !== undefined && track.bytes !== audio.size)) throw invalid;
    recordings.push({ name: `track-${recordings.length + 1}.ogg`, audio, speaker, startedAtMs: track.startedAtMs });
  }
  recordings.push({ name: "call.ogg", audio: mix, speaker: null });
  return recordings;
}
