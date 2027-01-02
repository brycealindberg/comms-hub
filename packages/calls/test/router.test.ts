import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { CallsService, CallsStore, createCallsRouter, PerTrackWhisperTranscriber,
  type CallScope, type CallSettings, type CompletedCall } from "../src/index.ts";
import { decode, form, livekit, ring, webhookToken } from "./fixtures.ts";

async function serverFixture(t: TestContext) {
  const store = new CallsStore();
  const completed: CompletedCall[] = [];
  const sources: string[] = [];
  const tracks: string[] = [];
  const service = new CallsService({
    store, media: livekit(),
    sources: [{
      id: "plugin", kind: "plugin", normalize: () => null,
      async dial(contact) { sources.push(contact); return "external"; },
      async hangup(id) { sources.push(id); },
    }],
    transcriber: new PerTrackWhisperTranscriber({ endpoint: "https://example.com", fetch: async (_, init) => {
      const file = (init?.body as FormData).get("file") as File;
      tracks.push(file.name);
      const start = file.name === "remote.ogg" ? 11 : 2;
      return Response.json({ segments: [{ start, end: start + 1, text: file.name }] });
    } }),
    onCallCompleted(result) { completed.push(result); },
  });
  const router = createCallsRouter(service, request => {
    const auth = request.headers.authorization;
    if (auth === "error") throw new Error("private diagnostic");
    if (!auth) return null;
    return { identity: "bob", scopes: [auth as CallScope] };
  });
  const server = createServer(async (req, res) => {
    if (!await router(req, res)) res.writeHead(404).end("unhandled");
  });
  server.listen(0, "localhost");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
    store.db.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://localhost:" + address.port + "/api/calls";
  const request = (path: string, scope?: string, method = "GET", body?: BodyInit) =>
    fetch(base + path, { method, body, headers: scope ? { Authorization: scope } : {} });
  return { request, service, store, completed, sources, tracks };
}

test("all routes reject absent, throwing and wrong-scope credentials before acting", async t => {
  const { request, store, sources } = await serverFixture(t);
  const routes = [
    ["GET", "", "calls:join"], ["GET", "/events", "calls:ingest"], ["GET", "/id", "calls:dial"],
    ["POST", "/dial", "calls:join"], ["POST", "/id/join", "calls:read"],
    ["POST", "/id/hangup", "calls:dial"], ["POST", "/id/decline", "calls:read"],
    ["GET", "/settings", "calls:dial"], ["PATCH", "/settings", "calls:read"],
    ["GET", "/setup-status", "calls:join"], ["POST", "/self-test", "calls:read"],
    ["POST", "/devices", "calls:read"], ["DELETE", "/devices/id", "calls:join"],
    ["POST", "/id/recordings", "calls:join"], ["GET", "/contacts", "calls:read"],
  ] as const;
  for (const [method, path, scope] of routes) {
    assert.equal((await request(path, undefined, method)).status, 401);
    assert.equal((await request(path, scope, method)).status, 403);
  }
  const rejected = await request("", "error");
  assert.equal(rejected.status, 401);
  assert.doesNotMatch(await rejected.text(), /private/);
  assert.equal((await request("", "calls:*")).status, 403);
  assert.deepEqual(store.listCalls(), []);
  assert.deepEqual(sources, []);
  assert.equal(await (await request("-other")).text(), "unhandled");
});

test("HTTP ring, SSE, join, hangup, three-track upload, callback and detail", async t => {
  const { request, service, completed, tracks } = await serverFixture(t);
  const sse = await request("/events", "calls:read");
  assert.match(sse.headers.get("content-type")!, /event-stream/);
  const reader = sse.body!.pipeThrough(new TextDecoderStream()).getReader();
  assert.match((await reader.read()).value!, /connected/);
  const call = await service.handleEvent(ring);
  assert.ok(call);
  const path = "/" + call.id;
  assert.match((await reader.read()).value!, /"state":"ringing"/);
  const list = await (await request("", "calls:read")).json();
  assert.equal(list[0].id, call.id);
  const join = await request(path + "/join", "calls:join", "POST",
    JSON.stringify({ record: true, identity: "alice", recorder: true }));
  assert.equal(join.status, 200);
  const { token, room } = await join.json();
  assert.equal(room, call.id);
  assert.equal(decode(token).sub, "bob");
  assert.equal(decode(token).video.recorder, false);
  assert.equal((await request(path + "/hangup", "calls:join", "POST")).status, 200);
  assert.equal((await request(path + "/recordings", "calls:ingest", "POST", "{}")).status, 415);
  const upload = await request(path + "/recordings", "calls:ingest", "POST", form());
  assert.deepEqual(await upload.json(), { id: call.id, state: "completed" });
  assert.deepEqual(tracks, ["remote.ogg", "local.ogg"]);
  assert.equal(completed.length, 1);
  assert.equal(completed[0]?.recordings.length, 3);
  assert.equal(await completed[0]?.recordings[2]?.audio.text(), "OggScall.ogg");
  const details = await (await request(path, "calls:read")).json();
  assert.equal(details.tracks.length, 3);
  assert.equal(details.transcript.text, "[00:02] Local: local.ogg\n[00:11] alice: remote.ogg");
  assert.deepEqual(details.transcript, completed[0]?.call.transcript);
  let stream = "";
  while (!stream.includes('"state":"completed"')) {
    const chunk = await reader.read();
    assert.ok(!chunk.done);
    stream += chunk.value;
  }
  assert.match(stream, /"state":"transcribing"/);
  await reader.cancel();
});

test("HTTP dial, device management, decline and malformed input", async t => {
  const { request, service, store, sources } = await serverFixture(t);
  const device = { kind: "apns-voip", id: "phone", token: "abcd" };
  assert.equal((await request("/devices", "calls:devices", "POST", JSON.stringify(device))).status, 201);
  assert.deepEqual(store.listDevices("apns-voip"), [device]);
  assert.equal((await request("/devices/phone", "calls:devices", "DELETE")).status, 200);
  assert.deepEqual(store.listDevices("apns-voip"), []);
  assert.equal((await request("/dial", "calls:dial", "POST", "{")).status, 400);
  assert.equal((await request("/dial", "calls:dial", "POST", "a".repeat(70000))).status, 413);
  const result = await request("/dial", "calls:dial", "POST", JSON.stringify({ sourceId: "plugin", contact: "alice" }));
  assert.equal(result.status, 201);
  const { id } = await result.json();
  await request("/" + id + "/hangup", "calls:join", "POST");
  assert.deepEqual(sources, ["alice", "external"]);
  const call = await service.handleEvent(ring);
  const decline = await request("/" + call?.id + "/decline", "calls:join", "POST");
  assert.equal((await decline.json()).state, "declined");
  assert.equal((await request("/unknown", "calls:read")).status, 404);
});

test("HTTP LiveKit endpoint accepts only verified body-bound credentials and deduplicates replay", async t => {
  const { request, service, store } = await serverFixture(t);
  const call = await service.handleEvent(ring);
  assert.ok(call);
  const body = JSON.stringify({ event: "room_finished", id: "e", room: { name: call.id } });
  const token = webhookToken(body);
  const path = "/webhooks/livekit";
  assert.equal((await request(path, "calls:ingest", "POST", body)).status, 401);
  assert.equal((await request(path, token, "POST", body + " ")).status, 401);
  assert.equal(store.requireCall(call.id).state, "ringing");
  for (let i = 0; i < 2; i++) assert.equal((await request(path, token, "POST", body)).status, 200);
  assert.equal(store.requireCall(call.id).state, "missed");
  assert.equal(store.eventCall("livekit", "e")?.id, call.id);
});

test("call detail retains recorder offsets including the zero-based mix", async t => {
  const { request, service } = await serverFixture(t);
  const { id } = (await service.handleEvent(ring))!;
  await service.join(id, "speaker", true);
  const data = new FormData();
  const tracks = [{ identity: "speaker", file: "late.ogg", startedAtMs: 30000 }];
  data.append("metadata", JSON.stringify({ callId: id, roomName: id, tracks }));
  data.append("tracks", new Blob(["OggSlate"]), "late.ogg");
  data.append("mix", new Blob(["OggSmix"]), "call.ogg");
  await service.deliverRecording(id, data);
  const detail = await (await request("/" + id, "calls:read")).json();
  assert.deepEqual(Object.fromEntries(detail.tracks.map((track: { name: string; startedAtMs: number }) =>
    [track.name, track.startedAtMs])), { "track-1.ogg": 30000, "call.ogg": 0 });
});

test("settings routes persist partial changes, reject invalid patches and report missing services", async t => {
  const { request, store } = await serverFixture(t);
  const defaults = { autoRecord: true, consentMode: "off", requireConsentConfirmation: false, retentionDays: 0 };
  const get = async () => (await request("/settings", "calls:read")).json();
  const patch = (body: string) => request("/settings", "calls:dial", "PATCH", body);
  assert.deepEqual(await get(), defaults);
  assert.deepEqual(await (await patch('{"autoRecord":false,"retentionDays":3650}')).json(),
    { ...defaults, autoRecord: false, retentionDays: 3650 });
  const expected: CallSettings = { autoRecord: false, consentMode: "beep", requireConsentConfirmation: true, retentionDays: 3650 };
  assert.deepEqual(await (await patch('{"consentMode":"beep","requireConsentConfirmation":true}')).json(), expected);
  for (const body of ["", "{", "null", "[]", '{"autoRecord":"false"}', '{"requireConsentConfirmation":1}',
    '{"consentMode":null}', '{"consentMode":"other"}', '{"retentionDays":"1"}', '{"retentionDays":1.5}',
    '{"retentionDays":-1}', '{"autoRecord":true,"retentionDays":3651}', '{"recorderUrl":"private"}']) {
    assert.equal((await patch(body)).status, 400, body);
  }
  assert.deepEqual(await get(), expected);
  const reopened = new CallsService({ store: new CallsStore(store.db), media: livekit() });
  assert.deepEqual(reopened.getSettings(), expected);
  assert.throws(() => store.saveSettings({ retentionDays: NaN }, expected), { status: 400 });
  const setup = await (await request("/setup-status", "calls:read")).json();
  assert.equal(setup.ready, false);
  assert.equal(setup.livekitPublicUrl, null);
  assert.deepEqual(setup.settings, expected);
  const result = await (await request("/self-test", "calls:dial", "POST")).json();
  assert.equal(result.ok, false);
  assert.deepEqual(result.checks, setup.checks);
  assert.equal(store.listCalls().length, 0);
});

test("switching notices off clears confirmation and rejects explicit contradictions atomically", async t => {
  const { request, store } = await serverFixture(t);
  const patch = (body: Partial<CallSettings>) => request("/settings", "calls:dial", "PATCH", JSON.stringify(body));
  const get = async () => (await request("/settings", "calls:read")).json();
  const original = { autoRecord: true, consentMode: "beep", requireConsentConfirmation: true, retentionDays: 0 } as const;
  assert.deepEqual(await (await patch(original)).json(), original);
  const silent = { ...original, consentMode: "off", requireConsentConfirmation: false };
  async function rejectConfirmation(change: Partial<CallSettings>) {
    const rejected = await patch({ ...change, requireConsentConfirmation: true, retentionDays: 1 });
    assert.equal(rejected.status, 400);
    assert.deepEqual(await rejected.json(), { error: "Choose a recording notice before requiring confirmation" });
  }
  await rejectConfirmation({ consentMode: "off" });
  assert.deepEqual(await get(), original);
  assert.deepEqual(await (await patch({ consentMode: "off" })).json(), silent);
  await rejectConfirmation({});
  assert.deepEqual(await get(), silent);
  store.db.exec("UPDATE call_settings SET require_consent_confirmation=1 WHERE id=1");
  assert.deepEqual(await get(), silent);
  assert.equal((await (await patch({ consentMode: "beep" })).json()).requireConsentConfirmation, false);
});

test("join suffixes participant identity per clientId and rejects malformed clientId values", async t => {
  const { request } = await serverFixture(t);
  const dialRes = await request("/dial", "calls:dial", "POST", JSON.stringify({ sourceId: "plugin", contact: "room-a" }));
  assert.equal(dialRes.status, 201);
  const { id } = await dialRes.json();

  const first = await (await request(`/${id}/join`, "calls:join", "POST", JSON.stringify({ clientId: "tab-1" }))).json();
  const second = await (await request(`/${id}/join`, "calls:join", "POST", JSON.stringify({ clientId: "tab-2" }))).json();
  const bare = await (await request(`/${id}/join`, "calls:join", "POST", JSON.stringify({}))).json();
  assert.equal(first.identity, "bob:tab-1");
  assert.equal(second.identity, "bob:tab-2");
  assert.equal(bare.identity, "bob");

  const bad = await request(`/${id}/join`, "calls:join", "POST", JSON.stringify({ clientId: "bad/id with space" }));
  assert.equal(bad.status, 400);
});
