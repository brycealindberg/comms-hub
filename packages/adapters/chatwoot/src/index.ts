import type { AdapterSendRequest, AdapterThreadActionRequest, HistoryOptions } from "@comms-hub/contracts";
import { FeedAdapter, feedManifest, historyPage, refused, timestampMs, type FeedOptions } from "@comms-hub/adapter-sdk";

export interface ChatwootOptions extends FeedOptions {
  accountId: string;
  baseUrl: string;
  token: string;
}

interface Sender { id?: number; name?: string; email?: string; phone_number?: string }
interface Conversation {
  id: number;
  meta?: { sender?: Sender };
  status: string;
  can_reply?: boolean;
  unread_count?: number;
  last_activity_at?: number;
}
interface Message {
  id: number;
  content?: string;
  created_at: number;
  sender?: Sender;
  private?: boolean;
  message_type: number | string;
}

function conversation(id: string) {
  if (!/^\d+$/.test(id)) throw new Error("Invalid Chatwoot conversation");
  return "/conversations/" + id;
}

export class ChatwootAdapter extends FeedAdapter {
  readonly manifest = feedManifest("chatwoot", "Chatwoot", { privateNotes: true, conversationStatus: true });
  private readonly config: ChatwootOptions;

  constructor(options: ChatwootOptions) {
    super(options);
    if (!options.token || !options.baseUrl || !/^\d+$/.test(options.accountId)) throw new Error("Chatwoot URL, token and account ID required");
    this.config = options;
  }

  private api<T>(path: string, method = "GET", body?: unknown) {
    const base = this.config.baseUrl.replace(/\/+$/, "") + "/api/v1/accounts/" + this.accountId;
    return this.request<T>(base + path, { api_access_token: this.config.token }, method, body);
  }

  async conversations(page = 1, status = "all") {
    const params = new URLSearchParams({ page: String(page), status, sort_by: "last_activity_at_desc" });
    const data = await this.api<{ data: { payload: Conversation[] } }>("/conversations?" + params);
    return data.data.payload;
  }

  private async messages(conv: Conversation, before?: string | null) {
    const path = conversation(String(conv.id)) + "/messages" + (before ? "?before=" + encodeURIComponent(before) : "");
    const { payload } = await this.api<{ payload: Message[] }>(path);
    const contact = conv.meta?.sender;
    const handle = contact?.email || contact?.phone_number || "chatwoot:" + this.accountId + ":" + conv.id;
    const events = payload.filter(m => ![2, "activity"].includes(m.message_type)).map(m => this.event({
      externalId: String(conv.id), title: contact?.name || handle, participantHandles: [handle],
      isGroup: false, unreadCount: conv.unread_count,
    }, {
      externalId: String(m.id), sender: m.sender?.name || contact?.name || handle, senderId: m.sender?.email || m.sender?.phone_number ||
        (m.sender?.id ? String(m.sender.id) : handle),
      isFromMe: [1, "outgoing"].includes(m.message_type), text: m.content ?? "", ts: timestampMs(m.created_at),
      extra: { private: m.private === true, status: conv.status },
    })).sort((a, b) => a.message.ts - b.message.ts);
    const older = payload.length >= 20 ? String(Math.min(...payload.map(m => m.id))) : null;
    return { events, older, earliest: Math.min(...payload.map(m => timestampMs(m.created_at))) };
  }

  async *syncSince(cursor: string | null) {
    const since = Number(cursor ?? 0);
    const next = Math.floor(Date.now() / 1000) - 1;
    for (let page = 1; ; page++) {
      const rows = await this.conversations(page);
      for (const conv of rows) {
        if (conv.last_activity_at && conv.last_activity_at < since) continue;
        let batch = await this.messages(conv);
        const events = [...batch.events];
        while (since && batch.older && batch.earliest >= since * 1000) {
          const previous = batch.older;
          batch = await this.messages(conv, previous);
          if (batch.older === previous) throw new Error("Chatwoot message pagination stalled");
          events.unshift(...batch.events);
        }
        for (const event of events) if (event.message.ts >= since * 1000) yield event;
      }
      if (rows.length < 25 || (rows.at(-1)?.last_activity_at ?? Infinity) < since) break;
    }
    this.syncCursor = String(next);
  }

  async fetchThreadHistory(id: string, opts: HistoryOptions = {}) {
    const conv = await this.api<Conversation>(conversation(id));
    const { events, older } = await this.messages(conv, opts.before);
    return historyPage("chatwoot", id, events, { limit: opts.limit }, older);
  }

  async markRead(id: string) {
    await this.api(conversation(id) + "/update_last_seen", "POST");
  }

  async performThreadAction(req: AdapterThreadActionRequest) {
    const status = req.action === "resolve" ? "resolved" : req.status;
    if (req.accountId !== this.accountId || !["resolve", "set_status"].includes(req.action) ||
        !status || !["open", "resolved", "pending", "snoozed"].includes(status)) return { ok: false };
    await this.api(conversation(req.externalThreadId) + "/toggle_status", "POST", { status });
    return { ok: true, applied: { status } };
  }

  protected async deliver(req: AdapterSendRequest) {
    const path = conversation(req.externalThreadId);
    const conv = await this.api<Conversation>(path);
    const note = req.replyMode === "private_note";
    if (String(conv.id) !== req.externalThreadId || (!note && conv.can_reply === false)) return refused("Conversation unavailable for replies");
    const result = await this.api<Message>(path + "/messages", "POST",
      { content: req.text, message_type: "outgoing", private: note });
    return this.receipt(result?.id);
  }
}
