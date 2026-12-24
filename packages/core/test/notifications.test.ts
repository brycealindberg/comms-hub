import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import {
  CommsHubClient,
  type CreateWebhookResponse,
  type InboundEvent,
  type ReceiptsResponse,
  type WebhookDeliveriesResponse,
  type WebhookFilters,
  type WebhookPayload,
} from "@comms-hub/contracts";
import { createHubServer, createMemoryHub } from "../src/index.ts";

type Upsert = Extract<InboundEvent, { kind: "message.upserted" }>;

function incoming(channel: string, externalId: string, changes: Partial<Upsert["message"]> = {}): Upsert {
  return {
    kind: "message.upserted", channel, accountId: "work",
    thread: {
      externalId: "conversation", accountId: "work", title: "Private room",
      isGroup: false, participantHandles: ["sender-1"],
    },
    message: {
      channel, externalId, sender: "Private name", senderId: "sender-1", isFromMe: false,
      ts: Date.now(), subject: "Private subject", text: "Private body", edits: [], deleted: false,
      reactions: [], attachments: [], truncated: false, extra: { confidential: "Private metadata" },
      ...changes,
    },
  };
}

const subscription = {
  url: "https://agent.example/receive", events: ["message.received"], payloadMode: "metadata", enabled: true,
} as const;

function setup(t: TestContext) {
  const calls: { url: string; payload: WebhookPayload }[] = [];
  const token = randomUUID();
  const hub = createMemoryHub({
    config: {
      auth: { bearerToken: token }, server: { insecureTestMode: false },
      channels: { imessage: { enabled: true }, upwork: { enabled: true, mode: "edge" } },
    },
    webhooks: {
      async fetchImpl(url, init) {
        calls.push({ url: String(url), payload: JSON.parse(String(init?.body)) as WebhookPayload });
        return new Response(null, { status: 204 });
      },
    },
  });
  t.after(() => hub.stop());
  return { hub, calls, token };
}

async function serve(t: TestContext) {
  const fixture = setup(t);
  const server = createHubServer(fixture.hub);
  const { baseUrl } = await server.listen(0);
  t.after(() => server.close());
  return { ...fixture, baseUrl, client: new CommsHubClient({ baseUrl, token: fixture.token }) };
}

test("all-channel metadata wakes once per new incoming message across cloud and edge", async t => {
  const { hub, calls } = setup(t);
  const { webhook } = hub.webhooks.create(subscription);
  const channels = ["gmail", "slack", "whatsapp", "imessage", "upwork"];
  for (const channel of channels) {
    const event = incoming(channel, "same-external-id");
    if (channel === "imessage" || channel === "upwork") {
      const edgeId = channel === "imessage" ? "mac" : "upwork";
      hub.ingestEdgeBatch({ edgeId, channels: [], events: [incoming(channel, "history")], mode: "backfill" });
      hub.ingestEdgeBatch({ edgeId, channels: [], events: [event], mode: "live" });
    } else {
      hub.ingestInboundEvent(event);
    }
    hub.ingestInboundEvent(event);
    hub.ingestInboundEvent({ ...event, message: { ...event.message, text: "Edited" } });
    hub.ingestInboundEvent(incoming(channel, "outgoing", { isFromMe: true }));
    hub.ingestInboundEvent(incoming(channel, "tombstone", { deleted: true }));
  }
  await t.waitFor(() => {
    assert.equal(hub.store.pendingWebhooks(webhook.id, 1).length, 0);
  });
  const { receipts } = hub.store.listReceipts({ after: 0 });
  assert.deepEqual(receipts.map(r => r.channel), channels);
  assert.equal(calls.length, channels.length);
  for (const { channel, threadId, messageId } of receipts) {
    const message = hub.getThreadMessages(threadId).messages.find(m => m.id === messageId);
    assert.equal(message?.externalId, "same-external-id");
    const payload = calls.find(c => c.payload.data.channel === channel)?.payload;
    assert.equal(payload?.type, "message.received");
    assert.deepEqual(payload.data, { channel, threadId, messageId });
    assert.ok(!JSON.stringify(payload).includes("Private"));
  }
});

test("each filter restricts delivery independently, with alternatives within a field", async t => {
  const { hub, calls } = setup(t);
  const { thread } = hub.ingestInboundEvent(incoming("gmail", "seed"));
  assert.ok(thread);
  const filters: WebhookFilters = {
    channels: ["slack", "gmail"], accountIds: ["work"], clientIds: [thread.clientId],
    threadIds: [thread.id], senderIds: ["sender-2", "sender-1"], isGroup: false,
    hasAttachments: true, keywords: ["unrelated", "invoice"],
  };
  hub.webhooks.create({ ...subscription, filters });
  const mismatches: WebhookFilters[] = [
    { channels: ["slack"] }, { accountIds: ["personal"] }, { clientIds: ["other-client"] },
    { threadIds: ["other-thread"] }, { senderIds: ["other-sender"] }, { isGroup: true },
    { hasAttachments: false }, { keywords: ["no match"] },
  ];
  for (const [index, mismatch] of mismatches.entries()) {
    hub.webhooks.create({
      ...subscription, url: `https://other.example/${index}`, filters: { ...filters, ...mismatch },
    });
  }
  for (const [id, changes] of [
    ["subject", { subject: "Re: INVOICE #123" }], ["body", { text: "Please see the Invoice" }],
  ] as const) {
    hub.ingestInboundEvent(incoming("gmail", id, {
      ...changes, attachments: [{ id, name: "private.pdf", transcriptStatus: "none" }],
    }));
  }
  await tick();
  assert.deepEqual(calls.map(c => c.url), [subscription.url, subscription.url]);
  assert.equal(new Set(calls.map(c => c.payload.data.messageId)).size, 2);
});

test("invalid filters fail closed and clearing filters by PATCH keeps other subscriptions intact", async t => {
  const { hub, client, calls } = await serve(t);
  const filters = { channels: ["slack"] };
  const { webhook } = await client.createWebhook({ ...subscription, filters });
  const peer = await client.createWebhook({ ...subscription, url: "https://peer.example/", filters });
  for (const invalid of [
    { channels: [] }, { channels: [" "] }, { accountIds: "work" }, { channel: ["gmail"] },
    { isGroup: "false" }, { hasAttachments: 1 }, { keywords: [null] }, { senderIds: ["id", ""] },
  ]) {
    const patch = { filters: invalid as WebhookFilters };
    await assert.rejects(client.createWebhook({ ...subscription, ...patch }), { status: 400 });
    await assert.rejects(client.updateWebhook(webhook.id, patch), { status: 400 });
  }
  await assert.rejects(client.updateWebhook(webhook.id, { payloadMode: "unknown" as "metadata" }), { status: 400 });
  const listed = await client.listWebhooks();
  assert.equal(listed.supportsFilters, true);
  assert.deepEqual(listed.webhooks, [webhook, peer.webhook]);
  hub.ingestInboundEvent(incoming("gmail", "excluded"));
  await tick();
  assert.equal(calls.length, 0);

  await client.updateWebhook(webhook.id, { filters: {}, payloadMode: "full" });
  hub.ingestInboundEvent(incoming("gmail", "allowed"));
  await tick();
  assert.deepEqual(calls.map(c => c.url), [subscription.url]);
  assert.equal((calls[0]!.payload.data.message as { externalId: string }).externalId, "allowed");
  assert.deepEqual((await client.listWebhooks()).webhooks.find(w => w.id === peer.webhook.id), peer.webhook);
});

test("queued messages cannot cross a destination change or a pause and resume", async t => {
  const { hub, calls } = setup(t);
  const { webhook } = hub.webhooks.create(subscription);
  const nextUrl = "https://next.example/receive";
  hub.ingestInboundEvent(incoming("slack", "before-edit"));
  hub.webhooks.update(webhook.id, { url: nextUrl });
  await tick();
  hub.ingestInboundEvent(incoming("slack", "before-pause"));
  hub.webhooks.update(webhook.id, { enabled: false });
  hub.ingestInboundEvent(incoming("slack", "paused"));
  hub.webhooks.update(webhook.id, { enabled: true });
  hub.ingestInboundEvent(incoming("slack", "after-resume"));
  await tick();
  assert.deepEqual(calls.map(c => c.url), [nextUrl]);
  const messageId = calls[0]!.payload.data.messageId;
  assert.equal(typeof messageId, "string");
  assert.equal(hub.store.getMessageById(String(messageId))?.externalId, "after-resume");
});

test("receipt checkpoints resume in ingestion order across pages, including late arrivals", async t => {
  const { hub, client, baseUrl } = await serve(t);
  await assert.rejects(new CommsHubClient({ baseUrl }).listReceipts({ after: 0 }), { status: 401 });
  for (const query of [{ after: -1 }, { after: 0.5 }, { limit: 0 }, { limit: 201 }]) {
    await assert.rejects(client.listReceipts(query), { status: 400 });
  }
  hub.ingestInboundEvent(incoming("gmail", "prior"));
  const start = await client.listReceipts();
  assert.ok(start.cursor > 0);
  await assert.rejects(client.listReceipts({ after: start.cursor + 1 }), { status: 409 });
  assert.deepEqual(start.receipts, []);
  const ts = Date.now();
  hub.ingestInboundEvent(incoming("slack", "first", { ts }));
  hub.ingestInboundEvent(incoming("gmail", "second", { ts }));
  hub.ingestInboundEvent(incoming("slack", "late", { ts: ts - 10_000 }));
  const first = await client.listReceipts({ after: start.cursor, limit: 2 });
  assert.deepEqual(first.receipts.map(r => r.channel), ["slack", "gmail"]);
  assert.equal(first.hasMore, true);
  assert.equal(first.cursor, first.receipts[1]!.seq);
  const last = await client.listReceipts({ after: first.cursor, limit: 2 });
  assert.equal(last.hasMore, false);
  assert.equal(last.receipts.length, 1);
  assert.ok(last.cursor > first.cursor);
  assert.equal(hub.store.getMessageById(last.receipts[0]!.messageId)?.externalId, "late");
  const slack = await client.listReceipts({ after: start.cursor, channel: "slack" });
  assert.deepEqual(slack.receipts, [first.receipts[0], last.receipts[0]]);
  assert.ok(!JSON.stringify(slack).includes("Private"));
  const noMatches = await client.listReceipts({ after: start.cursor, channel: "whatsapp" });
  assert.deepEqual(noMatches, { cursor: last.cursor, hasMore: false, receipts: [] });
  assert.deepEqual(await client.listReceipts({ after: last.cursor }), {
    cursor: last.cursor, hasMore: false, receipts: [],
  });
});

test("HTTP MCP agents can subscribe, inspect delivery and reconcile the same message by receipt", async t => {
  const { hub, calls, token, baseUrl } = await serve(t);
  async function tool<T>(name: string, args: object): Promise<T> {
    const response = await fetch(`${baseUrl}/api/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    const { result } = await response.json() as { result: { isError?: boolean; content: { text: string }[] } };
    assert.ok(!result.isError, name);
    return JSON.parse(result.content[0]!.text) as T;
  }
  const { webhook } = await tool<CreateWebhookResponse>("comms_create_webhook", {
    ...subscription, filters: { channels: ["gmail"] },
  });
  hub.ingestInboundEvent(incoming("slack", "excluded"));
  hub.ingestInboundEvent(incoming("gmail", "included"));
  await tick();
  assert.equal(calls.length, 1);
  const log = await tool<WebhookDeliveriesResponse>("comms_list_webhooks", { webhookId: webhook.id, limit: 1 });
  assert.equal(log.deliveries[0]!.id, calls[0]!.payload.id);
  const page = await tool<ReceiptsResponse>("comms_digest", { mode: "receipts", after: 0, channel: "gmail" });
  assert.equal(page.receipts.length, 1);
  const { channel, messageId, threadId } = page.receipts[0]!;
  assert.equal(channel, "gmail");
  assert.deepEqual(calls[0]!.payload.data, { channel, messageId, threadId });
});
