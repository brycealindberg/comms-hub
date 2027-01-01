import { createHash } from "node:crypto";
import { constants, openAsBlob } from "node:fs";
import { lstat, readdir, mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { CallError, type CallTrack, type Recording } from "./contracts.ts";

function directory(root: string, id: string) {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(id)) throw new CallError(404, "Invalid call ID");
  return join(root, id);
}

function safeName(name: string) {
  return /^(call|local|remote|track-[0-9]+)\.ogg$/.test(name);
}

export async function removeAudio(root: string, id: string, names: string[]) {
  const dir = directory(root, id);
  const stat = await lstat(dir).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return;
  if (!stat.isDirectory() || !names.every(safeName)) throw new Error("Invalid recording path");
  for (const name of names) await rm(join(dir, name), { force: true });
}

export async function storedAudio(root: string, id: string, tracks: CallTrack[]): Promise<Recording[]> {
  const dir = directory(root, id);
  if (!(await lstat(dir)).isDirectory() || !tracks.length || (await readdir(dir)).length !== tracks.length) {
    throw new CallError(409, "Recording files changed");
  }
  return Promise.all(tracks.map(async ({ name, size, speaker, startedAtMs }) => {
    if (!safeName(name)) throw new CallError(400, "Invalid track name");
    const path = join(dir, name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size !== size) throw new CallError(409, "Recording file changed");
    return { name, speaker, startedAtMs, audio: await openAsBlob(path, { type: "audio/ogg" }) };
  }));
}

async function digest(audio: Blob) {
  const hash = createHash("sha256");
  for await (const chunk of audio.stream()) hash.update(chunk);
  return hash.digest("hex");
}

export async function persistAudio(root: string, id: string, recordings: Recording[]) {
  const target = directory(root, id);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(root, ".upload-"));
  try {
    for (const { name, audio } of recordings) {
      if (!safeName(name)) throw new CallError(400, "Invalid track name");
      await writeFile(join(staging, name), audio.stream(), { flag: "wx", mode: 0o600 });
    }
    await rename(staging, target);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
    const existing = await storedAudio(root, id, recordings.map(({ name, speaker, audio, startedAtMs = 0 }) =>
      ({ name, speaker, startedAtMs, size: audio.size })));
    for (const [i, track] of existing.entries()) {
      if (await digest(track.audio) !== await digest(recordings[i]!.audio)) {
        throw new CallError(409, "Recording file changed");
      }
    }
  }
}

function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start <= end) return { start, end };
}

export async function streamAudio(root: string, id: string, name: string, range: string | undefined,
  response: ServerResponse) {
  const dir = directory(root, id);
  const missing = new CallError(404, "Recording not found");
  if (!safeName(name) || !(await lstat(dir).catch(() => null))?.isDirectory()) throw missing;
  const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw missing; });
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw missing;
    const { size } = stat;
    const headers = { "Accept-Ranges": "bytes", "Cache-Control": "private, no-store", "Content-Type": "audio/ogg" };
    const part = range === undefined ? undefined : byteRange(range, size);
    if (range !== undefined && !part) {
      response.writeHead(416, { ...headers, "Content-Range": "bytes */" + size, "Content-Length": 0 }).end();
      return;
    }
    if (part) {
      response.writeHead(206, { ...headers, "Content-Length": part.end - part.start + 1,
        "Content-Range": `bytes ${part.start}-${part.end}/${size}` });
    } else {
      response.writeHead(200, { ...headers, "Content-Length": size });
    }
    await pipeline(file.createReadStream(part), response);
  } finally {
    await file.close();
  }
}
