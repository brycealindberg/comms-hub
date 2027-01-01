import { newestOfAlertGroups, normalizeDecisionAction } from "@comms-hub/contracts";
import type {
  AttachmentUploadRequest,
  ChannelId,
  CommsHubClient,
  CommsHubEvent,
  CommsMessage,
  CommsThread,
  DecisionFeedbackRequest,
  HubHealthResponse,
  ListProfilesResponse,
  ListThreadsQuery,
  ListThreadsResponse,
  OutboxRecord,
  ThreadDecision,
  UpdateThreadStateRequest,
} from "@comms-hub/contracts";

export interface CommsHubClientLike extends Pick<
  CommsHubClient,
  | "health"
  | "digest"
  | "listThreads"
  | "getThreadMessages"
  | "updateThread"
  | "markRead"
  | "listProfiles"
  | "rewriteMessage"
  | "performThreadAction"
  | "prepareMessage"
  | "sendMessage"
  | "search"
  | "organize"
  | "attachmentUrl"
>, Partial<
  Pick<
    CommsHubClient,
    | "reactMessage"
    | "editMessage"
    | "deleteMessage"
    | "uploadAttachment"
    | "syncNow"
    | "submitDecisionFeedback"
    | "recomputeDecisions"
    | "getDecisionStats"
    | "listContractorDrafts"
    | "approveContractorDraft"
    | "rejectContractorDraft"
    | "listContractors"
    | "listContractorThreadOptions"
    | "createContractor"
    | "updateContractor"
    | "removeContractor"
    | "updateContractorGrants"
  >
> {
  subscribeEvents: CommsHubClient["subscribeEvents"];
}

export type ConnectionState = "connecting" | "connected" | "catching_up" | "reconnecting" | "offline";
export interface StoreOptions {
  eventSourceUrl?: string;
}
type List = ListThreadsResponse & { query: ListThreadsQuery; pageCount: number };
type ById<T> = Readonly<Record<string, T | undefined>>;
export interface HubSnapshot {
  threads: List["threads"];
  clients: List["clients"];
  activeKey?: string;
  connectionState: ConnectionState;
  lastSeq: number;
  health: HubHealthResponse | null;
  profiles: ListProfilesResponse["profiles"];
  lists: ById<List>;
  threadsById: ById<CommsThread>;
  listRevision: number;
  messagesByThread: ById<readonly CommsMessage[]>;
  pendingOutboxByThread: ById<readonly OutboxRecord[]>;
  pages: ById<{ more: string | null; truncated: boolean }>;
}

function upsert<T>(items: readonly T[], item: T, match: (v: T) => boolean) {
  return items.some(match) ? items.map((v) => (match(v) ? item : v)) : [...items, item];
}
function patchList(list: List, t: CommsThread) {
  const { query: q, threads } = list;
  const include =
    (!q.channel || q.channel === t.channel) &&
    (!q.clientId || q.clientId === t.clientId) &&
    (!q.decisionAction || normalizeDecisionAction(q.decisionAction) === normalizeDecisionAction(t.decision?.action)) &&
    (!q.needsReply || (t.needsReply && !t.muted && !t.noiseKind)) &&
    (!q.needsYou ||
      (t.needsReply && !t.muted && !t.noiseKind &&
        (t.decision
          ? normalizeDecisionAction(t.decision.action)?.startsWith("needs_owner") || (t.decision.action === "defer_snooze" &&
              (t.snoozedUntil ?? 0) > (t.decision.updatedAt ?? t.decision.createdAt))
          : threads.some((v) => v.id === t.id)))) &&
    (!q.unreadOnly || t.unreadCount > 0) &&
    (!q.excludeNoise || !t.noiseKind) &&
    (q.includeSnoozed || !t.snoozedUntil || t.snoozedUntil <= Date.now()) &&
    (!q.cursor || threads.some((v) => v.id === t.id));
  let next = threads.filter((v) => v.id !== t.id);
  if (include) next.push(t);
  if (q.needsYou) next = newestOfAlertGroups(next, [...threads, t]);
  next.sort((a, b) => b.lastMessageAt - a.lastMessageAt || b.id.localeCompare(a.id));
  return { ...list, threads: list.nextCursor ? next.slice(0, list.pageCount * Math.min(200, Math.max(1, q.limit ?? 50))) : next };
}
function patchListDecision(list: List, threadId: string, decision: ThreadDecision): List {
  const thread = list.threads.find((v) => v.id === threadId);
  return thread ? patchList(list, { ...thread, decision }) : list;
}
function patchOutbox(items: readonly OutboxRecord[], item: OutboxRecord) {
  if (item.state === "sent")
    return items.filter((v) => v.draftId !== item.draftId);
  return upsert(items, item, (v) => v.draftId === item.draftId);
}
type Patch = Exclude<CommsHubEvent, { kind: "hello" | "heartbeat" }>;
function patchMessages(items: readonly CommsMessage[], event: Patch, id: string) {
  if (event.kind === "message.created" && event.thread.id === id)
    return upsert(items, event.message, (v) => v.id === event.message.id);
  if (event.kind === "message.updated" && event.threadId === id)
    return items.map((v) => (v.id === event.message.id ? event.message : v));
  return items;
}
function patchHealth(h: HubHealthResponse, event: Patch) {
  if (event.kind !== "channel.health") return h;
  return { ...h, channels: upsert(h.channels, event.health, (v) => v.channel === event.health.channel) };
}
export class CommsHubStore {
  readonly client: CommsHubClientLike;
  private readonly options: StoreOptions;
  private state: HubSnapshot = {
    connectionState: "offline",
    lastSeq: 0,
    health: null,
    profiles: [],
    threads: [],
    clients: [],
    lists: {},
    threadsById: {},
    listRevision: 0,
    messagesByThread: {},
    pendingOutboxByThread: {},
    pages: {},
  };
  private listeners = new Set<() => void>();
  private pending = new Map<string, Patch[]>();
  private connection?: AbortController;
  constructor(client: CommsHubClientLike, options: StoreOptions = {}) {
    this.client = client;
    this.options = options;
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = () => this.state;
  private set(change: Partial<HubSnapshot>) {
    this.state = { ...this.state, ...change };
    for (const fn of this.listeners) fn();
  }
  // Keep events received during a REST read, so a late response cannot undo them.
  private async read<T>(
    key: string,
    fetchData: () => Promise<T>,
    apply: (data: T, events: Patch[]) => Partial<HubSnapshot>,
  ) {
    const events: Patch[] = [];
    this.pending.set(key, events);
    try {
      const data = await fetchData();
      if (this.pending.get(key) === events) this.set(apply(data, events));
    } finally {
      if (this.pending.get(key) === events) this.pending.delete(key);
    }
  }
  loadHealth = () =>
    this.read(
      "health",
      () => this.client.health(),
      (health, events) => ({ health: events.reduce(patchHealth, health) }),
    );
  loadProfiles = () =>
    this.read(
      "profiles",
      () => this.client.listProfiles(),
      ({ profiles }) => ({ profiles }),
    );
  loadThreads = (query: ListThreadsQuery = {}) => this.readThreads(query, false);
  loadMoreThreads = (query: ListThreadsQuery = {}) => this.readThreads(query, true);
  private async readThreads(query: ListThreadsQuery, append: boolean) {
    const key = JSON.stringify(query);
    const previous = this.state.lists[key];
    if (append && !previous?.nextCursor) return;
    return this.read(
      "list:" + key,
      async () => {
        let list = append ? previous : undefined;
        const count = append ? 1 : previous?.pageCount ?? 1;
        for (let i = 0; i < count; i++) {
          const page = await this.client.listThreads(list?.nextCursor ? { ...query, cursor: list.nextCursor } : query);
          const rows = new Map(list?.threads.map(t => [t.id, t]));
          for (const thread of page.threads) rows.set(thread.id, thread);
          list = { ...page, query, threads: [...rows.values()], pageCount: (list?.pageCount ?? 0) + 1 };
          if (!page.nextCursor) break;
        }
        return list!;
      },
      (list, events) => {
        for (const event of events) {
          if ("thread" in event) list = patchList(list, event.thread);
          else if (event.kind === "decision.updated")
            list = patchListDecision(list, event.threadId, event.decision);
        }
        return {
          activeKey: key,
          lists: { ...this.state.lists, [key]: list },
          threads: list.threads,
          clients: list.clients,
        };
      },
    );
  };
  loadMessages = (id: string, limit?: number, before?: string) =>
    this.read(
      "messages:" + id,
      () => this.client.getThreadMessages(id, { limit, before }),
      (page, events) => {
        let messages = page.messages;
        let thread = page.thread;
        let pending = page.pendingOutbox;
        const failures = page.deliveryFailures ?? this.state.pendingOutboxByThread[id]?.filter(o =>
          (o.state === "denied" || o.state === "failed_before_send") &&
          !pending.some(item => item.draftId === o.draftId));
        if (failures?.length) pending = [...failures, ...pending];
        if (before) {
          const current = this.state.messagesByThread[id] ?? [];
          const ids = new Set(current.map((m) => m.id));
          messages = [...messages.filter((m) => !ids.has(m.id)), ...current];
        }
        for (const event of events) {
          if ("thread" in event && event.thread.id === id) thread = event.thread;
          if (event.kind === "decision.updated" && event.threadId === id)
            thread = { ...thread, decision: event.decision };
          messages = patchMessages(messages, event, id);
          if (event.kind === "outbox.updated" && event.outbox.threadId === id)
            pending = patchOutbox(pending, event.outbox);
        }
        return {
          threadsById: { ...this.state.threadsById, [id]: thread },
          messagesByThread: { ...this.state.messagesByThread, [id]: messages },
          pendingOutboxByThread: { ...this.state.pendingOutboxByThread, [id]: pending },
          pages: { ...this.state.pages, [id]: { more: page.more, truncated: page.truncated } },
        };
      },
    );
  refreshAll = async () => {
    const lists = new Set(Object.keys(this.state.lists));
    const pages = new Set(Object.keys(this.state.pages));
    for (const key of this.pending.keys()) {
      if (key.startsWith("list:")) lists.add(key.slice(5));
      if (key.startsWith("messages:")) pages.add(key.slice(9));
    }
    await Promise.all([
      this.loadHealth(),
      this.loadProfiles(),
      ...(lists.size ? [...lists].map(key => this.loadThreads(JSON.parse(key))) : [this.loadThreads()]),
      ...[...pages].map((id) =>
        this.loadMessages(id, this.state.messagesByThread[id]?.length || undefined),
      ),
    ]);
  };
  updateThread = async (id: string, patch: UpdateThreadStateRequest) => {
    const result = await this.client.updateThread(id, patch);
    this.applyThread(result.thread);
    return result;
  };
  markRead = async (id: string) => {
    const result = await this.client.markRead(id);
    this.applyThread(result.thread);
    return result;
  };
  submitDecisionFeedback = async (id: string, req: DecisionFeedbackRequest) => {
    if (!this.client.submitDecisionFeedback) throw new Error("Decision feedback unavailable");
    const result = await this.client.submitDecisionFeedback(id, req);
    this.applyThread(result.thread);
    return result;
  };
  uploadAttachment = (req: AttachmentUploadRequest) => {
    if (!this.client.uploadAttachment) throw new Error("Attachment upload unavailable");
    return this.client.uploadAttachment(req);
  };
  syncNow = (channel?: ChannelId) => {
    if (!this.client.syncNow) throw new Error("Sync unavailable");
    return this.client.syncNow({ channel });
  };

  private readonly changing = new Set<string>();
  private async mutate(
    threadId: string,
    id: string,
    optimistic: (message: CommsMessage) => CommsMessage,
    request: () => Promise<{ ok: boolean; message: CommsMessage }>,
  ) {
    const current = () => this.state.messagesByThread[threadId]?.find(m => m.id === id);
    const original = current();
    if (!original || original.deleted) throw new Error("Message unavailable");
    if (this.changing.has(id)) throw new Error("Message update already pending");
    const apply = (message: CommsMessage) =>
      this.patch({ kind: "message.updated", threadId, message, seq: this.state.lastSeq, ts: Date.now() });
    const preview = optimistic(original);
    this.changing.add(id);
    try {
      apply(preview);
      const result = await request();
      if (!result.ok) throw new Error("Message update failed");
      // A newer SSE update takes precedence over a late HTTP response or rollback.
      if (current() === preview) apply(result.message);
      return result;
    } catch (error) {
      if (current() === preview) apply(original);
      throw error;
    } finally {
      this.changing.delete(id);
    }
  }

  toggleReaction = (threadId: string, id: string, emoji: string, remove?: boolean) => {
    const key = emoji.trim();
    const mine = (r: CommsMessage["reactions"][number]) =>
      (r.emoji ?? r.key) === key && (r.senderId === "me" || (!r.senderId && r.sender === "Me"));
    const removing = remove ?? Boolean(this.state.messagesByThread[threadId]?.find(m => m.id === id)?.reactions.some(mine));
    return this.mutate(threadId, id, m => {
      const reactions = m.reactions.filter(r => !mine(r));
      if (!removing) reactions.push({ key, emoji: key, sender: "Me", senderId: "me", ts: Date.now() });
      return { ...m, reactions };
    }, () => {
      if (!this.client.reactMessage) throw new Error("Reactions unavailable");
      return this.client.reactMessage(id, { emoji: key, remove: removing });
    });
  };
  editMessage = (threadId: string, id: string, text: string) =>
    this.mutate(threadId, id, m => ({
      ...m, text: text.trim(), edits: [...m.edits, { ts: Date.now(), text: m.text }],
    }), () => {
      if (!this.client.editMessage) throw new Error("Editing unavailable");
      return this.client.editMessage(id, { text });
    });
  deleteMessage = (threadId: string, id: string) =>
    this.mutate(threadId, id, m => ({ ...m, deleted: true }), () => {
      if (!this.client.deleteMessage) throw new Error("Deletion unavailable");
      return this.client.deleteMessage(id);
    });

  private applyThread(thread: CommsThread) {
    this.patch({ kind: "thread.updated", thread, seq: this.state.lastSeq, ts: Date.now() });
  }
  private patch(event: Patch, lastSeq = this.state.lastSeq) {
    for (const events of this.pending.values()) events.push(event);
    const s = this.state;
    const change: Partial<HubSnapshot> = { lastSeq };
    if ("thread" in event || event.kind === "decision.updated") change.listRevision = s.listRevision + 1;
    if ("thread" in event) {
      if (s.threadsById[event.thread.id])
        change.threadsById = { ...s.threadsById, [event.thread.id]: event.thread };
      const lists: Record<string, List> = {};
      for (const [key, list] of Object.entries(s.lists))
        if (list) lists[key] = patchList(list, event.thread);
      change.lists = lists;
      change.threads =
        lists[s.activeKey ?? ""]?.threads ??
        patchList({ threads: s.threads, clients: s.clients, query: {}, nextCursor: null, pageCount: 1, totalUnread: 0, totalNeedsReply: 0 }, event.thread).threads;
    }
    if (event.kind === "decision.updated") {
      const thread = s.threadsById[event.threadId];
      if (thread) change.threadsById = { ...s.threadsById, [thread.id]: { ...thread, decision: event.decision } };
      const lists: Record<string, List> = {};
      for (const [key, list] of Object.entries(s.lists))
        if (list) lists[key] = patchListDecision(list, event.threadId, event.decision);
      change.lists = lists;
      change.threads =
        lists[s.activeKey ?? ""]?.threads ??
        s.threads.map((v) => (v.id === event.threadId ? { ...v, decision: event.decision } : v));
    }
    if (event.kind === "message.created" || event.kind === "message.updated") {
      const id = event.kind === "message.created" ? event.thread.id : event.threadId;
      const items = s.messagesByThread[id];
      if (items)
        change.messagesByThread = { ...s.messagesByThread, [id]: patchMessages(items, event, id) };
    }
    if (event.kind === "outbox.updated") {
      const id = event.outbox.threadId;
      change.pendingOutboxByThread = {
        ...s.pendingOutboxByThread,
        [id]: patchOutbox(s.pendingOutboxByThread[id] ?? [], event.outbox),
      };
    }
    if (s.health && event.kind === "channel.health") change.health = patchHealth(s.health, event);
    this.set(change);
  }
  private generationId?: string;
  private reconciliation = 0;
  private needsRefresh = false;
  private retry?: ReturnType<typeof setTimeout>;
  private async reconcile() {
    const run = ++this.reconciliation;
    clearTimeout(this.retry);
    try {
      await this.refreshAll();
      if (run !== this.reconciliation) return;
      this.needsRefresh = false;
      if (this.state.connectionState === "catching_up") this.set({ connectionState: "connected" });
    } catch {
      if (run === this.reconciliation && this.state.connectionState === "catching_up")
        this.retry = setTimeout(() => void this.reconcile(), 3000);
    }
  }
  applyEvent = (event: CommsHubEvent) => {
    if (!Number.isSafeInteger(event.seq) || event.seq < 0) return;
    if (event.kind === "hello") {
      const restarted = this.generationId && event.generationId && this.generationId !== event.generationId;
      this.generationId = event.generationId;
      if (restarted || this.needsRefresh || this.state.lastSeq < (event.replayFloor ?? 1) - 1) {
        this.needsRefresh = true;
        this.set({ connectionState: "catching_up", lastSeq: event.seq });
        void this.reconcile();
      } else {
        // Hello precedes replay. Only a full REST reconciliation can skip to its head.
        this.set({ connectionState: "connected" });
      }
      return;
    }
    if (event.seq <= this.state.lastSeq) return;
    if (event.kind === "heartbeat") this.set({ lastSeq: event.seq });
    else this.patch(event, event.seq);
  };
  connect = () => {
    if (this.connection) return;
    const controller = new AbortController();
    this.connection = controller;
    this.set({ connectionState: "connecting" });
    void this.stream(controller.signal);
  };
  disconnect = () => {
    this.reconciliation++;
    clearTimeout(this.retry);
    this.connection?.abort();
    this.connection = undefined;
    this.set({ connectionState: "offline" });
  };
  private async stream(signal: AbortSignal) {
    let delay = 1500;
    const receive = (event: CommsHubEvent) => {
      if (signal.aborted) return;
      if (event.kind !== "hello" && !this.needsRefresh && this.state.connectionState !== "connected")
        this.set({ connectionState: "connected" });
      if (event.kind !== "hello") delay = 1500;
      this.applyEvent(event);
    };
    while (!signal.aborted) {
      try {
        const url = this.options.eventSourceUrl;
        if (url && typeof EventSource !== "undefined") await this.browserStream(url, signal, receive);
        else
          for await (const event of this.client.subscribeEvents({ since: this.state.lastSeq, signal })) {
            if (signal.aborted) return;
            receive(event);
          }
      } catch {
        /* Network and malformed frame failures use the same resume path. */
      }
      if (signal.aborted) return;
      this.set({ connectionState: "reconnecting" });
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, delay);
        signal.addEventListener("abort", finish, { once: true });
      });
      delay = Math.min(delay * 2, 15000);
    }
  }
  private browserStream(url: string, signal: AbortSignal, receive: (event: CommsHubEvent) => void) {
    return new Promise<void>((resolve) => {
      const endpoint = new URL(url, globalThis.location?.href);
      endpoint.searchParams.set("since", String(this.state.lastSeq));
      const source = new EventSource(endpoint.href);
      const close = () => {
        source.close();
        signal.removeEventListener("abort", close);
        resolve();
      };
      signal.addEventListener("abort", close, { once: true });
      source.onerror = close;
      for (const name of [
        "hello",
        "heartbeat",
        "message.created",
        "message.updated",
        "thread.updated",
        "decision.updated",
        "outbox.updated",
        "channel.health",
      ]) {
        source.addEventListener(name, (frame) => {
          try {
            receive(JSON.parse((frame as MessageEvent).data));
          } catch {
            close();
          }
        });
      }
    });
  }
}
