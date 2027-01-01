import test from "node:test";
import assert from "node:assert/strict";
import { runAdapterConformanceSuite } from "@comms-hub/adapter-sdk";
import { CallsAdapter } from "../src/index.ts";

const notes = { ident: "a", source: "notes", ts: 1700000000, duration: 30, texts: ["Call notes"] };
const lite = { source: "litepipe", id: 2, ts: notes.ts, segments: [{ speaker_id: 0, transcript: "Hi" }] };
const feed = [notes, lite].map(row => JSON.stringify(row)).join("\n");
function fixture() {
  const adapter = new CallsAdapter({ feedUrl: "https://example.test", fetchImpl: async () => new Response(feed) });
  return { adapter, readOnly: true, sampleThreadExternalId: "notes:a",
    sampleSendRequest: { clientRequestId: "one", accountId: "default", externalThreadId: "notes:a", text: "No", isGroup: false } };
}
runAdapterConformanceSuite("calls", fixture);

test("JSONL tracks appended records, attributes speakers and skips locked notes", async () => {
  let data = feed;
  const adapter = new CallsAdapter({ jsonlPath: "/fake", readChunk: async (_, start) => ({
    text: Buffer.from(data).subarray(start).toString(), next: Buffer.byteLength(data),
  }) });
  const first = [];
  for await (const event of adapter.syncSince(null)) first.push(event);
  assert.equal(first.length, 2);
  assert.equal(first[0]?.message.extra?.durationSeconds, 30);
  assert.equal(first[1]?.message.text, "Speaker 0: Hi");
  data += "\n" + JSON.stringify({ ...notes, locked: true }) + "\n" + JSON.stringify({ ...notes, ident: "b" });
  const ids = [];
  for await (const event of adapter.syncSince(adapter.syncCursor!)) ids.push(event.message.externalId);
  assert.deepEqual(ids, ["notes:b"]);
});

test("Quo webhooks preserve duration, participant, time and dialogue order", async () => {
  const adapter = new CallsAdapter({});
  const [event] = await adapter.handleWebhook({ channel: "calls", headers: {}, body: {
    id: "c", source: "quo", createdAt: "2025-01-01T10:00:00Z", participants: [{ phoneNumber: "+15551112222" }],
    duration: 90, transcripts: [{ status: "completed", dialogue: [{ identifier: "Ana", content: "Hello", start: 63 }] }],
  } });
  assert.equal(event?.message.text, "[01:03] Ana: Hello");
  assert.deepEqual(event?.thread.participantHandles, ["+15551112222"]);
  assert.equal(event?.message.ts, Date.parse("2025-01-01T10:00:00Z"));
  assert.equal((await adapter.fetchThreadHistory("+15551112222")).count, 1);
});
