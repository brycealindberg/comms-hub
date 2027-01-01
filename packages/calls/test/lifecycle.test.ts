import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CallsService, CallsStore, parseNativeRecording, PerTrackWhisperTranscriber,
  type CallState, type CallsOptions } from "../src/index.ts";
import { form, livekit, ring, webhookToken } from "./fixtures.ts";

function setup(t: TestContext, options: Partial<CallsOptions> = {}) {
  const store = new CallsStore(":memory:");
  t.after(() => store.db.close());
  const transcriber = new PerTrackWhisperTranscriber({ endpoint: "https://example.com",
    fetch: async () => Response.json({ text: "hello" }) });
  return new CallsService({ store, media: livekit(), transcriber, ...options });
}

test("migrations are repeatable, ordered calls persist and events deduplicate per source", t => {
  const { store } = setup(t);
  const a = store.createCall({ ...ring, direction: "incoming" });
  const b = store.createCall({ ...ring, externalId: "r2", direction: "incoming" });
  assert.equal(new CallsStore(store.db).getCall(a.id)?.state, "ringing");
  assert.deepEqual(store.listCalls(1, 1), [a]);
  assert.equal(store.recordEvent("a", "event", a.id), true);
  assert.equal(store.recordEvent("a", "event", b.id), false);
  assert.equal(store.recordEvent("b", "event", b.id), true);
  assert.equal(store.eventCall("a", "event")?.id, a.id);
  assert.throws(() => store.transaction(() => {
    store.recordEvent("a", "other", a.id);
    store.transition(a.id, "completed");
  }), { status: 409 });
  assert.equal(store.eventCall("a", "other"), undefined);
});

test("only permitted paths can reach terminal states and none can reopen", t => {
  const { store } = setup(t);
  const paths: CallState[][] = [["missed"], ["declined"], ["failed"], ["active", "completed"],
    ["active", "recording", "transcribing", "completed"], ["active", "recording", "failed"]];
  for (const path of paths) {
    const { id } = store.createCall({ ...ring, direction: "incoming" });
    assert.throws(() => store.transition(id, "recording"), { status: 409 });
    for (const state of path) assert.equal(store.transition(id, state).state, state);
    assert.ok(store.requireCall(id).endedAt);
    assert.throws(() => store.transition(id, "active"), { status: 409 });
  }
});

test("a delayed unregistration cannot deactivate a device after token rotation", t => {
  const { store } = setup(t);
  const device = { kind: "apns-voip", id: "phone", token: "abcd" } as const;
  store.registerDevice(device);
  store.registerDevice({ ...device, token: "1234" });
  store.deactivateDevice("phone", "abcd");
  assert.equal(store.listDevices(device.kind)[0]?.token, "1234");
});

test("source replay is idempotent and a failed notifier cannot suppress the others", async t => {
  const events: string[] = [];
  const service = setup(t, {
    onError: () => events.push("error"),
    notifiers: [
      { kind: "ntfy", async notifyIncomingCall() { throw new Error(); }, async notifyCallEnded() {} },
      { kind: "webhook", async notifyIncomingCall() { events.push("ring"); },
        async notifyCallEnded() { events.push("end"); } },
    ],
  });
  const first = await service.handleEvent(ring);
  assert.ok(first);
  await service.handleEvent({ ...ring, eventId: "second" });
  await service.handleEvent({ ...ring, type: "hangup", eventId: "third" });
  assert.equal((await service.handleEvent(ring))?.state, "missed");
  assert.deepEqual(events, ["ring", "error", "end"]);
  assert.equal(service.store.listCalls().length, 1);
  assert.notEqual((await service.handleEvent({ ...ring, eventId: "new" }))?.id, first.id);
});

test("consent override reaches recorder once on concurrent join, duplicate upload fails closed", async t => {
  const log: string[] = [];
  const service = setup(t, {
    consent: { mode: "announcement", overrides: { alice: "beep" } },
    recorder: {
      async startRecording(_, mode) { log.push(mode); },
      async stopRecording() { log.push("stop"); },
      parseRecordingIngest: parseNativeRecording,
    },
    onCallCompleted({ call }) { log.push(call.state); },
  });
  const call = await service.handleEvent(ring);
  assert.ok(call);
  const { id } = call;
  await service.handleEvent({ ...ring, type: "answer", eventId: "answer" });
  assert.equal(service.store.requireCall(id).state, "active");
  await Promise.all([service.join(id, "bob"), service.join(id, "other")]);
  await assert.rejects(service.decline(id), { status: 409 });
  await service.hangup(id);
  const results = await Promise.allSettled([service.ingest(id, form()), service.ingest(id, form())]);
  assert.deepEqual(results.map(r => r.status), ["fulfilled", "rejected"]);
  assert.deepEqual(log, ["beep", "stop", "completed"]);
  await assert.rejects(service.join(id, "bob"), { status: 409 });
});

test("native recording refuses a required notice without a recorder", async t => {
  const service = setup(t, { consent: { mode: "beep" } });
  const call = await service.handleEvent(ring);
  assert.ok(call);
  await assert.rejects(service.join(call.id, "bob", true), { status: 409 });
  assert.equal(service.store.requireCall(call.id).state, "ringing");
});

test("invalid native ingest leaves the call intact, STT failure becomes terminal", async t => {
  const service = setup(t, {
    transcriber: new PerTrackWhisperTranscriber({ endpoint: "https://example.com",
      fetch: async () => new Response(null, { status: 503 }) }),
  });
  const call = await service.handleEvent(ring);
  assert.ok(call);
  await service.join(call.id, "bob", true);
  const invalid = form();
  invalid.set("local.ogg", new Blob(["wrong"]));
  await assert.rejects(service.ingest(call.id, invalid), { status: 400 });
  assert.equal(service.store.requireCall(call.id).endedAt, null);
  await service.hangup(call.id);
  await assert.rejects(service.ingest(call.id, form()), /503/);
  assert.equal(service.store.requireCall(call.id).state, "failed");
});

test("room_finished completes once without recursively deleting the room", async t => {
  const requests: string[] = [];
  const complete: string[] = [];
  const service = setup(t, { media: livekit(requests), onCallCompleted({ call }) { complete.push(call.id); } });
  const call = await service.handleEvent(ring);
  assert.ok(call);
  await service.join(call.id, "bob");
  const body = JSON.stringify({ event: "room_finished", id: "e", room: { name: call.id } });
  const deliver = () => service.livekitWebhook(Buffer.from(body), webhookToken(body));
  await Promise.all([deliver(), deliver()]);
  assert.deepEqual(complete, [call.id]);
  assert.deepEqual(requests, ["https://example.com/twirp/livekit.RoomService/CreateRoom"]);
});

test("recorder retries Whisper from persisted tracks after restart", async t => {
  const mediaDir = await mkdtemp(join(tmpdir(), "retry-"));
  t.after(() => rm(mediaDir, { recursive: true, force: true }));
  let offline = true;
  const transcriber = new PerTrackWhisperTranscriber({ endpoint: "https://example.test",
    fetch: async () => offline ? new Response(null, { status: 503 }) : Response.json({ text: "Recovered" }) });
  const service = setup(t, { mediaDir, transcriber });
  const { id } = (await service.handleEvent(ring))!;
  await service.join(id, "speaker", true);
  await service.hangup(id);
  await assert.rejects(service.deliverRecording(id, form()), /503/);
  assert.equal(service.store.requireCall(id).state, "transcribing");
  offline = false;
  const resumed = new CallsService({ mediaDir, transcriber, store: new CallsStore(service.store.db), media: livekit() });
  const completed = await resumed.deliverRecording(id, form());
  assert.equal(completed.state, "completed");
  assert.match(completed.transcript!.text, /Recovered/);
  assert.equal(await readFile(join(mediaDir, id, "call.ogg"), "utf8"), "OggScall.ogg");
});

test("recording confirmation, failures and reconciliation publish lifecycle changes", async t => {
  const service = setup(t, { recorder: {
    reportsStatus: true, async startRecording() {}, async stopRecording() {}, parseRecordingIngest: parseNativeRecording,
  } });
  const seen: unknown[] = [];
  service.subscribe(call => seen.push(call.recordingStatus));
  const { id } = (await service.handleEvent(ring))!;
  assert.equal((await service.join(id, "speaker")).call.recordingStatus, "starting");
  await service.recordingStatus(id, "recording");
  await service.reconcileStaleRecordings(Date.now() + 1);
  assert.equal(service.store.requireCall(id).recordingStatus, "recording");
  await service.hangup(id);
  await service.reconcileStaleRecordings(Date.now() + 1);
  assert.equal(service.store.requireCall(id).state, "failed");
  assert.deepEqual(seen.slice(-4), ["starting", "recording", "processing", "failed"]);
  assert.equal((await service.deliverRecording(id, form())).state, "completed");
  const next = (await service.handleEvent({ ...ring, eventId: "next" }))!;
  await service.join(next.id, "speaker");
  await service.reconcileStaleRecordings(Date.now() + 1);
  assert.equal(service.store.requireCall(next.id).recordingStatus, "failed");
  assert.equal(service.store.requireCall(next.id).endedAt, null);
});

test("ring expiry marks abandoned calls missed with an end time", async t => {
  const service = setup(t);
  const call = (await service.handleEvent(ring))!;
  await service.expireRinging(call.createdAt - 1);
  assert.equal(service.store.requireCall(call.id).state, "ringing");
  await service.expireRinging(call.createdAt + 1);
  const missed = service.store.requireCall(call.id);
  assert.equal(missed.state, "missed");
  assert.ok(missed.endedAt);
});

for (const upload of ["deliverRecording", "ingest"] as const) {
  test(upload + " saves audio without disconnecting an active call or duplicating completion", async t => {
    const requests: string[] = [];
    const completions: string[] = [];
    const service = setup(t, {
      media: livekit(requests),
      onCallCompleted({ call }) {
        assert.equal(call.endedAt, null);
        assert.equal(call.state, "active");
        completions.push(call.id);
      },
    });
    const { id } = (await service.handleEvent(ring))!;
    await service.join(id, "speaker", true);
    const delivered = await service[upload](id, form());
    assert.equal(delivered.recordingStatus, "completed");
    assert.equal(delivered.recordingStage, "ingested");
    assert.equal(delivered.state, "active");
    assert.equal(delivered.endedAt, null);
    assert.deepEqual(requests.map(url => url.split("/").pop()), ["CreateRoom"]);
    const saved = service.store.getCallWithTracks(id)!;
    assert.equal(saved.tracks.length, 3);
    assert.match(saved.transcript!.text, /hello/);
    if (upload === "deliverRecording") await service.deliverRecording(id, form());
    const ended = await service.hangup(id);
    assert.ok(ended.endedAt);
    assert.equal(ended.state, "completed");
    assert.equal(ended.recordingStatus, "completed");
    assert.deepEqual(ended.transcript, saved.transcript);
    assert.deepEqual(service.store.getCallWithTracks(id)!.tracks, saved.tracks);
    assert.deepEqual(requests.map(url => url.split("/").pop()), ["CreateRoom", "DeleteRoom"]);
    assert.deepEqual(completions, [id]);
  });
}

test("sustained Whisper retries cannot postpone the processing timeout", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const service = setup(t, { transcriber: new PerTrackWhisperTranscriber({ endpoint: "https://example.test",
    fetch: async () => new Response(null, { status: 503 }) }) });
  const { id } = (await service.handleEvent(ring))!;
  await service.join(id, "speaker", true);
  await service.hangup(id);
  const persistedAt = now;
  for (let i = 0; i < 5; i++) {
    await assert.rejects(service.deliverRecording(id, form()), /503/);
    assert.equal(service.store.requireCall(id).recordingUpdatedAt, persistedAt);
    await service.reconcileStaleRecordings(now, now - 3600000);
    if (i < 4) assert.equal(service.store.requireCall(id).recordingStatus, "processing");
    now += 1000000;
  }
  const timedOut = service.store.requireCall(id);
  assert.equal(timedOut.recordingStatus, "failed");
  assert.equal(timedOut.recordingStage, "audio_persisted");
  assert.ok(timedOut.recordingUpdatedAt! > persistedAt);
});

test("hangup during a retry preserves the processing checkpoint and a later delivery completes once", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let attempts = 0;
  const service = setup(t, {
    onCallCompleted() {
      if (++attempts === 1) throw new Error("offline");
    },
  });
  const { id } = (await service.handleEvent(ring))!;
  await service.join(id, "speaker", true);
  await assert.rejects(service.deliverRecording(id, form()), /offline/);
  const pending = service.store.requireCall(id);
  assert.equal(pending.state, "active");
  assert.equal(pending.recordingStage, "transcribed");
  assert.equal(pending.recordingStatus, "processing");
  now += 5000;
  const ended = await service.hangup(id);
  assert.equal(ended.endedAt, now);
  assert.equal(ended.state, "transcribing");
  assert.equal(ended.recordingUpdatedAt, pending.recordingUpdatedAt);
  assert.equal(attempts, 1);
  const completed = await service.deliverRecording(id, form());
  assert.equal(completed.state, "completed");
  assert.deepEqual(completed.transcript, pending.transcript);
  assert.equal(attempts, 2);
});

test("live consent settings protect joins and confirmation while contact overrides take precedence", async t => {
  const starts: string[] = [];
  const service = setup(t, {
    consent: { mode: "off", overrides: { alice: "beep", carol: "off" } },
    recorder: {
      async startRecording(_, mode) { starts.push(mode); },
      async stopRecording() {},
      parseRecordingIngest: parseNativeRecording,
    },
  });
  service.updateSettings({ autoRecord: false, consentMode: "announcement" });
  const first = await service.handleEvent(ring);
  assert.ok(first);
  assert.equal((await service.join(first.id, "one")).consent, "beep");
  assert.deepEqual(starts, []);
  service.updateSettings({ autoRecord: true });
  await service.join(first.id, "two");
  assert.deepEqual(starts, ["beep"]);
  const second = await service.handleEvent({ ...ring, eventId: "e2", externalId: "other", contact: "bob" });
  assert.ok(second);
  service.updateSettings({ requireConsentConfirmation: true });
  const grant = await service.join(second.id, "one", true);
  assert.equal(grant.requireConsentConfirmation, true);
  assert.equal(grant.consent, "announcement");
  assert.equal(grant.call.state, "active");
  service.updateSettings({ consentMode: "beep" });
  await assert.rejects(service.confirmConsent(second.id, "announcement"), { status: 400 });
  await service.confirmConsent(second.id, "beep");
  assert.deepEqual(starts, ["beep", "beep"]);
  const third = await service.handleEvent({ ...ring, eventId: "e3", externalId: "silent", contact: "carol" });
  assert.ok(third);
  const silent = await service.join(third.id, "one");
  assert.equal(silent.consent, "off");
  assert.equal(silent.requireConsentConfirmation, false);
  assert.deepEqual(starts, ["beep", "beep", "off"]);
});

test("silent service defaults never require confirmation", t => {
  const service = setup(t, { consent: { mode: "off" }, requireNoticeConfirmation: true });
  assert.equal(service.getSettings().requireConsentConfirmation, false);
});

test("updating confirmation settings republishes ringing calls in both directions", async t => {
  const service = setup(t, {
    consent: { mode: "announcement", overrides: { carol: "off" } },
    requireNoticeConfirmation: true,
    recorder: {
      async startRecording() {},
      async stopRecording() {},
      parseRecordingIngest: parseNativeRecording,
    },
  });
  const events: Array<{ id: string; contact: string; autoRecord?: boolean; requireConsentConfirmation?: boolean }> = [];
  service.subscribe(call => events.push({
    id: call.id, contact: call.contact, autoRecord: call.autoRecord,
    requireConsentConfirmation: call.requireConsentConfirmation,
  }));
  const alice = await service.handleEvent(ring);
  const carol = await service.handleEvent({ ...ring, eventId: "e-carol", externalId: "c-carol", contact: "carol" });
  assert.ok(alice && carol);
  assert.equal(alice.autoRecord, true);
  assert.equal(alice.requireConsentConfirmation, true);
  assert.equal(carol.autoRecord, true);
  assert.equal(carol.requireConsentConfirmation, false);

  events.length = 0;
  service.updateSettings({ autoRecord: false, consentMode: "beep", requireConsentConfirmation: false });
  assert.deepEqual(Object.fromEntries(events.map(e => [e.contact, [e.autoRecord, e.requireConsentConfirmation]])), {
    alice: [false, false],
    carol: [false, false],
  });

  events.length = 0;
  service.updateSettings({ autoRecord: true, consentMode: "announcement", requireConsentConfirmation: true });
  assert.deepEqual(Object.fromEntries(events.map(e => [e.contact, [e.autoRecord, e.requireConsentConfirmation]])), {
    alice: [true, true],
    carol: [true, false],
  });
});
