import { createHash } from "node:crypto";
import {
  MSGSCHEMA_VERSION,
  type AdapterHealth,
  type AdapterManifest,
  type AdapterSendRequest,
  type AdapterSendResult,
  type AttachmentDownloadResult,
  type ChannelAdapter,
  type CommsAttachment,
  type CommsMessage,
  type FullReadEnvelope,
  type HistoryOptions,
  type InboundEvent,
} from "@comms-hub/contracts";
import { HistoryRequests, pollRooms, RoomCheckpoints, createHealthSnapshot, MatrixAdapter, type MatrixOptions, normalizePhoneE164 } from "@comms-hub/adapter-sdk";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface WhatsAppAdapterConfig {
  readonly shimBaseUrl: string;
  readonly apiKey: string;
  readonly accountId?: string;
  readonly allowSends?: boolean;
  readonly allowGroupSends?: boolean;
  readonly lidMap?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  readonly defaultChatLimit?: number;
  readonly defaultMessageLimit?: number;
  readonly maxAudioBytes?: number;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
}

interface WaShimHealthResponse {
  readonly ok?: boolean;
  readonly portals?: number;
  readonly self?: string;
  readonly sends?: boolean | Readonly<Record<string, unknown>>;
  readonly error?: string;
}

interface WaShimChat {
  readonly jid: string;
  readonly roomId?: string | null;
  readonly name?: string | null;
  readonly lastMessage?: string | null;
  readonly lastTimestamp?: number | null;
  readonly messageCount?: number | null;
  readonly unreadCount?: number | null;
  readonly participants?: readonly string[];
}

interface WaShimContact {
  readonly jid: string;
  readonly name?: string | null;
  readonly source?: "synced" | "message_buffer" | string;
}

interface WaShimAttachment {
  readonly id?: string | null;
  readonly externalId?: string | null;
  readonly name?: string | null;
  readonly fileName?: string | null;
  readonly mime?: string | null;
  readonly mimetype?: string | null;
  readonly mimeType?: string | null;
  readonly downloadUrl?: string | null;
  readonly size?: number | null;
  readonly mediaId?: string | null;
  readonly isVoiceNote?: boolean;
  readonly transcription?: string | null;
  readonly transcript?: string | null;
  readonly url?: string | null;
}

interface WaShimMessage {
  readonly reactions?: readonly { emoji: string; sender: string; senderId: string; ts: number }[];
  readonly from?: string | null;
  readonly sender?: string | null;
  readonly senderId?: string | null;
  readonly fromMe?: boolean;
  readonly body?: string | null;
  readonly text?: string | null;
  readonly formatted_body?: string | null;
  readonly formattedBody?: string | null;
  readonly timestamp?: number | null;
  readonly pushName?: string | null;
  readonly messageId?: string | null;
  readonly eventId?: string | null;
  readonly hasMedia?: boolean;
  readonly isVoiceNote?: boolean;
  readonly mimetype?: string | null;
  readonly mimeType?: string | null;
  readonly downloadUrl?: string | null;
  readonly fileName?: string | null;
  readonly mediaId?: string | null;
  readonly mediaUrl?: string | null;
  readonly mediaSize?: number | null;
  readonly transcription?: string | null;
  readonly transcript?: string | null;
  readonly attachments?: readonly WaShimAttachment[];
  readonly replyToId?: string | null;
  readonly replyToText?: string | null;
  readonly deleted?: boolean;
}

interface WaShimMessagesResponse {
  readonly jid?: string;
  readonly roomId?: string | null;
  readonly name?: string | null;
  readonly messages?: readonly WaShimMessage[];
  readonly hasMore?: boolean;
  readonly nextCursor?: string | null;
}

interface WaShimSendResponse {
  readonly success?: boolean;
  readonly uncertain?: boolean;
  readonly replay?: boolean;
  readonly messageId?: string | null;
  readonly eventId?: string | null;
  readonly jid?: string | null;
  readonly timestamp?: number | null;
  readonly error?: string | null;
}

interface CachedSendEntry {
  readonly payloadHash: string;
  readonly result: AdapterSendResult;
}

const MATRIX_ROOM_ID_RE = /^![A-Za-z0-9._=-]+:[^\s]+$/;
const MATRIX_USER_ID_RE = /^@[^\s:]+:[^\s]+$/;
const PHONE_RE = /^\+?[0-9]{7,20}$/;
const PHONE_SEPARATOR_RE = /[\s()./-]/g;
const DIRECT_JID_LOCAL_RE = /^[0-9]{7,20}$/;
const GROUP_JID_RE = /^[0-9]+(?:-[0-9]+)?@g\.us$/;
const DIRECT_JID_SERVERS = new Set(["s.whatsapp.net", "lid"]);

export function isMatrixRoomId(value: string): boolean {
  return MATRIX_ROOM_ID_RE.test(value.trim());
}

export function isGroupJid(jid: string): boolean {
  return GROUP_JID_RE.test(jid);
}

export function isDirectConversationJid(jid: string): boolean {
  const at = jid.lastIndexOf("@");
  if (at <= 0) return false;
  const local = jid.slice(0, at);
  const server = jid.slice(at + 1).toLowerCase();
  return DIRECT_JID_SERVERS.has(server) && DIRECT_JID_LOCAL_RE.test(local);
}

/**
 * Normalize a WhatsApp target while strictly preserving case-sensitive Matrix
 * `!room:server` IDs and rejecting malformed phone numbers (mirroring wa_jid_policy.py).
 */
export function normalizeWhatsAppJid(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (isMatrixRoomId(trimmed) || MATRIX_USER_ID_RE.test(trimmed)) {
    return trimmed;
  }

  const at = trimmed.lastIndexOf("@");
  if (at > 0) {
    const local = trimmed.slice(0, at);
    const server = trimmed.slice(at + 1);
    if (!local || !server) return "";
    if (server === "g.us") {
      return `${local}@g.us`;
    }
    const lowerServer = server.toLowerCase();
    if (lowerServer === "s.whatsapp.net" || lowerServer === "lid") {
      return `${local}@${lowerServer}`;
    }
    return `${local}@${server}`;
  }

  const stripped = trimmed.replace(PHONE_SEPARATOR_RE, "");
  if (!PHONE_RE.test(stripped)) {
    return "";
  }
  const digits = stripped.startsWith("+") ? stripped.slice(1) : stripped;
  return `${digits}@s.whatsapp.net`;
}

function buildLidLookup(
  source?: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!source) return map;

  const entries: Iterable<readonly [string, string]> =
    source instanceof Map ? source.entries() : Object.entries(source);

  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.trim();
    const value = rawValue.trim();
    if (!key || !value) continue;

    const normalizedHandle = toPhoneHandle(value);
    if (!normalizedHandle) continue;

    map.set(key, normalizedHandle);
    map.set(key.toLowerCase(), normalizedHandle);

    const lidDigits = extractLidDigits(key);
    if (lidDigits) {
      map.set(lidDigits, normalizedHandle);
      map.set(`${lidDigits}@lid`, normalizedHandle);
      map.set(`lid-${lidDigits}`, normalizedHandle);
    }
  }
  return map;
}

function extractLidDigits(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.toLowerCase().endsWith("@lid")) {
    const local = trimmed.slice(0, -4);
    return /^[0-9]+$/.test(local) ? local : null;
  }
  if (trimmed.toLowerCase().startsWith("lid-")) {
    const local = trimmed.slice(4);
    return /^[0-9]+$/.test(local) ? local : null;
  }
  if (/^[0-9]{7,20}$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function toPhoneHandle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.toLowerCase().endsWith("@s.whatsapp.net")) {
    const local = trimmed.slice(0, -"@s.whatsapp.net".length);
    return normalizePhoneE164(`+${local}`);
  }
  if (/^\+?[0-9\s()./-]{7,20}$/.test(trimmed)) {
    return normalizePhoneE164(trimmed);
  }
  return trimmed;
}

/**
 * Map a WhatsApp JID, LID (`<digits>@lid` or `lid-<digits>`), or Matrix room ID
 * into a canonical participant handle. Matrix `!room:server` IDs keep exact case.
 */
export function resolveWhatsAppHandle(
  raw: string,
  lidMap?: ReadonlyMap<string, string>,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (isMatrixRoomId(trimmed)) return trimmed;

  if (lidMap) {
    const direct = lidMap.get(trimmed) ?? lidMap.get(trimmed.toLowerCase());
    if (direct) return direct;
    const lidDigits = extractLidDigits(trimmed);
    if (lidDigits) {
      const mapped =
        lidMap.get(lidDigits) ??
        lidMap.get(`${lidDigits}@lid`) ??
        lidMap.get(`lid-${lidDigits}`);
      if (mapped) return mapped;
    }
  }

  const normalized = normalizeWhatsAppJid(trimmed);
  if (!normalized) return trimmed;
  if (normalized.endsWith("@s.whatsapp.net")) {
    const digits = normalized.slice(0, -"@s.whatsapp.net".length);
    return normalizePhoneE164(`+${digits}`);
  }
  return normalized;
}

function toEpochMs(raw: number | null | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
  return raw < 1_000_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
}

function extractFullMessageBody(raw: WaShimMessage): string {
  if (typeof raw.body === "string" && raw.body.length > 0) {
    return raw.body;
  }
  if (typeof raw.text === "string" && raw.text.length > 0) {
    return raw.text;
  }
  if (typeof raw.body === "string") {
    return raw.body;
  }
  if (typeof raw.text === "string") {
    return raw.text;
  }
  return "";
}

function mapWhatsAppAttachments(
  raw: WaShimMessage,
  externalMessageId: string,
): CommsAttachment[] {
  const nested = Array.isArray(raw.attachments) && raw.attachments.length ? raw.attachments : undefined;
  if (!nested && !raw.hasMedia && !raw.isVoiceNote) return [];

  // The shim can put single-file metadata on the message or the attachment.
  const parent = !nested || nested.length === 1 ? raw : undefined;
  const attachments: readonly WaShimAttachment[] = nested ?? [{}];
  return attachments.filter(Boolean).map((att, index) => {
    const isVoice = att.isVoiceNote ?? parent?.isVoiceNote ?? false;
    const mimeType = att.mimeType ?? att.mime ?? att.mimetype ?? parent?.mimeType ?? parent?.mimetype;
    const type = mimeType?.trim().toLowerCase();
    const mime = isVoice && (!type || type === "application/octet-stream") ? "audio/ogg" : type || null;
    const url = att.downloadUrl ?? att.url ?? parent?.downloadUrl ?? parent?.mediaUrl ?? null;
    const transcript = att.transcript?.trim() || att.transcription?.trim() ||
      parent?.transcript?.trim() || parent?.transcription?.trim() || null;
    const externalId = att.externalId ?? att.mediaId ?? parent?.mediaId ?? att.id ??
      `${externalMessageId}:${nested ? "att" : "media"}:${index}`;
    return {
      id: att.id ?? externalId,
      externalId,
      name: att.name ?? att.fileName ?? parent?.fileName ?? (isVoice ? "voice-note.ogg" : null),
      mime,
      size: att.size ?? parent?.mediaSize ?? null,
      transcript,
      transcriptStatus: transcript ? "ok" : isVoice || mime?.startsWith("audio/") ? "pending" : "none",
      url,
      ...(isVoice && { isVoiceNote: true, mimeType: mimeType || mime, downloadUrl: url }),
    };
  });
}

function buildSendPayload(req: AdapterSendRequest, target: string, isGroup: boolean) {
  const hash = createHash("sha256").update(JSON.stringify({ target, text: req.text, isGroup }));
  if (req.kind !== "voice") {
    return {
      endpoint: isGroup ? "/messages/send-group" : "/messages/send",
      payloadHash: hash.digest("hex"),
      body: JSON.stringify({ to: target, message: req.text, idempotencyKey: req.clientRequestId }),
    };
  }

  if (!(req.audioBytes instanceof Uint8Array) || !req.audioBytes.byteLength) {
    throw new Error("WhatsApp voice memo requires non-empty audioBytes");
  }
  const mime = req.audioMimeType?.trim() || "audio/ogg; codecs=opus";
  const fields: Record<string, string> = {
    [isMatrixRoomId(target) ? "roomId" : "chatId"]: target,
    voiceMemo: "true",
    ptt: "true",
    durationMs: String(req.durationMs ?? 0),
    expressive: String(req.expressive ?? false),
    clientRequestId: req.clientRequestId,
  };
  if (req.waveform) fields.waveform = JSON.stringify(req.waveform);
  if (req.replyToExternalId) fields.replyToExternalId = req.replyToExternalId;

  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  const audio = new Blob([Uint8Array.from(req.audioBytes)], { type: mime });
  body.set("audio", audio, "voice-note.ogg");
  return {
    endpoint: isGroup ? "/messages/send-voice-group" : "/messages/send-voice",
    payloadHash: hash.update(JSON.stringify({ mime, fields })).update(req.audioBytes).digest("hex"),
    body,
  };
}

function parseErrorText(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object" && "error" in payload) {
    const err = (payload as { error?: unknown }).error;
    if (typeof err === "string" && err.trim().length > 0) {
      return err.trim();
    }
  }
  return fallback;
}

export class WhatsAppAdapter implements ChannelAdapter {
  readonly manifest: AdapterManifest;
  private readonly shimBaseUrl: string;
  private readonly apiKey: string;
  private readonly accountId: string;
  private readonly allowSends: boolean;
  private readonly allowGroupSends: boolean;
  private readonly lidMap: Map<string, string>;
  private readonly defaultChatLimit: number;
  private readonly defaultMessageLimit: number;
  private readonly maxAudioBytes: number;
  private readonly historyRequests = new HistoryRequests();
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly idempotencyCache = new Map<string, CachedSendEntry>();
  private readonly lastChatMeta = new Map<string, { messageCount: number | null; lastMessage: string | null }>();
  private failedRooms = 0;
  private lastSyncAt: number | null = null;
  private lastError: string | null = null;

  constructor(config: WhatsAppAdapterConfig) {
    this.shimBaseUrl = config.shimBaseUrl.trim().replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.accountId = config.accountId?.trim() || "default";
    this.allowSends = config.allowSends ?? false;
    this.allowGroupSends = config.allowGroupSends ?? false;
    this.lidMap = buildLidLookup(config.lidMap);
    this.defaultChatLimit = Math.max(1, config.defaultChatLimit ?? 100);
    this.defaultMessageLimit = Math.max(1, config.defaultMessageLimit ?? 50);
    this.maxAudioBytes = config.maxAudioBytes ?? 25 * 1024 * 1024;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.now = config.now ?? (() => Date.now());

    this.manifest = {
      id: "whatsapp",
      displayName: "WhatsApp",
      hostAffinity: "cloud",
      version: "0.2.0",
      capabilities: {
        reply: false,
        react: false,
        edit: false,
        delete: false,
        markRead: false,
        attachments: false,
        voiceNotes: true,
        subject: false,
        threads: false,
        realtime: false,
        groupSend: true,
      },
    };
  }

  private headers(includeJsonContentType = false): Record<string, string> {
    const out: Record<string, string> = {};
    if (this.apiKey) {
      out["X-API-Key"] = this.apiKey;
    }
    if (includeJsonContentType) {
      out["Content-Type"] = "application/json";
    }
    return out;
  }

  private resolveParticipantHandles(chat: WaShimChat, normalizedThreadId: string): string[] {
    const handles = new Set<string>();
    if (Array.isArray(chat.participants)) {
      for (const p of chat.participants) {
        const resolved = resolveWhatsAppHandle(p, this.lidMap);
        if (resolved) handles.add(resolved);
      }
    }
    if (!isGroupJid(normalizedThreadId)) {
      const resolved = resolveWhatsAppHandle(chat.jid || normalizedThreadId, this.lidMap);
      if (resolved) handles.add(resolved);
    }
    return [...handles];
  }

  private mapMessage(
    raw: WaShimMessage,
    threadExternalId: string,
    fallbackTitle: string,
    index: number,
  ): CommsMessage {
    const ts = toEpochMs(raw.timestamp);
    const externalId =
      (raw.messageId && raw.messageId.trim()) ||
      (raw.eventId && raw.eventId.trim()) ||
      `${threadExternalId}:${ts}:${index}`;
    const isFromMe = Boolean(raw.fromMe);
    const rawSenderId = raw.senderId ?? raw.sender ?? raw.from ?? threadExternalId;
    const resolvedSenderId = isFromMe
      ? "me"
      : resolveWhatsAppHandle(rawSenderId, this.lidMap) || rawSenderId;
    const sender = isFromMe
      ? "Me"
      : (raw.pushName && raw.pushName.trim()) ||
        (fallbackTitle && !isGroupJid(threadExternalId) ? fallbackTitle : resolvedSenderId);

    const text = extractFullMessageBody(raw);
    const attachments = mapWhatsAppAttachments(raw, externalId);

    return {
      id: `whatsapp:${externalId}`,
      externalId,
      threadId: threadExternalId,
      channel: "whatsapp",
      sender,
      senderId: resolvedSenderId,
      isFromMe,
      ts,
      text,
      subject: null,
      replyTo: raw.replyToId
        ? { id: raw.replyToId, text: raw.replyToText ?? null }
        : null,
      edits: [],
      deleted: Boolean(raw.deleted),
      reactions: Array.isArray(raw.reactions) ? raw.reactions
        .filter(r => typeof r?.emoji === "string" && r.emoji && typeof r.sender === "string" &&
          typeof r.senderId === "string" && Number.isFinite(r.ts))
        .map(({ emoji, sender, senderId, ts }) => ({ key: emoji, emoji, sender, senderId, ts })) : [],
      attachments,
      truncated: false,
      more: null,
    };
  }

  private async loadContactNames(): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    try {
      const res = await this.fetchImpl(`${this.shimBaseUrl}/contacts`, {
        method: "GET",
        headers: this.headers(),
      });
      if (!res.ok) return names;
      const rows = (await res.json()) as unknown;
      if (!Array.isArray(rows)) return names;
      const sources = new Map<string, string>();
      for (const item of rows as WaShimContact[]) {
        if (!item || typeof item.jid !== "string" || typeof item.name !== "string") continue;
        const name = item.name.trim();
        if (!name) continue;
        const jid = normalizeWhatsAppJid(item.jid);
        if (!jid) continue;
        const source = item.source ?? "message_buffer";
        const prevSource = sources.get(jid);
        if (prevSource === "synced" && source !== "synced") continue;
        names.set(jid, name);
        sources.set(jid, source);
      }
    } catch {
      return names;
    }
    return names;
  }

  async health(): Promise<AdapterHealth> {
    if (!this.shimBaseUrl) {
      return createHealthSnapshot(this.manifest, {
        status: "unconfigured",
        allowSends: this.allowSends,
        allowGroupSends: this.allowGroupSends,
        lastSyncAt: this.lastSyncAt,
        lastError: "shimBaseUrl is not configured",
      });
    }

    try {
      const res = await this.fetchImpl(`${this.shimBaseUrl}/health`, {
        method: "GET",
        headers: this.headers(),
      });
      const data = (await res.json().catch(() => null)) as WaShimHealthResponse | null;
      if (!res.ok) {
        const err = parseErrorText(data, `wa-shim /health HTTP ${res.status}`);
        this.lastError = err;
        return createHealthSnapshot(this.manifest, {
          status: "offline",
          allowSends: this.allowSends,
          allowGroupSends: this.allowGroupSends,
          lastSyncAt: this.lastSyncAt,
          lastError: err,
        });
      }

      const ok = data?.ok !== false;
      this.lastError = ok
        ? (this.failedRooms ? `${this.failedRooms} WhatsApp chat reads failed` : null)
        : parseErrorText(data, "wa-shim reported unhealthy");
      return createHealthSnapshot(this.manifest, {
        status: ok && !this.failedRooms ? "connected" : "degraded",
        allowSends: this.allowSends,
        allowGroupSends: this.allowGroupSends,
        lastSyncAt: this.lastSyncAt,
        lastError: this.lastError,
        details: {
          portals: data?.portals ?? null,
          self: data?.self ?? null,
          shimSends: data?.sends ?? null,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      return createHealthSnapshot(this.manifest, {
        status: "offline",
        allowSends: this.allowSends,
        allowGroupSends: this.allowGroupSends,
        lastSyncAt: this.lastSyncAt,
        lastError: msg,
      });
    }
  }

  async *syncSince(cursor: string | null): AsyncIterable<InboundEvent> {
    const checkpoints = new RoomCheckpoints(cursor);
    let pending: InboundEvent | undefined;
    let failedRooms = 0;

    const chatsRes = await this.fetchImpl(
      `${this.shimBaseUrl}/chats?limit=${this.defaultChatLimit}`,
      {
        method: "GET",
        headers: this.headers(),
      },
    );
    if (!chatsRes.ok) {
      const errBody = await chatsRes.json().catch(() => null);
      const errMsg = parseErrorText(errBody, `wa-shim /chats HTTP ${chatsRes.status}`);
      this.lastError = errMsg;
      throw new Error(errMsg);
    }

    const chatsRaw = (await chatsRes.json()) as unknown;
    const chats: WaShimChat[] = Array.isArray(chatsRaw) ? (chatsRaw as WaShimChat[]) : [];
    const contacts = await this.loadContactNames();

    for await (const result of pollRooms(chats, async chat => {
      if (!chat || typeof chat.jid !== "string" || !chat.jid.trim()) return;
      const chatLastMs = toEpochMs(chat.lastTimestamp);

      const rawId = chat.roomId && isMatrixRoomId(chat.roomId) ? chat.roomId.trim() : chat.jid;
      const threadExternalId = normalizeWhatsAppJid(rawId);
      if (!threadExternalId) return;

      const fetchTarget = isMatrixRoomId(rawId) ? rawId : normalizeWhatsAppJid(chat.jid);
      const sinceMs = checkpoints.since(fetchTarget);
      const prevMeta = this.lastChatMeta.get(fetchTarget);
      const currCount = typeof chat.messageCount === "number" ? chat.messageCount : null;
      const currLastMsg = typeof chat.lastMessage === "string" ? chat.lastMessage : null;
      const metaChanged =
        (currCount !== null && prevMeta !== undefined && prevMeta.messageCount !== null && currCount > prevMeta.messageCount) ||
        (currLastMsg !== null && prevMeta !== undefined && prevMeta.lastMessage !== null && currLastMsg !== prevMeta.lastMessage);
      const withinSameSecondWindow = Math.abs(this.now() - chatLastMs) <= 10_000;
      if (chatLastMs > 0 && (chatLastMs < sinceMs || (chatLastMs === sinceMs && !withinSameSecondWindow && !metaChanged))) {
        return;
      }
      this.lastChatMeta.set(fetchTarget, { messageCount: currCount, lastMessage: currLastMsg });
      const msgRes = await this.historyRequests.read(this.accountId, () => this.fetchImpl(
        `${this.shimBaseUrl}/chats/${encodeURIComponent(fetchTarget)}/messages?limit=${this.defaultMessageLimit}`,
        {
          method: "GET",
          headers: this.headers(),
        },
      ));
      if (!msgRes.ok) throw new Error(`History HTTP ${msgRes.status}`);
      const payload = (await msgRes.json()) as WaShimMessagesResponse | WaShimMessage[];
      const rawMessages = Array.isArray(payload) ? payload : (payload.messages ?? []);
      const events: InboundEvent[] = [];
      const isGroup = isGroupJid(normalizeWhatsAppJid(chat.jid));
      const participantHandles = this.resolveParticipantHandles(chat, threadExternalId);
      const contactName = contacts.get(normalizeWhatsAppJid(chat.jid));
      const title =
        (chat.name && chat.name.trim()) ||
        contactName ||
        participantHandles[0] ||
        threadExternalId;

      for (let i = 0; i < rawMessages.length; i++) {
        const rawMsg = rawMessages[i];
        if (!rawMsg) continue;
        const mapped = this.mapMessage(rawMsg, threadExternalId, title, i);
        if (sinceMs > 0 && mapped.ts > 0) {
          if (mapped.ts < sinceMs) continue;
          if (checkpoints.hasSeen(fetchTarget, mapped.ts, mapped.externalId)) continue;
        }

        const { id: _id, threadId: _threadId, ...messageBody } = mapped;
        events.push({
          kind: "message.upserted",
          channel: "whatsapp",
          accountId: this.accountId,
          thread: {
            externalId: threadExternalId,
            accountId: this.accountId,
            title,
            isGroup,
            participantHandles,
            lastMessageAt: chatLastMs || mapped.ts,
            unreadCount: typeof chat.unreadCount === "number" ? chat.unreadCount : undefined,
          },
          message: messageBody,
        });
      }
      return { key: fetchTarget, events };
    })) {
      if (result.status === "rejected") {
        failedRooms++;
        continue;
      }
      if (!result.value) continue;
      for (const event of result.value.events) {
        if (event.kind === "message.upserted") {
          checkpoints.advance(result.value.key, event.message.ts, event.message.externalId);
        }
        if (pending) yield pending;
        pending = event;
      }
    }

    if (pending) yield { ...pending, cursor: checkpoints.serialize() };
    this.failedRooms = failedRooms;
    this.lastSyncAt = Date.now();
    this.lastError = null;
  }

  async fetchThreadHistory(
    externalThreadId: string,
    opts?: HistoryOptions,
  ): Promise<FullReadEnvelope> {
    const normalizedId = normalizeWhatsAppJid(externalThreadId);
    if (!normalizedId) {
      throw new Error(`invalid whatsapp thread id: ${externalThreadId}`);
    }

    const limit = Math.max(1, opts?.limit ?? this.defaultMessageLimit);
    const params = new URLSearchParams({ limit: String(limit) });
    if (opts?.before) {
      params.set("before", opts.before);
    }

    const res = await this.fetchImpl(
      `${this.shimBaseUrl}/chats/${encodeURIComponent(normalizedId)}/messages?${params.toString()}`,
      {
        method: "GET",
        headers: this.headers(),
      },
    );
    if (!res.ok) {
      const errBody = await res.json().catch(() => null);
      throw new Error(
        parseErrorText(errBody, `wa-shim /chats/${normalizedId}/messages HTTP ${res.status}`),
      );
    }

    const payload = (await res.json()) as WaShimMessagesResponse | WaShimMessage[];
    const rawMessages = Array.isArray(payload) ? payload : (payload.messages ?? []);
    const payloadObj = Array.isArray(payload) ? null : payload;
    const isGroup = isGroupJid(normalizedId);
    const participantHandles = isGroup
      ? []
      : [resolveWhatsAppHandle(normalizedId, this.lidMap)].filter(Boolean);
    const title =
      (payloadObj?.name && payloadObj.name.trim()) ||
      participantHandles[0] ||
      normalizedId;

    const messages = rawMessages.map((raw, i) =>
      this.mapMessage(raw, normalizedId, title, i),
    );
    const hasMore = Boolean(payloadObj?.hasMore && payloadObj.nextCursor);
    const more = hasMore ? (payloadObj?.nextCursor ?? null) : null;

    return {
      schema: MSGSCHEMA_VERSION,
      channel: "whatsapp",
      thread: {
        externalId: normalizedId,
        title,
        isGroup,
        accountId: opts?.accountId ?? this.accountId,
        participantHandles,
      },
      messages,
      count: messages.length,
      complete: !hasMore,
      truncated: hasMore,
      more,
    };
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResult> {
    if (!this.allowSends) {
      return {
        outcome: "failed_before_send",
        error: "whatsapp sends are disabled (allowSends=false)",
      };
    }

    if (req.replyToExternalId && req.kind !== "voice") {
      return { outcome: "failed_before_send", error: "This WhatsApp connection cannot quote a text reply" };
    }
    if (req.attachments?.length) {
      return { outcome: "failed_before_send", error: "This WhatsApp connection cannot send files" };
    }

    const target = normalizeWhatsAppJid(req.externalThreadId);
    if (!target) {
      return {
        outcome: "failed_before_send",
        error: `invalid whatsapp target: ${req.externalThreadId}`,
      };
    }

    const targetIsMatrixRoom = isMatrixRoomId(target);
    const isGroup = req.isGroup || isGroupJid(target);

    if (isGroup && !this.allowGroupSends) {
      return {
        outcome: "failed_before_send",
        error: "whatsapp group sends are disabled (allowGroupSends=false)",
      };
    }

    if (!targetIsMatrixRoom) {
      if (isGroup && !isGroupJid(target)) {
        return {
          outcome: "failed_before_send",
          error: `invalid whatsapp group jid: ${target}`,
        };
      }
      if (!isGroup && !isDirectConversationJid(target)) {
        return {
          outcome: "failed_before_send",
          error: `target is not a direct whatsapp conversation: ${target}`,
        };
      }
    }

    const { endpoint, payloadHash, body } = buildSendPayload(req, target, isGroup);
    const cached = this.idempotencyCache.get(req.clientRequestId);
    if (cached) {
      if (cached.payloadHash !== payloadHash) {
        return {
          outcome: "failed_before_send",
          error: "idempotency key conflict: clientRequestId reused with different payload",
        };
      }
      return cached.result;
    }

    try {
      const res = await this.fetchImpl(`${this.shimBaseUrl}${endpoint}`, {
        method: "POST",
        headers: this.headers(typeof body === "string"),
        body,
      });

      const data = (await res.json().catch(() => null)) as WaShimSendResponse | null;

      if (res.ok && data?.success) {
        const result: AdapterSendResult = {
          outcome: "sent",
          externalMessageId: data.messageId ?? data.eventId ?? req.clientRequestId,
          ts: toEpochMs(data.timestamp) || Date.now(),
        };
        this.idempotencyCache.set(req.clientRequestId, { payloadHash, result });
        return result;
      }

      if (res.ok && data?.uncertain) {
        const result: AdapterSendResult = {
          outcome: "uncertain",
          error: data.error ?? "whatsapp relay confirmation timed out",
        };
        this.idempotencyCache.set(req.clientRequestId, { payloadHash, result });
        return result;
      }

      if (
        (res.status >= 400 && res.status < 500) ||
        res.status === 501 ||
        res.status === 502 ||
        res.status === 503
      ) {
        return {
          outcome: "failed_before_send",
          error: parseErrorText(data, `wa-shim ${endpoint} HTTP ${res.status}`),
        };
      }

      const uncertainResult: AdapterSendResult = {
        outcome: "uncertain",
        error: parseErrorText(data, `wa-shim ${endpoint} HTTP ${res.status}`),
      };
      this.idempotencyCache.set(req.clientRequestId, {
        payloadHash,
        result: uncertainResult,
      });
      return uncertainResult;
    } catch (err) {
      const uncertainResult: AdapterSendResult = {
        outcome: "uncertain",
        error: err instanceof Error ? err.message : String(err),
      };
      this.idempotencyCache.set(req.clientRequestId, {
        payloadHash,
        result: uncertainResult,
      });
      return uncertainResult;
    }
  }

  async downloadAttachment(
    attachment: Pick<CommsAttachment, "id" | "externalId" | "name" | "mime" | "url">,
  ): Promise<AttachmentDownloadResult> {
    const mediaId = attachment.externalId ?? attachment.id;
    if (!mediaId || mediaId === "." || mediaId === "..") throw new Error("Invalid WhatsApp media ID");
    const mediaBase = new URL(`${this.shimBaseUrl}/media/`);
    const ref = attachment.url && URL.parse(attachment.url, `${this.shimBaseUrl}/`);
    // Never forward the shim key to an arbitrary sender-provided URL or redirect.
    const url = ref && ref.origin === mediaBase.origin && ref.pathname.startsWith(mediaBase.pathname)
      ? ref.href
      : mediaBase.href + encodeURIComponent(mediaId);
    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: this.headers(),
      redirect: "error",
    });
    if (!res.ok) {
      throw new Error(`wa-shim /media/${mediaId} HTTP ${res.status}`);
    }
    const type = res.headers.get("content-type")?.toLowerCase();
    const mime = !type || type.startsWith("application/octet-stream")
      ? attachment.mime ?? "application/octet-stream" : type;
    let download = res;
    if (res.body && (mime.startsWith("audio/") || attachment.mime?.startsWith("audio/"))) {
      // Core checks size after the download. Bound the stream even without Content-Length.
      let remaining = this.maxAudioBytes;
      const limited = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          remaining -= chunk.byteLength;
          if (remaining < 0) throw new Error("WhatsApp audio exceeds maxAudioBytes");
          controller.enqueue(chunk);
        },
      }));
      download = new Response(limited);
    }
    const bytes = new Uint8Array(await download.arrayBuffer());
    return {
      mime,
      name: attachment.name ?? mediaId,
      bytes,
    };
  }
}

export class WhatsAppMatrixAdapter extends MatrixAdapter {
  constructor(opts: MatrixOptions) {
    super("whatsapp", { ...opts, readReceipts: true, startChats: true });
  }
}
