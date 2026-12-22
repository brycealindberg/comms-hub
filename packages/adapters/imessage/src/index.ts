import {
  MSGSCHEMA_VERSION,
  type AdapterCapabilities,
  type AdapterHealth,
  type AdapterManifest,
  type AdapterSendRequest,
  type AdapterSendResult,
  type BackfillOptions,
  type ChannelAdapter,
  type CommsAttachment,
  type CommsMessage,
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
  type ImsgRunner,
  type ImsgSendParams,
  type ImsgSendResult,
  type ImsgStatus,
} from "./runner.ts";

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
  readonly now?: () => number;
}

const PREFIX_RE = /^(?:imessage|sms|rcs|tel|mailto):/i;
const PHONE_CHARS_RE = /^[+\d().\-\s]+$/;
const MAX_IDEMPOTENCY_CACHE = 1000;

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

function mapAttachment(att: ImsgAttachment, messageId: string, index: number): CommsAttachment {
  const externalId =
    att.guid ?? (att.id !== undefined && att.id !== null ? String(att.id) : `${messageId}:att:${index}`);
  const name = att.transfer_name ?? att.original_name ?? att.filename ?? null;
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

export class IMessageAdapter implements ChannelAdapter {
  readonly manifest: AdapterManifest = IMESSAGE_MANIFEST;
  private readonly runner: ImsgRunner;
  private readonly accountId: string;
  private readonly allowSends: boolean;
  private readonly allowGroupSends: boolean;
  private readonly chatLimit: number;
  private readonly historyLimit: number;
  private readonly resolveContact?: ContactResolver;
  private readonly now: () => number;

  private lastSyncAt: number | null = null;
  private lastError: string | null = null;
  private readonly sentByRequestId = new Map<string, AdapterSendResult>();

  constructor(opts: IMessageAdapterOptions = {}) {
    const rust = opts.backend === "imessage-rs";
    if (rust) this.manifest = {
      ...IMESSAGE_MANIFEST, hostAffinity: "cloud",
      capabilities: { ...IMESSAGE_CAPABILITIES, groupSend: !!opts.allowGroupSends, attachments: false },
    };
    this.runner = opts.runner ?? (rust ? new HttpImsgRunner(opts)
      : new CliImsgRunner({ binaryPath: opts.imsgBinary ?? DEFAULT_IMSG_BINARY }));
    this.accountId = opts.accountId ?? "mac-local";
    this.allowSends = opts.allowSends ?? false;
    this.allowGroupSends = opts.allowGroupSends ?? false;
    this.chatLimit = opts.chatLimit ?? 50;
    this.historyLimit = opts.historyLimit ?? 50;
    this.resolveContact = opts.resolveContact;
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

  private async buildMessagePayload(
    row: ImsgMessage,
    contactCache: Map<string, string | null>,
  ): Promise<Omit<CommsMessage, "id" | "threadId">> {
    const externalId = String(row.id ?? row.guid ?? "");
    const ts = parseTimestampMs(row.created_at, this.now());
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
      replyTo: null,
      edits: [],
      deleted: row.is_deleted === true,
      reactions: [],
      attachments,
      truncated: false,
      more: null,
      extra: row.service ? { service: row.service } : undefined,
    };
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
    const sinceIso =
      parsedCursor && parsedCursor.ts > 0
        ? new Date(Math.max(0, parsedCursor.ts - 1000)).toISOString()
        : undefined;

    const contactCache = new Map<string, string | null>();

    interface PendingItem {
      readonly ts: number;
      readonly externalId: string;
      readonly thread: InboundThreadUpsert;
      readonly message: Omit<CommsMessage, "id" | "threadId">;
    }

    const pending: PendingItem[] = [];

    try {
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
          const message = await this.buildMessagePayload(row, contactCache);
          if (!isAfterCursor(message.ts, message.externalId, parsedCursor)) {
            continue;
          }
          pending.push({
            ts: message.ts,
            externalId: message.externalId,
            thread,
            message,
          });
        }
      }

      pending.sort((a, b) => {
        if (a.ts !== b.ts) return a.ts - b.ts;
        return compareMessageIds(a.externalId, b.externalId);
      });

      for (const item of pending) {
        yield {
          kind: "message.upserted",
          channel: "imessage",
          accountId: this.accountId,
          thread: item.thread,
          message: item.message,
          cursor: encodeCursor(item.ts, item.externalId),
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

          const batch: Omit<CommsMessage, "id" | "threadId">[] = [];
          let oldestTsInPage = Number.POSITIVE_INFINITY;

          for (const row of rows) {
            const payload = await this.buildMessagePayload(row, contactCache);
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
            batch.push(payload);
          }

          if (batch.length === 0) break;

          batch.sort((a, b) => {
            if (a.ts !== b.ts) return a.ts - b.ts;
            return compareMessageIds(a.externalId, b.externalId);
          });

          const thread = await this.buildThreadUpsert(chat, contactCache, chatNewestTs);
          for (const message of batch) {
            messagesEmitted += 1;
            emittedForChat += 1;
            yield {
              kind: "message.upserted",
              channel: "imessage",
              accountId: this.accountId,
              thread,
              message,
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
      const payload = await this.buildMessagePayload(row, contactCache);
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

    let filePath: string | undefined;
    if (attachments.length > 0) {
      const firstAttachment = attachments[0]!;
      if (!firstAttachment.localPath) {
        return {
          outcome: "failed_before_send",
          externalMessageId: null,
          error: "iMessage attachments require a localPath on the Mac edge host",
        };
      }
      filePath = firstAttachment.localPath;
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
          file: filePath,
          clientRequestId: req.clientRequestId,
        }
      : {
          to: normalizeIMessageHandle(target),
          text: req.text,
          file: filePath,
          clientRequestId: req.clientRequestId,
        };

    try {
      const raw = await this.runner.send(sendParams);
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
