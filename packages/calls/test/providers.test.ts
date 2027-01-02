import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import { ApnsVoipNotifier, CallsStore, LiveKitMediaEngine, MatrixRtcCallSource,
  PerTrackWhisperTranscriber, WebhookCallNotifier, type ApnsRequest } from "../src/index.ts";
import { credentials, decode, livekit, ring, webhookToken } from "./fixtures.ts";

test("LiveKit participant token has a scoped five minute grant and valid HS256 signature", () => {
  const token = livekit().mintParticipantToken({ room: "r", identity: "bob", canPublish: false,
    hidden: true, recorder: true });
  const [header, payload, signature] = token.split(".");
  assert.equal(signature, createHmac("sha256", credentials.apiSecret)
    .update(header + "." + payload).digest("base64url"));
  assert.equal(decode(token, 0).alg, "HS256");
  const claims = decode(token);
  assert.equal(claims.iss, credentials.apiKey);
  assert.equal(claims.sub, "bob");
  assert.equal(claims.exp - claims.nbf, 300);
  assert.deepEqual(claims.video, { room: "r", roomJoin: true, hidden: true,
    canPublish: false, canSubscribe: true, recorder: true });
});

test("LiveKit validates raw bytes, JWT credentials, time window and algorithm", () => {
  const media = livekit();
  const event = { id: "evt", event: "room_finished", room: { name: "r" } };
  const body = JSON.stringify(event, null, 2);
  const bytes = Buffer.from(body);
  const token = webhookToken(body);
  assert.deepEqual(media.verifyWebhook(bytes, token), event);
  assert.deepEqual(media.verifyWebhook(bytes, "Bearer " + token), event);
  for (const invalid of ["", token.slice(0, -1), token + ".extra", webhookToken(body, { iss: "other" }),
    webhookToken(body, { exp: 1 }), webhookToken(body, { nbf: 9e9 }), webhookToken(body, {}, "none"),
    webhookToken(JSON.stringify(event)), webhookToken(body, { sha256: undefined })]) {
    assert.throws(() => media.verifyWebhook(bytes, invalid), { status: 401 });
  }
  assert.throws(() => media.verifyWebhook(Buffer.from("{}"), webhookToken("{}")), { status: 400 });
});

test("LiveKit Twirp methods use the correct service grants and payloads", async () => {
  const requests: unknown[] = [];
  const participants = [{ identity: "bob", sid: "1" }];
  const media = new LiveKitMediaEngine({ ...credentials, fetch: async (url, init) => {
    assert.equal(init?.method, "POST");
    const token = new Headers(init.headers).get("authorization")!.slice(7);
    requests.push([String(url), JSON.parse(String(init.body)), decode(token).video]);
    return Response.json({ participants });
  } });
  await media.createRoom("r");
  assert.deepEqual(await media.listParticipants("r"), participants);
  await media.endRoom("r");
  const path = "https://example.com/twirp/livekit.RoomService/";
  assert.deepEqual(requests, [
    [path + "CreateRoom", { name: "r" }, { roomCreate: true }],
    [path + "ListParticipants", { room: "r" }, { roomAdmin: true, room: "r" }],
    [path + "DeleteRoom", { room: "r" }, { roomCreate: true }],
  ]);
  const failing = new LiveKitMediaEngine({ ...credentials, fetch: async () => new Response(null, { status: 503 }) });
  await assert.rejects(failing.createRoom("r"), /503/);
});

test("MatrixRTC room-scoped calls, legacy invites, membership and hangup normalize consistently", () => {
  const source = new MatrixRtcCallSource("matrix");
  const normalize = (type: string, content: object) => source.normalize({
    type, content, event_id: "e1", sender: "alice", room_id: "room",
  });
  const notification = "org.matrix.msc4075.rtc.notification";
  assert.deepEqual(normalize(notification, { call_id: "", notification_type: "ring" }), ring);
  assert.deepEqual(normalize("org.matrix.msc4075.call.notify", { call_id: "wa1", notification_type: "ring" }),
    { ...ring, matrixCallId: "wa1" });
  assert.equal(normalize(notification, { notification_type: "notification" }), null);
  assert.deepEqual(normalize("m.call.invite", { call_id: "id" }), { ...ring, matrixCallId: "id" });
  assert.equal(normalize("m.call.member", { call_id: "", application: "m.call" })?.type, "answer");
  assert.deepEqual(normalize("m.call.member", { memberships: [{ application: "m.call", call_id: "id" }] }),
    { ...ring, type: "answer", matrixCallId: "id" });
  assert.equal(normalize("org.matrix.msc3401.call.member", { application: "m.call" })?.type, "answer");
  assert.equal(normalize("org.matrix.msc4143.rtc.member", { application: { type: "m.call" } })?.type, "answer");
  assert.equal(normalize("org.matrix.msc4143.rtc.member", {})?.type, "hangup");
  assert.equal(normalize("m.call.member", { memberships: [] })?.type, "hangup");
  assert.equal(normalize("org.matrix.msc4143.rtc.member", { sticky_key: "k", msc4354_sticky_key: "k" })?.type, "hangup");
  assert.deepEqual(normalize("io.commshub.call.answered", { call_id: "id" }), { ...ring, type: "pickup" });
  assert.equal(normalize("org.matrix.msc4310.rtc.decline", { call_id: "id" })?.type, "decline");
  assert.equal(normalize("m.call.hangup", { call_id: "id" })?.type, "hangup");
  assert.equal(normalize("m.call.hangup", { reason: "user_busy" })?.type, "decline");
  assert.equal(normalize("m.room.message", {}), null);
  assert.equal(source.normalize(null), null);
});

test("MatrixRTC signaling publishes MSC3401 membership on answer/dial, clears on hangup, and sends decline", async () => {
  const requests: Array<{ method: string; path: string; body: unknown; auth: string | null }> = [];
  let whoamiCount = 0;
  const source = new MatrixRtcCallSource("matrix-rtc", {
    homeserverUrl: "http://127.0.0.1:6167",
    accessToken: "mx-token-test",
    focusUrl: "https://core.example/livekit/jwt",
    fetch: async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const auth = new Headers(init?.headers).get("authorization");
      if (url.pathname === "/_matrix/client/v3/account/whoami") {
        whoamiCount += 1;
        return Response.json({ user_id: "@bryce:example.org" });
      }
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ method: init?.method ?? "GET", path: url.pathname, body, auth });
      return Response.json({ event_id: "$ev" + requests.length });
    },
  });

  await source.answer("!portal:example.org", "call-1");
  await source.hangup("!portal:example.org");
  await source.decline("!portal:example.org", "wa-call-9");
  const dialed = await source.dial("!portal:example.org", "call-2");
  assert.equal(dialed, "!portal:example.org");
  await assert.rejects(source.dial("not-a-room", "call-3"), /Matrix room ID/);
  assert.equal(whoamiCount, 1);

  const expectedStatePath = "/_matrix/client/v3/rooms/!portal%3Aexample.org/state/org.matrix.msc3401.call.member/_%40bryce%3Aexample.org_COMMSHUB_m.call";
  assert.equal(requests.length, 5);
  assert.equal(requests[0]?.method, "PUT");
  assert.equal(requests[0]?.path, expectedStatePath);
  assert.equal(requests[0]?.auth, "Bearer mx-token-test");
  assert.deepEqual(requests[0]?.body, {
    application: "m.call",
    call_id: "",
    scope: "m.room",
    device_id: "COMMSHUB",
    session_id: "call-1",
    "io.commshub.call.answer": true,
    lifetime: 14400000,
    foci_preferred: [{
      type: "livekit",
      livekit_alias: "!portal:example.org",
      livekit_service_url: "https://core.example/livekit/jwt",
    }],
  });
  assert.equal(requests[1]?.path, expectedStatePath);
  assert.deepEqual(requests[1]?.body, {});
  assert.match(requests[2]?.path ?? "", /^\/_matrix\/client\/v3\/rooms\/!portal%3Aexample\.org\/send\/org\.matrix\.msc4310\.rtc\.decline\/ch-/);
  assert.deepEqual(requests[2]?.body, { call_id: "wa-call-9" });
  assert.equal(requests[3]?.path, expectedStatePath);
  assert.deepEqual(requests[3]?.body, {});
  assert.equal(requests[4]?.path, expectedStatePath);
  assert.equal((requests[4]?.body as Record<string, unknown>).session_id, "call-2");
  assert.equal("io.commshub.call.answer" in (requests[4]?.body as object), false);
});

test("Whisper posts multipart per speaker, orders fractional timestamps and retains structured turns", async () => {
  const whisper = new PerTrackWhisperTranscriber({ endpoint: "https://example.com/transcribe", fetch: async (_, init) => {
    const data = init?.body;
    assert.ok(data instanceof FormData);
    assert.equal(data.get("response_format"), "verbose_json");
    assert.equal(data.get("model"), "whisper-1");
    assert.equal((data.get("file") as File).name, "remote.ogg");
    return Response.json({ segments: [
      { start: 62.9, end: 63, text: " Last" }, { start: 0.1, end: 1, text: "First" },
    ] });
  } });
  const remote = await whisper.transcribeTrack({ name: "remote.ogg", speaker: "alice", audio: new Blob() });
  const transcript = whisper.mergeSpeakerTranscripts([remote, {
    speaker: "bob", segments: [{ start: 62.2, end: 62.8, text: "Middle" }],
  }]);
  assert.equal(transcript.text, "[00:00] alice: First\n[01:02] bob: Middle\n[01:02] alice: Last");
  assert.deepEqual(transcript.turns[1], { speaker: "bob", start: 62.2, end: 62.8, text: "Middle" });
});

test("Whisper handles plain text, rejects bad timestamps and never transcribes the mix", async () => {
  const replies = [{ text: " hello " }, { segments: [{ start: -1, end: 0, text: "bad" }] }];
  const whisper = new PerTrackWhisperTranscriber({ endpoint: "https://example.com",
    fetch: async () => Response.json(replies.shift()) });
  const track = { name: "local.ogg", speaker: "bob", audio: new Blob() } as const;
  const result = await whisper.transcribeTrack(track);
  assert.equal(whisper.mergeSpeakerTranscripts([result]).text, "[00:00] bob: hello");
  await assert.rejects(whisper.transcribeTrack(track), /Invalid/);
  await assert.rejects(whisper.transcribeTrack({ ...track, name: "call.ogg" }), /speaker/);
});

test("APNs signs ES256 directly, reuses tokens for 50 minutes and deactivates 410 devices", async t => {
  const devices = new CallsStore();
  t.after(() => devices.db.close());
  const call = devices.createCall({ ...ring, direction: "incoming" });
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  let now = 10000000;
  const requests: ApnsRequest[] = [];
  devices.registerDevice({ id: "d", kind: "apns-voip", token: "abcd" });
  const notifier = new ApnsVoipNotifier({ devices, sandbox: true, teamId: "team", keyId: "key",
    privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    bundleId: "com.example", now: () => now, transport: async request => {
      requests.push(request);
      return requests.length === 3 ? { status: 410, reason: "Unregistered" } : { status: 200 };
    } });
  await notifier.notifyIncomingCall(call);
  now += 2999000;
  await notifier.notifyCallEnded(call);
  now += 1000;
  await notifier.notifyIncomingCall(call);
  assert.deepEqual(devices.listDevices("apns-voip"), []);
  const [first, second, third] = requests;
  assert.ok(first && second && third);
  assert.equal(first.origin, "https://api.sandbox.push.apple.com");
  const authorization = first.headers.authorization!;
  assert.equal(authorization, second.headers.authorization);
  assert.notEqual(authorization, third.headers.authorization);
  const token = authorization.slice(7);
  const [header, claims, signature] = token.split(".");
  assert.deepEqual(decode(token, 0), { alg: "ES256", kid: "key" });
  assert.deepEqual(decode(token), { iss: "team", iat: 10000 });
  assert.ok(verify("sha256", Buffer.from(header + "." + claims),
    { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature!, "base64url")));
  assert.deepEqual(first.headers, { ":method": "POST", ":path": "/3/device/abcd", authorization,
    "apns-topic": "com.example.voip", "apns-push-type": "voip", "apns-priority": "10", "apns-expiration": "0" });
});

test("an iPhone hears about an ended call only if it can still be ringing", async t => {
  const store = new CallsStore();
  t.after(() => store.db.close());
  store.registerDevice({ id: "d", kind: "apns-voip", token: "abcd" });
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const sent: string[] = [];
  const notifier = new ApnsVoipNotifier({ devices: store, teamId: "team", keyId: "key", bundleId: "com.example",
    privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    transport: async ({ body }) => { sent.push(JSON.parse(body).event); return { status: 200 }; } });
  const call = store.createCall({ ...ring, direction: "incoming" });
  // iOS shows every push as an incoming call, so each of these would ring the phone for nothing.
  for (const state of ["missed", "failed", "completed"] as const) {
    await notifier.notifyCallEnded({ ...call, direction: "outgoing", state });
  }
  for (const state of ["completed", "declined"] as const) await notifier.notifyCallEnded({ ...call, state });
  assert.deepEqual(sent, []);
  await notifier.notifyCallEnded({ ...call, state: "missed" });
  assert.deepEqual(sent, ["ended"]);
});

test("signed webhook and ntfy use exact outgoing bytes", async t => {
  const store = new CallsStore();
  t.after(() => store.db.close());
  const call = store.createCall({ ...ring, direction: "incoming" });
  for (const kind of ["ntfy", "webhook"] as const) {
    const notifier = new WebhookCallNotifier({ kind, url: "https://example.com", secret: "key",
      fetch: async (_, init) => {
        const body = String(init?.body);
        const signature = createHmac("sha256", "key").update(body).digest("hex");
        assert.equal(new Headers(init?.headers).get("x-call-signature"), "sha256=" + signature);
        if (kind === "ntfy") assert.match(body, /Incoming call/);
        else assert.equal(JSON.parse(body).callId, call.id);
        return new Response();
      } });
    await notifier.notifyIncomingCall(call);
  }
});
