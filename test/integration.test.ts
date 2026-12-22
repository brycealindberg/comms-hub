import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import {
  CommsHubClient,
  groupThreadsByClient,
  type InboundEvent,
} from "@comms-hub/contracts";
import { CommsHub, createDefaultConfig, createHubServer } from "@comms-hub/core";
import { IMessageAdapter, type ImsgRunner } from "@comms-hub/adapter-imessage";
import { MacEdgeWorker } from "@comms-hub/edge-mac";
import { UpworkAdapter, type UpworkTransport } from "@comms-hub/adapter-upwork";

test("end-to-end: cloud Upwork adapter + Mac Edge iMessage flow into one unified Hub + Client", async () => {
  const fakeUpworkTransport: UpworkTransport = {
    name: "fake-upwork",
    async listRooms() {
      return {
        rooms: [
          {
            id: "room_acme_1",
            roomName: "Acme Upwork Contract",
            roomType: "ONE_ON_ONE",
            numUnread: 1,
            lastActivity: 1_700_000_010_000,
            participants: [{ id: "u_client", name: "Alice Client" }],
          },
        ],
        hasMore: false,
        nextCursor: null,
      };
    },
    async listMessages() {
      return {
        stories: [
          {
            id: "story_1",
            message: "Can we kick off milestone 2?",
            createdDateTime: "2026-12-19T08:00:00Z",
            from: "Alice Client",
            fromId: "u_client",
            from_self: false,
          },
        ],
        hasMore: false,
        nextCursor: null,
      };
    },
    async sendMessage() {
      return { storyId: "story_out_1", ts: Date.now() };
    },
  };

  const sentImsg: { chatId: string; text: string }[] = [];
  const fakeImsgRunner: ImsgRunner = {
    async status() {
      return { ok: true, fullDiskAccess: true };
    },
    async listChats() {
      return [
        {
          id: 42,
          identifier: "+15550009999",
          name: "Alice Client",
          is_group: false,
          last_message_at: "2026-12-19T08:01:00Z",
        },
      ];
    },
    async getHistory() {
      return [
        {
          id: 1,
          guid: "imsg_1",
          chat_id: 42,
          sender: "+15550009999",
          is_from_me: false,
          text: "Quick text on iMessage too!",
          created_at: "2026-12-19T08:01:00Z",
        },
      ];
    },
    async send(req) {
      sentImsg.push({ chatId: req.chatId ?? req.to ?? "", text: req.text });
      return { outcome: "sent", externalMessageId: `imsg_out_${sentImsg.length}` };
    },
  };

  const config = createDefaultConfig({
    server: {
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      mediaDir: "/tmp/comms-hub-int-media",
      insecureTestMode: false,
    },
    auth: {
      bearerToken: "hub-secret-token",
      edgeToken: "edge-secret-token",
      tailscaleAllowedLogins: [],
      cloudflareAccess: { enabled: false, teamDomain: "", audience: "" },
    },
    clients: [
      { id: "unsorted", name: "Unsorted", rules: [] },
      {
        id: "acme",
        name: "Acme Corp",
        rules: [
          { channel: "upwork", titlePattern: "Acme" },
          { channel: "imessage", handle: "+15550009999" },
        ],
      },
    ],
    channels: {
      upwork: { enabled: true, allowSends: true, allowGroupSends: false, pollIntervalMs: 60_000 },
      imessage: {
        enabled: true,
        allowSends: true,
        allowGroupSends: false,
        hostAffinity: "mac",
        pollIntervalMs: 60_000,
      },
    },
  });

  const upworkAdapter = new UpworkAdapter({
    transport: fakeUpworkTransport,
    allowSends: true,
  });
  const imessageAdapter = new IMessageAdapter({
    runner: fakeImsgRunner,
    allowSends: true,
  });

  const hub = new CommsHub({ config });
  hub.registerAdapter(upworkAdapter);
  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0, "127.0.0.1");

  try {
    // 1. Sync cloud Upwork adapter directly into Hub
    await hub.syncChannel("upwork");

    // 2. Run Mac Edge Worker tick against live local HTTP server to push iMessage inbound
    const edge = new MacEdgeWorker({
      hubUrl: baseUrl,
      edgeToken: "edge-secret-token",
      edgeId: "macbook-test",
      adapters: [imessageAdapter],
    });
    const tick1 = await edge.runTick();
    assert.equal(tick1.inboundPushed, 1);

    // 3. Query via CommsHubClient (same client BT3/custom dashboards use)
    const client = new CommsHubClient({ baseUrl, token: "hub-secret-token" });
    const list = await client.listThreads({ limit: 20 });
    assert.equal(list.threads.length, 2);

    const grouped = groupThreadsByClient(list.threads, list.clients);
    assert.equal(grouped.length, 1);
    assert.equal(grouped[0]!.clientId, "acme");
    assert.deepEqual(
      grouped[0]!.threads.map((t) => t.channel).sort(),
      ["imessage", "upwork"],
    );

    // 4. Full-text search across both channels
    const hits = await client.search({ q: "milestone" });
    assert.equal(hits.hits.length, 1);
    assert.equal(hits.hits[0]!.message.channel, "upwork");

    // 5. Prepare & send an iMessage reply via Hub -> queued -> Mac Edge pulls & executes -> ACK!
    const imThread = list.threads.find((t) => t.channel === "imessage")!;
    const prep = await client.prepareMessage({
      threadId: imThread.id,
      text: "Sounds good, will send over the update shortly.",
    });
    assert.equal(prep.verdict.allow, true);

    const sent = await client.sendMessage({
      draftId: prep.draftId,
      clientRequestId: "11111111-1111-4111-8111-111111111111",
      textHash: prep.textHash,
    });
    assert.equal(sent.outbox.state, "queued");
    assert.equal(sent.outbox.targetHost, "mac-edge");

    const tick2 = await edge.runTick();
    assert.equal(tick2.outboxAcked, 1);
    assert.equal(sentImsg.length, 1);
    assert.equal(sentImsg[0]!.text, "Sounds good, will send over the update shortly.");

    // 6. Verify Hub health reflects both channels + connected Mac Edge
    const health = await client.health();
    assert.equal(health.ok, true);
    assert.equal(health.macEdgeConnected, true);

    // Unused type guard check
    const _evCheck: InboundEvent | null = null;
    assert.equal(_evCheck, null);
  } finally {
    await server.close();
    await hub.stop();
  }
});

test("client and HTTP serve immutable voice ranges, lint rewrites and route authenticated actions", async t => {
  const webhookSecret = randomUUID();
  const bytes = Uint8Array.of(1, 2, 3, 4, 5);
  const hub = new CommsHub({
    config: createDefaultConfig({
      server: { insecureTestMode: true }, auth: { webhookSecret },
      channels: { sample: { enabled: true, allowSends: true } },
      voice: { presets: [{ id: "default", label: "Default", supportsExpressive: true, voiceIdEnv: "SAMPLE" }] },
      style: { rewriter: { provider: "openai-compatible" } },
    }),
    env: { SAMPLE: "fixture" },
    tts: { async synthesize(text, opts) {
      assert.equal(text, "Ready when you are");
      assert.deepEqual(opts, { voiceId: "fixture", expressive: true });
      return { bytes, mimeType: "audio/ogg", durationMs: 800, waveform: [2, 4] };
    } },
    fetchImpl: async (_url, init) => {
      assert.match(String(init?.body), /Any update/);
      return Response.json({ choices: [{ message: { content: "Ready — today" } }] });
    },
  });
  const capabilities = {
    reply: true, react: false, edit: false, delete: false, markRead: true, attachments: true, voiceNotes: true,
    subject: true, threads: true, realtime: false, groupSend: false, archive: true, replyAll: true, nativeDrafts: true,
  };
  const event: InboundEvent = {
    kind: "message.upserted", channel: "sample", accountId: "account",
    thread: { externalId: "external", accountId: "account", title: "Test", isGroup: false, participantHandles: [] },
    message: {
      channel: "sample", sender: "Sender", externalId: "message", text: "Any update?", ts: 1,
      isFromMe: false, deleted: false, attachments: [], reactions: [], edits: [], truncated: false,
    },
  };
  const sent: import("@comms-hub/contracts").AdapterSendRequest[] = [];
  const actions: import("@comms-hub/contracts").AdapterThreadActionRequest[] = [];
  hub.registerAdapter({
    manifest: { capabilities, id: "sample", displayName: "Sample", hostAffinity: "cloud", version: "1" },
    async health() {
      return { channel: "sample", status: "connected", allowSends: true, allowGroupSends: false, hostAffinity: "cloud",
        capabilities, lastError: null, queueDepth: 0, lastSyncAt: null };
    },
    async *syncSince() { yield event; },
    async fetchThreadHistory() { throw new Error("Unused"); },
    async send(req) { sent.push(req); return { outcome: "sent", externalMessageId: randomUUID() }; },
    async performThreadAction(req) { actions.push(req); return { ok: true, externalDraftId: "native" }; },
    async handleWebhook(req) {
      assert.deepEqual(req.body, { update: true });
      assert.equal(req.headers["x-webhook-secret"], undefined);
      return [event];
    },
  });
  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0);
  t.after(async () => { await server.close(); await hub.stop(); });
  const client = new CommsHubClient({ baseUrl });
  for (const secret of ["wrong", webhookSecret]) {
    const response = await fetch(baseUrl + "/api/webhooks/sample", {
      method: "POST", headers: { "x-webhook-secret": secret }, body: JSON.stringify({ update: true }),
    });
    assert.equal(response.status, secret === webhookSecret ? 200 : 401);
  }
  const threadId = (await client.listThreads()).threads[0]!.id;
  assert.deepEqual((await client.health()).features, {
    ttsEnabled: true, sttEnabled: false, rewriterEnabled: true,
    voicePresets: [{ id: "default", label: "Default", supportsExpressive: true }],
  });
  assert.equal((await client.listProfiles()).profiles.find(p => p.isDefault)?.id, "off");
  const rewrite = await client.rewriteMessage({ threadId, text: "Ready", profileId: "clean-email" });
  assert.equal(rewrite.usedLlm, true);
  assert.equal(rewrite.styleFindings[0]?.code, "em_dash");
  const draft = await client.prepareMessage({
    threadId, text: "Ready when you are", kind: "voice", expressive: true, voicePreset: "default",
  });
  assert.equal(sent.length, 0);
  assert.equal(draft.audioSha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(draft.durationMs, 800);
  const url = client.attachmentUrl(draft.audioAttachmentId!);
  for (const [range, expected, contentRange] of [
    ["bytes=1-3", [2, 3, 4], "bytes 1-3/5"], ["bytes=-2", [4, 5], "bytes 3-4/5"],
    ["bytes=3-", [4, 5], "bytes 3-4/5"], ["bytes=9-10", [], "bytes */5"],
  ] as const) {
    const response = await fetch(url, { headers: { range } });
    assert.equal(response.status, expected.length ? 206 : 416);
    assert.equal(response.headers.get("accept-ranges"), "bytes");
    assert.equal(response.headers.get("content-range"), contentRange);
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], expected);
  }
  const send = { draftId: draft.draftId, textHash: draft.textHash, threadHeadSeq: draft.threadHeadSeq, clientRequestId: randomUUID() };
  await assert.rejects(client.sendMessage({ ...send, audioSha256: "wrong" }), { status: 409 });
  await client.sendMessage({ ...send, audioSha256: draft.audioSha256 });
  assert.deepEqual(sent[0]?.audioBytes, bytes);
  assert.equal(sent[0]?.kind, "voice");
  assert.deepEqual(sent[0]?.waveform, [2, 4]);
  const reply = await client.prepareMessage({ threadId, text: "Checking", replyMode: "reply_all", excludeRecipients: ["skip@example.test"] });
  await client.sendMessage({ ...reply, clientRequestId: randomUUID() });
  assert.equal(sent[1]?.replyMode, "reply_all");
  assert.deepEqual(sent[1]?.excludeRecipients, ["skip@example.test"]);
  await assert.rejects(client.performThreadAction(threadId, { action: "trash" }), { status: 501 });
  await assert.rejects(client.performThreadAction(threadId, { action: "add_label" }), { status: 400 });
  const result = await client.performThreadAction(threadId, { action: "save_native_draft", text: "Draft" });
  assert.equal(result.externalDraftId, "native");
  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.externalThreadId, "external");
  assert.equal(actions[0]?.accountId, "account");
  assert.equal(sent.length, 2);
});
