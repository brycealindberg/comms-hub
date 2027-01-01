import type { AdapterSendRequest, AdapterWebhookRequest, AttachmentDownloadContext, CommsAttachment, HistoryOptions, InboundEvent } from "@comms-hub/contracts";
import {
  FeedAdapter, feedManifest, historyPage, HttpBridgeAdapter, refused, timestampMs,
  type FeedMessage, type FeedOptions, type HttpBridgeOptions,
} from "@comms-hub/adapter-sdk";

const displayMeta = { label: "Telegram (experimental, live use unverified)", shortLabel: "TG" };

export class TelegramBridgeAdapter extends HttpBridgeAdapter {
  constructor(opts: HttpBridgeOptions) {
    super("telegram", { ...opts, displayName: "Telegram", displayMeta, capabilities: { markRead: true, ...opts.capabilities } });
  }
}

export interface TelegramOptions extends FeedOptions {
  botToken: string;
  baseUrl?: string;
}

interface User { id: number; username?: string; first_name?: string; last_name?: string }
interface Chat extends User { type: string; title?: string }
interface FileInfo { file_id: string; file_size?: number; file_name?: string; mime_type?: string }
interface Message {
  message_id: number;
  message_thread_id?: number;
  date: number;
  from?: User;
  chat: Chat;
  text?: string;
  caption?: string;
  reply_to_message?: Message;
  voice?: FileInfo;
  audio?: FileInfo;
  document?: FileInfo;
  photo?: FileInfo[];
  video?: FileInfo;
  business_connection_id?: string;
}
interface Reaction { emoji?: string; custom_emoji_id?: string }
interface Update {
  update_id: number;
  message?: Message;
  edited_message?: Message;
  channel_post?: Message;
  business_message?: Message;
  edited_business_message?: Message;
  message_reaction?: { chat: Chat; message_id: number; user?: User; actor_chat?: Chat; date?: number;
    old_reaction: Reaction[]; new_reaction: Reaction[] };
}

function name(user?: User) {
  return [user?.first_name, user?.last_name].filter(Boolean).join(" ") || user?.username || String(user?.id ?? "Telegram");
}

export class TelegramAdapter extends FeedAdapter {
  readonly manifest = { ...feedManifest("telegram", "Telegram", { groupSend: true }), displayMeta };
  private readonly config: TelegramOptions;
  private readonly recent = new Map<string, FeedMessage>();

  constructor(options: TelegramOptions) {
    super(options);
    if (!options.botToken) throw new Error("Telegram bot token required");
    this.config = options;
  }

  private async api<T>(method: string, body: unknown): Promise<T> {
    const url = (this.config.baseUrl ?? "https://api.telegram.org") + "/bot" + this.config.botToken + "/" + method;
    const response = await this.request<{ ok: boolean; result: T }>(url, {}, "POST", body);
    if (!response?.ok) throw new Error("Telegram did not confirm " + method);
    return response.result;
  }

  private normalize(update: Update): InboundEvent[] {
    const reaction = update.message_reaction;
    if (reaction) {
      const sender = reaction.user ?? reaction.actor_chat;
      const key = (r: Reaction) => r.emoji ?? r.custom_emoji_id ?? "paid";
      const before = reaction.old_reaction.map(key);
      const after = reaction.new_reaction.map(key);
      return [...new Set([...before, ...after])].filter(k => before.includes(k) !== after.includes(k)).map(k => ({
        kind: "message.reaction", channel: "telegram", accountId: this.accountId, removed: !after.includes(k),
        externalThreadId: String(reaction.chat.id), externalMessageId: reaction.chat.id + ":" + reaction.message_id,
        reaction: { key: k, emoji: k, sender: name(sender), senderId: sender && String(sender.id),
          ts: reaction.date && timestampMs(reaction.date) },
      }));
    }
    const m = update.message ?? update.edited_message ?? update.channel_post ?? update.business_message ?? update.edited_business_message;
    if (!m) return [];
    const chat = String(m.chat.id);
    const externalId = chat + ":" + m.message_id;
    const quote = m.reply_to_message;
    const file = m.voice ?? m.document ?? m.audio ?? m.photo?.at(-1) ?? m.video;
    const mime = file?.mime_type ?? (m.voice ? "audio/ogg" : m.photo ? "image/jpeg" : "application/octet-stream");
    const event = this.event({
      externalId: chat, title: m.chat.title || name(m.chat), isGroup: m.chat.type !== "private",
      participantHandles: [m.chat.username ? "@" + m.chat.username : chat],
    }, {
      externalId, sender: name(m.from ?? m.chat), senderId: String(m.from?.id ?? m.chat.id), isFromMe: false,
      ts: timestampMs(m.date), text: m.text ?? m.caption ?? "",
      replyTo: quote && { id: chat + ":" + quote.message_id, text: quote.text ?? quote.caption },
      attachments: file ? [{ id: "telegram:" + this.accountId + ":" + externalId + ":" + file.file_id,
        externalId: file.file_id, size: file.file_size, name: file.file_name, mime, transcriptStatus: "none" }] : [],
      extra: { topic: m.message_thread_id, businessConnectionId: m.business_connection_id },
    });
    this.recent.set(externalId, event);
    if (this.recent.size > 2000) this.recent.delete(this.recent.keys().next().value!);
    return [{ ...event, partial: true }];
  }

  async handleWebhook(req: AdapterWebhookRequest) {
    if (req.channel !== "telegram") throw new Error("Unexpected channel");
    return this.normalize(req.body as Update);
  }

  async *syncSince(cursor: string | null) {
    const updates = await this.api<Update[]>("getUpdates", { offset: Number(cursor ?? 0), limit: 100,
      allowed_updates: ["message", "edited_message", "business_message", "edited_business_message", "channel_post", "message_reaction"] });
    for (const update of updates) {
      yield* this.normalize(update);
      this.syncCursor = String(update.update_id + 1);
    }
  }

  listThreads() {
    return [...new Map([...this.recent.values()].map(e => [e.thread.externalId, e.thread])).values()];
  }

  search(query: string) {
    return [...this.recent.values()].filter(e => e.message.text.toLowerCase().includes(query.toLowerCase()));
  }

  async fetchThreadHistory(id: string, opts?: HistoryOptions) {
    return { ...historyPage("telegram", id, [...this.recent.values()], opts), complete: false };
  }

  async downloadAttachment(file: Pick<CommsAttachment, "id" | "externalId" | "mime" | "name">, accountId: string,
    context?: AttachmentDownloadContext) {
    if (!file.externalId || accountId !== this.accountId) throw new Error("Missing Telegram file");
    const info = await this.api<{ file_path?: string; file_size?: number }>("getFile", { file_id: file.externalId });
    const limit = context?.maxBytes ?? 20 * 1024 * 1024;
    if (!info.file_path || !/^[\w./-]+$/.test(info.file_path) || info.file_path.includes("..")) throw new Error("Invalid Telegram file");
    if ((info.file_size ?? 0) > limit) throw new Error("Telegram file too large");
    const url = (this.config.baseUrl ?? "https://api.telegram.org") + "/file/bot" + this.config.botToken + "/" + info.file_path;
    const response = await (this.config.fetchImpl ?? fetch)(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok || !response.body) throw new Error("Telegram download failed");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw new Error("Telegram file too large");
      chunks.push(chunk);
    }
    return { name: file.name || info.file_path.split("/").at(-1)!, mime: file.mime || "application/octet-stream",
      bytes: Uint8Array.from(Buffer.concat(chunks)) };
  }

  async markRead(id: string) {
    const latest = [...this.recent.values()].reverse().find(e => e.thread.externalId === id);
    const connection = latest?.message.extra?.businessConnectionId;
    if (latest && connection) await this.api("readBusinessMessage", { business_connection_id: connection,
      chat_id: id, message_id: Number(latest.message.externalId.split(":")[1]) });
  }

  protected async deliver(req: AdapterSendRequest) {
    const chat = req.externalThreadId;
    if (!/^-?\d+$/.test(chat) || (chat.startsWith("-") && !this.config.allowGroupSends)) return refused("Invalid or disabled chat");
    const quote = req.replyToExternalId;
    if (quote && (!quote.startsWith(chat + ":") || !/^\d+$/.test(quote.slice(chat.length + 1)))) return refused("Invalid quote");
    const target = quote ? this.recent.get(quote) : [...this.recent.values()].reverse().find(e => e.thread.externalId === chat);
    const sent = await this.api<Message>("sendMessage", { chat_id: chat, text: req.text,
      business_connection_id: target?.message.extra?.businessConnectionId, message_thread_id: target?.message.extra?.topic,
      ...(quote && { reply_parameters: { message_id: Number(quote.split(":")[1]) } }) });
    return this.receipt(sent?.message_id && chat + ":" + sent.message_id);
  }
}
