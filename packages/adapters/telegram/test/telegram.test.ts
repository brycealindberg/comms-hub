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
  return { adapter, calls, sampleThreadExternalId: "42",
    sampleSendRequest: { clientRequestId: "one", accountId: "default", externalThreadId: "42", replyToExternalId: "42:5", text: "Hi", isGroup: false } };
}
runAdapterConformanceSuite("telegram", fixture);
test("Bot API scopes IDs to chats and maps quoted voice notes, reactions, read state and replies", async () => {
  const { adapter, calls, sampleSendRequest } = fixture();
  const events = [];
  for await (const event of adapter.syncSince(null)) events.push(event);
  assert.match(adapter.manifest.displayMeta!.label!, /experimental/i);
  assert.equal(adapter.syncCursor, "9");
  assert.equal(events[1]?.kind, "message.reaction");
  const [message] = (await adapter.fetchThreadHistory("42")).messages;
  assert.equal(message?.attachments[0]?.externalId, "file");
  assert.equal(message?.replyTo?.id, "42:4");
  assert.equal(adapter.listThreads()[0]?.externalId, "42");
  assert.equal(adapter.search("sample").length, 1);
  await adapter.markRead("42");
  assert.equal(calls.at(-1)?.method, "readBusinessMessage");
  await adapter.send(sampleSendRequest);
  assert.deepEqual(calls.at(-1)?.body.reply_parameters, { message_id: 5 });
  assert.equal((await adapter.send({ ...sampleSendRequest, clientRequestId: "two", replyToExternalId: "11:5" })).outcome, "failed_before_send");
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
