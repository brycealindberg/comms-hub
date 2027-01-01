import type { InboundEvent } from "./adapter.ts";
import type {
  CommsAttachment, CommsMessage, CommsMessageEdit, CommsReaction, CommsReplyRef, TranscriptStatus,
} from "./msgschema.ts";

export const MSGSCHEMA_V1 = "msgschema/1" as const;

export interface KitAttachment {
  readonly id?: string | null;
  readonly name?: string | null;
  readonly mime?: string | null;
  readonly size?: number | null;
  readonly local_path?: string | null;
  readonly transcript?: string | null;
  readonly transcript_status?: TranscriptStatus;
  readonly external_id?: string | null;
  readonly url?: string | null;
}

export interface KitMessage {
  readonly id: string;
  readonly external_id?: string;
  readonly chat_id: string;
  readonly channel: string;
  readonly sender: string;
  readonly sender_id?: string | null;
  readonly is_from_me?: boolean;
  readonly ts: number | null;
  readonly text: string;
  readonly subject?: string | null;
  readonly reply_to?: CommsReplyRef | null;
  readonly edits?: readonly CommsMessageEdit[];
  readonly deleted?: boolean;
  readonly reactions?: readonly {
    key: string; sender: string; sender_id?: string | null; external_id?: string | null; emoji?: string; ts?: number;
  }[];
  readonly attachments?: readonly KitAttachment[];
  readonly truncated?: boolean;
  readonly more?: string | null;
  readonly extra?: CommsMessage["extra"];
  readonly formatted?: CommsMessage["formatted"];
}

function milliseconds(seconds: number): number {
  const ms = Math.round(seconds * 1000);
  if (!Number.isFinite(seconds) || !Number.isSafeInteger(ms)) throw new Error("Invalid epoch seconds");
  return ms;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function required(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Invalid ${name}`);
  return value;
}

/** Kit timestamps use seconds. Preserve null and sub-millisecond values when converting back. */
function toHubTime(ts: number | null) {
  const ms = ts === null ? 0 : milliseconds(ts);
  return { ts: ms, ...(ts !== ms / 1000 && { kitSeconds: ts }) };
}

function toKitTime(value: { ts: number; kitSeconds?: number | null }): number | null {
  const seconds = value.kitSeconds;
  return seconds !== undefined && (seconds === null ? 0 : milliseconds(seconds)) === value.ts
    ? seconds : value.ts / 1000;
}

type BridgedAttachment = CommsAttachment & { localPath?: string | null; kitId?: null };
type BridgedReaction = CommsReaction & { kitSeconds?: number };

/** Convert a full-read message. Local paths are metadata and are never opened or used as URLs. */
export function fromMsgschemaV1(message: KitMessage): CommsMessage {
  const id = required(message.id, "id");
  const threadId = required(message.chat_id, "chat_id");
  const channel = required(message.channel, "channel");
  if (typeof message.text !== "string" || typeof message.sender !== "string") throw new Error("Invalid sender or text");
  if (message.truncated && !message.more) throw new Error("Truncated message without more");
  for (const flag of [message.is_from_me, message.deleted, message.truncated]) {
    if (flag !== undefined && typeof flag !== "boolean") throw new Error("Invalid message flag");
  }
  return {
    id, externalId: message.external_id ?? id, threadId, channel,
    sender: message.sender, senderId: message.sender_id, isFromMe: message.is_from_me ?? false,
    ...toHubTime(message.ts), text: message.text, subject: message.subject, replyTo: message.reply_to,
    edits: (message.edits ?? []).map(edit => ({
      text: edit.text, ...(edit.ts === null ? { ts: null } : toHubTime(edit.ts)),
    })),
    deleted: message.deleted ?? false,
    reactions: (message.reactions ?? []).map(({ sender_id, external_id, ts, ...reaction }) => ({
      ...reaction, senderId: sender_id, externalId: external_id, ...(ts !== undefined && toHubTime(ts)),
    })),
    attachments: (message.attachments ?? []).map(({ id: fileId, local_path, transcript_status, external_id, ...file }, i) => ({
      ...file, id: fileId ?? JSON.stringify([channel, threadId, id, i]), externalId: external_id,
      ...(fileId == null && { kitId: null }), localPath: local_path, transcriptStatus: transcript_status ?? "none",
    })),
    truncated: message.truncated ?? false, more: message.more, extra: message.extra, formatted: message.formatted,
  };
}

export function toMsgschemaV1(message: CommsMessage): KitMessage {
  return {
    id: message.id, ...(message.externalId !== message.id && { external_id: message.externalId }),
    chat_id: message.threadId, channel: message.channel, sender: message.sender, sender_id: message.senderId,
    is_from_me: message.isFromMe, ts: toKitTime(message), text: message.text, subject: message.subject,
    reply_to: message.replyTo,
    edits: message.edits.map(edit => ({ text: edit.text, ts: edit.ts === null ? null : toKitTime({ ...edit, ts: edit.ts }) })),
    deleted: message.deleted,
    reactions: message.reactions.map((reaction: BridgedReaction) => ({
      key: reaction.key, sender: reaction.sender, sender_id: reaction.senderId, external_id: reaction.externalId,
      emoji: reaction.emoji, ...(reaction.ts !== undefined && { ts: toKitTime({ ...reaction, ts: reaction.ts })! }),
    })),
    attachments: message.attachments.map((file: BridgedAttachment) => ({
      id: file.kitId === null ? null : file.id, external_id: file.externalId, name: file.name, mime: file.mime,
      size: file.size, local_path: file.localPath, transcript: file.transcript, transcript_status: file.transcriptStatus,
      url: file.url,
    })),
    truncated: message.truncated, more: message.more, extra: message.extra, formatted: message.formatted,
  };
}

function* readKitRow(row: unknown, accountId: string): Generator<InboundEvent> {
  if (!record(row)) throw new Error("Expected an object");
  if (row.schema !== undefined && row.schema !== MSGSCHEMA_V1) throw new Error("Unsupported archive schema");
  if (typeof row.body === "string" && !row.chat_id) {
    yield* readKitRow(JSON.parse(row.body), accountId);
    return;
  }
  const rooms = row.rooms ?? [row];
  if (!Array.isArray(rooms)) throw new Error("Invalid rooms");
  for (const room of rooms) {
    if (!record(room)) throw new Error("Invalid room");
    const chat = record(room.chat) ? room.chat : {};
    const messages = "messages" in room ? room.messages : [room];
    if (!Array.isArray(messages)) throw new Error("Invalid messages");
    for (const raw of messages) {
      if (!record(raw)) throw new Error("Invalid message");
      const { id, threadId, ...message } = fromMsgschemaV1(raw as unknown as KitMessage);
      if (row.channel !== undefined && message.channel !== row.channel) throw new Error("Channel mismatch");
      const title = typeof chat.label === "string" ? chat.label : threadId;
      yield {
        kind: "message.upserted", channel: message.channel, accountId,
        thread: { externalId: threadId, accountId, title, isGroup: chat.is_group === true, participantHandles: [] },
        message: {
          ...message,
          attachments: message.attachments.map((file, index) => ({
            ...file, externalId: file.externalId ?? file.id, id: JSON.stringify(["kit", message.channel, accountId, threadId, id, index]),
          })),
        },
      };
    }
  }
}

/** Convert JSONL lines (messages, full reads or multi-room reads) to Hub ingestion events, without network or storage access. */
export function* importKitArchive(lines: Iterable<string>, accountId: string): Generator<InboundEvent> {
  required(accountId, "accountId");
  let number = 0;
  for (const line of lines) {
    number++;
    if (!line.trim()) continue;
    try {
      yield* readKitRow(JSON.parse(line), accountId);
    } catch (error) {
      const problem = error instanceof SyntaxError ? "Invalid JSON" : error instanceof Error ? error.message : "Invalid record";
      throw new Error(`CommsKit archive line ${number}: ${problem}`, { cause: error });
    }
  }
}
