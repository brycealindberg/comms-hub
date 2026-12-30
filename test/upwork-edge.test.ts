import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHealthSnapshot } from "@comms-hub/adapter-sdk";
import { UPWORK_MANIFEST } from "@comms-hub/adapter-upwork";
import type { AdapterSendRequest, AdapterSendResult, InboundEvent } from "@comms-hub/contracts";
import { createHubServer, createMemoryHub, HubError } from "@comms-hub/core";
import { FileUpworkOutboxLedger, UpworkEdgeWorker } from "../src/upwork-edge.ts";

function makeUpworkInbound(roomId = "room_edge_1"): InboundEvent {
  return {
    kind: "message.upserted",
    channel: "upwork",
    accountId: "upwork:default",
    thread: {
      externalId: roomId,
      title: "Acme Client",
      isGroup: false,
      accountId: "upwork:default",
      participantHandles: ["u_client", "u_owner"],
    },
    message: {
      channel: "upwork",
      externalId: "story_in_1",
      sender: "u_client",
      isFromMe: false,
      text: "Can you start Monday?",
      ts: Date.now() - 5_000,
      attachments: [],
      edits: [],
      deleted: false,
      reactions: [],
      truncated: false,
    },
  };
}

test("hub isolates upwork-edge outbox from mac-edge and never signals Mac connectivity", async (t) => {
  const hub = createMemoryHub({
    config: {
      channels: {
        upwork: { enabled: true, mode: "edge", allowSends: true, allowGroupSends: false },
        imessage: { enabled: true, allowSends: true, hostAffinity: "mac" },
      },
    },
  });
  t.after(() => hub.stop());

  hub.ingestEdgeBatch({
    edgeId: "upwork",
    channels: [createHealthSnapshot(UPWORK_MANIFEST, { allowSends: true, status: "connected" })],
    events: [makeUpworkInbound()],
  });
  const thread = hub.listThreads({ channel: "upwork" }).threads[0]!;
  assert.ok(thread);
  assert.equal((await hub.health()).macEdgeLastSeenAt, null);

  const prepared = await hub.prepareMessage({
    threadId: thread.id,
    text: "Yes, Monday works well for me",
  });
  assert.equal(prepared.verdict.allow, true);

  const queued = await hub.sendMessage({
    draftId: prepared.draftId,
    clientRequestId: "00000000-0000-4000-8000-000000000401",
    textHash: prepared.textHash,
  });
  assert.equal(queued.outbox.targetHost, "upwork-edge");
  assert.equal(queued.outbox.state, "queued");

  const macPull = hub.pullEdgeOutbox({ edgeId: "mac-edge" });
  assert.equal(macPull.items.length, 0);

  assert.throws(
    () => hub.pullEdgeOutbox({ edgeId: "mac-edge", channels: ["upwork"] }),
    (err: unknown) => err instanceof HubError && err.status === 403,
  );
  assert.throws(
    () => hub.pullEdgeOutbox({ edgeId: "upwork", channels: ["imessage"] }),
    (err: unknown) => err instanceof HubError && err.status === 403,
  );

  const freshHub = createMemoryHub({
    config: {
      channels: {
        upwork: { enabled: true, mode: "edge", allowSends: true, allowGroupSends: false },
      },
    },
  });
  t.after(() => freshHub.stop());
  freshHub.ingestEdgeBatch({
    edgeId: "upwork",
    channels: [createHealthSnapshot(UPWORK_MANIFEST, { allowSends: true, status: "connected" })],
    events: [makeUpworkInbound("room_edge_2")],
  });
  const t2 = freshHub.listThreads({ channel: "upwork" }).threads[0]!;
  const p2 = await freshHub.prepareMessage({
    threadId: t2.id,
    text: "Monday works great",
  });
  const q2 = await freshHub.sendMessage({
    draftId: p2.draftId,
    clientRequestId: "00000000-0000-4000-8000-000000000402",
    textHash: p2.textHash,
  });

  const upworkPull = freshHub.pullEdgeOutbox({ edgeId: "upwork", channels: ["upwork"] });
  assert.equal(upworkPull.items.length, 1);
  assert.equal(upworkPull.items[0]!.draftId, q2.outbox.draftId);
  assert.equal((await freshHub.health()).macEdgeLastSeenAt, null);

  assert.throws(
    () =>
      freshHub.ackEdgeOutbox({
        edgeId: "mac-edge",
        draftId: q2.outbox.draftId,
        outcome: "sent",
        externalMessageId: "story_wrong",
      }),
    (err: unknown) => err instanceof HubError && err.status === 409,
  );

  const acked = freshHub.ackEdgeOutbox({
    edgeId: "upwork",
    draftId: q2.outbox.draftId,
    outcome: "sent",
    externalMessageId: "story_sent_edge_2",
    ts: Date.now(),
  });
  assert.equal(acked.outbox.state, "sent");
  assert.equal(acked.outbox.externalMessageId, "story_sent_edge_2");
  const health = await freshHub.health();
  assert.equal(health.macEdgeConnected, false);
  const upworkHealth = health.channels.find((c) => c.channel === "upwork");
  assert.equal(upworkHealth?.allowSends, true);
  assert.equal(upworkHealth?.hostAffinity, "cloud");

  const msgs = freshHub.getThreadMessages(t2.id).messages;
  assert.ok(msgs.some((m) => m.externalId === "story_sent_edge_2" && m.isFromMe));
});

test("UpworkEdgeWorker drains outbox via HTTP and persists crash-safe ledger without double-sending", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "upwork-edge-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const hub = createMemoryHub({
    config: {
      server: { insecureTestMode: false },
      auth: { bearerToken: "user-tok", edgeToken: "edge-tok" },
      channels: {
        upwork: { enabled: true, mode: "edge", allowSends: true, allowGroupSends: false },
      },
    },
  });
  const server = createHubServer(hub, { heartbeatMs: 60_000 });
  const { baseUrl: hubUrl } = await server.listen(0, "127.0.0.1");
  t.after(async () => {
    await server.close();
    await hub.stop();
  });

  const sentRequests: AdapterSendRequest[] = [];
  const fakeAdapter = {
    async *syncSince(): AsyncIterable<InboundEvent> {
      yield { ...makeUpworkInbound("room_http_1"), cursor: "cur_1" };
    },
    async health() {
      return createHealthSnapshot(UPWORK_MANIFEST, {
        allowSends: true,
        status: "connected",
        lastSyncAt: Date.now(),
      });
    },
    async send(req: AdapterSendRequest): Promise<AdapterSendResult> {
      sentRequests.push(req);
      return {
        outcome: "sent",
        externalMessageId: `story_http_${sentRequests.length}`,
        ts: Date.now(),
      };
    },
  };

  const worker = new UpworkEdgeWorker({
    hubUrl,
    edgeToken: "edge-tok",
    adapter: fakeAdapter,
    stateDir: tmp,
    allowSends: true,
  });

  await worker.syncInboundOnce();
  const thread = hub.listThreads({ channel: "upwork" }).threads[0]!;
  const prepared = await hub.prepareMessage({
    threadId: thread.id,
    text: "Shipping the update shortly",
  });
  const queued = await hub.sendMessage({
    draftId: prepared.draftId,
    clientRequestId: "00000000-0000-4000-8000-000000000403",
    textHash: prepared.textHash,
  });

  const drained = await worker.drainOutboxOnce();
  assert.equal(drained.processed, 1);
  assert.equal(drained.acked, 1);
  assert.equal(sentRequests.length, 1);
  assert.equal(sentRequests[0]!.externalThreadId, "room_http_1");

  const finalOutbox = hub.store.getOutboxByDraftId(queued.outbox.draftId);
  assert.equal(finalOutbox?.state, "sent");
  assert.equal(finalOutbox?.externalMessageId, "story_http_1");
  assert.equal((await hub.health()).macEdgeLastSeenAt, null);

  const ledger = new FileUpworkOutboxLedger(join(tmp, "upwork-outbox-ledger.json"));
  assert.equal(ledger.isAcked(queued.outbox.draftId), true);
  assert.equal(ledger.listPendingAcks().length, 0);

  let failFirstAck = true;
  const p2 = await hub.prepareMessage({
    threadId: thread.id,
    text: "Second message with transient ack failure",
  });
  const q2 = await hub.sendMessage({
    draftId: p2.draftId,
    clientRequestId: "00000000-0000-4000-8000-000000000404",
    textHash: p2.textHash,
  });

  const flakyWorker = new UpworkEdgeWorker({
    hubUrl,
    edgeToken: "edge-tok",
    adapter: fakeAdapter,
    stateDir: tmp,
    allowSends: true,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith("/api/edge/ack") && failFirstAck) {
        failFirstAck = false;
        return new Response(JSON.stringify({ error: "temporary" }), { status: 503 });
      }
      return fetch(input, init);
    },
  });

  const pass1 = await flakyWorker.drainOutboxOnce();
  assert.equal(pass1.processed, 1);
  assert.equal(pass1.acked, 0);
  assert.equal(sentRequests.length, 2);

  const restartedWorker = new UpworkEdgeWorker({
    hubUrl,
    edgeToken: "edge-tok",
    adapter: fakeAdapter,
    stateDir: tmp,
    allowSends: true,
  });
  const pass2 = await restartedWorker.drainOutboxOnce();
  assert.equal(pass2.processed, 0);
  assert.equal(pass2.acked, 1);
  assert.equal(sentRequests.length, 2, "restarted worker flushes pending ack without resending");
  assert.equal(hub.store.getOutboxByDraftId(q2.outbox.draftId)?.state, "sent");
});

test("UpworkEdgeWorker sends nothing new while an earlier report is not saved", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "upwork-edge-report-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const waiting = ["one"];
  const sent: string[] = [];
  let hubDown = true;
  const worker = new UpworkEdgeWorker({
    hubUrl: "http://hub.example.test", edgeToken: "edge-tok", stateDir, allowSends: true,
    adapter: {
      async *syncSince() {},
      health: async () => createHealthSnapshot(UPWORK_MANIFEST, { allowSends: true, status: "connected" }),
      send: async (req) => {
        sent.push(req.text);
        return { outcome: "sent", externalMessageId: `story_${req.text}`, ts: 1 };
      },
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    fetchImpl: async (input) => {
      if (String(input).endsWith("/api/edge/ack")) return Response.json({}, { status: hubDown ? 503 : 200 });
      const items = waiting.splice(0).map((text) => ({
        draftId: `dr_${text}`, clientRequestId: `req-${text}`, channel: "upwork", accountId: "upwork:default",
        externalThreadId: "room", isGroup: false, text,
      }));
      return Response.json({ items });
    },
  });
  assert.deepEqual(await worker.drainOutboxOnce(), { processed: 1, acked: 0 });
  waiting.push("two");
  assert.deepEqual(await worker.drainOutboxOnce(), { processed: 0, acked: 0 });
  assert.deepEqual([sent, waiting], [["one"], ["two"]], "the second message must stay with the hub");
  hubDown = false;
  assert.deepEqual(await worker.drainOutboxOnce(), { processed: 1, acked: 2 });
  assert.deepEqual(sent, ["one", "two"]);
});
