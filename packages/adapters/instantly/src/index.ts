import type { AdapterSendRequest, HistoryOptions } from "@comms-hub/contracts";
import { FeedAdapter, feedManifest, historyPage, refused, timestampMs, type FeedMessage, type FeedOptions } from "@comms-hub/adapter-sdk";

export interface InstantlyOptions extends FeedOptions {
  apiKey: string;
  baseUrl?: string;
}

interface Email {
  id: string;
  thread_id: string;
  timestamp_email?: string;
  timestamp_created?: string;
  created_at?: string;
  ue_type: number;
  eaccount: string;
  from_address_email: string;
  from_address_name?: string;
  to_address_email_list?: string | string[];
  subject?: string;
  body?: string | { text?: string; html?: string };
  content_preview?: string;
  is_unread?: boolean;
}

export class InstantlyAdapter extends FeedAdapter {
  readonly manifest = feedManifest("instantly", "Instantly", { subject: true });
  private readonly config: InstantlyOptions;

  constructor(options: InstantlyOptions) {
    super(options);
    if (!options.apiKey) throw new Error("Instantly API key required");
    this.config = options;
  }

  private api<T>(path: string, method = "GET", body?: unknown) {
    return this.request<T>((this.config.baseUrl ?? "https://api.instantly.ai/api/v2") + path,
      { Authorization: "Bearer " + this.config.apiKey }, method, body);
  }

  private normalize(mail: Email) {
    const received = mail.ue_type === 2;
    const to = mail.to_address_email_list;
    const handles = received ? [mail.from_address_email] : Array.isArray(to) ? to : to?.split(/,\s*/) ?? [];
    const text = typeof mail.body === "string" ? mail.body : mail.body?.text || mail.body?.html?.replace(/<[^>]*>/g, " ") || mail.content_preview || "";
    return this.event({
      externalId: mail.thread_id, title: mail.subject || handles.join(", ") || mail.thread_id,
      isGroup: handles.length > 1, participantHandles: handles.filter(Boolean),
      ...(typeof mail.is_unread === "boolean" && { unreadCount: mail.is_unread ? 1 : 0 }),
    }, {
      externalId: mail.id, sender: mail.from_address_name || mail.from_address_email || mail.eaccount,
      senderId: mail.from_address_email, isFromMe: !received, subject: mail.subject, text,
      ts: timestampMs(mail.timestamp_email || mail.timestamp_created || mail.created_at || ""),
      extra: { inbox: mail.eaccount, unread: mail.is_unread },
    });
  }

  private async list(params: Record<string, string>, limit: number, stopAt?: string | null) {
    const results: Email[] = [];
    let cursor: string | undefined;
    do {
      const query = new URLSearchParams({ sort_order: "desc", ...params, limit: String(Math.min(100, limit - results.length)) });
      if (cursor) query.set("starting_after", cursor);
      const page = await this.api<{ items: Email[]; next_starting_after?: string }>("/emails?" + query);
      for (const mail of page.items) {
        if (mail.id === stopAt) return results;
        results.push(mail);
      }
      if (!page.items.length || cursor === page.next_starting_after) break;
      cursor = page.next_starting_after;
    } while (cursor && results.length < limit);
    return results;
  }

  async listThreads(limit = 100) {
    const threads = new Map<string, FeedMessage["thread"]>();
    for (const mail of await this.list({}, limit)) {
      if (!threads.has(mail.thread_id)) threads.set(mail.thread_id, this.normalize(mail).thread);
    }
    return [...threads.values()];
  }

  async unread(limit = 100) {
    return (await this.list({ is_unread: "true", email_type: "received" }, limit))
      .filter(m => m.ue_type === 2).map(m => this.normalize(m));
  }

  async search(query: string, limit = 100) {
    const email = /^\S+@\S+$/.test(query);
    return (await this.list(email ? { search: query } : {}, Math.max(300, limit))).map(m => this.normalize(m))
      .filter(({ message }) => email || [message.text, message.subject].join(" ").toLowerCase().includes(query.toLowerCase())).slice(0, limit);
  }

  async *syncSince(cursor: string | null) {
    const rows = await this.list({}, cursor ? Infinity : 100, cursor);
    this.syncCursor = rows[0]?.id ?? cursor ?? undefined;
    for (const mail of rows.reverse()) yield this.normalize(mail);
  }

  async fetchThreadHistory(id: string, opts?: HistoryOptions) {
    const rows = await this.list({ search: "thread:" + id }, 500);
    return historyPage("instantly", id, rows.map(m => this.normalize(m)), opts);
  }

  async markRead(id: string) {
    await this.api("/emails/threads/" + encodeURIComponent(id) + "/mark-as-read", "POST");
  }

  protected async deliver(req: AdapterSendRequest) {
    const id = req.replyToExternalId;
    if (!id) return refused("Select the received email to reply to");
    const mail = await this.api<Email>("/emails/" + encodeURIComponent(id));
    if (mail.id !== id || mail.thread_id !== req.externalThreadId || mail.ue_type !== 2 ||
        !mail.from_address_email || !mail.eaccount) return refused("Expected a received lead email in this thread");
    const subject = mail.subject?.trim() ?? "";
    const html = req.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\n", "<br>");
    const sent = await this.api<{ id?: string; uuid?: string }>("/emails/reply", "POST", {
      reply_to_uuid: id, eaccount: mail.eaccount, subject: /^re:/i.test(subject) ? subject : "Re: " + subject,
      body: { text: req.text, html },
    });
    return this.receipt(sent?.id ?? sent?.uuid);
  }
}
