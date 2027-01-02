import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { database } from "./contractorHelpers.ts";
import { credentials, decode, ring, webhookToken } from "../../calls/test/fixtures.ts";
import type { CallSetupStatus, CallSelfTestResult } from "@comms-hub/calls";
import { MatrixAdapter } from "@comms-hub/adapter-sdk";
import { CallsAdapter } from "@comms-hub/adapter-calls";
import { createHubServer, createMemoryHub, validateConfig, type CallsConfig } from "../src/index.ts";

const owner = "owner-test";
const key = "recorder-test";
const rtcUrl = "wss://rtc.example.test";

async function setup(t: TestContext, overrides: CallsConfig = {}, failRecorder = false) {
  const audioDir = await mkdtemp(join(tmpdir(), "calls-hub-"));
  const starts: Record<string, string>[] = [];
  const probes: [string, string | null][] = [];
  const health = { recorder: { status: "ok" }, whisper: { ok: true }, identity: 0 };
  const stops: string[] = [];
  const transcribed: string[] = [];
  const hub = createMemoryHub({
    config: {
      auth: { bearerToken: owner }, server: { insecureTestMode: false },
      calls: {
        enabled: true, audioDir, livekitUrl: credentials.url, livekitPublicUrl: rtcUrl,
        livekitApiKey: credentials.apiKey, livekitApiSecret: credentials.apiSecret,
        recorderUrl: "https://recorder.test", recorderApiKey: key, recorderCallbackBaseUrl: "https://hub.test",
        whisperUrl: "https://whisper.test/transcribe", consentPolicy: "off", autoRecordDefault: true,
        matrixHomeserverUrl: "https://matrix.test", matrixAllowedHomeservers: ["example.test"],
        matrixAccessToken: "matrix-test", ...overrides,
      },
    },
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      const auth = new Headers(init?.headers).get("authorization");
      if (url.pathname === "/" || url.pathname === "/health") {
        probes.push([url.href, auth]);
        if (url.host === "recorder.test" && failRecorder) return new Response("private recorder-test", { status: 503 });
        if (url.host === "recorder.test") return Response.json(health.recorder);
        if (url.host === "whisper.test") return Response.json(health.whisper);
        return Response.json({ ok: true });
      }
      if (url.host === "matrix.test") {
        if (url.pathname === "/_matrix/federation/v1/openid/userinfo") {
          if (url.searchParams.get("access_token") === "setup-check") {
            probes.push([url.href, auth]);
            if (!health.identity) throw new Error("private matrix-test");
            return Response.json({ error: "private matrix-test" }, { status: health.identity });
          }
          return Response.json({ sub: "@" + url.searchParams.get("access_token") + ":example.test" });
        }
        assert.equal(url.pathname, "/_matrix/client/v3/rooms/!room%3Aexample.test/joined_members");
        assert.equal(auth, "Bearer matrix-test");
        return Response.json({ joined: { "@member:example.test": {} } });
      }
      if (url.host === "whisper.test") {
        const name = ((init?.body as FormData).get("file") as File).name;
        transcribed.push(name);
        return Response.json({ segments: [{ start: 0, end: 1, text: "Telescope " + name }] });
      }
      if (url.host === "recorder.test") {
        assert.equal(auth, "Bearer " + key);
        assert.equal(init?.method, "POST");
        if (url.pathname === "/recordings/start") starts.push(JSON.parse(String(init?.body)));
        else stops.push(url.pathname);
        return new Response(null, { status: failRecorder ? 503 : 202 });
      }
      assert.equal(url.host, "example.com");
      assert.match(url.pathname, /RoomService\/(CreateRoom|DeleteRoom)$/);
      return Response.json({});
    },
  });
  const server = createHubServer(hub);
  const { baseUrl } = await server.listen();
  async function close() {
    if (server.server.listening) await server.close();
    if (hub.calls?.service.store.db.isOpen !== false) await hub.stop();
  }
  t.after(async () => {
    await close();
    await rm(audioDir, { recursive: true, force: true });
  });
  function request(path: string, token = owner, body?: object, extra: Record<string, string> = {}) {
    return fetch(baseUrl + path, {
      method: body ? "POST" : "GET",
      headers: { ...(token && { authorization: "Bearer " + token }),
        ...(body && !(body instanceof FormData) && { "content-type": "application/json" }), ...extra },
      body: body instanceof FormData ? body : JSON.stringify(body),
    });
  }
  async function create() {
    const response = await request("/api/calls", owner, { contact: "Studio" });
    assert.equal(response.status, 201);
    return "/api/calls/" + (await response.json()).id;
  }
  return { baseUrl, request, create, hub, starts, stops, transcribed, close, probes, health };
}

test("owner joins a LiveKit room, signed webhook ends it and shutdown closes SSE and SQLite", async t => {
  const { request, create, hub, starts, stops, close } = await setup(t);
  assert.equal((await request("/api/calls", "")).status, 401);
  assert.equal((await request("/api/calls", key)).status, 401);
  assert.deepEqual(await (await request("/api/calls")).json(), []);
  const events = await request("/api/calls/events");
  assert.match(events.headers.get("content-type")!, /event-stream/);
  const path = await create();
  assert.equal((await request(path + "/join", "", {})).status, 401);
  const join = await request(path + "/join", owner, {});
  assert.equal(join.status, 200);
  const grant = await join.json();
  assert.equal(grant.livekitUrl, rtcUrl);
  assert.equal(grant.roomName, grant.call.id);
  assert.equal(decode(grant.token).sub, grant.identity);
  assert.equal(grant.call.state, "recording");
  await request(path + "/join", owner, {});
  assert.equal(starts.length, 1);
  const start = starts[0]!;
  assert.equal(start.callbackUrl, "https://hub.test" + path + "/recording-complete");
  assert.equal(start.callbackToken, key);
  assert.equal(start.consentNotice, "off");
  assert.equal(start.consentBeep, false);
  assert.equal(start.livekitUrl, credentials.url);
  assert.equal(start.callId, grant.call.id);
  assert.equal(start.roomName, grant.call.id);
  assert.deepEqual(decode(start.token!).video, { roomJoin: true, room: grant.call.id, canPublish: false,
    canPublishData: false, canSubscribe: true, hidden: true, recorder: true });
  const end = { id: "finish", event: "room_finished", room: { name: grant.call.id } };
  const webhook = "/api/calls/webhook/livekit";
  assert.equal((await request(webhook, owner, end)).status, 401);
  assert.equal((await request(webhook, webhookToken(JSON.stringify(end)), end)).status, 200);
  assert.deepEqual(stops, ["/recordings/" + grant.call.id + "/stop"]);
  await close();
  assert.match(await events.text(), /"state":"recording"/);
  assert.equal(hub.calls?.service.store.db.isOpen, false);
});

test("MatrixRTC checks OpenID and membership without owner credentials and shares a synced ring", async t => {
  const { request, hub } = await setup(t);
  const room = "!room:example.test";
  const adapter = new MatrixAdapter("whatsapp", {
    homeserverUrl: "https://matrix.test", managementRoom: "!management", accessToken: "fake",
    fetchImpl: async url => {
      if (String(url).endsWith("/whoami")) return Response.json({ user_id: "@self:example.test" });
      assert.match(String(url), /\/sync\?/);
      const sender = "@member:example.test";
      const now = Date.now();
      return Response.json({ next_batch: "next", rooms: { join: { [room]: {
        state: { events: [{ type: "m.bridge", content: { protocol: { id: "whatsapp" } } }] },
        timeline: { events: [
          { type: "org.matrix.msc4075.rtc.notification", event_id: "ring", sender, origin_server_ts: now,
            content: { notification_type: "ring" } },
          { type: "m.room.message", event_id: "message", sender, origin_server_ts: now,
            content: { msgtype: "m.text", body: "Still syncing" } },
        ] },
      } } } });
    },
  });
  hub.registerAdapter(adapter);
  const messages = [];
  for await (const event of adapter.syncSince(null)) {
    if (event.kind === "message.upserted") messages.push(event.message.text);
  }
  assert.deepEqual(messages, ["Still syncing"]);
  const call = hub.calls!.service.store.findOpen("matrix-rtc", room);
  assert.equal(call?.state, "ringing");
  const issue = (name: string, server = "example.test") => request("/livekit/jwt/sfu/get", "", {
    room, device_id: "test", openid_token: { access_token: name, matrix_server_name: server },
  });
  assert.equal((await issue("other")).status, 403);
  assert.equal((await issue("member", "other.test")).status, 403);
  const response = await issue("member");
  assert.equal(response.status, 200);
  const grant = await response.json();
  assert.equal(decode(grant.jwt).video.room, call!.id);
  assert.equal(grant.url, rtcUrl);
  assert.equal(hub.calls!.service.store.listCalls().length, 1);
});

function recording(id: string) {
  const form = new FormData();
  const tracks = ["First", "Second"].map((identity, i) => {
    const file = identity + ".ogg";
    form.append("tracks", new Blob(["OggS" + identity]), file);
    return { file, identity, startedAtMs: (1 - i) * 2000 };
  });
  form.set("metadata", JSON.stringify({ callId: id, roomName: id, tracks }));
  form.set("mix", new Blob(["OggSmix"]), "call.ogg");
  return form;
}

test("recorder-only multipart ingest stores seekable audio and indexes speaker turns in the unified inbox", async t => {
  const { request, create, hub, transcribed } = await setup(t);
  const path = await create();
  const { call } = await (await request(path + "/join", owner, {})).json();
  assert.equal((await request(path + "/end", owner, {})).status, 200);
  const upload = (token: string) => request(path + "/recording-complete", token, recording(call.id),
    { "idempotency-key": call.id });
  assert.equal((await upload(owner)).status, 401);
  assert.equal((await upload("")).status, 401);
  assert.equal((await upload(key)).status, 200);
  assert.equal((await upload(key)).status, 200);
  assert.deepEqual(transcribed.sort(), ["track-1.ogg", "track-2.ogg"]);
  assert.equal((await request(path + "/audio", "")).status, 401);
  const full = await request(path + "/audio");
  assert.equal(full.status, 200);
  assert.equal(await full.text(), "OggSmix");
  const part = await request(path + "/audio", owner, undefined, { range: "bytes=4-6" });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), "mix");
  const { hits } = hub.search({ q: "Telescope", channel: "calls" });
  assert.equal(hits.length, 1);
  const [message] = hub.getThreadMessages(hits[0]!.message.threadId).messages;
  assert.equal(message?.channel, "calls");
  assert.equal(message.externalId, "livekit:" + call.id);
  assert.match(message.text, /^\[00:00\] Second: Telescope[\s\S]*\[00:02\] First:/);
  const saved = await hub.media.readAttachment(message.attachments[0]!.id);
  assert.equal(Buffer.from(saved!.bytes).toString(), "OggSmix");
  await hub.calls!.service.expireAudio(Date.now() + 1);
  assert.equal((await request(path + "/audio")).status, 404);
  assert.equal(await hub.media.readAttachment(message.attachments[0]!.id), null);
  assert.equal(hub.search({ q: "Telescope", channel: "calls" }).hits.length, 1);
});

test("notice requires affirmative confirmation and upload limit is independent of normal JSON", async t => {
  const { request, create, starts } = await setup(t, { consentPolicy: "announcement",
    requireNoticeConfirmation: true, maxRecordingUploadBytes: 120 });
  const path = await create();
  const { call } = await (await request(path + "/join", owner, { record: true })).json();
  assert.equal(call.state, "active");
  assert.equal((await request(path + "/consent", owner, { granted: false })).status, 400);
  assert.equal(starts.length, 0);
  assert.equal((await request(path + "/consent", owner, { granted: true, notice: "announcement" })).status, 200);
  assert.equal(starts.length, 1);
  assert.equal((await request(path + "/recording-complete", key, recording(call.id))).status, 413);
});

test("recorder failure keeps the room usable without claiming to record", async t => {
  const { request, create } = await setup(t, {}, true);
  const path = await create();
  const grant = await (await request(path + "/join", owner, {})).json();
  assert.equal(grant.call.state, "active");
  assert.equal(grant.recordingFailed, true);
  assert.equal((await request(path + "/end", owner, {})).status, 200);
});

test("disabled calls leave owner routes unchanged", async t => {
  const { request, hub } = await setup(t, { enabled: false });
  assert.equal(hub.calls, undefined);
  assert.equal((await request("/api/calls")).status, 404);
  assert.equal((await request("/livekit/jwt/sfu/get", "", {})).status, 404);
  assert.equal((await request("/api/health", "")).status, 401);
  assert.equal((await request("/api/health")).status, 200);
});

test("calls config resolves named secrets only when enabled and rejects unknown consent modes", () => {
  const env = { CUSTOM_KEY: "sample", LIVEKIT_API_SECRET: "secret", RECORDER_API_KEY: "record" };
  assert.equal(validateConfig({}, env).calls, undefined);
  const calls = validateConfig({ calls: { enabled: true, livekitApiKeyEnv: "CUSTOM_KEY" } }, env).calls!;
  assert.equal(calls.livekitApiKey, "sample");
  assert.equal(calls.livekitApiSecret, "secret");
  assert.equal(calls.recorderApiKey, "record");
  assert.equal(calls.maxRecordingUploadBytes, 256 * 1024 * 1024);
  assert.equal(calls.autoRecordDefault, false);
  assert.equal(calls.requireNoticeConfirmation, true);
  assert.throws(() => validateConfig({ calls: { enabled: true, consentPolicy: "unknown" } }), /consentPolicy/);
});

test("legacy configs keep confirmation for audible notices and reject impossible settings", async t => {
  const { request, create, starts } = await setup(t, { consentPolicy: "announcement", autoRecordDefault: true });
  const grant = await (await request(await create() + "/join", owner, {})).json();
  assert.equal(grant.requireConsentConfirmation, true);
  assert.equal(grant.call.state, "active");
  assert.equal(starts.length, 0);
  const resolve = (consentPolicy: CallsConfig["consentPolicy"], requireNoticeConfirmation?: boolean) =>
    validateConfig({ calls: { enabled: true, consentPolicy, requireNoticeConfirmation } }, {}).calls!;
  assert.equal(resolve({ mode: "beep" }).requireNoticeConfirmation, true);
  assert.equal(resolve("off").requireNoticeConfirmation, false);
  const override = { mode: "off", overrides: { alice: "beep" } } as const;
  assert.equal(resolve(override).requireNoticeConfirmation, true);
  assert.equal(resolve(override, true).requireNoticeConfirmation, true);
  assert.equal(resolve(override, false).requireNoticeConfirmation, false);
  assert.equal(resolve("beep", false).requireNoticeConfirmation, false);
  assert.throws(() => validateConfig({ calls: { enabled: true, requireNoticeConfirmation: "false" } }, {}),
    /requireNoticeConfirmation must be a boolean/);
  assert.throws(() => resolve("off", true), /requireNoticeConfirmation requires a consentPolicy other than off/);
});

test("manual start cannot bypass confirmation enabled after join", async t => {
  const { request, create, starts, hub } = await setup(t, {
    autoRecordDefault: false, consentPolicy: "beep", requireNoticeConfirmation: false,
  });
  const path = await create();
  const grant = await (await request(path + "/join", owner, {})).json();
  assert.equal(grant.requireConsentConfirmation, false);
  hub.calls!.service.updateSettings({ requireConsentConfirmation: true });
  const submit = (body: object) => request(path + "/consent", owner, body);
  const missing = await submit({ notice: "beep" });
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { error: "Explicit consent confirmation is required" });
  for (const notice of ["beep", "announcement"]) {
    const rejected = await submit({ manual: true, notice });
    assert.equal(rejected.status, 400);
    assert.deepEqual(await rejected.json(), { error: "Confirm consent before recording", requiredNotice: "beep",
      requireConsentConfirmation: true });
  }
  assert.equal(starts.length, 0);
  assert.equal((await (await request(path)).json()).state, "active");
  assert.equal((await submit({ granted: true, notice: "beep" })).status, 200);
  assert.deepEqual(starts.map(start => start.consentNotice), ["beep"]);
});

test("ring, SSE, history, detail and join share the current contact confirmation policy", async t => {
  for (const [mode, alice, requireNoticeConfirmation, aliceConfirms, bobConfirms] of [
    ["off", "beep", undefined, true, false],
    ["off", "beep", false, false, false],
    ["announcement", "off", true, false, true],
  ] as const) {
    const { request, hub, starts } = await setup(t, {
      consentPolicy: { mode, overrides: { alice, privateContact: "off" } }, requireNoticeConfirmation,
    });
    const service = hub.calls!.service;
    assert.equal(service.getSettings().requireConsentConfirmation, bobConfirms);
    const events = await request("/api/calls/events");
    const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
    assert.match((await reader.read()).value!, /connected/);
    const call = await service.handleEvent(ring);
    assert.ok(call);
    assert.equal(call.requireConsentConfirmation, aliceConfirms);
    const frame = (await reader.read()).value!;
    assert.match(frame, new RegExp('"requireConsentConfirmation":' + aliceConfirms));
    assert.doesNotMatch(frame, /privateContact/);
    await reader.cancel();
    const path = "/api/calls/" + call.id;
    const history = await (await request("/api/calls")).json();
    assert.equal(history[0].requireConsentConfirmation, aliceConfirms);
    assert.doesNotMatch(JSON.stringify(history), /privateContact/);
    const detail = async () => (await request(path)).json();
    assert.equal((await detail()).requireConsentConfirmation, aliceConfirms);
    const grant = await (await request(path + "/join", owner, {})).json();
    assert.equal(grant.requireConsentConfirmation, aliceConfirms);
    assert.equal(grant.call.requireConsentConfirmation, aliceConfirms);
    assert.equal(grant.consent, alice);
    assert.equal(grant.call.state, aliceConfirms ? "active" : "recording");
    assert.deepEqual(starts.map(start => start.consentNotice), aliceConfirms ? [] : [alice]);
    const bob = await (await request("/api/calls", owner, { contact: "bob" })).json();
    assert.equal(bob.requireConsentConfirmation, bobConfirms);
    const other = await (await request("/api/calls/" + bob.id + "/join", owner, {})).json();
    assert.equal(other.call.state, bobConfirms ? "active" : "recording");
    if (aliceConfirms) {
      const manual = () => request(path + "/consent", owner, { manual: true, notice: alice });
      assert.equal((await manual()).status, 400);
      service.updateSettings({ consentMode: "beep", requireConsentConfirmation: false });
      assert.equal((await detail()).requireConsentConfirmation, false);
      assert.equal((await service.handleEvent(ring))?.requireConsentConfirmation, false);
      assert.equal((await manual()).status, 200);
    }
  }
});

test("manual start rejects a stale notice and accepts the current notice with consent", async t => {
  const { request, create, starts, hub } = await setup(t, {
    autoRecordDefault: false, consentPolicy: "beep", requireNoticeConfirmation: false,
  });
  const path = await create();
  const grant = await (await request(path + "/join", owner, {})).json();
  assert.equal(grant.requireConsentConfirmation, false);
  assert.equal(grant.consent, "beep");
  assert.equal(grant.call.state, "active");
  hub.calls!.service.updateSettings({ consentMode: "announcement" });
  const confirm = (notice: string) => request(path + "/consent", owner, { granted: true, notice });
  const stale = await confirm(grant.consent);
  assert.equal(stale.status, 400);
  const error = await stale.json();
  assert.deepEqual(error, { error: "Confirm the required notice", requiredNotice: "announcement",
    requireConsentConfirmation: false });
  assert.equal(starts.length, 0);
  const result = await confirm(error.requiredNotice);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).state, "recording");
  assert.deepEqual(starts.map(start => start.consentNotice), ["announcement"]);
});

test("audio-only recording is available without Whisper, automatic recording stays opt-in", async t => {
  const { request, create, starts, hub } = await setup(t, { autoRecordDefault: false, whisperUrl: undefined });
  const path = await create();
  const { call } = await (await request(path + "/join", owner, {})).json();
  assert.equal(starts.length, 0);
  assert.equal((await request(path + "/consent", owner, { granted: true, notice: "off" })).status, 200);
  assert.equal((await request(path + "/recording-complete", key, recording(call.id))).status, 200);
  assert.equal(hub.search({ q: "Studio", channel: "calls" }).hits.length, 1);
  assert.equal((await request(path + "/audio")).status, 200);
});

test("only recorder credentials can confirm capture or report a failed join", async t => {
  const { request, create, hub } = await setup(t);
  for (const status of ["recording", "failed"]) {
    const path = await create();
    const { call } = await (await request(path + "/join", owner, {})).json();
    assert.equal(call.recordingStatus, "starting");
    const route = path + "/recording-status";
    assert.equal((await request(route, owner, { status })).status, 401);
    assert.equal((await request(route, key, { status: "unknown" })).status, 400);
    assert.equal((await request(route, key, { status })).status, 200);
    const detail = await (await request(path)).json();
    assert.equal(detail.recordingStatus, status);
    if (status === "failed") assert.equal(detail.state, "active");
    await request(path + "/end", owner, {});
    await hub.calls!.service.reconcileStaleRecordings(Date.now() + 1);
    assert.equal((await (await request(path)).json()).state, "failed");
  }
});

test("inbox retry after commit reuses the mix and indexed message without repeating Whisper", async t => {
  const { request, create, hub, transcribed } = await setup(t);
  const path = await create();
  const { call } = await (await request(path + "/join", owner, {})).json();
  const upload = () => request(path + "/recording-complete", key, recording(call.id), { "idempotency-key": call.id });
  const ingest = hub.ingestInboundEvent.bind(hub);
  const ids = new Set<string>();
  const register = hub.media.registerCallMix.bind(hub.media);
  let attempts = 0;
  hub.media.registerCallMix = async (...args) => {
    attempts++;
    const mix = await register(...args);
    ids.add(mix.id);
    return mix;
  };
  const notices: string[] = [];
  hub.broker.subscribe(undefined, event => {
    if (event.kind === "message.created" || event.kind === "message.updated") notices.push(event.kind);
  });
  let ingests = 0;
  hub.ingestInboundEvent = event => {
    const result = ingest(event);
    if (++ingests === 1) throw new Error("lost acknowledgement");
    return result;
  };
  assert.equal((await upload()).status, 500);
  assert.equal((await upload()).status, 200);
  assert.equal((await upload()).status, 200);
  assert.equal((await (await request(path)).json()).state, "active");
  assert.equal((await request(path + "/end", owner, {})).status, 200);
  assert.equal(attempts, 2);
  assert.equal(ingests, 1);
  assert.deepEqual(notices, ["message.created"]);
  assert.equal(ids.size, 1);
  assert.equal(transcribed.length, 2);
  assert.equal((await (await request(path)).json()).state, "completed");
  const { hits } = hub.search({ q: "Telescope", channel: "calls" });
  assert.equal(hits.length, 1);
  const { messages } = hub.getThreadMessages(hits[0]!.message.threadId);
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.attachments.length, 1);
  assert.ok(ids.has(messages[0]!.attachments[0]!.id));
  const rows = database(hub).prepare("SELECT id, message_id FROM attachments WHERE external_id = ?")
    .all("livekit:" + call.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, messages[0]!.attachments[0]!.id);
  assert.equal(rows[0]!.message_id, messages[0]!.id);
});

test("Matrix sync forwards caller cancellation from timeline and state", async t => {
  const { hub } = await setup(t);
  const room = "!room:example.test";
  const sender = "@member:example.test";
  let batch = 0;
  const notification = "org.matrix.msc4075.rtc.notification";
  const events = [
    { type: "m.call.hangup", content: { call_id: "slot" } },
    { type: "m.call.member", content: { memberships: [] } },
    { type: "org.matrix.msc3401.call.member", content: {} },
    { type: notification, content: { notification_type: "cancel" } },
  ];
  const adapter = new MatrixAdapter("whatsapp", {
    homeserverUrl: "https://matrix.test", managementRoom: "!management", accessToken: "fake",
    fetchImpl: async url => {
      if (String(url).endsWith("/whoami")) return Response.json({ user_id: "@self:example.test" });
      const base = { sender, origin_server_ts: Date.now() };
      const terminal = events[Math.floor(batch / 2)]!;
      const event = { ...base, event_id: "rtc-" + batch, ...(batch % 2 ? terminal :
        { type: notification, content: { notification_type: "ring", call_id: "slot" } }) };
      const state = batch % 2 && terminal.type.endsWith(".member");
      return Response.json({ next_batch: String(++batch), rooms: { join: { [room]: {
        state: { events: [{ type: "m.bridge", content: { protocol: { id: "whatsapp" } } }, ...(state ? [event] : [])] },
        timeline: { events: [...(state ? [] : [event]), { ...base, type: "m.room.message", event_id: "msg-" + batch,
          content: { msgtype: "m.text", body: "Sync" } }] },
      } } } });
    },
  });
  hub.registerAdapter(adapter);
  for (let i = 0; i < events.length * 2; i++) {
    for await (const event of adapter.syncSince(null)) assert.ok(event);
    const [call] = hub.calls!.service.store.listCalls();
    assert.equal(call!.state, i % 2 ? "missed" : "ringing");
    assert.equal(call!.endedAt !== null, Boolean(i % 2));
  }
});

test("imported LiveKit transcript replaces the pending text and search index", async t => {
  const { hub } = await setup(t);
  const adapter = new CallsAdapter({});
  const upsert = async (text: string, status: string) => {
    const [event] = await adapter.handleWebhook({ channel: "calls", headers: {},
      body: { id: "import", source: "livekit", participants: ["Studio"], ts: Date.now(), text, status } });
    return hub.ingestInboundEvent(event!);
  };
  const initial = await upsert("Placeholder", "pending");
  const updated = await upsert("Final transcript", "completed");
  assert.equal(updated.thread?.id, initial.thread!.id);
  const { messages } = hub.getThreadMessages(initial.thread!.id);
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.text, "Final transcript");
  assert.equal(hub.search({ q: "Placeholder", channel: "calls" }).hits.length, 0);
  assert.equal(hub.search({ q: "Final", channel: "calls" }).hits.length, 1);
});

test("recording completion updates a placeholder and reuses its mix on retry", async t => {
  const { request, create, hub } = await setup(t);
  const path = await create();
  const { call } = await (await request(path + "/join", owner, {})).json();
  const upload = () => request(path + "/recording-complete", key, recording(call.id), { "idempotency-key": call.id });
  const ingest = hub.ingestInboundEvent.bind(hub);
  const ids: string[] = [];
  hub.ingestInboundEvent = event => {
    if (event.kind === "message.upserted") {
      ids.push(event.message.attachments[0]!.id);
      if (ids.length === 1) {
        ingest({ ...event, message: { ...event.message, text: "Placeholder", attachments: [] } });
        throw new Error("lost acknowledgement");
      }
    }
    return ingest(event);
  };
  assert.equal((await upload()).status, 500);
  assert.equal((await upload()).status, 200);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  const { hits } = hub.search({ q: "Telescope", channel: "calls" });
  assert.equal(hits.length, 1);
  const { messages } = hub.getThreadMessages(hits[0]!.message.threadId);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0]!.attachments.map(a => a.id), [ids[0]]);
  assert.match(messages[0]!.text, /Telescope/);
});

test("joining with a notice starts once and grants the recorder permission to play it", async t => {
  const { request, create, starts, hub } = await setup(t, { consentPolicy: "announcement", requireNoticeConfirmation: false });
  for (const notice of ["announcement", "beep"] as const) {
    if (notice === "beep") hub.calls!.service.updateSettings({ consentMode: notice });
    const path = await create();
    const grant = await (await request(path + "/join", owner, {})).json();
    assert.equal(grant.requireConsentConfirmation, false);
    assert.equal(grant.call.recordingStatus, "starting");
    await request(path + "/join", owner, {});
    const start = starts.at(-1)!;
    assert.equal(start.consentNotice, notice);
    assert.equal(start.consentBeep, true);
    const token = decode(start.token!);
    assert.equal(token.sub, "recorder-" + grant.call.id);
    assert.deepEqual(token.video, { roomJoin: true, room: grant.call.id, canPublish: true,
      canPublishData: false, canSubscribe: true, hidden: false, recorder: true });
  }
  assert.equal(starts.length, 2);
});

test("setup probes only send credentials to the recorder and optional outages do not block calls", async t => {
  const { request, probes, starts, hub } = await setup(t, { livekitPublicUrl: rtcUrl + "/room?token=private" });
  const status: CallSetupStatus = await (await request("/api/calls/setup-status")).json();
  assert.equal(status.ready, true);
  assert.equal(status.livekitPublicUrl, rtcUrl + "/room");
  assert.deepEqual(probes.sort(), [
    ["https://example.com/", null],
    ["https://matrix.test/_matrix/federation/v1/openid/userinfo?access_token=setup-check", null],
    ["https://recorder.test/health", "Bearer " + key], ["https://whisper.test/health", null],
  ]);
  assert.equal(status.checks.find(c => c.id === "apns")?.status, "optional");
  assert.equal(status.checks.find(c => c.id === "matrix")?.status, "attention");
  assert.doesNotMatch(JSON.stringify(status), /private|matrix-test|recorder-test|test-secret/);
  hub.calls!.service.updateSettings({ autoRecord: false });
  const testResult: CallSelfTestResult = await (await request("/api/calls/self-test", owner, {})).json();
  assert.equal(testResult.ok, false);
  assert.equal(testResult.checks.find(c => c.id === "autoRecord")?.status, "attention");
  assert.ok(testResult.testedAt > 0);
  assert.equal(probes.length, 8);
  assert.equal(starts.length, 0);
});

test("HTTP 200 health probes require a ready recorder and Whisper JSON response", async t => {
  const { request, health } = await setup(t);
  const check = async () => {
    const status: CallSetupStatus = await (await request("/api/calls/setup-status")).json();
    return [status.ready, status.checks.find(c => c.id === "recorder")?.status,
      status.checks.find(c => c.id === "whisper")?.status];
  };
  health.recorder.status = "loading";
  health.whisper.ok = false;
  assert.deepEqual(await check(), [false, "error", "error"]);
  health.recorder.status = "ok";
  health.whisper.ok = true;
  assert.deepEqual(await check(), [true, "ready", "ready"]);
});

test("Matrix calling is ready only when the homeserver checks identities", async t => {
  const { request, health } = await setup(t);
  for (const [status, expected] of [[403, "attention"], [404, "attention"], [200, "attention"], [401, "ready"]] as const) {
    health.identity = status;
    const { checks }: CallSetupStatus = await (await request("/api/calls/setup-status")).json();
    assert.equal(checks.find(c => c.id === "matrix")?.status, expected, String(status));
  }
});

test("self-test reports a failed recorder without exposing its response", async t => {
  const { request } = await setup(t, { matrixHomeserverUrl: undefined }, true);
  const result: CallSelfTestResult = await (await request("/api/calls/self-test", owner, {})).json();
  assert.equal(result.ok, false);
  assert.equal(result.checks.find(c => c.id === "recorder")?.status, "error");
  assert.equal(result.checks.find(c => c.id === "matrix")?.status, "optional");
  assert.doesNotMatch(JSON.stringify(result), /private|recorder-test|test-secret/);
});

test("hourly cleanup honors retention enabled after startup", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { hub, close } = await setup(t);
  const service = hub.calls!.service;
  async function seed(days: number) {
    const { id } = service.store.createCall({ sourceId: "webrtc", externalId: "room", direction: "incoming", contact: "A" });
    service.store.transition(id, "active");
    service.store.transition(id, "completed");
    service.store.db.prepare("UPDATE calls SET endedAt=? WHERE id=?").run(Date.now() - days * 86400000, id);
    service.store.saveTracks(id, [{ name: "call.ogg", size: 4, speaker: null, startedAtMs: 0 }]);
    const dir = join(service.mediaDir!, id);
    await mkdir(dir);
    const file = join(dir, "call.ogg");
    await writeFile(file, "OggS");
    return file;
  }
  const old = await seed(2);
  const recent = await seed(0);
  service.updateSettings({ retentionDays: 1 });
  t.mock.timers.tick(3600000);
  await close();
  await assert.rejects(readFile(old), { code: "ENOENT" });
  assert.equal(await readFile(recent, "utf8"), "OggS");
});

test("dedicated calls client credential grants only call routes and blocks messaging, ingest and policy writes", async t => {
  const clientCred = ["calls", "client", "cred", "scoped"].join("-");
  const { baseUrl, request } = await setup(t, { clientToken: clientCred });

  assert.equal((await request("/api/calls/setup-status", clientCred)).status, 200);
  assert.equal((await request("/api/calls/devices", clientCred, {
    id: "ios-1", kind: "apns-voip", token: "deadbeef",
  })).status, 201);
  const dialRes = await request("/api/calls/dial", clientCred, { sourceId: "webrtc", contact: "room-mobile" });
  assert.equal(dialRes.status, 201);
  const { id } = await dialRes.json();
  const joinRes = await request(`/api/calls/${id}/join`, clientCred, { clientId: "ios-1" });
  assert.equal(joinRes.status, 200);
  assert.equal((await joinRes.json()).identity, "calls-client:ios-1");
  assert.equal((await request(`/api/calls/${id}/hangup`, clientCred, {})).status, 200);

  assert.equal((await request("/api/threads", clientCred)).status, 401);
  assert.equal((await request("/api/messages/prepare", clientCred, {})).status, 401);
  assert.equal((await request(`/api/calls/${id}/recording-status`, clientCred, { status: "recording" })).status, 401);
  const patchRes = await fetch(baseUrl + "/api/calls/settings", {
    method: "PATCH",
    headers: { authorization: "Bearer " + clientCred, "content-type": "application/json" },
    body: JSON.stringify({ autoRecord: false }),
  });
  assert.equal(patchRes.status, 401);

  await assert.rejects(() => setup(t, { clientToken: owner }),
    /dedicated calls client credential/);
  await assert.rejects(() => setup(t, { clientToken: key }),
    /dedicated calls client credential/);
});

test("the calls app can list and name the people in your WhatsApp chats, without their numbers", async t => {
  const clientCred = ["calls", "client", "cred", "contacts"].join("-");
  const { hub, request } = await setup(t, { clientToken: clientCred });
  const chat = (id: string, title: string, handles: string[], ts: number, isGroup = false) => hub.ingestInboundEvent({
    kind: "message.upserted",
    channel: "whatsapp", accountId: "default",
    thread: { externalId: id, accountId: "default", title, isGroup, participantHandles: handles },
    message: { channel: "whatsapp", externalId: "$" + id, sender: title, senderId: handles[0]!, isFromMe: false, ts,
      text: "Hi", edits: [], deleted: false, reactions: [], attachments: [], truncated: false },
  });
  const now = Date.now();
  chat("!jose:example.test", "José Núñez (WA)", ["@whatsapp_lid-7:example.test", "7@lid"], now - 3000);
  chat("!ann:example.test", "Ann (WA)", ["@whatsapp_15550100:example.test", "15550100@s.whatsapp.net"], now - 1000);
  chat("!team:example.test", "Team", ["@whatsapp_1:example.test", "9@g.us"], now, true);
  chat("!self:example.test", "You (WA)", ["15550199@s.whatsapp.net"], now);
  chat("!bot:example.test", "Helper (WA)", ["@whatsapp_bot-1:example.test", "1@bot"], now);

  const search = async (query: string) => {
    const response = await request("/api/calls/contacts" + query, clientCred);
    assert.equal(response.status, 200);
    return await response.json() as { id: string; name: string }[];
  };
  assert.deepEqual(await search(""), [
    { id: "!ann:example.test", name: "Ann", sourceId: "matrix-rtc", lastMessageAt: now - 1000 },
    { id: "!jose:example.test", name: "José Núñez", sourceId: "matrix-rtc", lastMessageAt: now - 3000 },
  ]);
  assert.deepEqual((await search("?limit=1")).map(c => c.name), ["Ann"]);
  assert.deepEqual((await search("?q=nunez")).map(c => c.name), ["José Núñez"]);
  assert.deepEqual((await search("?q=" + encodeURIComponent("+1 555-0100"))).map(c => c.name), ["Ann"]);
  assert.deepEqual(await search("?q=zzz"), []);
  assert.equal((await request("/api/calls/contacts?limit=51", clientCred)).status, 400);
  assert.equal((await request("/api/calls/contacts", key)).status, 401);

  const group = await request("/api/calls/dial", clientCred, { sourceId: "matrix-rtc", contact: "!team:example.test" });
  assert.equal(group.status, 400);

  await hub.calls!.service.handleMatrixEvent({ type: "org.matrix.msc4075.rtc.notification", event_id: "$ring",
    sender: "@whatsapp_15550100:example.test", room_id: "!ann:example.test", content: { notification_type: "ring" } });
  const [call] = await (await request("/api/calls", clientCred)).json();
  assert.deepEqual([call.direction, call.contactName], ["incoming", "Ann"]);
});
