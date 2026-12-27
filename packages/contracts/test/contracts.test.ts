import assert from "node:assert/strict";
import test from "node:test";
import {
  CommsHubClient,
  MSGSCHEMA_VERSION,
  computeUnreadSummary,
  filterNeedsYou,
  formatRelativeAge,
  getChannelMeta,
  groupThreadsByClient,
  validateEnvelope,
  type CommsThread,
  type FullReadEnvelope,
} from "../src/index.ts";

const makeThread = (overrides: Partial<CommsThread>): CommsThread => ({
  id: "th_1",
  channel: "whatsapp",
  accountId: "default",
  externalId: "!room:server",
  clientId: "client_a",
  clientName: "Acme",
  title: "Jane Doe",
  isGroup: false,
  participantHandles: ["+15551234567"],
  lastMessageAt: 1_700_000_000_000,
  lastMessagePreview: "Hey Alex",
  lastMessageSender: "Jane",
  lastMessageFromMe: false,
  needsReply: true,
  unreadCount: 2,
  snoozedUntil: null,
  muted: false,
  pendingOutboxCount: 0,
  ...overrides,
});

test("validateEnvelope catches missing more cursor on truncation", () => {
  const bad: FullReadEnvelope = {
    schema: MSGSCHEMA_VERSION,
    channel: "whatsapp",
    thread: { externalId: "r1", title: "Test", isGroup: false },
    messages: [],
    count: 0,
    complete: false,
    truncated: true,
    more: null,
  };
  const issues = validateEnvelope(bad);
  assert.equal(issues.length, 1);
  assert.match(issues[0]!, /more/);
});

test("grouping, needs-you filtering, unread summary, and relative age are Hermes-safe", () => {
  const now = 1_700_000_600_000;
  const t1 = makeThread({ id: "t1", channel: "whatsapp", clientId: "acme", unreadCount: 2, needsReply: true });
  const t2 = makeThread({
    id: "t2",
    channel: "gmail",
    clientId: "acme",
    unreadCount: 1,
    needsReply: false,
    snoozedUntil: now + 60_000,
  });
  const t3 = makeThread({
    id: "t3",
    channel: "upwork",
    clientId: "unsorted",
    clientName: null,
    unreadCount: 0,
    needsReply: true,
    lastMessageAt: now - 3_600_000,
  });

  const urgent = filterNeedsYou([t1, t2, t3], now);
  assert.deepEqual(
    urgent.map((t) => t.id),
    ["t1", "t3"],
  );

  const alert = (id: string, lastMessageAt: number, over: Partial<CommsThread> = {}) => makeThread({
    id, lastMessageAt, needsReply: true, alertGroup: { kind: "billing", key: "host.example", name: "Host", count: 1 }, ...over,
  });
  const ids = (threads: CommsThread[]) => filterNeedsYou(threads, now).map((t) => t.id);
  assert.deepEqual(ids([alert("a1", now - 2), alert("a2", now - 1), t3]), ["a2", "t3"]);
  assert.deepEqual(ids([alert("a1", now - 2), alert("a2", now - 1, { snoozedUntil: now + 1 }), t3]), ["t3"]);

  const groups = groupThreadsByClient([t1, t2, t3], [], now);
  assert.equal(groups.length, 2);
  assert.equal(groups[0]!.clientId, "acme");
  assert.equal(groups[0]!.unreadCount, 2);
  assert.equal(groups[1]!.clientName, "Unsorted");

  const summary = computeUnreadSummary([t1, t2, t3], now);
  assert.equal(summary.totalUnread, 2);
  assert.equal(summary.totalNeedsReply, 2);
  assert.equal(summary.byChannel.whatsapp, 2);
  assert.equal(summary.byChannel.upwork, 1);

  assert.equal(formatRelativeAge(now - 10_000, now), "now");
  assert.equal(formatRelativeAge(now - 300_000, now), "5m");
  assert.equal(formatRelativeAge(now - 7_200_000, now), "2h");
  assert.equal(getChannelMeta("upwork").shortLabel, "UW");
});

test("CommsHubClient parses SSE event frames", async () => {
  const sseBody =
    'data: {"seq":1,"ts":1000,"kind":"hello","version":"0.1.0"}\n\n' +
    'data: {"seq":2,"ts":2000,"kind":"heartbeat"}\n\n';
  const fakeFetch: typeof fetch = async () =>
    new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } });

  const client = new CommsHubClient({ baseUrl: "http://127.0.0.1:4740", token: "tok", fetchImpl: fakeFetch });
  const received = [];
  for await (const ev of client.subscribeEvents({ since: 0 })) {
    received.push(ev);
  }
  assert.equal(received.length, 2);
  assert.equal(received[0]!.kind, "hello");
  assert.equal(received[1]!.kind, "heartbeat");
});

test("CommsHubClient invokes fetch with globalThis receiver (browser Window.fetch safe)", async () => {
  let sawGlobalReceiver = false;
  function browserLikeFetch(this: unknown): Promise<Response> {
    if (this !== globalThis) {
      throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
    }
    sawGlobalReceiver = true;
    return Promise.resolve(
      new Response(JSON.stringify({ ok: true, version: "0.1.0", now: 1, dbMode: "sqlite", macEdgeConnected: true, macEdgeLastSeenAt: 1, channels: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  }
  const client = new CommsHubClient({
    baseUrl: "http://127.0.0.1:4740",
    fetchImpl: browserLikeFetch as typeof fetch,
  });
  const health = await client.health();
  assert.equal(health.ok, true);
  assert.equal(sawGlobalReceiver, true);
});
