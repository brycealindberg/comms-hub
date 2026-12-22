import assert from "node:assert/strict";
import test from "node:test";
import type {
  AdapterCapabilities,
  AdapterHealth,
  ChannelAdapter,
  EdgeInboundBatch,
  InboundEvent,
} from "@comms-hub/contracts";
import { createHubServer, createMemoryHub, HubError } from "../src/index.ts";

const CAPS: AdapterCapabilities = {
  reply: true, react: false, edit: false, delete: false, markRead: false, attachments: false,
  voiceNotes: false, subject: false, threads: true, realtime: false, groupSend: false,
};

const imessageHealth: AdapterHealth = {
  channel: "imessage", hostAffinity: "mac", status: "connected", allowSends: false, allowGroupSends: false,
  lastSyncAt: 1, lastError: null, queueDepth: 0, capabilities: CAPS,
};

function inbound(channel: string, chat: number, msg: number): InboundEvent {
  const accountId = "default";
  const handle = `+1555000${String(chat).padStart(4, "0")}`;
  return {
    kind: "message.upserted", channel, accountId, cursor: `cursor-${chat}-${msg}`,
    thread: { externalId: `chat-${chat}`, accountId, title: handle, isGroup: false, participantHandles: [handle] },
    message: {
      channel, externalId: `msg-${chat}-${msg}`, sender: handle, senderId: handle, isFromMe: false,
      ts: 1_700_000_000_000 + chat * 1000 + msg, text: `history ${chat}/${msg}`,
      edits: [], deleted: false, reactions: [], attachments: [], truncated: false,
    },
  };
}

function history(chats: number, perChat: number, channel = "imessage"): InboundEvent[] {
  const out: InboundEvent[] = [];
  for (let c = 0; c < chats; c++) for (let m = 0; m < perChat; m++) out.push(inbound(channel, c, m));
  return out;
}

function makeHub() {
  return createMemoryHub({
    config: { channels: { imessage: { enabled: true, allowSends: false, hostAffinity: "mac" } } },
  });
}

function spyOnHub(t: test.TestContext, hub: ReturnType<typeof makeHub>) {
  const published: string[] = [];
  const realPublish = hub.broker.publish.bind(hub.broker);
  t.mock.method(hub.broker, "publish", (payload: Parameters<typeof hub.broker.publish>[0]) => {
    published.push(payload.kind);
    return realPublish(payload);
  });
  const evaluate = t.mock.method(hub.decisions, "evaluateThreadOnEvent");
  const live = t.mock.method(hub, "ingestInboundEvent");
  const tx = t.mock.method(hub.store, "inTransaction");
  return { published, evaluate, live, tx };
}

async function countEventLoopTurnsWhile(work: Promise<unknown>): Promise<number> {
  let turns = 0;
  let done = false;
  void work.finally(() => { done = true; });
  await new Promise<void>((resolve) => {
    const spin = (): void => {
      if (done) return resolve();
      turns += 1;
      setImmediate(spin);
    };
    setImmediate(spin);
  });
  await work;
  return turns;
}

test("ingestEdgeBatchAsync backfill mode stores history in yielding chunks without decisions, STT or SSE flood", async (t) => {
  const hub = makeHub();
  t.after(() => hub.stop());
  const spies = spyOnHub(t, hub);
  const batch: EdgeInboundBatch = {
    edgeId: "mac-studio", channels: [imessageHealth], events: history(8, 25), mode: "backfill",
  };

  const work = hub.ingestEdgeBatchAsync(batch);
  const turns = await countEventLoopTurnsWhile(work);
  assert.deepEqual(await work, { ingested: 200 });

  assert.ok(turns >= 6, `expected the event loop to run between all 8 chunks, saw ${turns} turns`);
  assert.equal(spies.tx.mock.callCount(), 1 + 200 / 25);
  assert.equal(spies.live.mock.callCount(), 0);
  assert.equal(spies.evaluate.mock.callCount(), 0);
  assert.deepEqual(spies.published, ["channel.health"]);

  const threads = hub.listThreads({ channel: "imessage" }).threads;
  assert.equal(threads.length, 8);
  assert.equal(hub.getThreadMessages(threads[0]!.id).messages.length, 25);
  assert.equal((await hub.health()).macEdgeConnected, true);

  await hub.ingestEdgeBatchAsync(batch);
  const resent = hub.listThreads({ channel: "imessage" }).threads;
  assert.equal(resent.length, 8, "re-sending a backfill batch must not duplicate threads");
  assert.equal(hub.getThreadMessages(resent[0]!.id).messages.length, 25, "or messages");
  assert.equal(spies.live.mock.callCount(), 0);
});

test("ingestEdgeBatchAsync without mode keeps live behavior (decisions + message.created)", async (t) => {
  const hub = makeHub();
  t.after(() => hub.stop());
  const spies = spyOnHub(t, hub);
  const result = await hub.ingestEdgeBatchAsync({ edgeId: "mac-studio", channels: [], events: history(2, 1) });
  assert.deepEqual(result, { ingested: 2 });
  assert.equal(spies.live.mock.callCount(), 2);
  assert.equal(spies.evaluate.mock.callCount(), 2);
  assert.equal(spies.published.filter((k) => k === "message.created").length, 2);
});

test("sync ingestEdgeBatch honors backfill mode and live mode stays the default", (t) => {
  const hub = makeHub();
  t.after(() => hub.stop());
  const spies = spyOnHub(t, hub);
  assert.deepEqual(
    hub.ingestEdgeBatch({ edgeId: "mac-studio", channels: [], events: history(3, 2), mode: "backfill" }),
    { ingested: 6 },
  );
  assert.equal(spies.live.mock.callCount(), 0);
  assert.equal(spies.evaluate.mock.callCount(), 0);
  assert.equal(spies.published.length, 0);

  assert.deepEqual(
    hub.ingestEdgeBatch({ edgeId: "mac-studio", channels: [], events: [inbound("imessage", 9, 0)], mode: "live" }),
    { ingested: 1 },
  );
  assert.equal(spies.live.mock.callCount(), 1);
  assert.ok(spies.published.includes("message.created"));
});

test("backfill mode keeps edge authorization and rejects unknown modes", async (t) => {
  const hub = makeHub();
  t.after(() => hub.stop());
  const is = (status: number) => (err: unknown) => err instanceof HubError && err.status === status;
  await assert.rejects(
    hub.ingestEdgeBatchAsync({ edgeId: "mac-studio", channels: [], events: history(1, 1, "upwork"), mode: "backfill" }),
    is(403),
  );
  await assert.rejects(
    hub.ingestEdgeBatchAsync({
      edgeId: "mac-studio", channels: [], events: history(1, 1),
      mode: "bulk" as unknown as EdgeInboundBatch["mode"],
    }),
    is(400),
  );
  assert.equal(hub.listThreads({ channel: "imessage" }).threads.length, 0);
});

test("POST /api/edge/inbound backfill batch ingests through the async path while /api/health keeps answering", async (t) => {
  const hub = makeHub();
  const spies = spyOnHub(t, hub);
  const server = createHubServer(hub, { heartbeatMs: 60_000 });
  const { baseUrl } = await server.listen(0, "127.0.0.1");
  t.after(async () => {
    await server.close();
    await hub.stop();
  });

  const events = history(20, 25);
  const inboundReq = fetch(`${baseUrl}/api/edge/inbound`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ edgeId: "mac-studio", channels: [imessageHealth], events, mode: "backfill" }),
  });
  const healthReq = fetch(`${baseUrl}/api/health`);
  const [inboundRes, healthRes] = await Promise.all([inboundReq, healthReq]);

  assert.equal(inboundRes.status, 200);
  assert.deepEqual(await inboundRes.json(), { ok: true, ingested: 500 });
  assert.equal(healthRes.status, 200);
  assert.equal(spies.live.mock.callCount(), 0);
  assert.equal(spies.evaluate.mock.callCount(), 0);
  assert.equal(spies.published.filter((k) => k === "message.created").length, 0);
  assert.equal(hub.listThreads({ channel: "imessage", limit: 100 }).threads.length, 20);
});

test("hub.backfill yields to the event loop after each flushed chunk", async (t) => {
  const events = history(5, 50, "whatsapp");
  const adapter: ChannelAdapter = {
    manifest: { id: "whatsapp", displayName: "WA", hostAffinity: "cloud", capabilities: CAPS, version: "0.1.0" },
    async health() {
      return { ...imessageHealth, channel: "whatsapp", hostAffinity: "cloud" };
    },
    async *syncSince() {},
    async *backfill() {
      for (const ev of events) yield ev;
    },
    async fetchThreadHistory() {
      throw new Error("not used");
    },
    async send() {
      throw new Error("not used");
    },
  };
  const hub = createMemoryHub({
    config: { channels: { whatsapp: { enabled: true, allowSends: false, hostAffinity: "cloud" } } },
  });
  t.after(() => hub.stop());
  hub.registerAdapter(adapter);

  const work = hub.backfill({ channels: ["whatsapp"] });
  const turns = await countEventLoopTurnsWhile(work);
  const res = await work;
  assert.equal(res.results[0]?.ingested, 250);
  assert.equal(res.results[0]?.error, null);
  assert.ok(turns >= 2, `expected hub.backfill to yield between flushes, saw ${turns} turns`);
});

test("FTS5 updates and deletes stay accurate through messages_fts_map without duplicating hits", async (t) => {
  const hub = makeHub();
  t.after(() => hub.stop());
  const ev = history(1, 1)[0]!;
  assert.equal(ev.kind, "message.upserted");
  const origText = "quarterly-invoice-alpha";
  const editedText = "quarterly-invoice-beta";

  await hub.ingestEdgeBatchAsync({
    edgeId: "mac-studio",
    channels: [imessageHealth],
    events: [{ ...ev, message: { ...ev.message, text: origText } }],
    mode: "backfill",
  });
  assert.equal(hub.search({ q: origText }).hits.length, 1);

  await hub.ingestEdgeBatchAsync({
    edgeId: "mac-studio",
    channels: [],
    events: [{ ...ev, message: { ...ev.message, text: origText } }],
    mode: "backfill",
  });
  assert.equal(hub.search({ q: origText }).hits.length, 1);

  await hub.ingestEdgeBatchAsync({
    edgeId: "mac-studio",
    channels: [],
    events: [{ ...ev, message: { ...ev.message, text: editedText } }],
    mode: "backfill",
  });
  assert.equal(hub.search({ q: origText }).hits.length, 0);
  assert.equal(hub.search({ q: editedText }).hits.length, 1);

  await hub.ingestEdgeBatchAsync({
    edgeId: "mac-studio",
    channels: [],
    events: [{
      kind: "message.deleted",
      channel: ev.channel,
      accountId: ev.accountId,
      externalThreadId: ev.thread.externalId,
      externalMessageId: ev.message.externalId,
    }],
    mode: "backfill",
  });
  assert.equal(hub.search({ q: editedText }).hits.length, 0);
});
