import test from "node:test";
import assert from "node:assert/strict";
import { createHealthSnapshot, feedManifest, type FeedMessage } from "@comms-hub/adapter-sdk";
import { createMemoryHub, SqliteStore } from "../src/index.ts";

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function event(id: string): FeedMessage {
  return { kind: "message.upserted", channel: "voice", accountId: "default",
    thread: { externalId: "t", title: "Caller", accountId: "default", participantHandles: ["caller"], isGroup: false },
    message: { channel: "voice", externalId: id, sender: "Caller", isFromMe: false, text: "Audio " + id,
      ts: Date.now(), deleted: false, edits: [], reactions: [], truncated: false,
      attachments: [{ id, mime: "audio/ogg", transcriptStatus: "none" }] } };
}

function setup(transcribe: () => Promise<{ text: string }>, count = 1, store?: SqliteStore) {
  const hub = createMemoryHub({ store, config: { channels: { voice: { enabled: true } },
    media: { transcriptionConcurrency: 2, transcriptionBackoffMs: 1 } }, stt: { transcribe } });
  const manifest = feedManifest("voice", "Voice");
  hub.registerAdapter({
    manifest, async health() { return createHealthSnapshot(manifest, { status: "connected", allowSends: false }); },
    async *syncSince() { for (let i = 0; i < count; i++) yield event(String(i)); },
    async handleWebhook() { return [event("hook")]; },
    async downloadAttachment() { return { bytes: Uint8Array.of(1), name: "voice.ogg", mime: "audio/ogg" }; },
    async fetchThreadHistory() { throw new Error("Unexpected history"); },
    async send() { throw new Error("Unexpected send"); },
  });
  return hub;
}

test("sync surfaces voice notes while Whisper is blocked, bounds workers and drains on stop", async () => {
  const release = signal();
  const started = signal();
  let active = 0, peak = 0, calls = 0;
  const hub = setup(async () => {
    calls++;
    peak = Math.max(peak, ++active);
    if (active === 2) started.resolve();
    await release.promise;
    active--;
    return { text: "lighthouse" };
  }, 5);
  const completed: string[] = [];
  hub.broker.subscribe(undefined, e => {
    if (e.kind === "message.updated" && e.message.attachments[0]?.transcript === "lighthouse") completed.push(e.message.externalId);
  });
  const sync = hub.syncChannel("voice");
  try {
    await started.promise;
    assert.equal(await sync, 5);
    assert.equal(hub.search({ q: "Audio" }).hits.length, 5);
    assert.equal(hub.store.getAttachment("4")?.transcriptStatus, "pending");
    assert.equal(calls, 2);
    assert.equal(completed.length, 0);
    await hub.syncChannel("voice");
    assert.equal(calls, 2);
  } finally {
    let closed = false;
    const stop = hub.stop().then(() => { closed = true; });
    await Promise.resolve();
    assert.equal(closed, false);
    release.resolve();
    await stop;
  }
  assert.equal(peak, 2);
  assert.equal(calls, 5);
  assert.equal(new Set(completed).size, 5);
});

test("a transient failure retries and publishes searchable text exactly once", async t => {
  const updated = signal();
  let calls = 0;
  const hub = setup(async () => {
    if (++calls === 1) throw new Error("temporary");
    return { text: "recovered" };
  });
  t.after(() => hub.stop());
  const statuses: string[] = [];
  hub.broker.subscribe(undefined, e => {
    if (e.kind === "message.updated") {
      statuses.push(e.message.attachments[0]!.transcriptStatus);
      updated.resolve();
    }
  });
  await hub.syncChannel("voice");
  await updated.promise;
  assert.equal(hub.search({ q: "recovered" }).hits.length, 1);
  assert.deepEqual(statuses, ["ok"]);
  assert.equal(calls, 2);
});

test("startup recovers durable jobs without another sync and stops after the retry limit", async t => {
  const store = new SqliteStore(":memory:");
  const row = store.ingestEvent(event("recovered")).message!;
  store.enqueueTranscription(row.id, "recovered");
  let calls = 0;
  const hub = setup(async () => { calls++; throw new Error("offline"); }, 0, store);
  t.after(() => hub.stop());
  const failed = signal();
  hub.broker.subscribe(undefined, e => {
    if (e.kind === "message.updated" && e.message.attachments[0]?.transcriptStatus === "unavailable") failed.resolve();
  });
  await hub.start();
  await failed.promise;
  assert.equal(calls, 3);
  assert.equal(store.getAttachment("recovered")?.transcriptStatus, "unavailable");
  assert.deepEqual(store.transcriptionJobs(1), []);
});

test("a transcript supplied during processing wins over a late Whisper result", async () => {
  const started = signal();
  const release = signal();
  const hub = setup(async () => { started.resolve(); await release.promise; return { text: "late" }; });
  const updates: string[] = [];
  hub.broker.subscribe(undefined, e => {
    if (e.kind === "message.updated") updates.push(e.message.attachments[0]!.transcript!);
  });
  const audio = event("one");
  hub.ingestInboundEvent(audio);
  await started.promise;
  hub.ingestInboundEvent({ ...audio, message: { ...audio.message, attachments: [
    { ...audio.message.attachments[0]!, transcript: "native", transcriptStatus: "ok" },
  ] } });
  release.resolve();
  await hub.stop();
  assert.deepEqual(updates, ["native"]);
});

test("webhook acknowledgement precedes transcription, and delayed retries survive shutdown", async () => {
  const release = signal();
  const started = signal();
  const hub = setup(async () => {
    started.resolve();
    await release.promise;
    return { text: "done" };
  });
  const result = hub.handleWebhook({ channel: "voice", headers: {}, body: {} });
  await started.promise;
  assert.equal(await result, 1);
  assert.equal(hub.store.getAttachment("hook")?.transcriptStatus, "pending");
  release.resolve();
  await hub.stop();

  const store = new SqliteStore(":memory:");
  const row = store.ingestEvent(event("later")).message!;
  store.enqueueTranscription(row.id, "later");
  const [job] = store.transcriptionJobs(1);
  const retryAt = Date.now() + 60_000;
  store.retryTranscription(job!, retryAt);
  const pending = setup(async () => { throw new Error("Too early"); }, 0, store);
  const close = store.close.bind(store);
  store.close = () => {};
  await pending.stop();
  assert.deepEqual(store.transcriptionJobs(1), [{ ...job, attempts: 1, availableAt: retryAt }]);
  close();
});
