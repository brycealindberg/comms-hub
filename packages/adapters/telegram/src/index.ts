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

interface TelegramDestination {
  chatId: string;
  topic?: number;
  businessConnectionId?: string;
}

function formatTelegramThreadId(dest: TelegramDestination): string {
  let id = dest.chatId;
  if (dest.topic !== undefined) id += `#topic:${dest.topic}`;
  if (dest.businessConnectionId) id += `#biz:${dest.businessConnectionId}`;
  return id;
}

function parseTelegramThreadId(raw: string): TelegramDestination | null {
  const parts = raw.split("#");
  const chatId = parts[0];
  if (!chatId || !/^-?\d+$/.test(chatId)) return null;
  let topic: number | undefined;
  let businessConnectionId: string | undefined;
  for (const part of parts.slice(1)) {
    if (part.startsWith("topic:")) {
      const val = part.slice("topic:".length);
      if (!/^\d+$/.test(val) || topic !== undefined) return null;
      topic = Number(val);
    } else if (part.startsWith("biz:")) {
      const val = part.slice("biz:".length);
      if (!val || /[\s:#]/.test(val) || businessConnectionId !== undefined) return null;
      businessConnectionId = val;
    } else {
      return null;
    }
  }
  return { chatId, topic, businessConnectionId };
}

function parseTelegramMessageId(raw: string): { threadExternalId: string; messageId: number } | null {
  const splitAt = raw.lastIndexOf(":");
  if (splitAt <= 0) return null;
  const threadExternalId = raw.slice(0, splitAt);
  const msgPart = raw.slice(splitAt + 1);
  if (!/^\d+$/.test(msgPart) || !parseTelegramThreadId(threadExternalId)) return null;
  return { threadExternalId, messageId: Number(msgPart) };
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
      const chatStr = String(reaction.chat.id);
      const suffix = ":" + reaction.message_id;
      const exact = this.recent.get(chatStr + suffix);
      const matches = exact
        ? [exact]
        : [...this.recent.values()].filter(e =>
            e.message.externalId.endsWith(suffix) &&
            parseTelegramThreadId(e.thread.externalId)?.chatId === chatStr
          );
      if (matches.length > 1) return [];
      const matched = matches[0];
      const threadExternalId = matched?.thread.externalId ?? chatStr;
      const msgKey = matched?.message.externalId ?? (chatStr + suffix);
      return [...new Set([...before, ...after])].filter(k => before.includes(k) !== after.includes(k)).map(k => ({
        kind: "message.reaction", channel: "telegram", accountId: this.accountId, removed: !after.includes(k),
        externalThreadId: threadExternalId, externalMessageId: msgKey,
        reaction: { key: k, emoji: k, sender: name(sender), senderId: sender && String(sender.id),
          ts: reaction.date && timestampMs(reaction.date) },
      }));
    }
    const m = update.message ?? update.edited_message ?? update.channel_post ?? update.business_message ?? update.edited_business_message;
    if (!m) return [];
    const chat = String(m.chat.id);
    const topic = typeof m.message_thread_id === "number" && Number.isInteger(m.message_thread_id) && m.message_thread_id > 0
      ? m.message_thread_id
      : undefined;
    const businessConnectionId = typeof m.business_connection_id === "string" && m.business_connection_id.trim()
      ? m.business_connection_id.trim()
      : undefined;
    const threadExternalId = formatTelegramThreadId({ chatId: chat, topic, businessConnectionId });
    const baseTitle = m.chat.title || name(m.chat);
    const title = topic !== undefined ? `${baseTitle} (#${topic})` : baseTitle;
    const externalId = `${threadExternalId}:${m.message_id}`;
    const quote = m.reply_to_message;
    const quoteTopic = typeof quote?.message_thread_id === "number" && Number.isInteger(quote.message_thread_id) && quote.message_thread_id > 0
      ? quote.message_thread_id
      : topic;
    const quoteThreadId = quote
      ? formatTelegramThreadId({ chatId: chat, topic: quoteTopic, businessConnectionId })
      : null;
    const file = m.voice ?? m.document ?? m.audio ?? m.photo?.at(-1) ?? m.video;
    const mime = file?.mime_type ?? (m.voice ? "audio/ogg" : m.photo ? "image/jpeg" : "application/octet-stream");
    const event = this.event({
      externalId: threadExternalId, title, isGroup: m.chat.type !== "private",
      participantHandles: [m.chat.username ? "@" + m.chat.username : chat],
    }, {
      externalId, sender: name(m.from ?? m.chat), senderId: String(m.from?.id ?? m.chat.id), isFromMe: false,
      ts: timestampMs(m.date), text: m.text ?? m.caption ?? "",
      replyTo: quote && quoteThreadId ? { id: `${quoteThreadId}:${quote.message_id}`, text: quote.text ?? quote.caption } : undefined,
      attachments: file ? [{ id: "telegram:" + this.accountId + ":" + externalId + ":" + file.file_id,
        externalId: file.file_id, size: file.file_size, name: file.file_name, mime, transcriptStatus: "none" }] : [],
      extra: { topic, businessConnectionId },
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
    const dest = parseTelegramThreadId(id);
    if (!dest) return;
    const latest = [...this.recent.values()].reverse().find(e => e.thread.externalId === id);
    const parsedMsg = latest ? parseTelegramMessageId(latest.message.externalId) : null;
    const connection = dest.businessConnectionId ?? (latest?.message.extra?.businessConnectionId as string | undefined);
    if (parsedMsg && connection) await this.api("readBusinessMessage", { business_connection_id: connection,
      chat_id: dest.chatId, message_id: parsedMsg.messageId });
  }

  protected async deliver(req: AdapterSendRequest) {
    const dest = parseTelegramThreadId(req.externalThreadId);
    if (!dest || (dest.chatId.startsWith("-") && !this.config.allowGroupSends)) return refused("Invalid or disabled chat");
    const quote = req.replyToExternalId;
    let replyMessageId: number | undefined;
    if (quote) {
      const parsedQuote = parseTelegramMessageId(quote);
      if (!parsedQuote || parsedQuote.threadExternalId !== req.externalThreadId) {
        return refused("Quote does not belong to this Telegram conversation");
      }
      replyMessageId = parsedQuote.messageId;
    }
    const sent = await this.api<Message>("sendMessage", { chat_id: dest.chatId, text: req.text,
      ...(dest.businessConnectionId !== undefined && { business_connection_id: dest.businessConnectionId }),
      ...(dest.topic !== undefined && { message_thread_id: dest.topic }),
      ...(replyMessageId !== undefined && { reply_parameters: { message_id: replyMessageId } }) });
    return this.receipt(sent?.message_id && `${req.externalThreadId}:${sent.message_id}`);
  }
}
