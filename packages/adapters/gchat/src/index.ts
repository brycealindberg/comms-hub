import type { AdapterSendRequest, HistoryOptions } from "@comms-hub/contracts";
import { FeedAdapter, feedManifest, historyPage, refused, timestampMs, type FeedOptions } from "@comms-hub/adapter-sdk";

export interface GoogleChatOptions extends FeedOptions {
  accessToken: string;
  selfUser?: string;
  baseUrl?: string;
}

interface Space { name: string; displayName?: string; spaceType?: string }
interface Message {
  name: string;
  createTime: string;
  text?: string;
  sender?: { name: string; displayName?: string };
  thread?: { name: string };
  quotedMessageMetadata?: { name: string };
}

function spaceOf(id: string) {
  const match = /^(spaces\/[\w-]+)(?:\/threads\/[\w.-]+)?$/.exec(id);
  if (!match) throw new Error("Invalid Google Chat thread");
  return match[1]!;
}

export class GoogleChatAdapter extends FeedAdapter {
  readonly manifest = feedManifest("gchat", "Google Chat", { groupSend: true });
  private readonly config: GoogleChatOptions;

  constructor(options: GoogleChatOptions) {
    super(options);
    if (!options.accessToken) throw new Error("Google Chat access token required");
    this.config = options;
  }

  private api<T>(path: string, method = "GET", body?: unknown) {
    return this.request<T>((this.config.baseUrl ?? "https://chat.googleapis.com/v1") + "/" + path,
      { Authorization: "Bearer " + this.config.accessToken }, method, body);
  }

  private async *pages<T>(path: string, key: "spaces" | "messages", params: Record<string, string>) {
    const query = new URLSearchParams({ pageSize: "100", ...params });
    do {
      const page = await this.api<{ spaces?: T[]; messages?: T[]; nextPageToken?: string }>(path + "?" + query);
      yield* page[key] ?? [];
      if (!page.nextPageToken || query.get("pageToken") === page.nextPageToken) return;
      query.set("pageToken", page.nextPageToken);
    } while (true);
  }

  spaces() { return this.pages<Space>("spaces", "spaces", {}); }

  private normalize(space: Space, m: Message) {
    const sender = m.sender?.name ?? space.name;
    return this.event({
      externalId: m.thread?.name || space.name, title: space.displayName || m.sender?.displayName || space.name,
      isGroup: space.spaceType !== "DIRECT_MESSAGE", participantHandles: [sender],
    }, {
      externalId: m.name, sender: m.sender?.displayName || sender, senderId: sender,
      isFromMe: sender === this.config.selfUser || sender === "users/me", text: m.text ?? "", ts: timestampMs(m.createTime),
      replyTo: m.quotedMessageMetadata && { id: m.quotedMessageMetadata.name }, extra: { space: space.name },
    });
  }

  async *syncSince(cursor: string | null) {
    const next = new Date(Date.now() - 1000).toISOString();
    for await (const space of this.spaces()) {
      const params: Record<string, string> = { orderBy: "createTime DESC" };
      if (cursor) params.filter = `createTime > "${new Date(cursor).toISOString()}"`;
      const rows: Message[] = [];
      for await (const m of this.pages<Message>(spaceOf(space.name) + "/messages", "messages", params)) {
        rows.push(m);
        if (!cursor && rows.length === 100) break;
      }
      for (const m of rows.reverse()) yield this.normalize(space, m);
    }
    this.syncCursor = next;
  }

  async fetchThreadHistory(id: string, opts: HistoryOptions = {}) {
    const name = spaceOf(id);
    const params: Record<string, string> = { orderBy: "createTime DESC" };
    if (name !== id) params.filter = `thread.name = "${id}"`;
    const events = [];
    for await (const m of this.pages<Message>(name + "/messages", "messages", params)) {
      events.push(this.normalize({ name }, m));
    }
    return historyPage("gchat", id, events, opts);
  }

  async markRead(id: string) {
    await this.api("users/me/" + spaceOf(id) + "/spaceReadState?updateMask=last_read_time", "PATCH",
      { lastReadTime: new Date().toISOString() });
  }

  protected async deliver(req: AdapterSendRequest) {
    const space = spaceOf(req.externalThreadId);
    let thread = req.externalThreadId === space ? undefined : req.externalThreadId;
    if (req.replyToExternalId) {
      const id = req.replyToExternalId;
      if (!id.startsWith(space + "/messages/") || !/^[\w.-]+$/.test(id.slice(space.length + 10))) return refused("Invalid reply target");
      const original = await this.api<Message>(id);
      const target = original.thread?.name;
      if (!target || spaceOf(target) !== space || (thread && target !== thread)) return refused("Reply thread unavailable");
      thread = target;
    }
    const query = new URLSearchParams({ requestId: req.clientRequestId });
    if (thread) query.set("messageReplyOption", "REPLY_MESSAGE_OR_FAIL");
    const sent = await this.api<Message>(space + "/messages?" + query, "POST",
      { text: req.text, ...(thread && { thread: { name: thread } }) });
    return this.receipt(sent?.name);
  }
}
