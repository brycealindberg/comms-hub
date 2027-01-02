import { readFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type {
  AdapterDisplayMeta, AdapterHealth, AdapterManifest, AttachmentDownloadResult, BackfillOptions, ChannelId, AdapterSendRequest,
  AdapterReactionResult, AdapterSendResult, ChannelAdapter, CommsAttachment, CommsMessage, CommsReaction, FullReadEnvelope, HistoryOptions, InboundEvent, InboundThreadUpsert,
  PendingDelivery,
  OutgoingFiles,
} from "@comms-hub/contracts";
import { MSGSCHEMA_VERSION, stripReplyFallback } from "@comms-hub/contracts";
import { createHealthSnapshot, type InMemoryCursorStore } from "./helpers.ts";

type CursorStore = Pick<InMemoryCursorStore, "get" | "set">;

export interface MatrixOptions {
  readonly cursorStore?: CursorStore;
  homeserverUrl: string;
  homeserverAddress?: string;
  accessToken: string;
  managementRoom: string;
  user?: string;
  bot?: string;
  selfUsers?: string[];
  allowSends?: boolean;
  allowGroupSends?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Human label for the channel. Defaults to the built-in name or the channel id. */
  displayName?: string;
  /** Bridge protocol id in `m.bridge` state events. Defaults to the channel id. */
  protocolId?: string;
  /** Matrix user ids of bridge bots or ghost puppets to leave out of participants. */
  botPattern?: RegExp | string;
  displayMeta?: AdapterDisplayMeta;
  /** How long `syncSince` may wait on the homeserver for new events. Defaults to 0 (return at once). */
  syncTimeoutMs?: number;
  /** Enable background Matrix `/sync` long-polling for near-instant message delivery. */
  realtime?: boolean;
  /** Lets `sendReadReceipt` tell the other side what was seen. It still needs `allowSends`. */
  readReceipts?: boolean;
  /** Lets `send` open a WhatsApp chat for a phone number JID, with the bridge's own commands. */
  startChats?: boolean;
}

const rtcEvents = new Set(["org.matrix.msc4075.rtc.notification", "org.matrix.msc4075.call.notify",
  "org.matrix.msc4310.rtc.decline", "m.call.hangup", "io.commshub.call.answered",
  "org.matrix.msc3401.call.member", "org.matrix.msc4143.rtc.member", "m.call.member"]);
const REQUEST_TIMEOUT_MS = 30_000;
const MEDIA_TIMEOUT_MS = 120_000;
const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const ONE_AT_A_TIME = "Instagram sends one attachment or text at a time";
const MEDIA_TYPES = new Set(["m.image", "m.audio", "m.video", "m.file"]);
const MXC = /^mxc:\/\/((?:[A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?)\/([A-Za-z0-9_-]+)$/;

/** Bridge login states in which no messages arrive, with what to do about each. */
const LOGIN_PROBLEMS: Readonly<Record<string, string>> = {
  BAD_CREDENTIALS: "is logged out of its bridge. Link the device again",
  LOGGED_OUT: "is logged out of its bridge. Link the device again",
  UNKNOWN_ERROR: "has a bridge login error. Check the bridge",
  TRANSIENT_DISCONNECT: "is disconnected from its bridge. Check the bridge and the phone",
};
/** Only messages this much newer than a login problem prove it is over, because the two servers' clocks can differ. */
const LOGIN_CLOCK_SKEW_MS = 60_000;
const LOGIN_LOOKBACK = 500;

const BUILT_IN_NAMES: Readonly<Record<string, string>> = { whatsapp: "WhatsApp", instagram: "Instagram" };
const BUILT_IN_BOTS = /^@(whatsappbot|instagrambot|metabot):/;
/** Numbers of WhatsApp's own AI bots. The bridge marks them as service members too. */
const WHATSAPP_AI_NUMBER = /^(1313555\d{4}|131655500\d{2})$/;

function toPattern(raw: RegExp | string | undefined): RegExp | null {
  if (raw === undefined || raw === "") return null;
  // WARNING: Global and sticky flags make RegExp.test stateful.
  return typeof raw === "string" ? new RegExp(raw) : new RegExp(raw.source, raw.flags.replace(/[gy]/g, ""));
}

interface Content {
  notification_type?: string;
  name?: string;
  displayname?: string;
  membership?: string;
  protocol?: { id?: string };
  channel?: { id?: string; displayname?: string };
  body?: string;
  formatted_body?: string;
  filename?: string;
  url?: string;
  info?: { mimetype?: string; size?: number; duration?: number };
  service_members?: string[];
  "org.matrix.msc3245.voice"?: Record<string, never>;
  "org.matrix.msc1767.audio"?: { duration?: number };
  msgtype?: string;
  status?: string;
  error?: string;
  message?: string;
  reason?: string;
  "m.mentions"?: { user_ids?: string[] };
  "fi.mau.bridge_state"?: { state_event?: string; error?: string };
  "m.new_content"?: { msgtype: string; body: string };
  "m.relates_to"?: { key?: string; rel_type?: string; event_id?: string; "m.in_reply_to"?: { event_id?: string } };
}

export interface MatrixEvent {
  type: string;
  sender: string;
  event_id: string;
  origin_server_ts: number;
  state_key?: string;
  content: Content;
  redacts?: string;
}

interface RoomDelta {
  state?: { events?: MatrixEvent[] };
  timeline?: { events?: MatrixEvent[]; limited?: boolean; prev_batch?: string };
  unread_notifications?: { notification_count?: number };
}

interface SyncResponse {
  next_batch: string;
  rooms?: { join?: Record<string, RoomDelta>; leave?: Record<string, unknown> };
}

interface StartedChat {
  id: string;
  recipientIds: string[];
}

interface Portal {
  protocol?: string;
  jid?: string;
  name?: string;
  bridgeName?: string;
  members: Map<string, string>;
  /** Users the bridge bot marks as not a real other person: itself, WhatsApp's AI bots and our own contact. */
  serviceUsers?: readonly string[];
  /** The one of them that is our own contact, if the room shows which. */
  ownContact?: string;
  unread: number;
}

interface MatrixCursor {
  next_batch: string;
  user: string;
  server: string;
  protocol: string;
  management: string;
  bot?: string;
  managementJoined: boolean;
  botPresent: boolean;
  portals: [string, Omit<Portal, "members"> & { members: [string, string][] }][];
  lastEvents: [string, string][];
}

type Bytes = Uint8Array<ArrayBuffer>;

interface HttpInit {
  method: string;
  headers: Record<string, string>;
  body?: string | Bytes;
  signal: AbortSignal;
  maxBytes?: number;
}

interface OutboundMedia {
  bytes: Bytes;
  mime: string;
  name: string;
  voice: boolean;
  durationMs?: number;
}

function isMedia(c: Content): c is Content & { url: string } {
  return MEDIA_TYPES.has(c.msgtype ?? "") && typeof c.url === "string" && MXC.test(c.url);
}

function isMessage(e: MatrixEvent): boolean {
  return e.type === "m.room.message" && e.content["m.relates_to"]?.rel_type !== "m.replace"
    && (!!e.content.body || isMedia(e.content)) && !!e.event_id && Number.isFinite(e.origin_server_ts);
}

function messageType(mime: string): string {
  const kind = mime.split("/")[0]!.toLowerCase();
  return ["image", "video", "audio"].includes(kind) ? "m." + kind : "m.file";
}

async function loadMedia(req: AdapterSendRequest): Promise<OutboundMedia[]> {
  const voice = !!req.voiceNote || req.kind === "voice";
  const media: OutboundMedia[] = [];
  if (voice && req.audioBytes) {
    media.push({
      bytes: Uint8Array.from(req.audioBytes), mime: req.audioMimeType?.trim() || "audio/ogg; codecs=opus",
      name: "voice-note.ogg", voice, durationMs: req.durationMs,
    });
  }
  for (const att of req.attachments ?? []) {
    if (!att.bytesBase64 && !att.localPath) throw new Error("Attachment has no content");
    const isVoice = voice && !media.length;
    media.push({
      bytes: Uint8Array.from(att.bytesBase64 ? Buffer.from(att.bytesBase64, "base64") : await readFile(att.localPath!)),
      mime: att.mime || "application/octet-stream", name: att.name || "file",
      voice: isVoice, ...(isVoice && { durationMs: req.durationMs }),
    });
  }
  if (media.some(m => !m.bytes.byteLength) || (voice && messageType(media[0]?.mime ?? "") !== "m.audio")) {
    throw new Error("Invalid attachment content");
  }
  return media;
}

async function readLimited(response: Response, maxBytes: number): Promise<Bytes> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error("Matrix media is too large");
    chunks.push(chunk);
  }
  return Uint8Array.from(Buffer.concat(chunks));
}

function roomPath(id: string): string {
  return "/rooms/" + encodeURIComponent(id);
}

function matrixHttps(url: string, address: string, init: HttpInit): Promise<Response> {
  const family = isIP(address);
  if (!family || new URL(url).protocol !== "https:") throw new Error("Invalid Matrix HTTPS address");
  const { method, headers, body, signal, maxBytes = Infinity } = init;
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      method, headers, family, signal,
      lookup: (_host, _opts, done) => done(null, address, family),
    }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > maxBytes) response.destroy(new Error("Matrix media is too large"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        const status = response.statusCode ?? 502;
        const bytes = [204, 205, 304].includes(status) ? null : Buffer.concat(chunks);
        const type = response.headers["content-type"];
        resolve(new Response(bytes, { status, headers: type ? { "Content-Type": type } : {} }));
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}

export class MatrixAdapter implements ChannelAdapter {
  onRtcNotification?: (event: MatrixEvent & { room_id: string }) => Promise<void>;
  readonly manifest: AdapterManifest;
  protected readonly options: MatrixOptions;
  protected readonly now: () => number;
  protected readonly self = new Set<string>();
  private ownContacts: ReadonlySet<string> = new Set();
  private readonly rooms = new Map<string, Portal>();
  private nextBatch?: string;
  private matrixUser?: string;
  private lastEvents = new Map<string, string>();
  private syncing = false;
  syncCursor?: string;
  private lastSyncAt: number | null = null;
  private error: string | null = null;
  private managementJoined = false;
  private botPresent = false;
  private bridgeState?: { event: string; error?: string; at: number };
  private bridgeStateRead = false;
  private lastInboundAt = 0;
  private sending = false;
  private readonly protocolId: string;
  private readonly botPattern: RegExp | null;

  constructor(channel: ChannelId, opts: MatrixOptions) {
    this.options = opts;
    this.now = opts.now ?? Date.now;
    this.protocolId = opts.protocolId?.trim() || channel;
    this.botPattern = toPattern(opts.botPattern);
    for (const id of opts.selfUsers ?? []) if (id) this.self.add(id);
    this.manifest = {
      id: channel, displayName: opts.displayName?.trim() || BUILT_IN_NAMES[channel] || channel,
      hostAffinity: "cloud", version: "0.1.0", transport: "matrix-bridge",
      ...(opts.displayMeta && { displayMeta: opts.displayMeta }),
      capabilities: {
        reply: true, react: true, edit: true, delete: true, markRead: false,
        attachments: true, voiceNotes: true, subject: false, threads: true,
        realtime: !!opts.realtime, groupSend: !!opts.allowGroupSends,
        ...(opts.readReceipts && { readReceipts: true }),
        ...(opts.startChats && { startChats: true }),
      },
    };
  }

  private async fetchMatrix(path: string, init: {
    method: string; contentType?: string; body?: string | Bytes; timeoutMs?: number; signal?: AbortSignal; maxBytes?: number;
  }): Promise<Response> {
    const { homeserverUrl, homeserverAddress, accessToken, fetchImpl = fetch } = this.options;
    if (!accessToken || !homeserverUrl) throw new Error("Missing Matrix configuration");
    const url = homeserverUrl.replace(/\/+$/, "") + "/_matrix" + path;
    const { method, contentType, body, maxBytes } = init;
    const headers: Record<string, string> = {
      Authorization: "Bearer " + accessToken, ...(contentType && { "Content-Type": contentType }),
    };
    const timeout = AbortSignal.timeout(init.timeoutMs ?? REQUEST_TIMEOUT_MS);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return homeserverAddress ? matrixHttps(url, homeserverAddress, { method, headers, body, signal, maxBytes }) :
      fetchImpl(url, { method, headers, redirect: "error", signal, body });
  }

  private async request<T>(path: string, body?: Content, wait?: { timeoutMs: number; signal?: AbortSignal }): Promise<T> {
    const result = await this.fetchMatrix("/client/v3" + path, {
      method: body ? "PUT" : "GET", contentType: "application/json", body: body && JSON.stringify(body), ...wait,
    });
    if (!result.ok) {
      if (body) this.checkRestriction(await result.text(), result.status);
      throw new Error("Matrix HTTP " + result.status);
    }
    try {
      return await result.json() as T;
    } catch {
      throw new Error("Invalid Matrix response");
    }
  }

  private async uploadMedia(media: OutboundMedia): Promise<string> {
    const result = await this.fetchMatrix("/media/v3/upload?filename=" + encodeURIComponent(media.name), {
      method: "POST", contentType: media.mime, body: media.bytes, timeoutMs: MEDIA_TIMEOUT_MS,
    });
    if (!result.ok) throw new Error("Matrix HTTP " + result.status);
    const { content_uri: uri } = await result.json() as { content_uri?: string };
    if (!uri || !MXC.test(uri)) throw new Error("Invalid Matrix media receipt");
    return uri;
  }

  async downloadAttachment(
    attachment: Pick<CommsAttachment, "id" | "externalId" | "name" | "mime">,
    _accountId?: string,
  ): Promise<AttachmentDownloadResult> {
    const match = MXC.exec(attachment.externalId ?? attachment.id);
    if (!match) throw new Error("Invalid Matrix media URI");
    const path = `/${encodeURIComponent(match[1]!)}/${match[2]!}`;
    const init = { method: "GET", timeoutMs: MEDIA_TIMEOUT_MS, maxBytes: MAX_MEDIA_BYTES };
    let result = await this.fetchMatrix("/client/v1/media/download" + path, init);
    if (result.status === 404) {
      await result.body?.cancel();
      result = await this.fetchMatrix("/media/v3/download" + path, init);
    }
    if (!result.ok) throw new Error("Matrix HTTP " + result.status);
    const type = result.headers.get("content-type");
    return {
      bytes: await readLimited(result, MAX_MEDIA_BYTES),
      mime: !type || type.startsWith("application/octet-stream") ? attachment.mime || "application/octet-stream" : type,
      name: attachment.name || match[2]!,
    };
  }

  protected checkRestriction(_reason: string, _status?: number): void {}
  protected async beforeSend(): Promise<void> {}
  protected observe(_event: MatrixEvent): void {}

  /** Keeps the newest login state that the bridge bot posted in the management room. Takes events oldest first. */
  private readBridgeState(events: readonly MatrixEvent[]): boolean {
    let found = false;
    for (const e of events) {
      if (!this.options.bot || e.sender !== this.options.bot) continue;
      const state = e.content["fi.mau.bridge_state"];
      if (!state?.state_event || e.origin_server_ts < (this.bridgeState?.at ?? 0)) continue;
      this.bridgeState = { event: state.state_event, error: state.error, at: e.origin_server_ts };
      found = true;
    }
    return found;
  }

  /** A sync shows only the last few management events, so a logout from before a hub restart needs a look back. */
  private async recoverBridgeState(): Promise<void> {
    try {
      const { chunk } = await this.messages(this.options.managementRoom, LOGIN_LOOKBACK);
      this.readBridgeState([...chunk].reverse());
      this.bridgeStateRead = true;
    } catch {
      // Messages still sync without it. The next sync tries again.
    }
  }

  /**
   * The bridge can keep answering while its login is out, so a working sync alone proves nothing. A bridge that
   * restarted does not always report the recovery, so a newer message from someone else also ends the problem.
   */
  private loginProblem(): string | null {
    const state = this.bridgeState;
    const problem = state && LOGIN_PROBLEMS[state.event];
    if (!problem || this.lastInboundAt > state.at + LOGIN_CLOCK_SKEW_MS) return null;
    return `${this.manifest.displayName} ${problem} (${state.error || state.event})`;
  }

  protected messages(id: string, limit: number, before?: string | null) {
    const params = new URLSearchParams({ dir: "b", limit: String(limit) });
    if (before) params.set("from", before);
    return this.request<{ chunk: MatrixEvent[]; end?: string }>(roomPath(id) + "/messages?" + params);
  }

  protected async putMessage(id: string, transaction: string, content: Content) {
    const result = await this.request<{ event_id?: string }>(
      roomPath(id) + "/send/m.room.message/" + encodeURIComponent(transaction), content);
    if (!result.event_id) throw new Error("No Matrix receipt");
    return result.event_id;
  }

  private updateRoom(id: string, delta: RoomDelta): Portal | undefined {
    const room: Portal = this.rooms.get(id) ?? { members: new Map(), unread: 0 };
    for (const e of [...delta.state?.events ?? [], ...delta.timeline?.events ?? []]) {
      const c = e.content;
      if (e.type === "m.bridge" || e.type === "uk.half-shot.bridge") {
        room.protocol = c.protocol?.id;
        room.jid = c.channel?.id;
        room.bridgeName = c.channel?.displayname;
      }
      if (e.type === "m.room.name") room.name = c.name;
      if (e.type === "m.room.member" && e.state_key) {
        if (c.membership === "join") room.members.set(e.state_key, c.displayname || e.state_key);
        else room.members.delete(e.state_key);
      }
      if (e.type === "io.element.functional_members" && e.sender === this.options.bot) {
        room.serviceUsers = Array.isArray(c.service_members) ? c.service_members : [];
      }
    }
    room.ownContact = this.findOwnContact(room);
    const match = room.protocol ? room.protocol === this.protocolId :
      this.manifest.id === "whatsapp" && (/@(g\.us|s\.whatsapp\.net|lid|newsletter|broadcast)$/.test(room.jid ?? "")
        || [...room.members.keys()].some(user => user.startsWith("@whatsapp_")));
    if (!match) {
      this.rooms.delete(id);
      return;
    }
    room.unread = delta.unread_notifications?.notification_count ?? room.unread;
    this.rooms.set(id, room);
    return room;
  }

  /** The bridge's user for a WhatsApp contact id: a phone number, or `lid-` and a hidden id. */
  private contactUser(contact: string): string {
    return `@whatsapp_${contact}:${this.options.bot?.replace(/^[^:]*:/, "")}`;
  }

  /**
   * Without a double puppet, the bridge adds a user for our own contact to each direct chat, often under a hidden id
   * that only the bridge knows. It marks that user as a service member, so the hub can tell it from another person.
   */
  private findOwnContact(room: Portal): string | undefined {
    const [, id, server] = /^(\d+)@(s\.whatsapp\.net|lid)$/.exec(room.jid ?? "") ?? [];
    if (!id) return undefined;
    const peer = this.contactUser(server === "lid" ? "lid-" + id : id);
    const contacts = (room.serviceUsers ?? []).filter(user => {
      const contact = /^@whatsapp_((?:lid-)?\d+):/.exec(user)?.[1];
      return contact && user === this.contactUser(contact) && user !== peer && !WHATSAPP_AI_NUMBER.test(contact);
    });
    // WARNING: Only one of them can be us. With more, nothing says which.
    return contacts.length === 1 ? contacts[0] : undefined;
  }

  /** Only what the rooms say now counts, so a user that no room marks any more is another person again. */
  private refreshOwnContacts(): void {
    this.ownContacts = new Set([...this.rooms.values()].flatMap(room => room.ownContact ?? []));
  }

  private isSelf(user: string): boolean {
    return this.self.has(user) || this.ownContacts.has(user);
  }

  private describe(id: string, room: Portal): InboundThreadUpsert {
    const peers = [...room.members.keys()].filter(k => !this.isSelf(k) && k !== this.options.bot
      && !BUILT_IN_BOTS.test(k) && !this.botPattern?.test(k));
    const direct = /@(s\.whatsapp\.net|lid)$/.test(room.jid ?? "");
    const group = /@(g\.us|newsletter|broadcast)$/.test(room.jid ?? "");
    const handles = new Set(peers);
    if (room.jid) handles.add(room.jid);
    if (room.jid?.endsWith("@s.whatsapp.net")) handles.add("+" + room.jid.split("@")[0]);
    return {
      externalId: id, accountId: "default",
      title: room.name || room.bridgeName || peers.map(k => room.members.get(k)).join(", ") || room.jid || id,
      isGroup: group || (!direct && peers.length > 1),
      participantHandles: [...handles], unreadCount: room.unread,
    };
  }

  /** What the sender wrote or, for a file without a name of its own, its name. */
  private bodyOf({ content }: MatrixEvent): string {
    const body = content.body ?? "";
    return content["m.relates_to"]?.["m.in_reply_to"] ? stripReplyFallback(body) : body;
  }

  private mapAttachments(e: MatrixEvent): CommsAttachment[] {
    const c = e.content;
    if (!isMedia(c)) return [];
    const audio = c.msgtype === "m.audio";
    const { mimetype, size } = c.info ?? {};
    const mime = typeof mimetype === "string" && mimetype ? mimetype : audio ? "audio/ogg" : null;
    return [{
      id: `${this.manifest.id}:${e.event_id}:media`, externalId: c.url,
      name: c.filename || this.bodyOf(e) || null, mime, size: Number.isFinite(size) ? size! : null,
      transcriptStatus: audio || mime?.startsWith("audio/") ? "pending" : "none",
      ...(c["org.matrix.msc3245.voice"] && { isVoiceNote: true }),
    }];
  }

  private mapMessage(e: MatrixEvent, room: Portal, thread: InboundThreadUpsert): CommsMessage {
    const mine = this.isSelf(e.sender);
    const reply = e.content["m.relates_to"]?.["m.in_reply_to"]?.event_id;
    return {
      id: this.manifest.id + ":" + e.event_id, externalId: e.event_id,
      channel: this.manifest.id, threadId: thread.externalId,
      sender: mine ? "Me" : room.members.get(e.sender) || (thread.isGroup ? e.sender : thread.title),
      senderId: e.sender, isFromMe: mine, ts: e.origin_server_ts,
      text: this.bodyOf(e),
      replyTo: reply ? { id: reply } : null,
      edits: [], deleted: false, reactions: [], attachments: this.mapAttachments(e), truncated: false,
      extra: {
        isMention: e.content["m.mentions"]?.user_ids?.some(k => this.isSelf(k)) ?? false,
        isAlert: /@(newsletter|broadcast)$/.test(room.jid ?? ""),
      },
    };
  }

  async *syncSince(cursor: string | null): AsyncIterable<InboundEvent> {
    yield* this.trackedSync(this.options.syncTimeoutMs ?? 0, undefined, cursor);
  }

  /** Waits up to `timeoutMs` for new events. Call it in a loop for realtime delivery; aborting `signal` ends it quietly. */
  async *syncLongPoll(timeoutMs = 30_000, signal?: AbortSignal): AsyncIterable<InboundEvent> {
    if (!signal?.aborted) yield* this.trackedSync(timeoutMs, signal);
  }

  /** Starts a background `/sync` long-poll loop when `realtime: true` is configured. Returns a stop function. */
  startRealtime(onEvents: (events: InboundEvent[]) => Promise<void>, store?: CursorStore): () => void {
    if (!this.options.realtime) return () => {};
    const controller = new AbortController();
    const timeoutMs = Math.max(1_000, this.options.syncTimeoutMs ?? 25_000);
    const loop = async (): Promise<void> => {
      let failures = 0;
      while (!controller.signal.aborted) {
        try {
          const batch: InboundEvent[] = [];
          const acknowledge = async () => {
            if (batch.length) await onEvents(batch);
          };
          for await (const ev of this.trackedSync(timeoutMs, controller.signal, null, store, acknowledge)) {
            if (controller.signal.aborted) return;
            batch.push(ev);
          }
          failures = 0;
        } catch {
          if (controller.signal.aborted) return;
          failures += 1;
          const backoffMs = Math.min(30_000, 1_000 * 2 ** Math.min(failures - 1, 5));
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, backoffMs);
            timer.unref?.();
            controller.signal.addEventListener("abort", () => {
              clearTimeout(timer);
              resolve();
            }, { once: true });
          });
        }
      }
    };
    void loop();
    return () => {
      controller.abort();
    };
  }

  private restoreRooms(saved?: MatrixCursor): void {
    this.rooms.clear();
    for (const [id, room] of saved?.portals ?? []) this.rooms.set(id, { ...room, members: new Map(room.members) });
    this.refreshOwnContacts();
    this.managementJoined = saved?.managementJoined ?? false;
    this.botPresent = saved?.botPresent ?? false;
  }

  private async restore(cursor?: string | null): Promise<void> {
    const me = await this.request<{ user_id: string }>("/account/whoami");
    if (!me.user_id || (this.options.user && me.user_id !== this.options.user)) {
      throw new Error("Matrix account mismatch");
    }
    this.self.add(me.user_id);
    if (cursor?.startsWith("{")) {
      const saved = JSON.parse(cursor) as MatrixCursor;
      if (saved.next_batch && saved.server === this.options.homeserverUrl && saved.user === me.user_id &&
          saved.protocol === this.protocolId && saved.management === this.options.managementRoom && saved.bot === this.options.bot) {
        this.restoreRooms(saved);
        this.lastEvents = new Map(saved.lastEvents);
        this.nextBatch = saved.next_batch;
        this.syncCursor = cursor;
      }
    }
    this.matrixUser = me.user_id;
  }

  private async *trackedSync(
    timeoutMs: number, signal?: AbortSignal, cursor?: string | null, store = this.options.cursorStore,
    acknowledge?: () => Promise<void>,
  ): AsyncIterable<InboundEvent> {
    if (this.syncing) {
      if (acknowledge) await new Promise(resolve => setTimeout(resolve, 100));
      return;
    }
    this.syncing = true;
    let committed = false;
    try {
      if (!this.matrixUser) await this.restore(cursor ?? store?.get(this.manifest.id));
      const { token, lastEvents } = yield* this.sync(timeoutMs, signal);
      signal?.throwIfAborted();
      await acknowledge?.();
      signal?.throwIfAborted();
      const checkpoint: MatrixCursor = {
        user: this.matrixUser!, server: this.options.homeserverUrl, protocol: this.protocolId,
        management: this.options.managementRoom, bot: this.options.bot,
        managementJoined: this.managementJoined, botPresent: this.botPresent,
        portals: [...this.rooms].map(([id, room]) => [id, { ...room, members: [...room.members] }]),
        next_batch: token, lastEvents: [...lastEvents],
      };
      const serialized = JSON.stringify(checkpoint);
      store?.set(this.manifest.id, serialized);
      this.syncCursor = serialized;
      this.nextBatch = token;
      this.lastEvents = lastEvents;
      committed = true;
    } catch (error) {
      if (signal?.aborted) return;
      this.error = "Matrix sync failed";
      throw error;
    } finally {
      this.syncing = false;
      if (!committed) this.restoreRooms(this.syncCursor ? JSON.parse(this.syncCursor) as MatrixCursor : undefined);
    }
  }

  private async recoverGap(id: string, delta: RoomDelta, signal?: AbortSignal): Promise<MatrixEvent[]> {
    const timeline = delta.timeline!;
    const anchor = this.lastEvents.get(id);
    const current = timeline.events ?? [];
    const overlap = anchor ? current.findIndex(e => e.event_id === anchor) : -1;
    if (overlap >= 0) return current.slice(overlap + 1);
    const seen = new Set(current.map(e => e.event_id));
    const older: MatrixEvent[] = [];
    let from = timeline.prev_batch;
    for (let page = 0; page < 10; page++) {
      const params = new URLSearchParams({ dir: "b", limit: "100" });
      if (from) params.set("from", from);
      if (!anchor && this.nextBatch) params.set("to", this.nextBatch);
      const { chunk, end } = await this.request<{ chunk: MatrixEvent[]; end?: string }>(
        roomPath(id) + "/messages?" + params, undefined, { timeoutMs: REQUEST_TIMEOUT_MS, signal },
      );
      for (const e of chunk) {
        if (anchor && e.event_id === anchor) return older.reverse().concat(current);
        if (!e.event_id || seen.has(e.event_id)) continue;
        seen.add(e.event_id);
        older.push(e);
      }
      if (!this.nextBatch || (!anchor && (!end || end === this.nextBatch))) return older.reverse().concat(current);
      if (!end || end === from) break;
      from = end;
    }
    throw new Error("Matrix timeline gap could not be recovered for " + id);
  }

  private async messagesWithRetry(
    id: string,
    limit: number,
    before?: string | null,
    maxRetries = 4,
  ): Promise<{ chunk: MatrixEvent[]; end?: string }> {
    let attempt = 0;
    while (true) {
      try {
        return await this.messages(id, limit, before);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const retryable = /Matrix HTTP (429|5\d\d)/.test(msg) || /timeout|aborted|ECONNRESET/i.test(msg);
        if (!retryable || attempt >= maxRetries) throw err;
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, Math.min(10_000, 400 * 2 ** (attempt - 1))));
      }
    }
  }

  async *backfill(opts: BackfillOptions = {}): AsyncIterable<InboundEvent> {
    if (!this.rooms.size) {
      for await (const ev of this.sync()) {
        yield { ...ev, cursor: undefined };
      }
    }
    const pageSize = Math.max(1, Math.min(100, Math.floor(opts.pageSize ?? 100)));
    const maxPages = Math.max(1, Math.floor(opts.maxPagesPerThread ?? 200));
    const maxRooms =
      typeof opts.maxThreads === "number" && opts.maxThreads > 0
        ? Math.floor(opts.maxThreads)
        : this.rooms.size;

    let threadsProcessed = 0;
    let threadsSkipped = 0;
    let messagesEmitted = 0;

    for (const [id, room] of this.rooms.entries()) {
      if (threadsProcessed >= maxRooms) break;
      if (id === this.options.managementRoom) {
        threadsSkipped += 1;
        continue;
      }
      if (room.jid?.toLowerCase() === "status@broadcast") {
        threadsSkipped += 1;
        continue;
      }

      // Pages run newest first, so a reaction or edit can come before its message.
      const held: InboundEvent[] = [];
      let from: string | undefined;
      for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
        const page = await this.messagesWithRetry(id, pageSize, from);
        const chunk = Array.isArray(page.chunk) ? page.chunk : [];
        if (chunk.length === 0) break;

        const later: InboundEvent[] = [];
        for (const ev of this.events(id, room, [...chunk].reverse())) {
          if (ev.kind !== "message.upserted") {
            later.push({ ...ev, cursor: undefined });
            continue;
          }
          messagesEmitted += 1;
          yield { ...ev, cursor: undefined };
        }
        held.unshift(...later);

        if (!page.end || page.end === from || chunk.length < pageSize) {
          break;
        }
        from = page.end;
      }
      yield* held;

      threadsProcessed += 1;
      opts.onProgress?.({
        channel: this.manifest.id,
        threadsProcessed,
        threadsSkipped,
        messagesEmitted,
        detail: room.name || room.jid || id,
      });
    }
  }

  private async *sync(timeoutMs = 0, signal?: AbortSignal): AsyncGenerator<InboundEvent, { token: string; lastEvents: Map<string, string> }> {
    if (!this.matrixUser) await this.restore();
    const wait = this.nextBatch ? Math.max(0, Math.floor(timeoutMs)) : 0;
    const params = new URLSearchParams({
      timeout: String(wait), set_presence: "offline",
      filter: JSON.stringify({ presence: { not_types: ["*"] }, account_data: { not_types: ["*"] }, room: {
        account_data: { not_types: ["*"] },
        state: { types: ["m.room.name", "m.room.member", "m.bridge", "uk.half-shot.bridge", "io.element.functional_members",
          ...(this.onRtcNotification ? rtcEvents : [])] },
        timeline: { limit: 20 }, ephemeral: { types: [] },
      } }),
    });
    if (this.nextBatch) params.set("since", this.nextBatch);
    const data = await this.request<SyncResponse>("/sync?" + params, undefined, {
      timeoutMs: REQUEST_TIMEOUT_MS + wait, signal,
    });
    if (!data.next_batch) throw new Error("Missing Matrix sync checkpoint");
    const management = this.options.managementRoom;
    const lastEvents = new Map(this.lastEvents);
    for (const id of Object.keys(data.rooms?.leave ?? {})) {
      lastEvents.delete(id);
      this.rooms.delete(id);
      if (id === management) this.managementJoined = this.botPresent = false;
    }
    const joined = data.rooms?.join ?? {};
    if (joined[management]) {
      this.managementJoined = true;
      for (const e of [...joined[management].state?.events ?? [], ...joined[management].timeline?.events ?? []]) {
        if (e.type === "m.room.member" && e.state_key === this.options.bot) this.botPresent = e.content.membership === "join";
        if (e.sender === this.options.bot) this.observe(e);
      }
      const { events = [], limited } = joined[management].timeline ?? {};
      if (this.readBridgeState(events)) this.bridgeStateRead = true;
      else if (limited) this.bridgeStateRead = false;
    }
    if (this.managementJoined && !this.bridgeStateRead) await this.recoverBridgeState();
    const missing: { id: string; room: Portal; events: MatrixEvent[] }[] = [];
    // Read every room before reporting one, because any of them can show which contact user is our own.
    const updated = Object.entries(joined).filter(([id]) => id !== management)
      .map(([id, delta]) => ({ id, delta, fresh: !this.rooms.has(id), room: this.updateRoom(id, delta) }));
    this.refreshOwnContacts();
    for (const { id, delta, fresh, room } of updated) {
      if (!room) continue;
      const events = delta.timeline?.limited ? await this.recoverGap(id, delta, signal) : delta.timeline?.events ?? [];
      const latest = events.findLast(e => e.event_id);
      if (latest) lastEvents.set(id, latest.event_id);
      for (const event of events) {
        if (event.sender === this.options.bot) this.observe(event);
      }
      if (this.onRtcNotification) {
        for (const event of [...delta.state?.events ?? [], ...events]) {
          if (!rtcEvents.has(event.type) || this.isSelf(event.sender)) continue;
          if (event.content.notification_type === "ring" && this.now() - event.origin_server_ts >= 60000) continue;
          await this.onRtcNotification({ ...event, room_id: id });
        }
      }
      if (fresh && !delta.timeline?.limited && !events.some(e => isMessage(e) && e.sender !== this.options.bot)) {
        missing.push({ id, room, events });
      } else {
        yield* this.events(id, room, events);
      }
    }
    for (let i = 0; i < missing.length; i += 6) {
      const pages = await Promise.all(missing.slice(i, i + 6).map(async entry => {
        const page = await this.messages(entry.id, 50);
        return { ...entry, events: page.chunk.reverse() };
      }));
      for (const entry of pages) {
        const latest = entry.events.findLast(e => e.event_id);
        if (latest) lastEvents.set(entry.id, latest.event_id);
        yield* this.events(entry.id, entry.room, entry.events);
      }
    }
    this.lastSyncAt = this.now();
    this.error = !this.rooms.size ? "No joined portals. Check bridge login" :
      management && !this.managementJoined ? "Matrix management room unavailable" : null;
    return { token: data.next_batch, lastEvents };
  }

  private mapReaction(e: MatrixEvent, room: Portal): CommsReaction | null {
    const relation = e.content["m.relates_to"];
    if (e.type !== "m.reaction" || relation?.rel_type !== "m.annotation" || !relation.key) return null;
    const mine = this.isSelf(e.sender);
    return {
      key: relation.key, emoji: relation.key, ts: e.origin_server_ts, externalId: e.event_id,
      senderId: mine ? "me" : e.sender, sender: mine ? "Me" : room.members.get(e.sender) ?? e.sender,
    };
  }

  private isBridgeStatus(e: MatrixEvent): boolean {
    return e.type === "com.beeper.message_send_status" && !!this.options.bot && e.sender === this.options.bot;
  }

  private *events(id: string, room: Portal, events: MatrixEvent[]): Iterable<InboundEvent> {
    const thread = this.describe(id, room);
    const common = { channel: this.manifest.id, accountId: thread.accountId };
    let emitted = false;
    for (const e of events) {
      if (e.type === "m.room.redaction" && e.redacts) {
        yield { kind: "message.deleted", ...common, externalThreadId: id, externalMessageId: e.redacts };
      }
      const relation = e.content["m.relates_to"];
      if (relation?.event_id && this.isBridgeStatus(e) && e.content.status === "SUCCESS") {
        yield { kind: "message.delivered", ...common, externalThreadId: id, externalMessageId: relation.event_id };
      }
      if (relation?.event_id && e.sender !== this.options.bot) {
        const target = { ...common, externalThreadId: id, externalMessageId: relation.event_id };
        const edited = e.type === "m.room.message" && relation.rel_type === "m.replace" && e.content["m.new_content"]?.body;
        if (edited) yield { kind: "message.edited", ...target, text: edited, ts: e.origin_server_ts };
        const reaction = this.mapReaction(e, room);
        if (reaction) yield { kind: "message.reaction", ...target, reaction };
      }
      if (!isMessage(e) || e.sender === this.options.bot) continue;
      if (!this.isSelf(e.sender)) this.lastInboundAt = Math.max(this.lastInboundAt, e.origin_server_ts);
      const { id: _id, threadId: _thread, ...message } = this.mapMessage(e, room, thread);
      yield { kind: "message.upserted", ...common, thread, message, partial: true };
      emitted = true;
    }
    if (!emitted) yield { kind: "thread.read", ...common, externalThreadId: id, unreadCount: room.unread };
  }

  async health(): Promise<AdapterHealth> {
    const error = this.loginProblem() ?? this.error;
    return createHealthSnapshot(this.manifest, {
      allowSends: !!this.options.allowSends, allowGroupSends: !!this.options.allowGroupSends,
      status: error || !this.lastSyncAt ? "degraded" : "connected",
      lastSyncAt: this.lastSyncAt, lastError: error,
      details: {
        accountId: "default", portals: this.rooms.size,
        ...(this.bridgeState && { bridgeState: this.bridgeState.event, bridgeStateAt: this.bridgeState.at }),
      },
    });
  }

  async fetchThreadHistory(id: string, opts: HistoryOptions = {}): Promise<FullReadEnvelope> {
    const room = this.rooms.get(id);
    if (!room) throw new Error("Unknown Matrix portal");
    const thread = this.describe(id, room);
    const page = await this.messages(id, Math.min(500, opts.limit ?? 50), opts.before);
    const reactions = new Map<string, CommsMessage["reactions"]>();
    const redacted = new Set(page.chunk.filter(e => e.type === "m.room.redaction").map(e => e.redacts));
    for (const event of page.chunk) {
      const target = event.content["m.relates_to"]?.event_id;
      const reaction = this.mapReaction(event, room);
      if (!target || !reaction || redacted.has(event.event_id)) continue;
      const list = reactions.get(target) ?? [];
      if (list.some(r => r.senderId === reaction.senderId && r.key === reaction.key)) continue;
      reactions.set(target, [...list, reaction]);
    }
    const messages = page.chunk.filter(e => isMessage(e) && e.sender !== this.options.bot)
      .reverse().map(e => ({ ...this.mapMessage(e, room, thread), reactions: reactions.get(e.event_id) ?? [] }));
    return {
      channel: this.manifest.id, schema: MSGSCHEMA_VERSION, thread, messages, count: messages.length,
      complete: !page.end, truncated: !!page.end, more: page.end || null,
    };
  }

  private async mutate(id: string, operation: () => Promise<void>) {
    const room = this.rooms.get(id);
    if (!this.options.allowSends || !room || !this.managementJoined || !this.botPresent || !this.options.bot ||
        this.error || this.sending || !this.lastSyncAt || this.now() - this.lastSyncAt > 600_000 ||
        (this.describe(id, room).isGroup && !this.options.allowGroupSends) ||
        /@(newsletter|broadcast)$/.test(room.jid ?? "")) return { ok: false, error: "Matrix mutation unavailable" };
    this.sending = true;
    try {
      await this.beforeSend();
      await operation();
      return { ok: true };
    } catch {
      return { ok: false, error: "Matrix mutation failed" };
    } finally {
      this.sending = false;
    }
  }

  async sendReadReceipt(id: string, eventId: string): Promise<boolean> {
    const room = this.rooms.get(id);
    if (!this.manifest.capabilities.readReceipts || !this.options.allowSends || !room ||
        (this.describe(id, room).isGroup && !this.options.allowGroupSends) ||
        /@(newsletter|broadcast)$/.test(room.jid ?? "")) return false;
    const response = await this.fetchMatrix(
      `/client/v3${roomPath(id)}/receipt/m.read/${encodeURIComponent(eventId)}`,
      { method: "POST", contentType: "application/json", body: "{}" });
    return response.ok;
  }

  private async sendEvent(room: string, path: string, content: Content) {
    const receipt = await this.request<{ event_id?: string }>(
      `${roomPath(room)}/${path}/${crypto.randomUUID()}`, content);
    if (!receipt.event_id) throw new Error("Missing Matrix receipt");
    return receipt.event_id;
  }

  private async findOwnReaction(room: string, eventId: string, emoji: string): Promise<string | undefined> {
    const response = await this.fetchMatrix(
      `/client/v1${roomPath(room)}/relations/${encodeURIComponent(eventId)}/m.annotation/m.reaction?limit=100`,
      { method: "GET" });
    if (!response.ok) throw new Error("Matrix reactions unavailable");
    const { chunk = [], next_batch } = await response.json() as { chunk?: MatrixEvent[]; next_batch?: string };
    const mine = chunk.find(e => this.isSelf(e.sender) && e.content["m.relates_to"]?.key === emoji)?.event_id;
    if (!mine && next_batch) throw new Error("Matrix reaction not found in the first page");
    return mine;
  }

  async react(room: string, eventId: string, emoji: string, opts?: {
    remove?: boolean; accountId?: string; externalReactionId?: string;
  }): Promise<AdapterReactionResult> {
    if (opts?.remove) {
      if (!this.rooms.has(room)) return { ok: false, error: "Matrix mutation unavailable" };
      const id = opts.externalReactionId ?? await this.findOwnReaction(room, eventId, emoji);
      return id ? this.deleteMessage(room, id) : this.mutate(room, async () => {});
    }
    let externalReactionId: string | undefined;
    const result = await this.mutate(room, async () => {
      externalReactionId = await this.sendEvent(room, "send/m.reaction", {
        "m.relates_to": { rel_type: "m.annotation", event_id: eventId, key: emoji },
      });
    });
    return { ...result, ...(externalReactionId && { externalReactionId }) };
  }

  editMessage(room: string, eventId: string, text: string, _opts?: { accountId?: string }) {
    return this.mutate(room, async () => {
      await this.putMessage(room, crypto.randomUUID(), {
        msgtype: "m.text", body: "* " + text, "m.new_content": { msgtype: "m.text", body: text },
        "m.relates_to": { rel_type: "m.replace", event_id: eventId },
      });
    });
  }

  deleteMessage(room: string, eventId: string, _opts?: { accountId?: string }) {
    return this.mutate(room, async () => {
      await this.sendEvent(room, "redact/" + encodeURIComponent(eventId), {});
    });
  }

  private outboundContents(req: AdapterSendRequest, media: OutboundMedia[]): Content[] {
    const voice = media.some(m => m.voice);
    // WARNING: WhatsApp drops audio captions, and other bridges may drop any caption, so that text goes out as its own event.
    const caption = !voice && !!req.text.trim() && this.protocolId === "whatsapp" &&
      !!media[0] && messageType(media[0].mime) !== "m.audio";
    const contents: Content[] = media.map((m, i) => ({
      msgtype: messageType(m.mime), body: caption && i === 0 ? req.text : m.name, filename: m.name,
      info: { mimetype: m.mime, size: m.bytes.byteLength, ...(m.durationMs ? { duration: m.durationMs } : {}) },
      ...(m.voice && {
        "org.matrix.msc3245.voice": {}, "org.matrix.msc1767.audio": { duration: m.durationMs ?? 0 },
      }),
    }));
    if (!voice && !caption && req.text.trim()) contents.push({ msgtype: "m.text", body: req.text });
    if (contents[0] && req.replyToExternalId) {
      contents[0]["m.relates_to"] = { "m.in_reply_to": { event_id: req.replyToExternalId } };
    }
    return contents;
  }

  /**
   * Has the bridge look up a phone number and then open a chat with it. Nothing reaches the other person yet.
   * The room must belong to exactly the contact that the lookup names.
   */
  private async startChat(number: string): Promise<StartedChat | { error: string }> {
    const lookup = await this.runBridgeCommand("resolve-identifier +" + number);
    if ("error" in lookup) return lookup;
    const answer = lookup.reply.body ?? "";
    // WARNING: The contact chooses the name after the id. Only the fixed start of the answer may decide.
    const contact = /^Found `(lid-\d+|\d+)`(?= \/|$)/.exec(answer)?.[1];
    if (!contact) {
      return { error: /^(Failed to resolve identifier: .* not on WhatsApp|Identifier .* not found)/i.test(answer) ?
        "This number is not on WhatsApp" : "The bridge could not look up this number" };
    }
    const lid = contact.startsWith("lid-");
    if (!lid && contact !== number) return { error: "WhatsApp did not confirm this number" };

    const started = await this.runBridgeCommand("start-chat +" + number);
    if ("error" in started) return started;
    const text = started.reply.formatted_body ?? started.reply.body ?? "";
    const links = text.replaceAll("\\", "").matchAll(/matrix\.to\/#\/([^\s"'<>()?]+)/g);
    const rooms = new Set([...links].map(link => decodeURIComponent(link[1]!)).filter(target => target.startsWith("!")));
    const [id] = rooms;
    // WARNING: A contact's name can hold a room link too, so more than one room is no answer.
    if (!id || rooms.size > 1) return { error: "The bridge could not start this chat" };
    // The bridge can have a user for this person under the hidden id and one under the number.
    const theirs = new Set([this.contactUser(contact), this.contactUser(number)]);
    return this.checkStartedChat(id, lid ? contact.slice(4) + "@lid" : contact + "@s.whatsapp.net", theirs);
  }

  /** Runs one command in the management room and returns its only answer. */
  private async runBridgeCommand(body: string): Promise<{ reply: Content } | { error: string }> {
    const { managementRoom, bot } = this.options;
    const command = await this.putMessage(managementRoom, crypto.randomUUID(), { msgtype: "m.text", body });
    const isEndOf = (e: MatrixEvent, id: string) => this.isBridgeStatus(e) &&
      e.content["m.relates_to"]?.event_id === id && /^(SUCCESS|FAIL)/.test(e.content.status ?? "");
    for (const delay of [0, 250, 500, ...Array<number>(15).fill(1000)]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      const { chunk } = await this.messages(managementRoom, 50);
      const events = chunk.reverse();
      const at = events.findIndex(e => e.event_id === command);
      if (at < 0) continue;
      // WARNING: The bridge runs commands side by side and its answers name none, so a late one can look like ours.
      const before = events.slice(0, at);
      if (before.some((e, i) => e.type === "m.room.message" && e.sender !== bot &&
          !before.slice(i).some(end => isEndOf(end, e.event_id)))) {
        return { error: "An earlier bridge command has not finished. Try again later" };
      }
      const after = events.slice(at + 1);
      const end = after.findIndex(e => isEndOf(e, command));
      if (end < 0) continue;
      const replies = after.slice(0, end).filter(e => e.type === "m.room.message");
      if (replies.some(e => e.sender !== bot)) return { error: "The bridge was busy with another command. Try again" };
      if (replies.length !== 1 || after[end]!.content.status !== "SUCCESS") {
        return { error: "The bridge did not give one clear answer. Try again" };
      }
      return { reply: replies[0]!.content };
    }
    return { error: "The bridge did not finish in time" };
  }

  private async checkStartedChat(
    id: string, jid: string, theirs: ReadonlySet<string>,
  ): Promise<StartedChat | { error: string }> {
    const events = await this.request<MatrixEvent[]>(roomPath(id) + "/state");
    const known = this.rooms.has(id);
    const room = this.updateRoom(id, { state: { events } });
    this.refreshOwnContacts();
    // The next sync must still see a room it has not reported as new.
    if (!known) this.rooms.delete(id);
    if (room?.jid !== jid) return { error: "The bridge opened a different chat" };
    // WARNING: Someone invited can read the message too once they join.
    const members = events.filter(e => e.type === "m.room.member" && /^(join|invite)$/.test(e.content.membership ?? ""))
      .map(e => e.state_key ?? "");
    if (members.some(user => !theirs.has(user) && !this.isSelf(user) && user !== this.options.bot)) {
      return { error: "The WhatsApp room for this number also holds someone else, so nothing was sent" };
    }
    return { id, recipientIds: [jid, ...members.filter(user => theirs.has(user))] };
  }

  refuseFiles({ files, hasText }: Pick<OutgoingFiles, "files" | "hasText">): string | null {
    return this.manifest.id === "instagram" && files.length + Number(!!hasText) > 1 ? ONE_AT_A_TIME : null;
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResult> {
    let id = req.externalThreadId;
    const room = this.rooms.get(id);
    const newNumber = this.options.startChats && !room ? /^(\d+)@s\.whatsapp\.net$/.exec(id)?.[1] : undefined;
    const blocked = (error: string): AdapterSendResult => ({ outcome: "failed_before_send", error });
    const voice = !!req.voiceNote || req.kind === "voice";
    const hasMedia = !!req.attachments?.length || (voice && !!req.audioBytes?.byteLength);
    if (!this.options.allowSends || (!room && !newNumber) || !this.managementJoined || !this.botPresent ||
        !this.options.bot || this.error || this.sending || !this.lastSyncAt || this.now() - this.lastSyncAt > 600_000 ||
        req.isGroup !== (!!room && this.describe(id, room).isGroup) || (req.isGroup && !this.options.allowGroupSends) ||
        (voice ? !hasMedia : !hasMedia && !req.text.trim()) || !req.clientRequestId ||
        /@(newsletter|broadcast)$/.test(room?.jid ?? "")) return blocked("Matrix send unavailable");
    this.sending = true;
    let attempted = false;
    let recipientIds: string[] = [];
    let pendingDelivery: PendingDelivery | undefined;
    let failure = "Attachment could not be read";
    try {
      const media = await loadMedia(req);
      const contents = this.outboundContents(req, media);
      // WARNING: Instagram pacing counts one event per send. Several events would bypass its 20 s gap and daily cap.
      if (this.manifest.id === "instagram" && contents.length > 1) {
        return blocked(ONE_AT_A_TIME);
      }
      failure = "Bridge safety check failed";
      await this.beforeSend();
      if (newNumber) {
        failure = "The bridge opened no chat this account can write in";
        const started = await this.startChat(newNumber);
        if ("error" in started) return blocked(started.error);
        id = started.id;
        recipientIds = started.recipientIds;
      }
      failure = "Matrix media upload failed";
      for (const [i, item] of media.entries()) contents[i]!.url = await this.uploadMedia(item);
      attempted = true;
      const pending = new Set<string>();
      let eventId = "";
      for (const [i, content] of contents.entries()) {
        eventId = await this.putMessage(id, req.clientRequestId + (i ? ":" + i : ""), content);
        pending.add(eventId);
      }
      const receipt = { externalMessageId: eventId, ...(newNumber && { externalThreadId: id, recipientIds }) };
      pendingDelivery = { ...receipt, unconfirmedIds: [...pending] };
      const seconds = media.length ? 30 : 10;
      for (const delay of [0, 250, 500, ...Array<number>(seconds).fill(1000)]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        const { chunk } = await this.messages(id, 30);
        let failed: MatrixEvent | undefined;
        for (const sent of pending) {
          const status = chunk.find(e => this.isBridgeStatus(e) && e.content["m.relates_to"]?.event_id === sent);
          if (status?.content.status === "SUCCESS") pending.delete(sent);
          else if (status?.content.status?.startsWith("FAIL")) failed = status;
        }
        pendingDelivery = { ...receipt, unconfirmedIds: [...pending] };
        if (failed) {
          this.checkRestriction(JSON.stringify(failed.content));
          break;
        }
        if (!pending.size) {
          return { outcome: "sent", ...receipt };
        }
      }
    } catch {
      if (!attempted) return blocked(failure);
    } finally {
      this.sending = false;
    }
    return { outcome: "uncertain", error: "Bridge did not confirm delivery", ...(pendingDelivery && { pendingDelivery }) };
  }
}
