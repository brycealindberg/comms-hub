import {
  MSGSCHEMA_VERSION,
  type AdapterCapabilities,
  type AdapterHealth,
  type AdapterManifest,
  type AdapterSendRequest,
  type AdapterSendResult,
  type AttachmentDownloadContext,
  type AttachmentDownloadResult,
  type BackfillOptions,
  type ChannelAdapter,
  type CommsAttachment,
  type CommsMessage,
  type CommsReaction,
  type FullReadEnvelope,
  type HistoryOptions,
  type InboundEvent,
  type InboundThreadUpsert,
} from "@comms-hub/contracts";
import {
  createHealthSnapshot,
  normalizeEmail,
  normalizePhoneE164,
} from "@comms-hub/adapter-sdk";
import { extractAttributedBodyText, extractMessageText } from "./attributed-body.ts";
import { MessagesFileError, readMessagesFile, type MessagesFileOptions } from "./files.ts";
import { HttpImsgRunner, type HttpRunnerOptions } from "./http.ts";
import {
  CliImsgRunner,
  DEFAULT_IMSG_BINARY,
  extractErrorText,
  isFullDiskAccessError,
  type CliImsgRunnerOptions,
  type ExecFileLike,
  type ExecFileOutput,
  type ImsgAttachment,
  type ImsgChat,
  type ImsgMessage,
  type ImsgReaction,
  type ImsgRunner,
  type ImsgSendParams,
  type ImsgSendResult,
  type ImsgStatus,
} from "./runner.ts";

export type { ConvertFile, MessagesFileOptions } from "./files.ts";
export {
  CliImsgRunner,
  DEFAULT_IMSG_BINARY,
  extractAttributedBodyText,
  extractMessageText,
  isFullDiskAccessError,
  type CliImsgRunnerOptions,
  type ExecFileLike,
  type ExecFileOutput,
  type ImsgAttachment,
  type ImsgChat,
  type ImsgMessage,
  type ImsgRunner,
  type ImsgSendParams,
  type ImsgSendResult,
  type ImsgStatus,
};

export const IMESSAGE_CAPABILITIES: AdapterCapabilities = {
  reply: false,
  react: false,
  edit: false,
  delete: false,
  markRead: false,
  attachments: true,
  voiceNotes: false,
  subject: false,
  threads: true,
  realtime: false,
  groupSend: false,
  startChats: true,
};

export const IMESSAGE_MANIFEST: AdapterManifest = {
  id: "imessage",
  displayName: "iMessage",
  hostAffinity: "mac",
  capabilities: IMESSAGE_CAPABILITIES,
  version: "0.1.0",
};

export type ContactResolver = (
  normalizedHandle: string,
) => Promise<string | null | undefined> | string | null | undefined;

export interface IMessageAdapterOptions extends HttpRunnerOptions {
  readonly backend?: "edge-mac" | "imessage-rs";
  readonly runner?: ImsgRunner;
  readonly imsgBinary?: string;
  readonly accountId?: string;
  readonly allowSends?: boolean;
  readonly allowGroupSends?: boolean;
  readonly chatLimit?: number;
  readonly historyLimit?: number;
  readonly resolveContact?: ContactResolver;
  readonly files?: MessagesFileOptions;
  readonly now?: () => number;
}

const PREFIX_RE = /^(?:imessage|sms|rcs|tel|mailto):/i;
const PHONE_CHARS_RE = /^[+\d().\-\s]+$/;
const MAX_IDEMPOTENCY_CACHE = 1000;
const MAX_REPORTED_REACTIONS = 5000;

export function normalizeIMessageHandle(raw: string): string {
  const trimmed = raw.trim().replace(PREFIX_RE, "").trim();
  if (!trimmed) return "";
  if (trimmed.includes("@")) {
    return normalizeEmail(trimmed);
  }
  const digits = trimmed.replace(/\D/g, "");
  if (PHONE_CHARS_RE.test(trimmed) && (trimmed.startsWith("+") || digits.length >= 7)) {
    return normalizePhoneE164(trimmed);
  }
  return trimmed;
}

interface ParsedCursor {
  readonly ts: number;
  readonly id: string;
}

function encodeCursor(ts: number, id: string): string {
  return `${ts}:${id}`;
}

function parseCursor(cursor: string | null): ParsedCursor | null {
  if (!cursor) return null;
  const trimmed = cursor.trim();
  if (!trimmed) return null;

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const tsPart = Number(trimmed.slice(0, colonIdx));
    const idPart = trimmed.slice(colonIdx + 1);
    if (Number.isFinite(tsPart) && tsPart >= 0) {
      return { ts: tsPart, id: idPart };
    }
  }

  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return { ts: numeric, id: "" };
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return { ts: parsedDate, id: "" };
  }

  return null;
}

function compareMessageIds(a: string, b: string): number {
  const aNum = Number(a);
  const bNum = Number(b);
  if (Number.isFinite(aNum) && Number.isFinite(bNum)) {
    return aNum - bNum;
  }
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isAfterCursor(ts: number, id: string, cursor: ParsedCursor | null): boolean {
  if (!cursor) return true;
  if (ts !== cursor.ts) return ts > cursor.ts;
  if (!cursor.id) return false;
  return compareMessageIds(id, cursor.id) > 0;
}

function parseTimestampMs(raw: string | number | null | undefined, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

const TAPBACKS: Readonly<Record<string, string>> = {
  love: "❤️", like: "👍", dislike: "👎", laugh: "😂", emphasis: "‼️", question: "❓",
};

function mapAttachment(att: ImsgAttachment, messageId: string, index: number): CommsAttachment {
  const externalId =
    att.guid ?? (att.id !== undefined && att.id !== null ? String(att.id) : `${messageId}:att:${index}`);
  // `filename` can be the full path on the Mac.
  const name = (att.transfer_name ?? att.original_name ?? att.filename)?.split("/").pop() || null;
  return {
    id: `imessage:att:${externalId}`,
    externalId,
    name,
    mime: att.mime_type ?? null,
    size: typeof att.total_bytes === "number" ? att.total_bytes : null,
    transcript: null,
    transcriptStatus: "none",
    url: null,
  };
}

type SentId = Pick<Extract<InboundEvent, { kind: "message.upserted" }>, "sentExternalId">;

function sentIdOf(row: ImsgMessage): SentId {
  return row.is_from_me === true && row.guid ? { sentExternalId: row.guid } : {};
}

function deriveIsGroup(chat: ImsgChat): boolean {
  if (typeof chat.is_group === "boolean") return chat.is_group;
  if (typeof chat.guid === "string" && chat.guid.includes(";+;")) return true;
  if (typeof chat.identifier === "string" && chat.identifier.includes(";+;")) return true;
  return (chat.participants?.length ?? 0) > 1;
}

function extractChatParticipants(chat: ImsgChat): string[] {
  const seen = new Set<string>();
  const handles: string[] = [];
  const add = (raw: string | null | undefined): void => {
    if (!raw) return;
    const normalized = normalizeIMessageHandle(raw);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      handles.push(normalized);
    }
  };

  if (Array.isArray(chat.participants)) {
    for (const p of chat.participants) add(p);
  }
  if (handles.length === 0 && chat.identifier && !chat.identifier.includes(";+;")) {
    add(chat.identifier);
  }
  return handles;
}

function extractDirectChatHandle(chat: ImsgChat, participants: readonly string[]): string | null {
  if (participants.length === 1) return participants[0] ?? null;
  if (chat.identifier && !chat.identifier.includes(";+;")) {
    const normalized = normalizeIMessageHandle(chat.identifier);
    return normalized || null;
  }
  return null;
}

interface PendingItem {
  readonly ts: number;
  readonly externalId: string;
  readonly thread: InboundThreadUpsert;
  readonly message: Omit<CommsMessage, "id" | "threadId">;
  readonly sentId: SentId;
}

export class IMessageAdapter implements ChannelAdapter {
  readonly manifest: AdapterManifest = IMESSAGE_MANIFEST;
  private readonly runner: ImsgRunner;
  private readonly accountId: string;
  private readonly allowSends: boolean;
  private readonly allowGroupSends: boolean;
  private readonly chatLimit: number;
  private readonly historyLimit: number;
  private readonly resolveContact?: ContactResolver;
  private readonly files: MessagesFileOptions;
  readonly downloadAttachment?: ChannelAdapter["downloadAttachment"];
  private readonly now: () => number;

  /** The reactions last reported per message, to notice a tapback added to or taken off an older one. */
  private readonly reported = new Map<string, string>();
  private lastSyncAt: number | null = null;
  private lastError: string | null = null;
  private readonly sentByRequestId = new Map<string, AdapterSendResult>();

  constructor(opts: IMessageAdapterOptions = {}) {
    const rust = opts.backend === "imessage-rs";
    if (rust) this.manifest = {
      ...IMESSAGE_MANIFEST, hostAffinity: "cloud",
      capabilities: { ...IMESSAGE_CAPABILITIES, groupSend: !!opts.allowGroupSends, attachments: false, startChats: false },
    };
    this.runner = opts.runner ?? (rust ? new HttpImsgRunner(opts)
      : new CliImsgRunner({ binaryPath: opts.imsgBinary ?? DEFAULT_IMSG_BINARY }));
    this.accountId = opts.accountId ?? "mac-local";
    this.allowSends = opts.allowSends ?? false;
    this.allowGroupSends = opts.allowGroupSends ?? false;
    this.chatLimit = opts.chatLimit ?? 50;
    this.historyLimit = opts.historyLimit ?? 50;
    this.resolveContact = opts.resolveContact;
    this.files = opts.files ?? {};
    if (!rust) this.downloadAttachment = (...args) => this.readFile(...args);
    this.now = opts.now ?? Date.now;
  }

  private async lookupContactName(
    handle: string,
    cache: Map<string, string | null>,
  ): Promise<string | null> {
    if (!this.resolveContact || !handle) return null;
    if (cache.has(handle)) return cache.get(handle) ?? null;
    try {
      const resolved = await this.resolveContact(handle);
      const clean = typeof resolved === "string" && resolved.trim().length > 0 ? resolved.trim() : null;
      cache.set(handle, clean);
      return clean;
    } catch {
      cache.set(handle, null);
      return null;
    }
  }

  private async buildThreadUpsert(
    chat: ImsgChat,
    contactCache: Map<string, string | null>,
    fallbackTs?: number,
  ): Promise<InboundThreadUpsert> {
    const externalId = String(chat.id);
    const isGroup = deriveIsGroup(chat);
    const participantHandles = extractChatParticipants(chat);

    let title =
      chat.display_name?.trim() ||
      chat.contact_name?.trim() ||
      chat.name?.trim() ||
      "";

    if (!title && !isGroup) {
      const directHandle = extractDirectChatHandle(chat, participantHandles);
      if (directHandle) {
        title = (await this.lookupContactName(directHandle, contactCache)) ?? directHandle;
      }
    }
    if (!title) {
      title = participantHandles.join(", ") || chat.identifier?.trim() || `Chat ${externalId}`;
    }

    const lastMessageAt =
      chat.last_message_at != null
        ? parseTimestampMs(chat.last_message_at, fallbackTs ?? this.now())
        : fallbackTs;

    return {
      externalId,
      accountId: this.accountId,
      title,
      isGroup,
      participantHandles,
      lastMessageAt,
      unreadCount: typeof chat.unread_count === "number" ? chat.unread_count : undefined,
    };
  }

  private async mapReactions(
    rows: readonly ImsgReaction[] | undefined,
    contactCache: Map<string, string | null>,
  ): Promise<CommsReaction[]> {
    const reactions: CommsReaction[] = [];
    for (const row of rows ?? []) {
      const emoji = row.emoji || TAPBACKS[row.type ?? ""];
      if (!emoji) continue;
      const handle = row.sender ? normalizeIMessageHandle(row.sender) : "";
      reactions.push({
        key: emoji, emoji, ts: parseTimestampMs(row.created_at, 0),
        ...(row.is_from_me === true ? { sender: "Me", senderId: "me" }
          : { sender: (await this.lookupContactName(handle, contactCache)) ?? (handle || "Unknown"), senderId: handle || null }),
      });
    }
    return reactions;
  }

  /** Remembers a message's reactions. False when these were already reported. */
  private noteReactions(messageId: string, reactions: readonly CommsReaction[]): boolean {
    const now = reactions.map((r) => `${r.senderId} ${r.key}`).sort().join("\n");
    if (this.reported.get(messageId) === now) return false;
    this.reported.delete(messageId);
    this.reported.set(messageId, now);
    if (this.reported.size > MAX_REPORTED_REACTIONS) {
      for (const oldest of this.reported.keys()) {
        this.reported.delete(oldest);
        break;
      }
    }
    return true;
  }

  private async buildMessagePayload(
    row: ImsgMessage,
    contactCache: Map<string, string | null>,
    page: readonly ImsgMessage[],
  ): Promise<Omit<CommsMessage, "id" | "threadId">> {
    const externalId = String(row.id ?? row.guid ?? "");
    const sentAt = parseTimestampMs(row.created_at, 0);
    const ts = sentAt || this.now();
    const isFromMe = row.is_from_me === true;
    const rawSender = row.sender ? normalizeIMessageHandle(row.sender) : "";

    let sender: string;
    let senderId: string | null;
    if (isFromMe) {
      sender = "me";
      senderId = null;
    } else {
      senderId = rawSender || null;
      const resolvedName = rawSender ? await this.lookupContactName(rawSender, contactCache) : null;
      sender = resolvedName || row.sender_name?.trim() || rawSender || "Unknown";
    }

    const text = extractMessageText(row);
    const attachments: CommsAttachment[] = Array.isArray(row.attachments)
      ? row.attachments.map((att, idx) => mapAttachment(att, externalId, idx))
      : [];

    return {
      externalId,
      channel: "imessage",
      sender,
      senderId,
      isFromMe,
      ts,
      text,
      subject: null,
      replyTo: this.mapReply(row, page),
      edits: [],
      deleted: row.is_deleted === true,
      reactions: await this.mapReactions(row.reactions, contactCache),
      attachments,
      truncated: false,
      more: null,
      extra: row.service || !sentAt
        ? { ...(row.service && { service: row.service }), ...(!sentAt && { undated: true }) } : undefined,
    };
  }

  private mapReply(row: ImsgMessage, page: readonly ImsgMessage[]): CommsMessage["replyTo"] {
    if (!row.thread_originator_guid) return null;
    const target = page.find((other) => other.guid === row.thread_originator_guid);
    return { id: target ? String(target.id ?? target.guid) : null, text: row.reply_to_text ?? null };
  }

  private async readFile(
    attachment: Pick<CommsAttachment, "id" | "externalId" | "name" | "mime">,
    _accountId: string,
    message?: AttachmentDownloadContext,
  ): Promise<AttachmentDownloadResult> {
    if (!message) throw new MessagesFileError("unreadable");
    const rows = await this.runner.getHistory(message.externalThreadId, {
      limit: 100,
      since: new Date(message.ts - 2_000).toISOString(),
      until: new Date(message.ts + 2_000).toISOString(),
      attachments: true,
    });
    const row = rows.find((r) => String(r.id ?? r.guid ?? "") === message.externalMessageId);
    const file = row?.attachments?.find(
      (att, index) => mapAttachment(att, message.externalMessageId, index).externalId === attachment.externalId,
    );
    if (!file) throw new MessagesFileError("not_on_device");
    return readMessagesFile(file, attachment, message.maxBytes, this.files);
  }

  async health(): Promise<AdapterHealth> {
    try {
      const status = await this.runner.status();
      const fdaMissing =
        status.fullDiskAccess === false ||
        (status.error ? isFullDiskAccessError(status.error) : false);

      if (!status.ok || fdaMissing) {
        const errorText =
          status.error ??
          (fdaMissing
            ? "macOS Full Disk Access is required to read Messages chat.db"
            : "imsg runtime is unavailable");
        this.lastError = errorText;
        return createHealthSnapshot(this.manifest, {
          status: "offline",
          allowSends: this.allowSends,
          allowGroupSends: this.allowGroupSends,
          lastSyncAt: this.lastSyncAt,
          lastError: errorText,
          details: {
            fullDiskAccess: !fdaMissing,
            version: status.version ?? null,
            sip: status.sip ?? null,
            advancedFeatures: Boolean(status.advanced_features),
          },
        });
      }

      return createHealthSnapshot(this.manifest, {
        status: "connected",
        allowSends: this.allowSends,
        allowGroupSends: this.allowGroupSends,
        lastSyncAt: this.lastSyncAt,
        lastError: this.lastError,
        details: {
          accountId: this.accountId,
          fullDiskAccess: true,
          version: status.version ?? null,
          sip: status.sip ?? null,
          advancedFeatures: Boolean(status.advanced_features),
        },
      });
    } catch (err) {
      const errorText = extractErrorText(err);
      const fdaMissing = isFullDiskAccessError(err);
      this.lastError = errorText;
      return createHealthSnapshot(this.manifest, {
        status: "offline",
        allowSends: this.allowSends,
        allowGroupSends: this.allowGroupSends,
        lastSyncAt: this.lastSyncAt,
        lastError: errorText,
        details: {
          fullDiskAccess: !fdaMissing,
        },
      });
    }
  }

  async *syncSince(cursor: string | null): AsyncIterable<InboundEvent> {
    const parsedCursor = parseCursor(cursor);
    const contactCache = new Map<string, string | null>();

    const pending: PendingItem[] = [];
    const older: { readonly chatId: string; readonly message: PendingItem["message"] }[] = [];

    try {
      // On the Mac older rows are read too: a tapback changes a message that was already sent.
      const sinceIso = this.manifest.hostAffinity === "cloud" && parsedCursor && parsedCursor.ts > 0
        ? new Date(Math.max(0, parsedCursor.ts - 1000)).toISOString() : undefined;
      const chats = await this.runner.listChats({ limit: this.chatLimit });
      for (const chat of chats) {
        if (parsedCursor && parsedCursor.ts > 0 && chat.last_message_at != null) {
          const chatLastTs = parseTimestampMs(chat.last_message_at, 0);
          if (chatLastTs > 0 && chatLastTs < parsedCursor.ts - 60_000) {
            continue;
          }
        }
        const chatId = String(chat.id);
        const rows = await this.runner.getHistory(chatId, {
          limit: this.historyLimit,
          since: sinceIso,
          attachments: true,
        });

        let newestRowTs: number | undefined;
        for (const row of rows) {
          const ts = parseTimestampMs(row.created_at, this.now());
          if (newestRowTs === undefined || ts > newestRowTs) newestRowTs = ts;
        }

        const thread = await this.buildThreadUpsert(chat, contactCache, newestRowTs);

        for (const row of rows) {
          const message = await this.buildMessagePayload(row, contactCache, rows);
          if (!isAfterCursor(message.ts, message.externalId, parsedCursor)) {
            older.push({ chatId, message });
            continue;
          }
          pending.push({
            ts: message.ts,
            externalId: message.externalId,
            thread,
            message,
            sentId: sentIdOf(row),
          });
        }
      }

      pending.sort((a, b) => {
        if (a.ts !== b.ts) return a.ts - b.ts;
        return compareMessageIds(a.externalId, b.externalId);
      });

      for (const item of pending) {
        this.noteReactions(item.externalId, item.message.reactions);
        yield {
          kind: "message.upserted",
          channel: "imessage",
          accountId: this.accountId,
          thread: item.thread,
          message: item.message,
          ...item.sentId,
          cursor: encodeCursor(item.ts, item.externalId),
        };
      }
      for (const { chatId, message } of older) {
        if (!this.noteReactions(message.externalId, message.reactions)) continue;
        yield {
          kind: "message.reactions", channel: "imessage", accountId: this.accountId,
          externalThreadId: chatId, externalMessageId: message.externalId, reactions: message.reactions,
        };
      }

      this.lastSyncAt = this.now();
      this.lastError = null;
    } catch (err) {
      this.lastError = extractErrorText(err);
      throw err;
    }
  }

  async *backfill(opts: BackfillOptions = {}): AsyncIterable<InboundEvent> {
    const maxChats =
      typeof opts.maxThreads === "number" && opts.maxThreads > 0
        ? Math.min(10_000, Math.floor(opts.maxThreads))
        : 10_000;
    const pageSize = Math.max(1, Math.min(1000, Math.floor(opts.pageSize ?? 1000)));
    const maxPages = Math.max(1, Math.floor(opts.maxPagesPerThread ?? 100));
    const skipThreads =
      typeof opts.skipThreads === "number" && Number.isFinite(opts.skipThreads) && opts.skipThreads > 0
        ? Math.min(10_000, Math.floor(opts.skipThreads))
        : 0;
    const contactCache = new Map<string, string | null>();

    let threadsProcessed = 0;
    let threadsSkipped = 0;
    let messagesEmitted = 0;

    try {
      const listed = await this.runner.listChats({ limit: skipThreads + maxChats });
      const chats = listed.slice(skipThreads, skipThreads + maxChats);
      if (skipThreads > 0) {
        threadsSkipped = Math.min(skipThreads, listed.length);
        opts.onProgress?.({
          channel: "imessage",
          threadsProcessed,
          threadsSkipped,
          messagesEmitted,
          detail: `resume: skipped first ${threadsSkipped} of ${listed.length} chats`,
        });
      }
      for (const chat of chats) {
        const chatId = String(chat.id);
        const seenIds = new Set<string>();
        let untilIso: string | undefined;
        let prevOldestTs = Number.POSITIVE_INFINITY;
        let chatNewestTs: number | undefined;
        let emittedForChat = 0;

        for (let page = 0; page < maxPages; page++) {
          const rows = await this.runner.getHistory(chatId, {
            limit: pageSize,
            until: untilIso,
            attachments: true,
          });
          if (rows.length === 0) break;

          const batch: Pick<PendingItem, "message" | "sentId">[] = [];
          let oldestTsInPage = Number.POSITIVE_INFINITY;

          for (const row of rows) {
            const payload = await this.buildMessagePayload(row, contactCache, rows);
            if (payload.ts > 0 && payload.ts < oldestTsInPage) {
              oldestTsInPage = payload.ts;
            }
            if (chatNewestTs === undefined || payload.ts > chatNewestTs) {
              chatNewestTs = payload.ts;
            }
            if (!payload.externalId || seenIds.has(payload.externalId)) {
              continue;
            }
            seenIds.add(payload.externalId);
            batch.push({ message: payload, sentId: sentIdOf(row) });
          }

          if (batch.length === 0) break;

          batch.sort(({ message: a }, { message: b }) => {
            if (a.ts !== b.ts) return a.ts - b.ts;
            return compareMessageIds(a.externalId, b.externalId);
          });

          const thread = await this.buildThreadUpsert(chat, contactCache, chatNewestTs);
          for (const { message, sentId } of batch) {
            messagesEmitted += 1;
            emittedForChat += 1;
            yield {
              kind: "message.upserted",
              channel: "imessage",
              accountId: this.accountId,
              thread,
              message,
              ...sentId,
            };
          }

          if (rows.length < pageSize || !Number.isFinite(oldestTsInPage) || oldestTsInPage >= prevOldestTs) {
            break;
          }
          prevOldestTs = oldestTsInPage;
          untilIso = new Date(Math.max(0, oldestTsInPage - 1)).toISOString();
        }

        if (emittedForChat > 0) {
          threadsProcessed += 1;
        } else {
          threadsSkipped += 1;
        }
        opts.onProgress?.({
          channel: "imessage",
          threadsProcessed,
          threadsSkipped,
          messagesEmitted,
          detail: chat.display_name || chat.identifier || chatId,
        });
      }

      this.lastSyncAt = this.now();
      this.lastError = null;
    } catch (err) {
      this.lastError = extractErrorText(err);
      throw err;
    }
  }

  async fetchThreadHistory(
    externalThreadId: string,
    opts: HistoryOptions = {},
  ): Promise<FullReadEnvelope> {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? this.historyLimit)));
    const contactCache = new Map<string, string | null>();
    const chats = await this.runner.listChats({ limit: Math.max(this.chatLimit, 100) });

    const normalizedQuery = normalizeIMessageHandle(externalThreadId);
    const matchedChat = chats.find((c) => {
      if (String(c.id) === externalThreadId) return true;
      if (c.guid && c.guid === externalThreadId) return true;
      if (c.identifier && normalizeIMessageHandle(c.identifier) === normalizedQuery) return true;
      return false;
    });

    const chatId = matchedChat ? String(matchedChat.id) : externalThreadId;
    const rows = await this.runner.getHistory(chatId, {
      limit: limit + 1,
      until: opts.before ?? undefined,
      attachments: true,
    });

    const truncated = rows.length > limit;
    const boundedRows = truncated ? rows.slice(0, limit) : rows;

    const messages: CommsMessage[] = [];
    for (const row of boundedRows) {
      const payload = await this.buildMessagePayload(row, contactCache, rows);
      messages.push({
        id: `imessage:${payload.externalId}`,
        threadId: `imessage:${chatId}`,
        ...payload,
      });
    }

    messages.sort((a, b) => {
      if (a.ts !== b.ts) return a.ts - b.ts;
      return compareMessageIds(a.externalId, b.externalId);
    });

    const oldest = messages[0];
    const more = truncated && oldest ? new Date(oldest.ts).toISOString() : null;

    const threadUpsert = matchedChat
      ? await this.buildThreadUpsert(matchedChat, contactCache)
      : {
          externalId: chatId,
          accountId: opts.accountId ?? this.accountId,
          title: normalizedQuery || chatId,
          isGroup: false,
          participantHandles: normalizedQuery && !/^\d+$/.test(chatId) ? [normalizedQuery] : [],
        };

    return {
      schema: MSGSCHEMA_VERSION,
      channel: "imessage",
      thread: {
        externalId: threadUpsert.externalId,
        title: threadUpsert.title,
        isGroup: threadUpsert.isGroup,
        accountId: threadUpsert.accountId,
        participantHandles: threadUpsert.participantHandles,
      },
      messages,
      count: messages.length,
      complete: !truncated,
      truncated,
      more,
    };
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResult> {
    if (!this.allowSends) {
      return {
        outcome: "failed_before_send",
        externalMessageId: null,
        error: "iMessage sends are disabled (allowSends=false)",
      };
    }

    if (req.isGroup && !this.allowGroupSends) {
      return {
        outcome: "failed_before_send",
        externalMessageId: null,
        error: "iMessage group sends are disabled (allowGroupSends=false)",
      };
    }

    if (req.voiceNote) {
      return {
        outcome: "failed_before_send",
        externalMessageId: null,
        error: "iMessage adapter does not support voice notes",
      };
    }

    const cached = this.sentByRequestId.get(req.clientRequestId);
    if (cached) {
      return cached;
    }

    const attachments = req.attachments ?? [];
    if (req.text.trim().length === 0 && attachments.length === 0) {
      return {
        outcome: "failed_before_send",
        externalMessageId: null,
        error: "Message text or attachment is required",
      };
    }

    const files = attachments.flatMap((attachment) => attachment.localPath ?? []);
    if (files.length < attachments.length) {
      return {
        outcome: "failed_before_send",
        externalMessageId: null,
        error: "iMessage attachments require a localPath on the Mac edge host",
      };
    }

    const target = req.externalThreadId.trim();
    if (!target) {
      return {
        outcome: "failed_before_send",
        externalMessageId: null,
        error: "externalThreadId is required",
      };
    }

    const useChatId = this.manifest.hostAffinity === "cloud" || /^\d+$/.test(target);
    const sendParams: ImsgSendParams = useChatId
      ? {
          chatId: target,
          text: req.text,
          file: files[0],
          clientRequestId: req.clientRequestId,
        }
      : {
          to: normalizeIMessageHandle(target),
          text: req.text,
          file: files[0],
          clientRequestId: req.clientRequestId,
        };

    try {
      let raw = await this.runner.send(sendParams);
      for (const [index, file] of files.slice(1).entries()) {
        if (raw.outcome !== "sent") break;
        const next = await this.runner.send({
          ...sendParams, text: "", file, clientRequestId: `${req.clientRequestId}:${index + 2}`,
        });
        // The first part is already out, so a later failure can never count as "not sent".
        if (next.outcome !== "sent") {
          raw = { ...raw, outcome: "uncertain", error: `Sent ${index + 1} of ${files.length} files: ${next.error ?? "unknown error"}` };
        }
      }
      const result: AdapterSendResult = {
        outcome: raw.outcome,
        externalMessageId: raw.externalMessageId ?? null,
        ts: raw.ts ?? this.now(),
        error: raw.error ?? null,
      };
      if (result.outcome === "sent") {
        this.rememberSentResult(req.clientRequestId, result);
      }
      return result;
    } catch (err) {
      const msg = extractErrorText(err);
      return {
        outcome: isFullDiskAccessError(err) ? "failed_before_send" : "uncertain",
        externalMessageId: null,
        ts: this.now(),
        error: msg,
      };
    }
  }

  private rememberSentResult(clientRequestId: string, result: AdapterSendResult): void {
    if (this.sentByRequestId.size >= MAX_IDEMPOTENCY_CACHE) {
      const oldestKey = this.sentByRequestId.keys().next().value;
      if (oldestKey !== undefined) {
        this.sentByRequestId.delete(oldestKey);
      }
    }
    this.sentByRequestId.set(clientRequestId, result);
  }
}
