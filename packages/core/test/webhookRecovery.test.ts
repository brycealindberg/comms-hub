import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { InboundEvent, WebhookPayload } from "@comms-hub/contracts";
import { createMemoryHub } from "../src/index.ts";

function arrival(externalId: string): InboundEvent {
  return {
    kind: "message.upserted", channel: "custom", accountId: "work",
    thread: { externalId: "room", accountId: "work", title: "Test", isGroup: false, participantHandles: ["a"] },
    message: {
      externalId, channel: "custom", sender: "A", isFromMe: false, ts: Date.now(),
      text: "Confidential", edits: [], deleted: false, reactions: [], attachments: [], truncated: false,
    },
  };
}

test("restart replays only unacknowledged deliveries with identical signed bytes and durable receipts", async t => {
  const dir = mkdtempSync(join(tmpdir(), "hub-notifications-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "hub.db");
  const config = { server: { dbPath } };
  const attempts: { body: string; signature: string | null }[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    attempts.push({ body: String(init?.body), signature: new Headers(init?.headers).get("x-comms-hub-signature-256") });
    if (attempts.length === 1) return new Promise(() => {});
    return new Response(null, { status: 204 });
  };
  const first = createMemoryHub({ config, webhooks: { fetchImpl } });
  const { webhook } = first.webhooks.create({
    url: "https://example.test/agent", events: ["message.received"],
    filters: { channels: ["custom"] }, payloadMode: "metadata", enabled: true,
  });
  first.ingestInboundEvent(arrival("1"));
  first.ingestInboundEvent(arrival("2"));
  await tick();
  await first.stop();
  assert.equal(attempts.length, 2);
  assert.ok(attempts[0]!.signature);
  assert.ok(!attempts[0]!.body.includes("Confidential"));

  const second = createMemoryHub({ config, webhooks: { fetchImpl } });
  await tick();
  assert.deepEqual(attempts, [attempts[0], attempts[1], attempts[0]]);
  const history = second.webhooks.deliveries(webhook.id).deliveries;
  assert.deepEqual(second.webhooks.list().webhooks, [{ ...webhook, health: {
    consecutiveFailures: 0, lastSuccessAt: history[0]!.deliveredAt, lastFailureAt: null, deadLetterCount: 0,
  } }]);
  assert.equal(history.length, 2);
  assert.ok(history.every(row => row.ok));
  const { receipts } = second.store.listReceipts({ after: 0 });
  assert.deepEqual(receipts.map(r => r.messageId),
    attempts.slice(0, 2).map(a => (JSON.parse(a.body) as WebhookPayload).data.messageId));
  second.ingestInboundEvent(arrival("2"));
  await second.stop();

  const third = createMemoryHub({ config, webhooks: { fetchImpl } });
  await tick();
  assert.equal(attempts.length, 3);
  assert.deepEqual(third.store.listReceipts({ after: 0 }).receipts, receipts);
  await third.stop();
});

test("upgrading an existing hub keeps legacy webhook semantics and refuses misspelled routing fields", async t => {
  const dir = mkdtempSync(join(tmpdir(), "hub-legacy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "legacy.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE outbound_webhooks (
    id TEXT PRIMARY KEY, url TEXT NOT NULL, events_json TEXT NOT NULL, secret TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1, description TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  INSERT INTO outbound_webhooks VALUES ('legacy','https://example.test/legacy','["message.received"]',
    'synthetic-only',1,NULL,1,1);`);
  db.close();
  const events: WebhookPayload[] = [];
  const hub = createMemoryHub({ config: { server: { dbPath } }, webhooks: {
    async fetchImpl(_url, init) {
      events.push(JSON.parse(String(init?.body)) as WebhookPayload);
      return new Response(null, { status: 200 });
    },
  } });
  t.after(() => hub.stop());
  const typo = { url: "https://example.test/new", filter: { channels: ["gmail"] } };
  assert.throws(() => hub.webhooks.create(typo), { status: 400 });
  assert.throws(() => hub.webhooks.update("legacy", typo), { status: 400 });
  hub.ingestInboundEvent(arrival("legacy"));
  await tick();
  assert.equal(events.length, 1);
  assert.equal((events[0]!.data.message as { text: string }).text, "Confidential");
});

test("equivalent filters in a different key order keep queued work on a description change", async t => {
  const calls: string[] = [];
  const hub = createMemoryHub({ webhooks: {
    async fetchImpl(url) {
      calls.push(String(url));
      return new Response(null, { status: 204 });
    },
  } });
  t.after(() => hub.stop());
  const { webhook } = hub.webhooks.create({
    url: "https://agent.example/test", events: ["message.received"],
    filters: { channels: ["custom"], isGroup: false }, enabled: true,
  });
  hub.ingestInboundEvent(arrival("1"));
  hub.webhooks.update(webhook.id, {
    description: "New name", filters: { isGroup: false, channels: ["custom"] },
  });
  await tick();
  assert.deepEqual(calls, [webhook.url]);
});
