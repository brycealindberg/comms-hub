import { createVoiceProviders, type SttProvider } from "@comms-hub/voice";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CommsAttachment, TranscriptStatus } from "@comms-hub/contracts";
import type { MediaConfig } from "../config.ts";
import { HubError } from "../errors.ts";
import type { SqliteStore, StoredAttachmentRecord } from "../store/sqliteStore.ts";

const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const VALID_MIME_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i;

const BLOCKED_MIMES = new Set<string>([
  "application/x-msdownload",
  "application/x-msdos-program",
  "application/x-dosexec",
  "application/x-sh",
  "application/x-csh",
  "application/x-executable",
]);

export interface SaveAttachmentInput {
  readonly skipTranscription?: boolean;
  readonly bytes: Uint8Array;
  readonly name?: string | null;
  readonly mime?: string | null;
  readonly messageId?: string | null;
  readonly externalId?: string | null;
}

export interface LoadedAttachment {
  readonly attachment: CommsAttachment;
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly name: string;
  readonly localPath?: string;
}

export interface MediaStoreOptions {
  readonly mediaDir: string;
  readonly config: MediaConfig;
  readonly store: SqliteStore;
  readonly fetchImpl?: typeof fetch;
  readonly stt?: SttProvider | null;
}

export function sanitizeFilename(raw: string | null | undefined): string {
  const base = (raw ?? "attachment")
    .replace(/[/\\]/g, "_")
    .replace(/[\r\n\0"]/g, "")
    .trim();
  return base.slice(0, 180) || "attachment";
}

export function normalizeMime(raw: string | null | undefined): string {
  const clean = (raw ?? "application/octet-stream").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!clean || !VALID_MIME_RE.test(clean)) {
    throw new HubError(400, "invalid_mime", `Invalid MIME type: "${raw ?? ""}"`);
  }
  if (BLOCKED_MIMES.has(clean)) {
    throw new HubError(415, "blocked_mime", `MIME type "${clean}" is not permitted`);
  }
  return clean;
}

export class MediaStore {
  private readonly mediaDir: string;
  private readonly isMemory: boolean;
  private readonly config: MediaConfig;
  private readonly store: SqliteStore;
  private readonly stt?: SttProvider;
  private readonly memoryBlobs = new Map<string, Uint8Array>();

  constructor(opts: MediaStoreOptions) {
    this.mediaDir = opts.mediaDir;
    this.isMemory = opts.mediaDir === ":memory:" || opts.mediaDir === "";
    this.config = opts.config;
    this.store = opts.store;
    this.stt = opts.stt === null ? undefined : opts.stt ?? (opts.config.whisperUrl
      ? createVoiceProviders({ stt: { provider: "http-whisper", whisperUrl: opts.config.whisperUrl } }, {}, opts.fetchImpl).stt
      : undefined);
  }

  /** Register the durable mix in place, so playback and the inbox share one retention policy. */
  async registerCallMix(path: string, audio: Blob, externalId: string, transcript: string | null) {
    const hash = createHash("sha256");
    for await (const chunk of audio.stream()) hash.update(chunk);
    const sha256 = hash.digest("hex");
    const mixId = "att_" + createHash("sha256").update(externalId).digest("hex");
    const existing = this.store.getAttachment(mixId) ?? this.store.findCallMix(externalId, path);
    const id = existing?.id ?? mixId;
    const attachment = {
      id, name: "call.ogg", mime: "audio/ogg", size: audio.size, externalId,
      transcript, transcriptStatus: transcript ? "ok" : "off", url: `/api/attachments/${encodeURIComponent(id)}`,
    } satisfies CommsAttachment;
    if (existing?.sha256 === sha256 && existing.storagePath === path && existing.externalId === externalId &&
        existing.transcript === transcript && existing.transcriptStatus === attachment.transcriptStatus) return attachment;
    return this.store.saveAttachment({
      ...attachment, storagePath: path, sha256, messageId: existing?.messageId ?? null, createdAt: Date.now(),
    });
  }

  async saveAttachment(input: SaveAttachmentInput): Promise<CommsAttachment> {
    if (input.bytes.byteLength === 0) {
      throw new HubError(400, "empty_attachment", "Attachment payload cannot be empty");
    }
    if (input.bytes.byteLength > this.config.maxAttachmentBytes) {
      throw new HubError(
        413,
        "attachment_too_large",
        `Attachment size ${input.bytes.byteLength} exceeds max ${this.config.maxAttachmentBytes} bytes`,
      );
    }

    const mime = normalizeMime(input.mime);
    const name = sanitizeFilename(input.name);
    const sha256 = sha256Of(input.bytes);
    const id = `att_${randomUUID()}`;
    const storagePath = await this.writeBlob(sha256, input.bytes);

    const isAudio = mime.startsWith("audio/");
    let transcript: string | null = null;
    let transcriptStatus: TranscriptStatus = isAudio
      ? this.stt && !input.skipTranscription
        ? "pending"
        : "off"
      : "none";

    const record: StoredAttachmentRecord = {
      id,
      messageId: input.messageId ?? null,
      externalId: input.externalId ?? null,
      name,
      mime,
      size: input.bytes.byteLength,
      sha256,
      storagePath,
      transcript,
      transcriptStatus,
      createdAt: Date.now(),
    };
    let saved = this.store.saveAttachment(record);

    if (isAudio && this.stt && !input.skipTranscription) {
      try {
        transcript = (await this.stt.transcribe(input.bytes, { mimeType: mime, name })).text;
        transcriptStatus = "ok";
      } catch {
        transcriptStatus = "unavailable";
      }
      saved = this.store.updateAttachmentTranscript(id, transcript, transcriptStatus) ?? saved;
    }

    return saved;
  }

  /** WARNING: Files with the same content share one path, so a file is put there whole. Someone can be reading it right now. */
  private async writeBlob(sha256: string, bytes: Uint8Array): Promise<string> {
    if (this.isMemory) {
      this.memoryBlobs.set(sha256, Uint8Array.from(bytes));
      return `mem:${sha256}`;
    }
    const bucketDir = join(this.mediaDir, sha256.slice(0, 2));
    await mkdir(bucketDir, { recursive: true });
    const storagePath = join(bucketDir, sha256);
    const partial = `${storagePath}.${randomUUID()}`;
    try {
      await writeFile(partial, bytes);
      await rename(partial, storagePath);
    } catch (err) {
      await rm(partial, { force: true });
      throw err;
    }
    return storagePath;
  }

  /** Keeps the bytes of a file the channel only listed, so opening it again needs no second fetch. */
  async cacheAttachment(id: string, file: { bytes: Uint8Array; name: string; mime: string }): Promise<void> {
    const sha256 = sha256Of(file.bytes);
    this.store.setAttachmentFile(id, {
      name: sanitizeFilename(file.name), mime: normalizeMime(file.mime), size: file.bytes.byteLength, sha256,
      storagePath: await this.writeBlob(sha256, file.bytes),
    });
  }

  /** Null also for a file that is damaged on the disk, so it is fetched again or refused, and never sent. */
  async readAttachment(id: string): Promise<LoadedAttachment | null> {
    const rec = this.store.getAttachment(id);
    if (!rec || !rec.storagePath) return null;

    let bytes: Uint8Array | undefined;
    let localPath: string | undefined;
    if (rec.storagePath.startsWith("mem:")) {
      const hash = rec.storagePath.slice(4);
      bytes = this.memoryBlobs.get(hash);
    } else {
      try {
        const buf = await readFile(rec.storagePath);
        bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        localPath = rec.storagePath;
      } catch {
        return null;
      }
    }
    if (!bytes || (rec.sha256 && sha256Of(bytes) !== rec.sha256)) return null;

    const mime = rec.mime ?? "application/octet-stream";
    const name = sanitizeFilename(rec.name);
    const attachment: CommsAttachment = {
      id: rec.id,
      externalId: rec.externalId,
      name,
      mime,
      size: rec.size ?? bytes.byteLength,
      transcript: rec.transcript,
      transcriptStatus: rec.transcriptStatus,
      url: `/api/attachments/${encodeURIComponent(rec.id)}`,
    };
    return { attachment, bytes, mime, name, localPath };
  }
}
