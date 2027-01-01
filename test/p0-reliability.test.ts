import assert from "node:assert/strict";
import { test } from "node:test";
import { GmailAdapter } from "@comms-hub/adapter-gmail";
import { SlackAdapter } from "@comms-hub/adapter-slack";
import { WhatsAppAdapter } from "@comms-hub/adapter-whatsapp";
import type { ChannelAdapter } from "@comms-hub/contracts";
import { createMemoryHub } from "@comms-hub/core";

const now = 1_798_000_000_000;
const origin = "https://fixture.invalid";
const accountId = "owner@example.test";

for (const channel of ["slack", "whatsapp"]) {
  test(`${channel} retries an older failed room after restart without replaying the healthy room`, async () => {
    const slack = channel === "slack";
    const ids = slack ? ["C1", "C2"] : ["15550100001@s.whatsapp.net", "15550100002@s.whatsapp.net"];
    const times = [(now - 1000) / 1000, now / 1000];
    let failures = 1;
    const fetchImpl: typeof fetch = async input => {
      const url = new URL(String(input));
      if (url.pathname === "/health") return Response.json({ ok: true });
      if (url.pathname === "/contacts") return Response.json([]);
      if (url.pathname === (slack ? "/channels" : "/chats")) {
        return Response.json(ids.map((id, i) => slack
          ? { id, workspace: "work", last_activity: times[i] }
          : { jid: id, lastTimestamp: times[i] }));
      }
      const index = ids.indexOf(decodeURIComponent(url.pathname.split("/")[2]!));
      assert.ok(index >= 0);
      if (index === 0 && failures-- > 0) return new Response(null, { status: 503 });
      const time = times[index]!;
      const text = index ? "newer" : "missed";
      return Response.json(slack
        ? (Number(url.searchParams.get("since")) < time ? [{ ts: String(time), text }] : [])
        : [{ timestamp: time, text, messageId: text }]);
    };
    let cursor: string | null = String(now - 2000);
    async function poll(expectedHealth: string) {
      const adapter: ChannelAdapter = slack
        ? new SlackAdapter({ bridgeBaseUrl: origin, fetchImpl })
        : new WhatsAppAdapter({ shimBaseUrl: origin, apiKey: "test", fetchImpl });
      const texts = [];
      for await (const event of adapter.syncSince(cursor)) {
        if (event.kind === "message.upserted") texts.push(event.message.text);
        if (event.cursor) cursor = event.cursor;
      }
      cursor = adapter.syncCursor ?? cursor;
      assert.equal((await adapter.health()).status, expectedHealth);
      return texts;
    }
    assert.deepEqual(await poll("degraded"), ["newer"]);
    assert.deepEqual(await poll("connected"), ["missed"]);
    assert.deepEqual(await poll("connected"), []);
  });
}

test("WhatsApp shim refuses unsupported quoted text and files before sending", async () => {
  let calls = 0;
  const adapter = new WhatsAppAdapter({
    shimBaseUrl: origin, apiKey: "test", allowSends: true,
    fetchImpl: async () => { calls++; return Response.json({ success: true }); },
  });
  const req = { accountId: "default", clientRequestId: "33333333-3333-4333-8333-333333333333", externalThreadId: "15550100001@s.whatsapp.net", text: "OK", isGroup: false };
  assert.equal(adapter.manifest.capabilities.reply, false);
  assert.equal(adapter.manifest.capabilities.attachments, false);
  assert.equal((await adapter.send({ ...req, replyToExternalId: "parent" })).outcome, "failed_before_send");
  assert.equal((await adapter.send({
    ...req, attachments: [{ id: "att-1", name: "test.pdf", mime: "application/pdf", bytesBase64: "eA==" }],
  })).outcome, "failed_before_send");
  assert.equal(calls, 0);
  assert.equal((await adapter.send(req)).outcome, "sent");
  assert.equal(calls, 1);
});

function inbox() {
  return createMemoryHub({ config: { channels: { gmail: { enabled: true } } }, nowFn: () => now });
}

function receive(hub: ReturnType<typeof inbox>, id: string, text: string, ts: number, senderId = "jane@acme.example") {
  return hub.ingestInboundEvent({
    kind: "message.upserted", channel: "gmail", accountId,
    thread: { externalId: id, accountId, title: id, isGroup: false, participantHandles: [senderId], unreadCount: 1 },
    message: {
      channel: "gmail", externalId: id, sender: senderId.startsWith("alerts") ? "Host" : "Jane",
      senderId, ts, text, isFromMe: false, extra: { labelIds: ["INBOX", "UNREAD"] },
      attachments: [], reactions: [], edits: [], deleted: false, truncated: false,
    },
  }).thread!;
}

test("Gmail sync leaves the unanswered question in Needs You and digest until a real reply", async t => {
  const hub = inbox();
  t.after(() => hub.stop());
  const question = "Which day suits you?";
  const mail = (id: string, from: string, ts: number, labelIds: string[], text: string) => ({
    id, threadId: "conversation", internalDate: String(ts), labelIds,
    payload: {
      mimeType: "text/plain", body: { data: Buffer.from(text).toString("base64url") },
      headers: [{ name: "From", value: from }, { name: "Subject", value: "Meeting" }],
    },
  });
  const messages = [
    mail("q", "Jane <jane@acme.example>", now - 2, ["INBOX", "UNREAD"], question),
    mail("draft", accountId, now - 1, ["DRAFT", "UNREAD"], "Unsent reply"),
  ];
  const adapter = new GmailAdapter({
    accounts: [{ email: accountId, accessToken: "fixture" }], apiBaseUrl: origin, now: () => now,
    fetchImpl: async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/profile")) return Response.json({ historyId: "1" });
      if (path.endsWith("/threads")) return Response.json({ threads: [{ id: "conversation" }] });
      assert.ok(path.endsWith("/threads/conversation"));
      return Response.json({ id: "conversation", messages });
    },
  });
  async function sync() {
    for await (const event of adapter.syncSince(null)) {
      if (event.kind === "message.upserted") assert.equal(event.thread.unreadCount, 1);
      hub.ingestInboundEvent(event);
    }
  }
  await sync();
  const thread = hub.listThreads({}).threads[0]!;
  assert.equal(thread.needsReply, true);
  assert.equal(thread.unreadCount, 1);
  assert.equal(thread.lastMessageAt, now - 2);
  assert.equal(thread.lastMessagePreview, question);
  assert.deepEqual(hub.listThreads({ needsYou: true }).threads.map(x => x.id), [thread.id]);
  assert.deepEqual(hub.digest().items.map(i => i.text), [question]);
  messages.push(mail("sent", accountId, now, ["SENT"], "Friday"));
  await sync();
  assert.equal(hub.store.getThread(thread.id)?.needsReply, false);
  assert.equal(hub.store.getThread(thread.id)?.unreadCount, 0);
  assert.equal(hub.digest().items.length, 0);

  hub.registerAdapter(adapter);
  messages[2]!.labelIds = ["DRAFT"];
  assert.deepEqual(await hub.refreshEmails([thread]), []);
  assert.equal(hub.listThreads({ needsYou: true }).threads[0]?.unreadCount, 1);
  assert.deepEqual(hub.digest().items.map(i => i.text), [question]);
  hub.ingestInboundEvent({
    kind: "message.labels", channel: "gmail", accountId, externalThreadId: "conversation",
    externalMessageId: "sent", removed: ["DRAFT"], added: ["SENT"],
  });
  assert.equal(hub.listThreads({ needsYou: true }).threads.length, 0);
  assert.equal(hub.digest().items.length, 0);
});

test("a cached Gmail draft cannot override delivered mail even with a zero unread count", t => {
  const hub = inbox();
  t.after(() => hub.stop());
  const thread = receive(hub, "Question", "Which day suits you?", now - 2);
  hub.ingestInboundEvent({
    kind: "message.upserted", channel: "gmail", accountId,
    thread: { externalId: "Question", accountId, title: "Question", isGroup: false, participantHandles: [], unreadCount: 0 },
    message: {
      channel: "gmail", externalId: "draft", sender: "Me", ts: now - 1, text: "Unsent", isFromMe: true,
      extra: { labelIds: ["DRAFT"] }, attachments: [], reactions: [], edits: [], deleted: false, truncated: false,
    },
  });
  assert.equal(hub.store.getThread(thread.id)?.unreadCount, 1);
  assert.equal(hub.listThreads({ needsYou: true }).threads[0]?.id, thread.id);
  assert.deepEqual(hub.digest().items.map(i => [i.text, i.needsReply]), [["Which day suits you?", true]]);
});

test("digest ranks the whole section before limit and refreshes after a change", t => {
  const hub = inbox();
  t.after(() => hub.stop());
  const person = receive(hub, "Question", "Which day suits you?", now - 2);
  receive(hub, "Low funds", "Your account balance is getting low.", now - 1, "alerts@host.example");
  assert.deepEqual(hub.digest().items.map(i => [i.label, i.decision?.priority]), [["Question", 1], ["Low funds", 2]]);
  const first = hub.digest({ limit: 1 });
  assert.equal(first.items[0]?.hubThreadId, person.id);
  assert.equal(first.channels.gmail?.checked, 2);
  assert.deepEqual(hub.digest({ limit: 1, since: now - 2 }).items.map(i => i.label), ["Low funds"]);
  hub.updateThreadState(person.id, { muted: true });
  assert.deepEqual(hub.digest({ limit: 1 }).items.map(i => i.label), ["Low funds"]);
});

test("digest updates Slack mentions when a workspace owner becomes known", t => {
  const hub = createMemoryHub({ config: { channels: { slack: { enabled: true } } }, nowFn: () => now });
  t.after(() => hub.stop());
  const post = (workspace: string, id: string, senderId: string, isFromMe: boolean) => hub.ingestInboundEvent({
    kind: "message.upserted", channel: "slack", accountId: workspace,
    thread: { externalId: id, accountId: workspace, title: "#room", isGroup: true, participantHandles: [] },
    message: {
      channel: "slack", externalId: id, sender: "Sam", senderId, ts: now - 1, text: "Hello <@U1>", isFromMe,
      attachments: [], reactions: [], edits: [], deleted: false, truncated: false,
    },
  });
  post("one", "C1", "U3", false);
  post("two", "C2", "U3", false);
  const mentions = () => hub.digest().items.filter(item => item.isMention).map(item => item.workspace).sort();
  assert.deepEqual(mentions(), ["one", "two"]);
  post("one", "C3", "U2", true);
  assert.deepEqual(mentions(), ["two"]);
  assert.equal(hub.digest().groupCount, 1);
});
