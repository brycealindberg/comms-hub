import test from "node:test";
import assert from "node:assert/strict";
import { runAdapterConformanceSuite } from "@comms-hub/adapter-sdk";
import { TelegramAdapter } from "../src/index.ts";

function fixture() {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const message = { message_id: 5, date: 1700000000, chat: { id: 42, type: "private" }, from: { id: 13, first_name: "Ana" },
    caption: "sample", voice: { file_id: "file", file_size: 22 }, reply_to_message: { message_id: 4, text: "quote" },
    business_connection_id: "conn" };
  const adapter = new TelegramAdapter({ botToken: "fake", allowSends: true, fetchImpl: async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    calls.push({ method, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true, result: method === "getUpdates" ? [{ update_id: 7, business_message: message },
      { update_id: 8, message_reaction: { chat: message.chat, message_id: 5, user: message.from,
        old_reaction: [], new_reaction: [{ emoji: "⭐" }] } }] : { message_id: 6 } });
  } });
  return { adapter, calls, sampleThreadExternalId: "42#biz:conn",
    sampleSendRequest: { clientRequestId: "one", accountId: "default", externalThreadId: "42#biz:conn", replyToExternalId: "42#biz:conn:5", text: "Hi", isGroup: false } };
}
runAdapterConformanceSuite("telegram", fixture);
test("Bot API scopes IDs to chats and maps quoted voice notes, reactions, read state and replies", async () => {
  const { adapter, calls, sampleSendRequest } = fixture();
  const events = [];
  for await (const event of adapter.syncSince(null)) events.push(event);
  assert.match(adapter.manifest.displayMeta!.label!, /experimental/i);
  assert.equal(adapter.syncCursor, "9");
  assert.equal(events[1]?.kind, "message.reaction");
  const [message] = (await adapter.fetchThreadHistory("42#biz:conn")).messages;
  assert.equal(message?.attachments[0]?.externalId, "file");
  assert.equal(message?.replyTo?.id, "42#biz:conn:4");
  assert.equal(adapter.listThreads()[0]?.externalId, "42#biz:conn");
  assert.equal(adapter.search("sample").length, 1);
  await adapter.markRead("42#biz:conn");
  assert.equal(calls.at(-1)?.method, "readBusinessMessage");
  await adapter.send(sampleSendRequest);
  assert.deepEqual(calls.at(-1)?.body.reply_parameters, { message_id: 5 });
  assert.equal(calls.at(-1)?.body.business_connection_id, "conn");
  assert.equal((await adapter.send({ ...sampleSendRequest, clientRequestId: "two", replyToExternalId: "11:5" })).outcome, "failed_before_send");
});

test("Bot API binds forum topics and business connections to thread destinations without cross-topic leaks", async () => {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const adapter = new TelegramAdapter({
    botToken: "fake",
    allowSends: true,
    allowGroupSends: true,
    fetchImpl: async (url, init) => {
      const method = String(url).split("/").at(-1)!;
      calls.push({ method, body: JSON.parse(String(init?.body)) });
      if (method === "getUpdates") {
        return Response.json({
          ok: true,
          result: [
            { update_id: 1, message: { message_id: 10, message_thread_id: 111, date: 1700000001, chat: { id: -100123, type: "supergroup", title: "Ops" }, from: { id: 1, first_name: "Ana" }, text: "Topic 111 question" } },
            { update_id: 2, message: { message_id: 11, message_thread_id: 222, date: 1700000002, chat: { id: -100123, type: "supergroup", title: "Ops" }, from: { id: 2, first_name: "Bob" }, text: "Topic 222 chatter" } },
          ],
        });
      }
      return Response.json({ ok: true, result: { message_id: 12 } });
    },
  });
  const events = [];
  for await (const ev of adapter.syncSince(null)) events.push(ev);
  assert.equal(events.length, 2);
  assert.equal(adapter.listThreads().length, 2);
  const res = await adapter.send({
    clientRequestId: "topic-111-reply",
    accountId: "default",
    externalThreadId: "-100123#topic:111",
    text: "Reply in topic 111",
    isGroup: true,
  });
  assert.equal(res.outcome, "sent");
  assert.equal(calls.at(-1)?.body.chat_id, "-100123");
  assert.equal(calls.at(-1)?.body.message_thread_id, 111);
  assert.equal(res.externalMessageId, "-100123#topic:111:12");
  const restarted = new TelegramAdapter({
    botToken: "fake",
    allowSends: true,
    allowGroupSends: true,
    fetchImpl: async () => Response.json({ ok: true, result: { message_id: 13 } }),
  });
  const crossTopicQuote = await restarted.send({
    clientRequestId: "topic-cross-quote",
    accountId: "default",
    externalThreadId: "-100123#topic:111",
    replyToExternalId: "-100123#topic:222:11",
    text: "Wrong topic quote",
    isGroup: true,
  });
  assert.equal(crossTopicQuote.outcome, "failed_before_send");
  const unscopedQuote = await restarted.send({
    clientRequestId: "topic-unscoped-quote",
    accountId: "default",
    externalThreadId: "-100123#topic:111",
    replyToExternalId: "-100123:11",
    text: "Unscoped quote",
    isGroup: true,
  });
  assert.equal(unscopedQuote.outcome, "failed_before_send");
  const sameTopicQuote = await restarted.send({
    clientRequestId: "topic-same-quote",
    accountId: "default",
    externalThreadId: "-100123#topic:111",
    replyToExternalId: "-100123#topic:111:10",
    text: "Valid topic 111 quote",
    isGroup: true,
  });
  assert.equal(sameTopicQuote.outcome, "sent");
});

test("Bot API isolates external message IDs across distinct business connections on the same chat", async () => {
  const adapter = new TelegramAdapter({
    botToken: "fake",
    fetchImpl: async () =>
      Response.json({
        ok: true,
        result: [
          { update_id: 1, business_message: { message_id: 5, date: 1700000001, chat: { id: 42, type: "private" }, from: { id: 1, first_name: "Ana" }, text: "From conn A", business_connection_id: "connA" } },
          { update_id: 2, business_message: { message_id: 5, date: 1700000002, chat: { id: 42, type: "private" }, from: { id: 1, first_name: "Ana" }, text: "From conn B", business_connection_id: "connB" } },
        ],
      }),
  });
  const events = [];
  for await (const ev of adapter.syncSince(null)) events.push(ev);
  assert.equal(events.length, 2);
  assert.equal(events[0]?.kind, "message.upserted");
  assert.equal(events[1]?.kind, "message.upserted");
  if (events[0]?.kind === "message.upserted" && events[1]?.kind === "message.upserted") {
    assert.equal(events[0].thread.externalId, "42#biz:connA");
    assert.equal(events[1].thread.externalId, "42#biz:connB");
    assert.equal(events[0].message.externalId, "42#biz:connA:5");
    assert.equal(events[1].message.externalId, "42#biz:connB:5");
    assert.notEqual(events[0].message.externalId, events[1].message.externalId);
  }
  const ambiguous = await adapter.handleWebhook({
    channel: "telegram",
    headers: {},
    body: {
      update_id: 3,
      message_reaction: {
        chat: { id: 42, type: "private" },
        message_id: 5,
        user: { id: 1, first_name: "Ana" },
        old_reaction: [],
        new_reaction: [{ emoji: "👍" }],
      },
    },
  });
  assert.deepEqual(ambiguous, []);

  await adapter.handleWebhook({
    channel: "telegram",
    headers: {},
    body: {
      update_id: 4,
      message: { message_id: 5, date: 1700000003, chat: { id: 42, type: "private" }, from: { id: 1, first_name: "Ana" }, text: "Plain chat message" },
    },
  });
  const mixedAmbiguous = await adapter.handleWebhook({
    channel: "telegram",
    headers: {},
    body: {
      update_id: 5,
      message_reaction: {
        chat: { id: 42, type: "private" },
        message_id: 5,
        user: { id: 1, first_name: "Ana" },
        old_reaction: [],
        new_reaction: [{ emoji: "🔥" }],
      },
    },
  });
  assert.deepEqual(mixedAmbiguous, []);
});

test("Bot API downloads audio with the configured byte limit", async () => {
  const adapter = new TelegramAdapter({ botToken: "fake", fetchImpl: async url =>
    String(url).endsWith("getFile") ? Response.json({ ok: true, result: { file_path: "voice/a.ogg" } }) :
      new Response(Uint8Array.of(3, 4)) });
  const file = { id: "one", externalId: "file", mime: "audio/ogg" };
  const ctx = { externalThreadId: "42", externalMessageId: "42:5", ts: 1, maxBytes: 2 };
  assert.deepEqual((await adapter.downloadAttachment(file, "default", ctx)).bytes, Uint8Array.of(3, 4));
  await assert.rejects(adapter.downloadAttachment(file, "default", { ...ctx, maxBytes: 1 }), /too large/);
});
