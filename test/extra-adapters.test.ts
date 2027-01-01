import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createExtraAdapter, createMemoryHub, validateConfig } from "@comms-hub/core";
import { buildConfiguredCloudAdapters } from "../src/bootstrap.ts";

test("new channels default off and instantiate exactly once when explicitly enabled", () => {
  const ids = ["calls", "instantly", "telegram", "gchat", "chatwoot"];
  const defaults = validateConfig({});
  for (const id of ids) {
    assert.equal(defaults.channels[id]?.enabled, false);
    assert.equal(defaults.channels[id]?.allowSends, false);
  }
  assert.equal(buildConfiguredCloudAdapters(defaults, {}).length, 0);
  assert.equal(validateConfig({ channels: { calls: { allowSends: true } } }).channels.calls?.allowSends, false);
  const config = validateConfig({ channels: {
    calls: { enabled: true, mode: "webhook" }, instantly: { enabled: true }, telegram: { enabled: true },
    gchat: { enabled: true }, chatwoot: { enabled: true, baseUrl: "https://example.test", accountId: "1" },
  } });
  const adapters = buildConfiguredCloudAdapters(config, { INSTANTLY_API_KEY: "fake", TELEGRAM_BOT_TOKEN: "fake",
    GCHAT_ACCESS_TOKEN: "fake", CHATWOOT_TOKEN: "fake" });
  assert.deepEqual(adapters.map(a => a.manifest.id).sort(), ids.sort());
});

test("Chatwoot private notes pass through the Hub hash check and outbox", async t => {
  const config = { enabled: true, allowSends: true, accountId: "1", baseUrl: "https://example.test" };
  const hub = createMemoryHub({ config: { channels: { chatwoot: config } } });
  t.after(() => hub.stop());
  const writes: unknown[] = [];
  hub.registerAdapter(createExtraAdapter("chatwoot", config, { CHATWOOT_TOKEN: "fake" }, async (_, init) => {
    if (init?.method === "POST") writes.push(JSON.parse(String(init.body)));
    return Response.json({ id: 12, can_reply: true });
  })!);
  const { thread } = hub.ingestInboundEvent({ channel: "chatwoot", accountId: "1", kind: "message.upserted",
    thread: { externalId: "12", title: "Ana", accountId: "1", participantHandles: ["a@example.test"], isGroup: false },
    message: { channel: "chatwoot", externalId: "m", text: "Hello", sender: "Ana", isFromMe: false, ts: Date.now(),
      edits: [], deleted: false, reactions: [], attachments: [], truncated: false } });
  const draft = await hub.prepareMessage({ threadId: thread!.id, text: "Check with Ana", replyMode: "private_note" });
  const send = { draftId: draft.draftId, textHash: draft.textHash, clientRequestId: randomUUID() };
  await assert.rejects(hub.sendMessage({ ...send, textHash: "0".repeat(64) }));
  assert.equal(writes.length, 0);
  await hub.sendMessage(send);
  await hub.sendMessage(send);
  assert.deepEqual(writes, [{ content: "Check with Ana", message_type: "outgoing", private: true }]);
});

test("Telegram HTTP bridge preserves quotes and read state through the SDK protocol", async () => {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const adapter = createExtraAdapter("telegram", { mode: "http-bridge", baseUrl: "https://bridge.test",
    enabled: true, allowSends: true }, {}, async (url, init) => {
    calls.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body)) });
    return Response.json({ outcome: "sent", externalMessageId: "receipt" });
  })!;
  assert.match(adapter.manifest.displayMeta!.label!, /experimental/i);
  await adapter.markRead!("42", "default");
  assert.equal(calls[0]?.path, "/threads/42/read");
  const result = await adapter.send({ accountId: "default", externalThreadId: "42", replyToExternalId: "m",
    text: "Hello", clientRequestId: randomUUID(), isGroup: false });
  assert.equal(result.outcome, "sent");
  assert.equal(calls[1]?.body.replyToExternalId, "m");
});
