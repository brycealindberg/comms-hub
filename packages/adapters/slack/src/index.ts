import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  MSGSCHEMA_VERSION,
  type AdapterHealth,
  type AdapterManifest,
  type AdapterSendRequest,
  type AdapterSendResult,
  type AttachmentDownloadResult,
  type BackfillOptions,
  type ChannelAdapter,
  type CommsAttachment,
  type CommsMessage,
  type CommsReaction,
  type FullReadEnvelope,
  type HistoryOptions,
  type InboundEvent,
  type OutgoingFiles,
} from "@comms-hub/contracts";
import { HistoryRequests, pollRooms, RoomCheckpoints, createHealthSnapshot } from "@comms-hub/adapter-sdk";
import { emojiToSlackName, slackNameToEmoji } from "./emojiNames.ts";

/** The bridge leaves out messages that are only a picture unless a reader asks for them. */
const WITH_PICTURES = "include_file_only=true";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface SlackAdapterConfig {
  readonly bridgeBaseUrl: string;
  readonly apiKey?: string;
  readonly bearerToken?: string;
  readonly workspaces?: readonly string[];
  readonly defaultWorkspace?: string;
  readonly allowSends?: boolean;
  readonly allowGroupSends?: boolean;
  readonly defaultMessageLimit?: number;
  readonly maxAttachmentBytes?: number;
  readonly fetchImpl?: FetchLike;
}

export interface ParsedSlackThreadId {
  readonly workspace: string;
  readonly channelId: string;
  readonly threadTs: string | null;
}

interface SlackBridgeWorkspaceHealth {
  readonly name?: string;
  readonly status?: string;
  readonly channels?: number;
  readonly buffered_messages?: number;
  readonly last_poll?: string | number | null;
}

interface SlackBridgeHealthResponse {
  readonly ok?: boolean;
  readonly status?: string;
  readonly total_messages?: number;
  readonly message_actions?: boolean;
  readonly workspaces?: readonly SlackBridgeWorkspaceHealth[];
  readonly error?: string;
}

interface SlackBridgeChannel {
  readonly workspace: string;
  readonly id: string;
  readonly name?: string | null;
  readonly type?: string | null;
  readonly user?: string | null;
  readonly message_count?: number | null;
  readonly last_activity?: number | string | null;
  readonly unread_count?: number | null;
  readonly members?: readonly string[];
}

interface SlackBridgeAttachment {
  readonly id?: string | null;
  readonly name?: string | null;
  readonly mimetype?: string | null;
  readonly type?: string | null;
  readonly size?: number | null;
  readonly transcript?: string | null;
  readonly transcription?: string | null;
  readonly url?: string | null;
}

interface SlackBridgeReaction {
  readonly name?: string;
  readonly key?: string;
  readonly users?: readonly string[];
  readonly sender?: string;
  readonly senderId?: string;
}

interface SlackBridgeMessage {
  readonly ts: string;
  readonly thread_ts?: string | null;
  readonly workspace?: string | null;
  readonly channel?: string | null;
  readonly channel_name?: string | null;
  readonly user?: string | null;
  readonly sender_id?: string | null;
  readonly sender_name?: string | null;
  readonly is_from_me?: boolean;
  readonly fromMe?: boolean;
  readonly text?: string | null;
  readonly isVoiceNote?: boolean;
  readonly attachments?: readonly SlackBridgeAttachment[];
  readonly files?: readonly SlackBridgeAttachment[];
  readonly reactions?: readonly SlackBridgeReaction[];
  readonly own_user_id?: string | null;
  readonly deleted?: boolean;
}

interface SlackBridgeMessagesEnvelope {
  readonly messages?: readonly SlackBridgeMessage[];
  readonly channel?: SlackBridgeChannel;
  readonly has_more?: boolean;
  readonly next_cursor?: string | null;
}

interface SlackBridgeSendResponse {
  readonly ok?: boolean;
  readonly uncertain?: boolean;
  readonly ts?: string | null;
  readonly message_ts?: string | null;
  readonly id?: string | null;
  readonly file?: { readonly id?: string | null } | null;
  readonly files?: readonly ({ readonly id?: string | null } | null)[] | null;
  readonly error?: string | null;
}

interface CachedSendEntry {
  readonly payloadHash: string;
  readonly result: AdapterSendResult;
}

const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** The bridge reads at most 25 MB of JSON, and base64 makes a file a third larger. */
const MAX_UPLOAD_BYTES = 18 * 1024 * 1024;
const MAX_KNOWN_USERS = 5000;
const SLACK_USER_ID_RE = /^[UW][A-Z0-9]{2,}$/;
const SLACK_ID_LIKE_NAME_RE = /^[DUW][A-Z0-9]{8,}$/;
const BARE_USER_MENTION_RE = /<@([UW][A-Z0-9]{2,})>/g;

export function formatSlackThreadId(
  workspace: string,
  channelId: string,
  threadTs?: string | null,
): string {
  const ws = workspace.trim();
  const ch = channelId.trim();
  const th = threadTs?.trim();
  return th ? `${ws}:${ch}:${th}` : `${ws}:${ch}`;
}

export function parseSlackThreadId(
  externalId: string,
  fallbackWorkspace?: string,
): ParsedSlackThreadId | null {
  const trimmed = externalId.trim();
  if (!trimmed) return null;

  const parts = trimmed.split(":");
  if (parts.length === 1) {
    const ws = fallbackWorkspace?.trim();
    if (!ws) return null;
    return { workspace: ws, channelId: trimmed, threadTs: null };
  }

  const workspace = parts[0]?.trim() ?? "";
  const channelId = parts[1]?.trim() ?? "";
  if (!workspace || !channelId) return null;

  if (parts.length === 2) {
    return { workspace, channelId, threadTs: null };
  }

  const threadTs = parts.slice(2).join(":").trim();
  if (!threadTs) return null;
  return { workspace, channelId, threadTs };
}

function parseSlackTsMs(raw: string | number | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num < 1_000_000_000_000 ? Math.round(num * 1000) : Math.round(num);
}

function isGroupChannelType(type: string | null | undefined): boolean {
  const normalized = (type ?? "").toLowerCase();
  if (normalized === "im" || normalized === "dm") return false;
  return true;
}

function mapSlackAttachments(
  raw: SlackBridgeMessage,
  externalMessageId: string,
): CommsAttachment[] {
  const items = [
    ...(Array.isArray(raw.attachments) ? raw.attachments : []),
    ...(Array.isArray(raw.files) ? raw.files : []),
  ];
  const out: CommsAttachment[] = [];
  for (let i = 0; i < items.length; i++) {
    const att = items[i];
    if (!att) continue;
    const mime = att.mimetype ?? att.type ?? null;
    const isAudio =
      Boolean(raw.isVoiceNote) || Boolean(mime && mime.toLowerCase().startsWith("audio/"));
    const rawTranscript = (att.transcript ?? att.transcription ?? "").trim();
    const transcript = rawTranscript.length > 0 ? rawTranscript : null;
    const transcriptStatus = transcript ? "ok" : isAudio ? "pending" : "none";
    const externalId = att.id ?? `${externalMessageId}:file:${i}`;
    out.push({
      id: externalId,
      externalId,
      name: att.name ?? null,
      mime,
      size: att.size ?? null,
      transcript,
      transcriptStatus,
      url: att.url ?? null,
    });
  }
  return out;
}

type SlackChannelRef = Pick<ParsedSlackThreadId, "workspace" | "channelId">;

function slackMessageId({ workspace, channelId }: SlackChannelRef, ts: string): string {
  return `${workspace}:${channelId}:${ts}`;
}

/** The bridge names the file it posted and not the message, so a sent file is stored under this id until the message arrives. */
function sentFileId({ workspace, channelId }: SlackChannelRef, fileId: string): string {
  return `${workspace}:${channelId}:file:${fileId}`;
}

function sentFileOf(message: CommsMessage, channel: SlackChannelRef): { sentExternalId?: string } {
  const fileId = message.isFromMe ? message.attachments[0]?.externalId : null;
  return fileId ? { sentExternalId: sentFileId(channel, fileId) } : {};
}

function slackMessageTs(channel: SlackChannelRef, id: string): string {
  const prefix = slackMessageId(channel, "");
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

function mapSlackReactions(
  raw: SlackBridgeMessage,
  nameOf: (userId: string) => string | undefined,
): CommsReaction[] {
  if (!Array.isArray(raw.reactions)) return [];
  const out: CommsReaction[] = [];
  for (const r of raw.reactions) {
    if (!r) continue;
    const key = r.key ?? r.name ?? "";
    if (!key) continue;
    const emoji = slackNameToEmoji(key);
    const reaction = { key, ...(emoji && { emoji }) };
    if (Array.isArray(r.users) && r.users.length > 0) {
      for (const user of r.users) {
        out.push(user === raw.own_user_id
          ? { ...reaction, sender: "Me", senderId: "me" }
          : { ...reaction, sender: nameOf(user) ?? user, senderId: user });
      }
    } else if (r.sender || r.senderId) {
      out.push({
        ...reaction,
        sender: r.sender ?? r.senderId ?? "unknown",
        senderId: r.senderId ?? null,
      });
    }
  }
  return out;
}

function parseContentDispositionFilename(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const extMatch = /filename\*\s*=\s*[\w-]*'[^']*'([^;\s]+)/i.exec(header);
  if (extMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(extMatch[1]);
      const base = decoded.split(/[\\/]/).pop();
      if (base && base !== "." && base !== "..") return base;
    } catch {
      return fallback;
    }
  }
  const plainMatch = /filename\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(header);
  const rawName = plainMatch?.[1] ?? plainMatch?.[2] ?? "";
  const base = rawName.split(/[\\/]/).pop();
  return base && base !== "." && base !== ".." ? base : fallback;
}

function hashSendRequest(
  target: ParsedSlackThreadId,
  req: AdapterSendRequest,
  threadTs: string | null,
): string {
  const attFingerprint = (req.attachments ?? []).map((a) => ({
    id: a.id,
    name: a.name,
    mime: a.mime,
    localPath: a.localPath ?? null,
    bytesLen: a.bytesBase64?.length ?? null,
  }));
  return createHash("sha256")
    .update(
      JSON.stringify({
        workspace: target.workspace,
        channelId: target.channelId,
        threadTs,
        text: req.text,
        attachments: attFingerprint,
      }),
    )
    .digest("hex");
}

function toArrayBufferUint8Array(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  return copy;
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

function readSendResponse(
  res: Response,
  data: SlackBridgeSendResponse | null,
  target: ParsedSlackThreadId,
  endpoint: string,
): AdapterSendResult {
  if (res.ok && data?.ok !== false) {
    const ts = data?.ts ?? data?.message_ts;
    return {
      outcome: "sent",
      externalMessageId: ts ? slackMessageId(target, ts) : null,
      ts: parseSlackTsMs(ts) || Date.now(),
    };
  }
  if (res.ok && data?.uncertain) {
    return { outcome: "uncertain", error: data.error ?? `slack bridge ${endpoint} delivery uncertain` };
  }
  const refused = (res.status >= 400 && res.status < 500) || [501, 502, 503].includes(res.status);
  return {
    outcome: refused ? "failed_before_send" : "uncertain",
    error: parseErrorText(data, `slack bridge ${endpoint} HTTP ${res.status}`),
  };
}

export class SlackAdapter implements ChannelAdapter {
  manifest: AdapterManifest;
  private readonly bridgeBaseUrl: string;
  private readonly apiKey: string | null;
  private readonly bearerToken: string | null;
  private readonly workspaces: readonly string[] | null;
  private readonly defaultWorkspace: string | undefined;
  private readonly allowSends: boolean;
  private readonly allowGroupSends: boolean;
  private readonly defaultMessageLimit: number;
  private readonly maxAttachmentBytes: number;
  private readonly historyRequests = new HistoryRequests();
  private readonly fetchImpl: FetchLike;
  private readonly idempotencyCache = new Map<string, CachedSendEntry>();
  private readonly knownUsers = new Map<string, string>();
  private failedRooms = 0;
  private lastSyncAt: number | null = null;
  private lastError: string | null = null;

  constructor(config: SlackAdapterConfig) {
    this.bridgeBaseUrl = config.bridgeBaseUrl.trim().replace(/\/+$/, "");
    this.apiKey = config.apiKey?.trim() || null;
    this.bearerToken = config.bearerToken?.trim() || null;
    this.workspaces =
      config.workspaces && config.workspaces.length > 0
        ? config.workspaces.map((w) => w.trim()).filter(Boolean)
        : null;
    this.defaultWorkspace = config.defaultWorkspace?.trim() || this.workspaces?.[0];
    this.allowSends = config.allowSends ?? false;
    this.allowGroupSends = config.allowGroupSends ?? this.allowSends;
    this.defaultMessageLimit = Math.max(1, config.defaultMessageLimit ?? 50);
    this.maxAttachmentBytes = config.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    this.fetchImpl = config.fetchImpl ?? fetch;

    this.manifest = {
      id: "slack",
      displayName: "Slack",
      hostAffinity: "cloud",
      version: "0.1.0",
      capabilities: {
        reply: true,
        // health() turns these on once the bridge says it can do them.
        react: false,
        edit: false,
        delete: false,
        markRead: false,
        attachments: true,
        voiceNotes: false,
        subject: false,
        threads: true,
        realtime: false,
        groupSend: true,
      },
    };
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    if (this.apiKey) {
      out["X-Api-Key"] = this.apiKey;
    }
    if (this.bearerToken) {
      out["Authorization"] = `Bearer ${this.bearerToken}`;
    }
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        out[k] = v;
      }
    }
    return out;
  }

  private rememberUser(
    workspace: string,
    userId: string | null | undefined,
    name: string | null | undefined,
  ): void {
    const id = userId?.trim();
    const label = name?.trim();
    if (!id || !label || !SLACK_USER_ID_RE.test(id)) return;
    if (label === id || label.toLowerCase() === "me" || SLACK_ID_LIKE_NAME_RE.test(label)) return;
    const key = `${workspace}:${id}`;
    if (this.knownUsers.get(key) === label) return;
    this.knownUsers.delete(key);
    this.knownUsers.set(key, label);
    if (this.knownUsers.size > MAX_KNOWN_USERS) {
      const oldest = this.knownUsers.keys().next().value;
      if (oldest !== undefined) this.knownUsers.delete(oldest);
    }
  }

  private learnUsers(
    workspace: string,
    rawMessages: readonly SlackBridgeMessage[],
    channel?: SlackBridgeChannel | null,
  ): void {
    if (channel && !isGroupChannelType(channel.type) && channel.user) {
      this.rememberUser(workspace, channel.user, channel.name);
    }
    for (const raw of rawMessages) {
      if (!raw) continue;
      this.rememberUser(workspace, raw.sender_id ?? raw.user, raw.sender_name);
    }
  }

  private resolveMentionNames(workspace: string, text: string): Record<string, string> | null {
    let names: Record<string, string> | null = null;
    for (const match of text.matchAll(BARE_USER_MENTION_RE)) {
      const userId = match[1]!;
      if (names && userId in names) continue;
      const known = this.knownUsers.get(`${workspace}:${userId}`);
      if (known === undefined) continue;
      names ??= {};
      names[userId] = known;
    }
    return names;
  }

  private mapMessage(
    raw: SlackBridgeMessage,
    workspace: string,
    channelId: string,
    threadExternalId: string,
  ): CommsMessage {
    const tsMs = parseSlackTsMs(raw.ts);
    const externalId = slackMessageId({ workspace, channelId }, raw.ts);
    const isFromMe = Boolean(raw.is_from_me ?? raw.fromMe);
    const senderId = raw.sender_id ?? raw.user ?? null;
    const sender = isFromMe
      ? "Me"
      : (raw.sender_name && raw.sender_name.trim()) || senderId || "unknown";
    const isThreadReply = Boolean(raw.thread_ts && raw.thread_ts !== raw.ts);
    const text = typeof raw.text === "string" ? raw.text : "";
    const mentionNames = this.resolveMentionNames(workspace, text);

    return {
      id: `slack:${externalId}`,
      externalId,
      threadId: threadExternalId,
      channel: "slack",
      sender,
      senderId,
      isFromMe,
      ts: tsMs,
      text,
      subject: null,
      replyTo: isThreadReply && raw.thread_ts ? { id: slackMessageId({ workspace, channelId }, raw.thread_ts) } : null,
      edits: [],
      deleted: Boolean(raw.deleted),
      reactions: mapSlackReactions(raw, (userId) => this.knownUsers.get(`${workspace}:${userId}`)),
      attachments: mapSlackAttachments(raw, externalId),
      truncated: false,
      more: null,
      extra: {
        workspace,
        channelId,
        slackTs: raw.ts,
        ...(raw.thread_ts ? { threadTs: raw.thread_ts } : {}),
        ...(mentionNames ? { mentionNames } : {}),
      },
    };
  }

  async health(): Promise<AdapterHealth> {
    if (!this.bridgeBaseUrl) {
      return createHealthSnapshot(this.manifest, {
        status: "unconfigured",
        allowSends: this.allowSends,
        allowGroupSends: this.allowGroupSends,
        lastSyncAt: this.lastSyncAt,
        lastError: "bridgeBaseUrl is not configured",
      });
    }

    try {
      const res = await this.fetchImpl(`${this.bridgeBaseUrl}/health`, {
        method: "GET",
        headers: this.authHeaders(),
      });
      const data = (await res.json().catch(() => null)) as SlackBridgeHealthResponse | null;
      if (!res.ok) {
        const err = parseErrorText(data, `slack bridge /health HTTP ${res.status}`);
        this.lastError = err;
        return createHealthSnapshot(this.manifest, {
          status: "offline",
          allowSends: this.allowSends,
          allowGroupSends: this.allowGroupSends,
          lastSyncAt: this.lastSyncAt,
          lastError: err,
        });
      }

      const can = data?.message_actions === true;
      this.manifest = {
        ...this.manifest,
        capabilities: { ...this.manifest.capabilities, react: can, edit: can, delete: can },
      };
      const rawStatus = (data?.status ?? "").toLowerCase();
      const healthy =
        data?.ok !== false &&
        rawStatus !== "error" &&
        rawStatus !== "offline" &&
        rawStatus !== "degraded";
      const status = healthy && !this.failedRooms ? "connected" : "degraded";
      this.lastError = healthy
        ? (this.failedRooms ? `${this.failedRooms} Slack channel reads failed` : null)
        : parseErrorText(data, `slack bridge status: ${data?.status ?? "unhealthy"}`);

      return createHealthSnapshot(this.manifest, {
        status,
        allowSends: this.allowSends,
        allowGroupSends: this.allowGroupSends,
        lastSyncAt: this.lastSyncAt,
        lastError: this.lastError,
        details: {
          totalMessages: data?.total_messages ?? null,
          workspaces: data?.workspaces ?? [],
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

  private async listChannels(): Promise<SlackBridgeChannel[]> {
    if (!this.workspaces) {
      const res = await this.fetchImpl(`${this.bridgeBaseUrl}/channels?${WITH_PICTURES}`, {
        method: "GET",
        headers: this.authHeaders(),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        throw new Error(parseErrorText(errBody, `slack bridge /channels HTTP ${res.status}`));
      }
      const rows = (await res.json()) as unknown;
      return Array.isArray(rows) ? (rows as SlackBridgeChannel[]) : [];
    }

    const combined: SlackBridgeChannel[] = [];
    for (const ws of this.workspaces) {
      const params = new URLSearchParams({ workspace: ws });
      const res = await this.fetchImpl(`${this.bridgeBaseUrl}/channels?${params.toString()}&${WITH_PICTURES}`, {
        method: "GET",
        headers: this.authHeaders(),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        throw new Error(
          parseErrorText(errBody, `slack bridge /channels?workspace=${ws} HTTP ${res.status}`),
        );
      }
      const rows = (await res.json()) as unknown;
      if (Array.isArray(rows)) {
        for (const ch of rows as SlackBridgeChannel[]) {
          combined.push({ ...ch, workspace: ch.workspace || ws });
        }
      }
    }
    return combined;
  }

  async *syncSince(cursor: string | null): AsyncIterable<InboundEvent> {
    const checkpoints = new RoomCheckpoints(cursor);
    let pending: InboundEvent | undefined;
    let failedRooms = 0;

    const channels = await this.listChannels();

    for await (const result of pollRooms(channels, async ch => {
      if (!ch || !ch.id || !ch.workspace) return;
      const room = formatSlackThreadId(ch.workspace, ch.id, null);
      const sinceMs = checkpoints.since(room);
      const lastActivityMs = parseSlackTsMs(ch.last_activity);
      if (sinceMs > 0 && lastActivityMs > 0 && lastActivityMs <= sinceMs) {
        return;
      }

      const params = new URLSearchParams({
        workspace: ch.workspace,
        limit: String(this.defaultMessageLimit),
      });
      if (sinceMs > 0) {
        params.set("since", String((sinceMs - 1) / 1000));
      }

      const res = await this.historyRequests.read(ch.workspace, () => this.fetchImpl(
        `${this.bridgeBaseUrl}/channels/${encodeURIComponent(ch.id)}/messages?${params.toString()}&${WITH_PICTURES}`,
        {
          method: "GET",
          headers: this.authHeaders(),
        },
      ));
      if (!res.ok) throw new Error(`History HTTP ${res.status}`);
      const payload = (await res.json()) as SlackBridgeMessagesEnvelope | SlackBridgeMessage[];
      const rawMessages = Array.isArray(payload) ? payload : (payload.messages ?? []);
      const events: InboundEvent[] = [];
      const isGroup = isGroupChannelType(ch.type);
      this.learnUsers(ch.workspace, rawMessages, ch);
      const dmSenderName = !isGroup
        ? rawMessages.find(
            (m) =>
              !(m.is_from_me ?? m.fromMe) &&
              typeof m.sender_name === "string" &&
              m.sender_name.trim().length > 0 &&
              !/^[DU][A-Z0-9]{8,}$/.test(m.sender_name.trim()),
          )?.sender_name?.trim()
        : undefined;
      const rawDmName = ch.name?.trim();
      const baseTitle = !isGroup
        ? (rawDmName && rawDmName !== ch.id && !/^[DU][A-Z0-9]{8,}$/.test(rawDmName)
            ? rawDmName
            : dmSenderName || rawDmName || ch.user || ch.id)
        : ch.name?.trim()
          ? ch.name.trim().startsWith("#")
            ? ch.name.trim()
            : `#${ch.name.trim()}`
          : ch.id;
      const participants = Array.isArray(ch.members)
        ? ch.members
        : ch.user
          ? [ch.user]
          : [];

      for (const rawMsg of rawMessages) {
        if (!rawMsg || !rawMsg.ts) continue;
        const msgTsMs = parseSlackTsMs(rawMsg.ts);
        if (sinceMs > 0 && msgTsMs > 0 && msgTsMs <= sinceMs) {
          continue;
        }
        const isThreadReply = Boolean(rawMsg.thread_ts && rawMsg.thread_ts !== rawMsg.ts);
        const threadExternalId = formatSlackThreadId(
          ch.workspace,
          ch.id,
          isThreadReply ? rawMsg.thread_ts : null,
        );
        const mapped = this.mapMessage(rawMsg, ch.workspace, ch.id, threadExternalId);

        const { id: _id, threadId: _threadId, ...messageBody } = mapped;
        events.push({
          kind: "message.upserted",
          channel: "slack",
          accountId: ch.workspace,
          ...sentFileOf(mapped, { workspace: ch.workspace, channelId: ch.id }),
          thread: {
            externalId: threadExternalId,
            accountId: ch.workspace,
            title: isThreadReply ? `${baseTitle} (thread)` : baseTitle,
            isGroup,
            participantHandles: participants,
            lastMessageAt: lastActivityMs || mapped.ts,
            unreadCount: typeof ch.unread_count === "number" ? ch.unread_count : undefined,
          },
          message: messageBody,
        });
      }
      return { key: room, events };
    })) {
      if (result.status === "rejected") {
        failedRooms++;
        continue;
      }
      if (!result.value) continue;
      for (const event of result.value.events) {
        if (event.kind === "message.upserted") checkpoints.advance(result.value.key, event.message.ts);
        if (pending) yield pending;
        pending = event;
      }
    }

    if (pending) yield { ...pending, cursor: checkpoints.serialize() };
    this.failedRooms = failedRooms;
    this.lastSyncAt = Date.now();
    this.lastError = null;
  }

  async *backfill(opts: BackfillOptions = {}): AsyncIterable<InboundEvent> {
    const channels = await this.listChannels();
    const pageSize = Math.max(1, Math.min(200, Math.floor(opts.pageSize ?? 200)));
    const maxPages = Math.max(1, Math.floor(opts.maxPagesPerThread ?? 100));
    const maxChannels =
      typeof opts.maxThreads === "number" && opts.maxThreads > 0
        ? Math.floor(opts.maxThreads)
        : channels.length;

    let threadsProcessed = 0;
    let threadsSkipped = 0;
    let messagesEmitted = 0;

    for (const ch of channels) {
      if (threadsProcessed >= maxChannels) break;
      if (!ch || !ch.id || !ch.workspace) {
        threadsSkipped += 1;
        continue;
      }

      const isGroup = isGroupChannelType(ch.type);
      const participants = Array.isArray(ch.members)
        ? ch.members
        : ch.user
          ? [ch.user]
          : [];
      const seenTs = new Set<string>();
      const threadRoots = new Set<string>();
      let before: string | null = null;

      for (let page = 0; page < maxPages; page++) {
        const params = new URLSearchParams({
          workspace: ch.workspace,
          limit: String(pageSize),
        });
        if (before) params.set("before", before);

        const res = await this.fetchImpl(
          `${this.bridgeBaseUrl}/channels/${encodeURIComponent(ch.id)}/messages?${params.toString()}&${WITH_PICTURES}`,
          { method: "GET", headers: this.authHeaders() },
        );
        if (!res.ok) break;

        const payload = (await res.json()) as SlackBridgeMessagesEnvelope | SlackBridgeMessage[];
        const rawMessages = Array.isArray(payload) ? payload : (payload.messages ?? []);
        const payloadObj = Array.isArray(payload) ? null : payload;
        if (rawMessages.length === 0) break;

        this.learnUsers(ch.workspace, rawMessages, ch);
        const dmSenderName = !isGroup
          ? rawMessages.find(
              (m) =>
                !(m.is_from_me ?? m.fromMe) &&
                typeof m.sender_name === "string" &&
                m.sender_name.trim().length > 0 &&
                !/^[DU][A-Z0-9]{8,}$/.test(m.sender_name.trim()),
            )?.sender_name?.trim()
          : undefined;
        const rawDmName = ch.name?.trim();
        const baseTitle = !isGroup
          ? (rawDmName && rawDmName !== ch.id && !/^[DU][A-Z0-9]{8,}$/.test(rawDmName)
              ? rawDmName
              : dmSenderName || rawDmName || ch.user || ch.id)
          : ch.name?.trim()
            ? ch.name.trim().startsWith("#")
              ? ch.name.trim()
              : `#${ch.name.trim()}`
            : ch.id;

        const lastActivityMs = parseSlackTsMs(ch.last_activity);
        let newInPage = 0;

        for (const rawMsg of rawMessages) {
          if (!rawMsg?.ts || seenTs.has(rawMsg.ts)) continue;
          seenTs.add(rawMsg.ts);
          newInPage += 1;
          if (rawMsg.thread_ts) {
            threadRoots.add(rawMsg.thread_ts);
          }
          const isThreadReply = Boolean(rawMsg.thread_ts && rawMsg.thread_ts !== rawMsg.ts);
          const threadExternalId = formatSlackThreadId(
            ch.workspace,
            ch.id,
            isThreadReply ? rawMsg.thread_ts : null,
          );
          const mapped = this.mapMessage(rawMsg, ch.workspace, ch.id, threadExternalId);
          const { id: _id, threadId: _threadId, ...messageBody } = mapped;
          messagesEmitted += 1;
          yield {
            kind: "message.upserted",
            channel: "slack",
            accountId: ch.workspace,
            ...sentFileOf(mapped, { workspace: ch.workspace, channelId: ch.id }),
            thread: {
              externalId: threadExternalId,
              accountId: ch.workspace,
              title: isThreadReply ? `${baseTitle} (thread)` : baseTitle,
              isGroup,
              participantHandles: participants,
              lastMessageAt: lastActivityMs || mapped.ts,
              unreadCount: typeof ch.unread_count === "number" ? ch.unread_count : undefined,
            },
            message: messageBody,
          };
        }

        const nextCursor = payloadObj?.has_more ? (payloadObj.next_cursor ?? null) : null;
        if (!nextCursor || nextCursor === before || newInPage === 0) break;
        before = nextCursor;
      }

      for (const rootTs of threadRoots) {
        const params = new URLSearchParams({
          workspace: ch.workspace,
          limit: String(pageSize),
          thread_ts: rootTs,
        });
        const res = await this.fetchImpl(
          `${this.bridgeBaseUrl}/channels/${encodeURIComponent(ch.id)}/messages?${params.toString()}&${WITH_PICTURES}`,
          { method: "GET", headers: this.authHeaders() },
        );
        if (!res.ok) continue;
        const payload = (await res.json()) as SlackBridgeMessagesEnvelope | SlackBridgeMessage[];
        const replies = Array.isArray(payload) ? payload : (payload.messages ?? []);
        if (replies.length === 0) continue;
        this.learnUsers(ch.workspace, replies, ch);
        const rawName = ch.name?.trim();
        const baseTitle = !isGroup
          ? rawName || ch.user || ch.id
          : rawName
            ? rawName.startsWith("#")
              ? rawName
              : `#${rawName}`
            : ch.id;
        for (const rawMsg of replies) {
          if (!rawMsg?.ts || seenTs.has(rawMsg.ts)) continue;
          seenTs.add(rawMsg.ts);
          const isThreadReply = Boolean(rawMsg.thread_ts && rawMsg.thread_ts !== rawMsg.ts);
          const threadExternalId = formatSlackThreadId(
            ch.workspace,
            ch.id,
            isThreadReply ? rawMsg.thread_ts : null,
          );
          const mapped = this.mapMessage(rawMsg, ch.workspace, ch.id, threadExternalId);
          const { id: _id, threadId: _threadId, ...messageBody } = mapped;
          messagesEmitted += 1;
          yield {
            kind: "message.upserted",
            channel: "slack",
            accountId: ch.workspace,
            ...sentFileOf(mapped, { workspace: ch.workspace, channelId: ch.id }),
            thread: {
              externalId: threadExternalId,
              accountId: ch.workspace,
              title: isThreadReply ? `${baseTitle} (thread)` : baseTitle,
              isGroup,
              participantHandles: participants,
              lastMessageAt: mapped.ts,
            },
            message: messageBody,
          };
        }
      }

      threadsProcessed += 1;
      opts.onProgress?.({
        channel: "slack",
        threadsProcessed,
        threadsSkipped,
        messagesEmitted,
        detail: `${ch.workspace}:${ch.name || ch.id}`,
      });
    }

    this.lastSyncAt = Date.now();
    this.lastError = null;
  }

  async fetchThreadHistory(
    externalThreadId: string,
    opts?: HistoryOptions,
  ): Promise<FullReadEnvelope> {
    const parsed = parseSlackThreadId(
      externalThreadId,
      opts?.accountId ?? this.defaultWorkspace,
    );
    if (!parsed) {
      throw new Error(
        `invalid slack thread id (expected workspace:channel[:thread_ts]): ${externalThreadId}`,
      );
    }

    const limit = Math.max(1, opts?.limit ?? this.defaultMessageLimit);
    const params = new URLSearchParams({
      workspace: parsed.workspace,
      limit: String(limit),
    });
    if (parsed.threadTs) {
      params.set("thread_ts", parsed.threadTs);
    }
    if (opts?.before) {
      params.set("before", opts.before);
    }

    const res = await this.fetchImpl(
      `${this.bridgeBaseUrl}/channels/${encodeURIComponent(parsed.channelId)}/messages?${params.toString()}&${WITH_PICTURES}`,
      {
        method: "GET",
        headers: this.authHeaders(),
      },
    );
    if (!res.ok) {
      const errBody = await res.json().catch(() => null);
      throw new Error(
        parseErrorText(
          errBody,
          `slack bridge /channels/${parsed.channelId}/messages HTTP ${res.status}`,
        ),
      );
    }

    const payload = (await res.json()) as SlackBridgeMessagesEnvelope | SlackBridgeMessage[];
    const rawMessages = Array.isArray(payload) ? payload : (payload.messages ?? []);
    const payloadObj = Array.isArray(payload) ? null : payload;
    const canonicalExternalId = formatSlackThreadId(
      parsed.workspace,
      parsed.channelId,
      parsed.threadTs,
    );
    const chMeta = payloadObj?.channel;
    this.learnUsers(parsed.workspace, rawMessages, chMeta);
    const isGroup = isGroupChannelType(chMeta?.type ?? (parsed.channelId.startsWith("D") ? "im" : "channel"));
    const title =
      (chMeta?.name && chMeta.name.trim()) ||
      rawMessages[0]?.channel_name ||
      parsed.channelId;
    const messages = rawMessages.map((raw) =>
      this.mapMessage(raw, parsed.workspace, parsed.channelId, canonicalExternalId),
    );
    const hasMore = Boolean(payloadObj?.has_more && payloadObj.next_cursor);
    const more = hasMore ? (payloadObj?.next_cursor ?? null) : null;

    return {
      schema: MSGSCHEMA_VERSION,
      channel: "slack",
      thread: {
        externalId: canonicalExternalId,
        title,
        isGroup,
        accountId: parsed.workspace,
        participantHandles: chMeta?.members ?? [],
      },
      messages,
      count: messages.length,
      complete: !hasMore,
      truncated: hasMore,
      more,
    };
  }

  private async resolveAttachmentBytes(
    att: NonNullable<AdapterSendRequest["attachments"]>[number],
  ): Promise<Uint8Array<ArrayBuffer>> {
    if (att.localPath) {
      const buf = await readFile(att.localPath);
      return toArrayBufferUint8Array(buf);
    }
    if (att.bytesBase64) {
      const buf = Buffer.from(att.bytesBase64, "base64");
      return toArrayBufferUint8Array(buf);
    }
    throw new Error(`attachment "${att.name}" missing localPath and bytesBase64`);
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResult> {
    if (!this.allowSends) {
      return {
        outcome: "failed_before_send",
        error: "slack sends are disabled (allowSends=false)",
      };
    }

    if (req.isGroup && !this.allowGroupSends) {
      return {
        outcome: "failed_before_send",
        error: "slack group sends are disabled (allowGroupSends=false)",
      };
    }

    const parsed = parseSlackThreadId(
      req.externalThreadId,
      req.accountId || this.defaultWorkspace,
    );
    if (!parsed) {
      return {
        outcome: "failed_before_send",
        error: `invalid slack thread id (expected workspace:channel[:thread_ts]): ${req.externalThreadId}`,
      };
    }

    const threadTs = parsed.threadTs ?? (req.replyToExternalId ? slackMessageTs(parsed, req.replyToExternalId) : null);
    const payloadHash = hashSendRequest(parsed, req, threadTs);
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

    if (req.attachments && req.attachments.length > 0) {
      return this.sendFiles(parsed, threadTs, req, payloadHash);
    }

    return this.sendTextMessage(parsed, threadTs, req, payloadHash);
  }

  private async sendTextMessage(
    parsed: ParsedSlackThreadId,
    threadTs: string | null,
    req: AdapterSendRequest,
    payloadHash: string,
  ): Promise<AdapterSendResult> {
    const body: Record<string, unknown> = {
      workspace: parsed.workspace,
      channel: parsed.channelId,
      text: req.text,
      idempotencyKey: req.clientRequestId,
    };
    if (threadTs) {
      body["thread_ts"] = threadTs;
    }

    try {
      const res = await this.fetchImpl(`${this.bridgeBaseUrl}/send`, {
        method: "POST",
        headers: this.authHeaders({
          "Content-Type": "application/json",
          "Idempotency-Key": req.clientRequestId,
        }),
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => null)) as SlackBridgeSendResponse | null;
      const read = readSendResponse(res, data, parsed, "/send");
      const result = read.outcome === "sent"
        ? { ...read, externalMessageId: read.externalMessageId ?? data?.id ?? req.clientRequestId }
        : read;
      if (result.outcome !== "failed_before_send") {
        this.idempotencyCache.set(req.clientRequestId, { payloadHash, result });
      }
      return result;
    } catch (err) {
      const uncertain: AdapterSendResult = {
        outcome: "uncertain",
        error: err instanceof Error ? err.message : String(err),
      };
      this.idempotencyCache.set(req.clientRequestId, { payloadHash, result: uncertain });
      return uncertain;
    }
  }

  refuseFiles({ externalThreadId, replyToExternalId, files }: OutgoingFiles): string | null {
    // WARNING: The bridge ignores a reply thread when it posts a file, so the file would land in the main channel.
    if (replyToExternalId || parseSlackThreadId(externalThreadId, this.defaultWorkspace)?.threadTs) {
      return "Files cannot go into a Slack reply thread from here. Send them in the main conversation";
    }
    const max = Math.min(MAX_UPLOAD_BYTES, this.maxAttachmentBytes);
    const large = files.find(({ size }) => size > max);
    return large ? `"${large.name}" is too large for Slack. One file can be ${Math.floor(max / 1024 / 1024)} MB at most` : null;
  }

  /** Slack gets every file as a message of its own, with the text on the first. */
  private async sendFiles(
    parsed: ParsedSlackThreadId,
    threadTs: string | null,
    req: AdapterSendRequest,
    payloadHash: string,
  ): Promise<AdapterSendResult> {
    const files: { readonly name: string; readonly bytes: Uint8Array<ArrayBuffer> }[] = [];
    try {
      for (const att of req.attachments ?? []) files.push({ name: att.name, bytes: await this.resolveAttachmentBytes(att) });
    } catch (err) {
      return { outcome: "failed_before_send", error: err instanceof Error ? err.message : String(err) };
    }
    const refusal = this.refuseFiles({
      externalThreadId: req.externalThreadId,
      replyToExternalId: threadTs,
      files: files.map(({ name, bytes }) => ({ name, size: bytes.byteLength })),
    });
    if (refusal) return { outcome: "failed_before_send", error: refusal };

    let result: AdapterSendResult = { outcome: "failed_before_send", error: "no attachments provided" };
    for (const [index, file] of files.entries()) {
      const next = await this.uploadFile(parsed, file, index, req);
      if (index === 0) result = next;
      // The first file is already out, so a later failure can never count as "not sent".
      else if (next.outcome !== "sent") {
        result = { ...result, outcome: "uncertain", error: `Sent ${index} of ${files.length} files: ${next.error ?? "unknown error"}` };
      }
      if (result.outcome !== "sent") break;
    }
    if (result.outcome !== "failed_before_send") {
      this.idempotencyCache.set(req.clientRequestId, { payloadHash, result });
    }
    return result;
  }

  private async uploadFile(
    parsed: ParsedSlackThreadId,
    file: { readonly name: string; readonly bytes: Uint8Array<ArrayBuffer> },
    index: number,
    { text, clientRequestId }: AdapterSendRequest,
  ): Promise<AdapterSendResult> {
    const startedAt = Date.now();
    try {
      const res = await this.fetchImpl(`${this.bridgeBaseUrl}/files/upload`, {
        method: "POST",
        headers: this.authHeaders({
          "Content-Type": "application/json",
          "Idempotency-Key": index === 0 ? clientRequestId : `${clientRequestId}:${index}`,
        }),
        body: JSON.stringify({
          workspace: parsed.workspace,
          channel: parsed.channelId,
          filename: file.name,
          ...(index === 0 && text.trim() && { initial_comment: text }),
          data_base64: Buffer.from(file.bytes.buffer).toString("base64"),
        }),
      });
      const data = (await res.json().catch(() => null)) as SlackBridgeSendResponse | null;
      const result = readSendResponse(res, data, parsed, "/files/upload");
      if (result.outcome !== "sent" || result.externalMessageId) return result;
      const fileId = data?.files?.find((posted) => posted?.id)?.id ?? data?.file?.id;
      return { ...result, externalMessageId: fileId ? sentFileId(parsed, fileId) : null, ts: startedAt };
    } catch (err) {
      return { outcome: "uncertain", error: err instanceof Error ? err.message : String(err) };
    }
  }

  editMessage(thread: string, id: string, text: string, opts?: { accountId?: string }) {
    return this.mutate("edit", thread, id, opts?.accountId, { text });
  }

  deleteMessage(thread: string, id: string, opts?: { accountId?: string }) {
    return this.mutate("delete", thread, id, opts?.accountId);
  }

  canonicalEmoji(emoji: string): string {
    const name = emojiToSlackName(emoji);
    return (name && slackNameToEmoji(name)) ?? emoji;
  }

  async react(
    thread: string,
    id: string,
    emoji: string,
    opts?: { readonly remove?: boolean; readonly accountId?: string },
  ) {
    const name = emojiToSlackName(emoji);
    if (!name) return { ok: false, error: "Slack has no emoji like that" };
    return this.mutate("react", thread, id, opts?.accountId, { emoji: name, remove: Boolean(opts?.remove) });
  }

  private async mutate(
    action: "react" | "edit" | "delete",
    thread: string,
    id: string,
    accountId?: string,
    change: { readonly text?: string; readonly emoji?: string; readonly remove?: boolean } = {},
  ) {
    if (!this.allowSends) return { ok: false, error: "Slack sends disabled (allowSends=false)" };
    const parsed = parseSlackThreadId(thread, accountId ?? this.defaultWorkspace);
    if (!parsed) return { ok: false, error: "Invalid Slack thread" };
    const { workspace, channelId: channel } = parsed;
    const ts = slackMessageTs(parsed, id);
    const res = await this.fetchImpl(`${this.bridgeBaseUrl}/${action}`, {
      method: "POST", redirect: "error",
      headers: this.authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ workspace, channel, ts, ...change }),
    });
    const data = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null;
    if (!res.ok || !data?.ok) return { ok: false, error: parseErrorText(data, `Slack ${action} HTTP ${res.status}`) };
    return { ok: true };
  }

  async downloadAttachment(
    attachment: Pick<CommsAttachment, "id" | "externalId" | "name" | "mime">,
    accountId: string,
  ): Promise<AttachmentDownloadResult> {
    const fileId = attachment.externalId ?? attachment.id;
    const workspace = accountId.trim() || this.defaultWorkspace;
    const params = new URLSearchParams();
    if (workspace) {
      params.set("workspace", workspace);
    }
    const query = params.toString() ? `?${params.toString()}` : "";
    const res = await this.fetchImpl(
      `${this.bridgeBaseUrl}/files/${encodeURIComponent(fileId)}${query}`,
      {
        method: "GET",
        headers: this.authHeaders(),
      },
    );
    if (!res.ok) {
      throw new Error(`slack bridge /files/${fileId} HTTP ${res.status}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const name = parseContentDispositionFilename(
      res.headers.get("content-disposition"),
      attachment.name ?? fileId,
    );
    return {
      mime: res.headers.get("content-type") ?? attachment.mime ?? "application/octet-stream",
      name,
      bytes,
    };
  }
}
