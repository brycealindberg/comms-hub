import test from "node:test";
import assert from "node:assert/strict";
import type {
  AdapterHealth,
  CommsThread,
  CommsMessage,
  OutboxRecord,
  PrepareMessageResponse,
  SendMessageRequest,
  CommsHubEvent,
  ThreadDecision,
} from "@comms-hub/contracts";
import { CommsHubStore, type CommsHubClientLike } from "../src/store.ts";
import { ComposerController } from "../src/composer.ts";

const thread: CommsThread = {
  id: "t",
  channel: "slack",
  accountId: "a",
  externalId: "x",
  clientId: "c",
  title: "Room",
  isGroup: false,
  participantHandles: [],
  lastMessageAt: 1,
  lastMessagePreview: "",
  lastMessageSender: "",
  lastMessageFromMe: false,
  needsReply: true,
  unreadCount: 2,
  snoozedUntil: null,
  muted: false,
  pendingOutboxCount: 0,
};
const message: CommsMessage = {
  id: "m",
  threadId: "t",
  channel: "slack",
  externalId: "e",
  sender: "Remote",
  isFromMe: false,
  ts: 1,
  text: "First",
  edits: [],
  deleted: false,
  reactions: [],
  attachments: [],
  truncated: false,
};
const channel: AdapterHealth = {
  channel: "slack",
  hostAffinity: "cloud",
  status: "offline",
  allowSends: false,
  allowGroupSends: false,
  lastSyncAt: null,
  lastError: null,
  queueDepth: 0,
  capabilities: {
    reply: true,
    react: false,
    edit: false,
    delete: false,
    markRead: true,
    attachments: false,
    voiceNotes: false,
    subject: false,
    threads: true,
    realtime: true,
    groupSend: false,
  },
};
const draft: PrepareMessageResponse = {
  threadId: "t",
  draftId: "d",
  channel: "slack",
  textHash: "a".repeat(64),
  expiresAt: Date.now() + 60000,
  verdict: {
    allow: true,
    mode: "enforce",
    wouldAllow: true,
    hardBlocked: false,
    requiredConfirmations: [],
    findings: [],
  },
};
const outbox: OutboxRecord = {
  draftId: "d",
  threadId: "t",
  channel: "slack",
  targetHost: "cloud",
  state: "queued",
  text: "Reply",
  textHash: draft.textHash,
  clientRequestId: null,
  externalMessageId: null,
  error: null,
  createdAt: 1,
  updatedAt: 2,
};
const page = {
  thread,
  messages: [message],
  pendingOutbox: [],
  complete: true,
  truncated: false,
  more: null,
};
function fake(overrides: Partial<CommsHubClientLike> = {}): CommsHubClientLike {
  const unused = async (): Promise<never> => {
    throw new Error("Unexpected request");
  };
  return {
    health: async () => ({
      ok: true,
      version: "1",
      now: 1,
      dbMode: "sqlite",
      macEdgeConnected: false,
      macEdgeLastSeenAt: null,
      channels: [channel],
    }),
    listThreads: async () => ({
      threads: [thread],
      clients: [{ id: "c", name: "Group" }],
      nextCursor: null,
      totalUnread: 2,
      totalNeedsReply: 1,
    }),
    getThreadMessages: async () => page,
    listProfiles: async () => ({
      profiles: [{ id: "p", name: "Default", channels: [], isDefault: true }],
    }),
    prepareMessage: async () => draft,
    markRead: async () => ({ thread: { ...thread, unreadCount: 0 } }),
    updateThread: async (_, patch) => ({ thread: { ...thread, ...patch } }),
    sendMessage: unused,
    rewriteMessage: unused,
    performThreadAction: unused,
    search: unused,
    organize: unused,
    digest: unused,
    attachmentUrl: (id) => id,
    subscribeEvents: () => {
      throw new Error("Unexpected stream");
    },
    ...overrides,
  };
}
const created: CommsHubEvent = {
  kind: "message.created",
  seq: 1,
  ts: 2,
  thread: { ...thread, lastMessageAt: 2 },
  message: { ...message, id: "new", ts: 2 },
};
test("initial reads and immutable stream patches, including replay deduplication", async () => {
  const store = new CommsHubStore(fake());
  let notifications = 0;
  const stop = store.subscribe(() => notifications++);
  await Promise.all([store.refreshAll(), store.loadMessages("t")]);
  const before = store.getSnapshot();
  assert.equal(before.clients[0]?.id, "c");
  assert.equal(before.profiles[0]?.id, "p");
  assert.equal(before.health?.channels[0]?.status, "offline");
  assert.deepEqual(before.messagesByThread.t, [message]);
  store.applyEvent(created);
  store.applyEvent({ ...created, seq: 2 });
  assert.equal(store.getSnapshot().threads[0]?.lastMessageAt, 2);
  store.applyEvent({
    kind: "message.updated",
    seq: 3,
    ts: 3,
    threadId: "t",
    message: { ...message, text: "Edited" },
  });
  store.applyEvent({ kind: "thread.updated", seq: 4, ts: 4, thread: { ...thread, muted: true } });
  store.applyEvent({ kind: "outbox.updated", seq: 5, ts: 5, outbox });
  store.applyEvent({
    kind: "outbox.updated",
    seq: 6,
    ts: 6,
    outbox: { ...outbox, state: "dispatching" },
  });
  store.applyEvent({
    kind: "channel.health",
    seq: 7,
    ts: 7,
    health: { ...channel, status: "connected" },
  });
  store.applyEvent(created);
  const after = store.getSnapshot();
  assert.equal(after.lastSeq, 7);
  assert.deepEqual(
    after.messagesByThread.t?.map((m) => m.text),
    ["Edited", "First"],
  );
  assert.deepEqual(
    after.pendingOutboxByThread.t?.map((o) => o.state),
    ["dispatching"],
  );
  assert.equal(after.threads[0]?.muted, true);
  assert.equal(after.health?.channels[0]?.status, "connected");
  assert.equal(before.messagesByThread.t?.length, 1);
  assert.equal(before.health?.channels[0]?.status, "offline");
  assert.ok(notifications >= 11);
  stop();
  const count = notifications;
  store.applyEvent({ kind: "outbox.updated", seq: 8, ts: 8, outbox: { ...outbox, state: "sent" } });
  assert.deepEqual(store.getSnapshot().pendingOutboxByThread.t, []);
  assert.equal(notifications, count);
});
test("events during initial fetch survive and older pages prepend without overlap", async () => {
  const store = new CommsHubStore(
    fake({
      getThreadMessages: async (id, opts) =>
        opts?.before
          ? { ...page, messages: [{ ...message, id: "old" }, message] }
          : { ...page, truncated: true, more: "m" },
    }),
  );
  const read = store.loadMessages("t", 1);
  store.applyEvent(created);
  await read;
  await store.loadMessages("t", 1, store.getSnapshot().pages.t?.more ?? undefined);
  assert.deepEqual(
    store.getSnapshot().messagesByThread.t?.map((m) => m.id),
    ["old", "m", "new"],
  );
  assert.equal(store.getSnapshot().pages.t?.more, null);
});
test("read and update preserve independent filtered lists", async () => {
  const store = new CommsHubStore(fake());
  await store.loadThreads();
  await store.loadThreads({ unreadOnly: true });
  await store.markRead("t");
  assert.equal(store.getSnapshot().threads.length, 0);
  assert.equal(store.getSnapshot().lists["{}"]?.threads[0]?.unreadCount, 0);
  await store.updateThread("t", { muted: true });
  assert.equal(store.getSnapshot().lists["{}"]?.threads[0]?.muted, true);
});
test("reconnect resumes after last applied event even when hello advertises a later head", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cursors: number[] = [];
  let signal: AbortSignal | undefined;
  const store = new CommsHubStore(
    fake({
      async *subscribeEvents(opts) {
        cursors.push(opts?.since ?? -1);
        signal = opts?.signal;
        yield { kind: "hello", ts: 1, seq: 20, version: "1" };
        if (cursors.length === 1) {
          yield created;
          return;
        }
        yield { kind: "thread.updated", seq: 2, ts: 2, thread: { ...thread, title: "New" } };
        await new Promise<void>((resolve) => opts?.signal?.addEventListener("abort", () => resolve()));
      },
    }),
  );
  store.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(store.getSnapshot().connectionState, "reconnecting");
  t.mock.timers.tick(1500);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(cursors, [0, 1]);
  assert.equal(store.getSnapshot().threads[0]?.title, "New");
  assert.equal(store.getSnapshot().connectionState, "connected");
  store.disconnect();
  assert.equal(signal?.aborted, true);
  assert.equal(store.getSnapshot().connectionState, "offline");
});
test("exact hash and UUID survive a transport failure, discard invalidates the attempt", async () => {
  const calls: SendMessageRequest[] = [];
  const composer = new ComposerController(
    fake({
      sendMessage: async (req) => {
        calls.push(req);
        if (calls.length === 1) throw new Error("Disconnected");
        return { outbox, deduplicated: true };
      },
    }),
    "t",
  );
  await assert.rejects(composer.send(), /Prepare/);
  await composer.prepare({ text: "Reply" });
  await assert.rejects(composer.send(), /Disconnected/);
  await composer.send();
  assert.equal(calls[0]?.textHash, draft.textHash);
  assert.match(
    calls[0]!.clientRequestId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(composer.getSnapshot().lastOutbox, outbox);
  composer.discard();
  assert.equal(composer.getSnapshot().error, null);
  await assert.rejects(composer.send(), /Prepare/);
  assert.equal(calls.length, 2);
  await composer.prepare({ text: "Reply" });
  await composer.send();
  assert.notEqual(calls[2]?.clientRequestId, calls[0]?.clientRequestId);
});
test("voice verification, explicit approvals and rewrite", async () => {
  const audioSha256 = "b".repeat(64);
  const composer = new ComposerController(
    fake({
      prepareMessage: async () => ({
        ...draft,
        kind: "voice",
        audioSha256,
        audioAttachmentId: "audio",
        threadHeadSeq: 0,
        durationMs: 40,
        waveform: [1],
        verdict: { ...draft.verdict, allow: false, requiredConfirmations: ["moneyOk"] },
      }),
      sendMessage: async (req) => {
        assert.equal(req.audioSha256, audioSha256);
        assert.equal(req.threadHeadSeq, 0);
        assert.equal(req.confirmations?.moneyOk, true);
        assert.equal(req.overrideStyleReason, "Reviewed");
        return { outbox, deduplicated: false };
      },
      rewriteMessage: async (req) => {
        assert.deepEqual(req, { threadId: "t", profileId: "p", text: "Reply", instruction: "Shorten" });
        return { ok: true, profileId: "p", rewrittenText: "OK", usedLlm: false, styleFindings: [] };
      },
    }),
    "t",
  );
  await composer.prepare({ text: "Reply", kind: "voice" });
  await assert.rejects(composer.send(), /moneyOk/);
  await composer.send({ confirmations: { moneyOk: true }, overrideStyleReason: "Reviewed" });
  assert.equal(
    (await composer.rewrite({ text: "Reply", profileId: "p", instruction: "Shorten" })).rewrittenText,
    "OK",
  );
  assert.equal(composer.getSnapshot().prepared, null);
});
test("discard ignores late prepare and invalid drafts fail closed", async () => {
  const controller = new ComposerController(fake(), "t");
  const preparing = controller.prepare({ text: "Reply" });
  controller.discard();
  await preparing;
  assert.equal(controller.getSnapshot().prepared, null);
  await assert.rejects(controller.prepare({ text: "Reply", kind: "voice" }), /verification/);
  for (const invalid of [
    { ...draft, expiresAt: 0 },
    { ...draft, verdict: { ...draft.verdict, hardBlocked: true } },
  ]) {
    const composer = new ComposerController(fake({ prepareMessage: async () => invalid }), "t");
    await composer.prepare({ text: "Reply" });
    await assert.rejects(composer.send(), /current draft|blocked/);
  }
});

test("native EventSource registers named frames, resumes and closes on disconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const original = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
  const sources: Source[] = [];
  class Source {
    url: string;
    closed = false;
    listeners = new Map<string, (frame: { data: string }) => void>();
    onerror?: () => void;
    constructor(url: string) {
      this.url = url;
      sources.push(this);
    }
    addEventListener(name: string, listener: (frame: { data: string }) => void) {
      this.listeners.set(name, listener);
    }
    close() {
      this.closed = true;
    }
  }
  Object.defineProperty(globalThis, "EventSource", { configurable: true, value: Source });
  const store = new CommsHubStore(fake(), { eventSourceUrl: "https://hub.invalid/events?view=inbox" });
  t.after(() => {
    store.disconnect();
    if (original) Object.defineProperty(globalThis, "EventSource", original);
    else Reflect.deleteProperty(globalThis, "EventSource");
  });
  store.connect();
  const first = sources[0]!;
  assert.deepEqual([...first.listeners.keys()].sort(), [
    "channel.health",
    "decision.updated",
    "heartbeat",
    "hello",
    "message.created",
    "message.updated",
    "outbox.updated",
    "thread.updated",
  ]);
  first.listeners.get("message.created")!({ data: JSON.stringify(created) });
  assert.equal(store.getSnapshot().lastSeq, 1);
  first.onerror!();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(first.closed, true);
  t.mock.timers.tick(1500);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(sources[1]?.url, "https://hub.invalid/events?view=inbox&since=1");
  store.disconnect();
  assert.equal(sources[1]?.closed, true);
});

test("optimistic message actions roll back on failure and preserve newer SSE events", async () => {
  const fail = async (): Promise<never> => { throw new Error("offline"); };
  const store = new CommsHubStore(fake({ reactMessage: fail, editMessage: fail, deleteMessage: fail }));
  await store.loadMessages("t");
  const current = () => store.getSnapshot().messagesByThread.t![0]!;
  const reaction = store.toggleReaction("t", "m", "👍");
  assert.equal(current().reactions[0]?.key, "👍");
  await assert.rejects(reaction, /offline/);
  assert.equal(current(), message);
  const edit = store.editMessage("t", "m", "Changed");
  assert.equal(current().text, "Changed");
  await assert.rejects(edit, /offline/);
  assert.equal(current(), message);
  const deletion = store.deleteMessage("t", "m");
  assert.equal(current().deleted, true);
  await assert.rejects(deletion, /offline/);
  assert.equal(current(), message);
  const late = store.editMessage("t", "m", "Preview");
  store.applyEvent({ kind: "message.updated", threadId: "t", seq: 1, ts: 2, message: { ...message, text: "Server" } });
  await assert.rejects(late, /offline/);
  assert.equal(current().text, "Server");
});

test("store reconciles mutation responses and forwards uploads and manual sync", async () => {
  const store = new CommsHubStore(fake({
    reactMessage: async (_, req) => ({ ok: true, message: { ...message,
      reactions: req.remove ? [] : [{ key: req.emoji, sender: "Me", senderId: "me" }] } }),
    editMessage: async () => ({ ok: true, message: { ...message, text: "Canonical" } }),
    deleteMessage: async () => ({ ok: true, message: { ...message, deleted: true } }),
    uploadAttachment: async req => ({ attachment: { id: "file", name: req.name, transcriptStatus: "none" } }),
    syncNow: async req => ({ ok: true, ingested: { [req!.channel!]: 2 } }),
  }));
  await store.loadMessages("t");
  const current = () => store.getSnapshot().messagesByThread.t![0]!;
  await store.toggleReaction("t", "m", "⭐");
  assert.equal(current().reactions.length, 1);
  await store.toggleReaction("t", "m", "⭐");
  assert.equal(current().reactions.length, 0);
  await store.editMessage("t", "m", "Local");
  assert.equal(current().text, "Canonical");
  await store.deleteMessage("t", "m");
  assert.equal(current().deleted, true);
  assert.equal((await store.uploadAttachment({ name: "a", mime: "text/plain", bytesBase64: "YQ==" })).attachment.name, "a");
  assert.equal((await store.syncNow("slack")).ingested.slack, 2);
});

test("a needsYou list drops a chat once triage hands it to someone else", async () => {
  const decision = (action: ThreadDecision["action"]): ThreadDecision => ({
    threadId: "t", evaluatedMessageId: "m", policyVersion: "v1", tier: "fast_model", action, priority: 1,
    confidence: 1, owner: "owner", reason: "", signals: [], latencyMs: 0, createdAt: 1,
  });
  const listThreads = async () => ({
    threads: [{ ...thread, decision: decision("needs_owner_today") }],
    nextCursor: null, clients: [], totalUnread: 2, totalNeedsReply: 1,
  });
  const store = new CommsHubStore(fake({ listThreads }));
  await store.loadThreads({ needsYou: true });
  assert.equal(store.getSnapshot().threads.length, 1);
  store.applyEvent({ kind: "decision.updated", threadId: "t", seq: 1, ts: 2, decision: decision("fyi_keep") });
  assert.equal(store.getSnapshot().threads.length, 0);
});

test("a needsYou list keeps one row per biller as repeats arrive", async () => {
  const alert = (id: string, lastMessageAt: number, needsReply = true): CommsThread => ({
    ...thread, id, lastMessageAt, needsReply,
    alertGroup: { kind: "billing", key: "host.example", name: "Host", count: 1 },
    decision: {
      threadId: id, evaluatedMessageId: "m", policyVersion: "v1", tier: "deterministic", action: "needs_owner_today",
      priority: 2, confidence: 1, owner: "owner", reason: "", signals: ["billing_alert"], latencyMs: 0, createdAt: 1,
    },
  });
  const store = new CommsHubStore(fake({
    listThreads: async () => ({ threads: [alert("a", 10)], nextCursor: null, clients: [], totalUnread: 0, totalNeedsReply: 1 }),
  }));
  await store.loadThreads({ needsYou: true });
  const ids = () => store.getSnapshot().threads.map((v) => v.id);
  store.applyEvent({ kind: "thread.updated", thread: alert("b", 20), seq: 1, ts: 2 });
  assert.deepEqual(ids(), ["b"]);
  store.applyEvent({ kind: "thread.updated", thread: alert("a", 10), seq: 2, ts: 3 });
  assert.deepEqual(ids(), ["b"]);
  store.applyEvent({ kind: "thread.updated", thread: alert("b", 20, false), seq: 3, ts: 4 });
  assert.deepEqual(ids(), []);
});

test("server queue keeps counts and cursor across overlapping pages and stream patches", async () => {
  const calls: (string | undefined)[] = [];
  const query = { needsYou: true, limit: 2 };
  const store = new CommsHubStore(fake({
    listThreads: async (q) => {
      assert.equal(q?.needsYou, true);
      calls.push(q.cursor);
      return {
        threads: (q.cursor ? ["b", "c"] : ["a", "b"]).map(id => ({ ...thread, id })),
        clients: [], totalUnread: 407, totalNeedsReply: 275, totalNeedsYou: 212, noiseCount: 45,
        nextCursor: q.cursor ? null : "page2",
      };
    },
  }));
  await store.loadThreads(query);
  const list = () => store.getSnapshot().lists[JSON.stringify(query)]!;
  assert.equal(list().nextCursor, "page2");
  await store.loadMoreThreads(query);
  assert.deepEqual(calls, [undefined, "page2"]);
  assert.deepEqual(list().threads.map(t => t.id), ["a", "b", "c"]);
  assert.equal(list().nextCursor, null);
  assert.deepEqual([list().totalUnread, list().totalNeedsReply, list().totalNeedsYou, list().noiseCount],
    [407, 275, 212, 45]);
  store.applyEvent({ kind: "thread.updated", seq: 1, ts: 1, thread: { ...thread, id: "c" } });
  assert.equal(list().threads.length, 3);
  await store.refreshAll();
  assert.deepEqual(calls, [undefined, "page2", undefined, "page2"]);
});

test("hello reconciles a restarted broker and replay gap before announcing live", async () => {
  let reads = 0;
  let finish!: () => void;
  const store = new CommsHubStore(fake({
    getThreadMessages: async () => {
      if (++reads > 1) await new Promise<void>(resolve => { finish = resolve; });
      return { ...page, messages: [{ ...message, text: String(reads) }] };
    },
  }));
  await store.loadMessages("t");
  const hello = (generationId: string, seq: number, replayFloor: number) =>
    store.applyEvent({ kind: "hello", version: "1", ts: 1, seq, generationId, replayFloor });
  hello("a", 1, 1);
  store.applyEvent({ ...created, seq: 24 });
  hello("b", 1, 1);
  assert.equal(store.getSnapshot().connectionState, "catching_up");
  store.applyEvent({ ...created, seq: 2 });
  assert.equal(store.getSnapshot().connectionState, "catching_up");
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.getSnapshot().lastSeq, 2);
  assert.equal(store.getSnapshot().connectionState, "connected");
  assert.deepEqual(store.getSnapshot().messagesByThread.t?.map(m => m.text), ["2", "First"]);
  hello("b", 5, 3);
  assert.equal(reads, 2);
  hello("b", 6, 4);
  assert.equal(store.getSnapshot().connectionState, "catching_up");
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.getSnapshot().connectionState, "connected");
  assert.equal(store.getSnapshot().lastSeq, 6);
  assert.equal(store.getSnapshot().messagesByThread.t?.[0]?.text, "3");
});

test("direct message fetch resolves off-page thread and preserves failed delivery on refresh", async () => {
  const store = new CommsHubStore(fake({ listThreads: async () => ({
    threads: [], clients: [], nextCursor: null, totalUnread: 1, totalNeedsReply: 1,
  }) }));
  await store.loadThreads();
  await store.loadMessages("t");
  assert.equal(store.getSnapshot().threadsById.t?.title, "Room");
  assert.deepEqual(store.getSnapshot().threads, []);
  store.applyEvent({ kind: "outbox.updated", ts: 1, seq: 1, outbox });
  const failed = { ...outbox, state: "failed_before_send", error: "Transport offline" } as const;
  store.applyEvent({ kind: "outbox.updated", ts: 2, seq: 2, outbox: failed });
  await store.loadMessages("t");
  assert.deepEqual(store.getSnapshot().pendingOutboxByThread.t, [failed]);
});

test("the reviewed message marker is bound to the exact draft used by send", async () => {
  const calls: string[] = [];
  const composer = new ComposerController(fake({
    prepareMessage: async input => {
      assert.equal(input.sinceMessageId, "reviewed");
      calls.push(input.threadId);
      return { ...draft, verdict: { ...draft.verdict, requiredConfirmations: ["raceOk"] } };
    },
    sendMessage: async req => {
      assert.equal(req.confirmations?.raceOk, true);
      assert.equal(req.textHash, draft.textHash);
      calls.push(req.draftId);
      return { outbox, deduplicated: false };
    },
  }), thread.id);
  await composer.prepare({ text: "Reply", sinceMessageId: "reviewed" });
  await assert.rejects(composer.send(), /raceOk/);
  await composer.send({ confirmations: { raceOk: true } });
  assert.deepEqual(calls, [thread.id, draft.draftId]);
});

test("failed gap reconciliation stays syncing through heartbeats and retries REST", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const store = new CommsHubStore(fake({
    listProfiles: async () => {
      if (++attempts === 1) throw new Error("Offline");
      return { profiles: [] };
    },
  }));
  store.applyEvent({ kind: "hello", version: "1", ts: 1, seq: 5, generationId: "a", replayFloor: 4 });
  await new Promise(resolve => setImmediate(resolve));
  store.applyEvent({ kind: "heartbeat", ts: 2, seq: 5 });
  assert.equal(store.getSnapshot().connectionState, "catching_up");
  t.mock.timers.tick(3000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.equal(store.getSnapshot().connectionState, "connected");
  store.disconnect();
});
