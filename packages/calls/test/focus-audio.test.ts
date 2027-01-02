import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rename, rm, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CallsService, CallsStore, createCallsRouter, MatrixRtcCallSource, MatrixRtcJwtFocus,
  PerTrackWhisperTranscriber, type CallScope } from "../src/index.ts";
import { credentials, decode, form, livekit, ring } from "./fixtures.ts";

async function setup(t: TestContext, maxRecordingBytes?: number) {
  const mediaDir = await mkdtemp(join(tmpdir(), "calls-"));
  const store = new CallsStore();
  const media = livekit();
  const transcriber = new PerTrackWhisperTranscriber({ endpoint: "https://example.test",
    fetch: async () => Response.json({ segments: [{ start: 0, end: 1, text: "hello" }] }) });
  const service = new CallsService({ sources: [new MatrixRtcCallSource()], mediaDir, maxRecordingBytes, store, media, transcriber });
  const requests: string[] = [];
  const focus = new MatrixRtcJwtFocus({
    matrixHomeservers: { "example.test": "https://matrix.test" }, serviceToken: "bot",
    publicLiveKitUrl: credentials.url, media, calls: service,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push(url.href);
      assert.equal(init?.redirect, "error");
      assert.equal(url.origin, "https://matrix.test");
      const auth = new Headers(init?.headers).get("authorization");
      if (url.pathname === "/_matrix/federation/v1/openid/userinfo") {
        assert.equal(auth, null);
        const token = url.searchParams.get("access_token");
        if (token === "bad") return Response.json({}, { status: 401 });
        return Response.json({ sub: token === "foreign" ? "@a:other.test" : "@a:example.test" });
      }
      assert.equal(auth, "Bearer bot");
      return Response.json({ joined: url.pathname === "/_matrix/client/v3/rooms/!room%3Aexample.test/joined_members"
        ? { "@a:example.test": {} } : {} });
    },
  });
  const router = createCallsRouter(service, req => req.headers.authorization
    ? { identity: "user", scopes: [req.headers.authorization as CallScope] } : null, focus);
  const server = createServer(async (req, res) => {
    if (!await router(req, res)) res.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    store.db.close();
    await rm(mediaDir, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const request = (path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    fetch("http://127.0.0.1:" + address.port + path, { method: body ? "POST" : "GET", headers, body });
  return { request, requests, service, mediaDir };
}

const openid = { access_token: "abc+&", matrix_server_name: "example.test" };
const input = { room: "!room:example.test", openid_token: openid, device_id: "DEVICE" };

test("focus rejects unknown servers before fetch, forged identities, bad OpenID and nonmembers", async t => {
  const { request, requests, service } = await setup(t);
  const post = (values: object) => request("/livekit/jwt/sfu/get", {}, JSON.stringify({ ...input, ...values }));
  for (const server of ["http://localhost", "constructor", "__proto__"]) {
    assert.equal((await post({ openid_token: { ...openid, matrix_server_name: server } })).status, 403);
  }
  assert.equal(requests.length, 0);
  for (const access_token of ["bad", "foreign"]) {
    assert.equal((await post({ openid_token: { ...openid, access_token } })).status, 401);
  }
  assert.equal((await post({ member: { claimed_user_id: "@b:example.test" } })).status, 403);
  assert.equal((await post({ room: "!other" })).status, 403);
  assert.equal(service.store.listCalls().length, 0);
});

test("both focus mounts issue room-scoped tokens for verified members only", async t => {
  const { request, requests, service } = await setup(t);
  for (const base of ["/livekit/jwt", "/api/calls/matrix-rtc"]) {
    assert.equal((await request(base + "/healthz")).status, 200);
    const res = await request(base + "/sfu/get", {}, JSON.stringify(input));
    assert.equal(res.status, 200);
    const { url, jwt } = await res.json();
    assert.equal(url, credentials.url);
    const claims = decode(jwt);
    assert.equal(claims.sub, "@a:example.test:DEVICE");
    assert.equal(claims.iss, credentials.apiKey);
    assert.equal(claims.video.roomJoin, true);
    assert.equal(claims.video.recorder, false);
    assert.equal(claims.video.room, service.store.listCalls()[0]?.id);
    assert.equal(new URL(requests[0]!).searchParams.get("access_token"), openid.access_token);
    const member = { id: "m", claimed_user_id: "@a:example.test", claimed_device_id: "DEVICE" };
    const alt = await request(base + "/sfu/get", {}, JSON.stringify({
      member, room_id: input.room, slot_id: "m.call#ROOM", openid_token: openid,
    }));
    assert.equal(decode((await alt.json()).jwt).video.room, claims.video.room);
  }
  assert.equal(service.store.listCalls().length, 1);
});

const read = { authorization: "calls:read" };
test("stored mix and tracks require read scope, stream exact ranges and reject traversal", async t => {
  const { request, service, mediaDir } = await setup(t);
  const call = (await service.handleEvent(ring))!;
  const path = "/api/calls/" + call.id;
  await service.join(call.id, "user", true);
  assert.equal((await request(path + "/recordings", { authorization: "calls:ingest" }, form())).status, 200);
  const detail = await (await request(path, read)).json();
  assert.equal(detail.audioUrl, path + "/audio");
  assert.equal(detail.tracks.length, 3);
  for (const { name, audioUrl } of [...detail.tracks, { name: "call.ogg", audioUrl: detail.audioUrl }]) {
    assert.equal((await request(audioUrl)).status, 401);
    assert.equal((await request(audioUrl, { authorization: "calls:join" })).status, 403);
    const full = await request(audioUrl, read);
    const expected = "OggS" + name;
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("content-type"), "audio/ogg");
    assert.equal(full.headers.get("content-length"), String(expected.length));
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.equal(await full.text(), expected);
    for (const [range, start, end] of [["0-3", 0, 3], ["4-", 4, expected.length - 1],
      ["-2", expected.length - 2, expected.length - 1], ["1-999", 1, expected.length - 1]] as const) {
      const partial = await request(audioUrl, { ...read, range: "bytes=" + range });
      assert.equal(partial.status, 206);
      assert.equal(partial.headers.get("content-range"), `bytes ${start}-${end}/${expected.length}`);
      assert.equal(partial.headers.get("content-length"), String(end - start + 1));
      assert.equal(await partial.text(), expected.slice(start, end + 1));
    }
    for (const range of ["bytes=999-", "bytes=-0", "bytes=3-2", "bytes=1-2,3-4", "bad"]) {
      const invalid = await request(audioUrl, { ...read, range });
      assert.equal(invalid.status, 416);
      assert.equal(invalid.headers.get("content-range"), "bytes */" + expected.length);
    }
  }
  for (const suffix of ["/tracks/..%2fcall.ogg/audio", "/tracks/unknown/audio", "/audio/extra"]) {
    assert.equal((await request(path + suffix, read)).status, 404);
  }
  const dir = join(mediaDir, call.id);
  await rename(dir, dir + "-moved");
  await symlink(dir + "-moved", dir);
  assert.equal((await request(detail.audioUrl, read)).status, 404);
});

test("upload limit rejects oversize recordings before ending the call", async t => {
  const { service, request } = await setup(t, 12);
  const { id } = (await service.handleEvent(ring))!;
  await service.join(id, "user", true);
  const res = await request("/api/calls/" + id + "/recordings", { authorization: "calls:ingest" }, form());
  assert.equal(res.status, 413);
  await assert.rejects(service.ingest(id, form()), { status: 413 });
  assert.equal(service.store.requireCall(id).endedAt, null);
});

test("native recorder metadata associates speaker files, offsets and mix with the correct call", async t => {
  const { service } = await setup(t);
  const { id } = (await service.handleEvent(ring))!;
  await service.join(id, "user", true);
  const data = new FormData();
  const tracks = ["late", "early"].map((label, index) => {
    const file = label + ".ogg";
    data.append("tracks", new Blob(["OggS" + label]), file);
    return { label, identity: label, file, startedAtMs: index ? 100 : 2100 };
  });
  data.set("mix", new Blob(["OggSmix"]), "call.ogg");
  data.set("metadata", JSON.stringify({ callId: "other", roomName: id, tracks }));
  await assert.rejects(service.ingest(id, data), { status: 400 });
  data.set("metadata", JSON.stringify({ callId: id, roomName: id, tracks }));
  const call = await service.ingest(id, data);
  assert.deepEqual(call.transcript?.turns.map(turn => [turn.speaker, turn.start]), [["early", 0.1], ["late", 2.1]]);
});

test("custom membership checks fail closed and unlinked grants isolate MatrixRTC slots", async () => {
  const options = {
    matrixHomeservers: { "example.test": "https://matrix.test" }, media: livekit(),
    publicLiveKitUrl: credentials.url, fetch: async () => Response.json({ sub: "@a:example.test" }),
  };
  await assert.rejects(new MatrixRtcJwtFocus(options).issue(input), { status: 403 });
  const denied = new MatrixRtcJwtFocus({ ...options, membershipChecker: async () => { throw new Error("offline"); } });
  await assert.rejects(denied.issue(input), /offline/);
  const focus = new MatrixRtcJwtFocus({ ...options, membershipChecker: (room, user, server) =>
    room === input.room && user === "@a:example.test" && server === "example.test" });
  const first = decode((await focus.issue(input)).jwt).video.room;
  assert.equal(first, decode((await focus.issue({ ...input, slot_id: "m.call#room" })).jwt).video.room);
  assert.notEqual(first, decode((await focus.issue({ ...input, slot_id: "m.call#other" })).jwt).video.room);
});

test("delivery resumes across a crash between audio rename and the database checkpoint", async t => {
  const { service, mediaDir } = await setup(t);
  const { id } = (await service.handleEvent(ring))!;
  await service.join(id, "speaker", true);
  const { db } = service.store;
  db.exec("CREATE TRIGGER interrupt BEFORE INSERT ON call_tracks BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  await assert.rejects(service.deliverRecording(id, form()), /interrupted/);
  db.exec("DROP TRIGGER interrupt");
  const changed = form();
  changed.set("call.ogg", new Blob(["OggSfake.ogg"]));
  await assert.rejects(service.deliverRecording(id, changed), { status: 409 });
  assert.equal(service.store.requireCall(id).endedAt, null);
  await service.hangup(id);
  assert.equal((await service.deliverRecording(id, form())).state, "completed");
  assert.equal(await readFile(join(mediaDir, id, "call.ogg"), "utf8"), "OggScall.ogg");
});

function matrixEvent(event_id: string, type: string, call_id?: string, slot_id?: string) {
  return { event_id, type, room_id: input.room, sender: "@a:example.test",
    content: { call_id, slot_id, notification_type: "ring" } };
}

const notification = "org.matrix.msc4075.rtc.notification";

test("focus call ignores mismatched hangups both before and after the synced ring", async t => {
  const { request, service } = await setup(t);
  const grant = await request("/livekit/jwt/sfu/get", {}, JSON.stringify(input));
  const id = decode((await grant.json()).jwt).video.room;
  await service.handleMatrixEvent(matrixEvent("early", "m.call.hangup", "other"));
  assert.equal(service.store.requireCall(id).state, "ringing");
  const synced = await service.handleMatrixEvent(matrixEvent("ring", notification, "current"));
  assert.equal(synced?.id, id);
  assert.equal(synced?.matrixCallId, "current");
  await service.join(id, "speaker");
  await service.handleMatrixEvent(matrixEvent("late", "m.call.hangup", "other"));
  assert.equal(service.store.requireCall(id).state, "active");
  await service.handleMatrixEvent(matrixEvent("end", "m.call.hangup", "current"));
  assert.equal(service.store.requireCall(id).state, "completed");
});

test("overlapping Matrix rings cancel independently and ambiguous cancellation is ignored", async t => {
  const { service } = await setup(t);
  const first = (await service.handleMatrixEvent(matrixEvent("one", notification, "first")))!;
  const second = (await service.handleMatrixEvent(matrixEvent("two", notification, "second")))!;
  assert.notEqual(first.id, second.id);
  assert.equal((await service.handleMatrixEvent(matrixEvent("repeat", notification, "second")))?.id, second.id);
  await service.handleMatrixEvent(matrixEvent("ambiguous", "m.call.hangup"));
  assert.equal(service.store.requireCall(first.id).state, "ringing");
  assert.equal(service.store.requireCall(second.id).state, "ringing");
  await service.handleMatrixEvent(matrixEvent("end", "m.call.hangup", "second"));
  assert.equal(service.store.requireCall(second.id).state, "missed");
  assert.equal(service.store.requireCall(first.id).state, "ringing");
  assert.equal(service.store.listCalls().length, 2);
});

test("replaying an ignored ambiguous Matrix cancellation does not end a surviving active call", async t => {
  const requests: string[] = [];
  const service = new CallsService({
    store: new CallsStore(), media: livekit(requests), sources: [new MatrixRtcCallSource()],
  });
  t.after(() => service.store.db.close());
  const active = (await service.handleMatrixEvent(matrixEvent("one", notification, "first")))!;
  await service.join(active.id, "speaker");
  const ringing = (await service.handleMatrixEvent(matrixEvent("two", notification, "second")))!;
  const ambiguous = {
    event_id: "ambiguous-member-leave", type: "m.call.member",
    room_id: input.room, sender: "@a:example.test", content: { memberships: [] },
  };
  await service.handleMatrixEvent(ambiguous);
  await service.handleMatrixEvent(matrixEvent("end-second", "m.call.hangup", "second"));
  assert.equal(service.store.requireCall(active.id).state, "active");
  assert.equal(service.store.requireCall(ringing.id).state, "missed");
  await service.handleMatrixEvent(ambiguous);
  await service.handleMatrixEvent(matrixEvent("end-second", "m.call.hangup", "second"));
  assert.equal(service.store.requireCall(active.id).state, "active");
  assert.equal(service.store.requireCall(active.id).endedAt, null);
  assert.deepEqual(requests.map(url => url.split("/").pop()), ["CreateRoom"]);
});

test("replaying an unkeyed cancellation queued behind decline does not end a later active call", async t => {
  const requests: string[] = [];
  const service = new CallsService({
    store: new CallsStore(), media: livekit(requests), sources: [new MatrixRtcCallSource()],
  });
  t.after(() => service.store.db.close());
  const first = (await service.handleMatrixEvent(matrixEvent("ring-a", notification, "call-a")))!;
  const leave = {
    event_id: "queued-member-leave", type: "m.call.member",
    room_id: input.room, sender: "@a:example.test", content: { memberships: [] },
  };
  await Promise.all([service.decline(first.id), service.handleMatrixEvent(leave)]);
  assert.equal(service.store.requireCall(first.id).state, "declined");
  const second = (await service.handleMatrixEvent(matrixEvent("ring-b", notification, "call-b")))!;
  await service.join(second.id, "speaker");
  await service.handleMatrixEvent(leave);
  assert.equal(service.store.requireCall(second.id).state, "active");
  assert.equal(service.store.requireCall(second.id).endedAt, null);
  assert.deepEqual(requests.map(url => url.split("/").pop()), ["CreateRoom"]);
});

test("focus and sync use one call for a custom MatrixRTC slot", async t => {
  const { request, service } = await setup(t);
  const slot = "m.call#custom";
  const grant = await request("/livekit/jwt/sfu/get", {}, JSON.stringify({ ...input, slot_id: slot }));
  const id = decode((await grant.json()).jwt).video.room;
  const synced = await service.handleMatrixEvent(matrixEvent("ring", notification, "current", slot));
  assert.equal(synced?.id, id);
  assert.equal(service.store.listCalls().length, 1);
  await service.handleMatrixEvent(matrixEvent("wrong-slot", "m.call.hangup", "current"));
  assert.equal(service.store.requireCall(id).state, "ringing");
  await service.handleMatrixEvent(matrixEvent("right-slot", "m.call.hangup", "current", slot));
  assert.equal(service.store.requireCall(id).state, "missed");
});

test("join answers incoming MatrixRTC call via source.answer, hangup clears membership, and decline signals decline", async t => {
  const requests: string[] = [];
  const matrixCalls: string[] = [];
  const source = new MatrixRtcCallSource("matrix-rtc", {
    homeserverUrl: "http://127.0.0.1:6167",
    accessToken: "mx-service-tok",
    focusUrl: "https://core.example/livekit/jwt",
    fetch: async (target, init) => {
      const url = new URL(typeof target === "string" ? target : target instanceof URL ? target.toString() : target.url);
      if (url.pathname === "/_matrix/client/v3/account/whoami") {
        return Response.json({ user_id: "@owner:example.test" });
      }
      matrixCalls.push((init?.method ?? "GET") + " " + url.pathname + " " + String(init?.body ?? ""));
      return Response.json({ event_id: "$mx" + matrixCalls.length });
    },
  });
  const service = new CallsService({
    store: new CallsStore(), media: livekit(requests), sources: [source],
  });
  t.after(() => service.store.db.close());

  const incoming = (await service.handleMatrixEvent(matrixEvent("ring-1", notification, "wa-1")))!;
  await service.join(incoming.id, "owner");
  await service.hangup(incoming.id);

  const second = (await service.handleMatrixEvent(matrixEvent("ring-2", notification, "wa-2")))!;
  await service.decline(second.id);

  assert.equal(matrixCalls.length, 3);
  assert.match(matrixCalls[0]!, /^PUT \/_matrix\/client\/v3\/rooms\/!room%3Aexample\.test\/state\/org\.matrix\.msc3401\.call\.member\/_%40owner%3Aexample\.test_COMMSHUB_m\.call /);
  assert.match(matrixCalls[0]!, /"application":"m\.call"/);
  assert.match(matrixCalls[1]!, /^PUT \/_matrix\/client\/v3\/rooms\/!room%3Aexample\.test\/state\/org\.matrix\.msc3401\.call\.member\/_%40owner%3Aexample\.test_COMMSHUB_m\.call \{\}$/);
  assert.match(matrixCalls[2]!, /^PUT \/_matrix\/client\/v3\/rooms\/!room%3Aexample\.test\/send\/org\.matrix\.msc4310\.rtc\.decline\/ch-/);
  assert.match(matrixCalls[2]!, /"call_id":"wa-2"/);
});
