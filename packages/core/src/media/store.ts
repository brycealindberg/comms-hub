import { createVoiceProviders, type SttProvider } from "@comms-hub/voice";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CommsAttachment, TranscriptStatus } from "@comms-hub/contracts";
import type { MediaConfig } from "../config.ts";
import { HubError } from "../errors.ts";
import type { SqliteStore, StoredAttachmentRecord } from "../store/sqliteStore.ts";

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
    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const id = `att_${randomUUID()}`;

    let storagePath: string;
    if (this.isMemory) {
      storagePath = `mem:${sha256}`;
      this.memoryBlobs.set(sha256, Uint8Array.from(input.bytes));
    } else {
      const prefix = sha256.slice(0, 2);
      const bucketDir = join(this.mediaDir, prefix);
      await mkdir(bucketDir, { recursive: true });
      storagePath = join(bucketDir, sha256);
      await writeFile(storagePath, input.bytes);
    }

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
    if (!bytes) return null;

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
