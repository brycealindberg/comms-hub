import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { CallsService, CallsStore, MatrixRtcCallSource, type CallsOptions } from "../src/index.ts";
import { livekit } from "./fixtures.ts";

const room = "!alice:example.test";
const me = "@me:example.test";
const ghost = "@whatsapp_1:example.test";
const bot = "@whatsappbot:example.test";
const member = "org.matrix.msc3401.call.member";
const ownKey = `_${me}_COMMSHUB_m.call`;

/** A hub whose Matrix server and recorder only write down what they were asked to do. */
function setup(t: TestContext, options: Partial<CallsOptions> = {}, matrix: { status: number } = { status: 200 }) {
  const store = new CallsStore();
  t.after(() => store.db.close());
  const log: string[] = [];
  const source = new MatrixRtcCallSource("matrix-rtc", {
    homeserverUrl: "https://matrix.test", accessToken: "token", focusUrl: "https://hub.test/livekit/jwt",
    fetch: async (input, init) => {
      if (String(input).endsWith("/whoami")) return Response.json({ user_id: me });
      log.push(String(init?.body) === "{}" ? "leave" : "join");
      return Response.json({}, { status: matrix.status });
    },
  });
  const service = new CallsService({
    store, media: livekit(), sources: [source], autoRecordDefault: true, consent: { mode: "beep" },
    recorder: {
      async startRecording(_call, notice) { log.push("record:" + notice); },
      async stopRecording() { log.push("stop"); },
      async parseRecordingIngest() { return []; },
    },
    ...options,
  });
  let events = 0;
  const receive = (type: string, sender = ghost, content: object = {}, extra: object = {}) =>
    service.handleMatrixEvent({ type, sender, content, room_id: room, event_id: "$" + ++events,
      origin_server_ts: Date.now(), ...extra });
  return { service, store, log, receive };
}

test("a dialed call rings until the other person answers, and only then records", async t => {
  const { service, store, log, receive } = setup(t);
  const call = await service.dial("matrix-rtc", room);
  assert.deepEqual([call.direction, call.state, call.externalId], ["outgoing", "ringing", room]);
  assert.deepEqual(log, ["leave", "join"]);
  assert.equal((await service.join(call.id, "phone")).call.state, "ringing");
  const admitted = await service.admitMatrixParticipant(room, ghost);
  assert.deepEqual([admitted?.id, admitted?.contact], [call.id, ghost]);
  await receive(member, ghost, { application: "m.call", call_id: "" });
  assert.equal(store.requireCall(call.id).state, "ringing");
  assert.equal(log.includes("record:beep"), false);
  await receive("io.commshub.call.answered", ghost, { call_id: "WA1" });
  assert.equal(store.requireCall(call.id).state, "recording");
  await receive("io.commshub.call.answered", ghost, { call_id: "WA1" });
  assert.equal(log.filter(entry => entry === "record:beep").length, 1);
});

test("either side hanging up leaves the Matrix call, so the next dial can start", async t => {
  const { service, store, log, receive } = setup(t);
  for (const end of ["remote", "local"]) {
    const { id } = await service.dial("matrix-rtc", room);
    await service.admitMatrixParticipant(room, ghost);
    log.length = 0;
    if (end === "remote") await receive("org.matrix.msc4143.rtc.member", ghost, { sticky_key: "k", msc4354_sticky_key: "k" });
    else await service.hangup(id);
    assert.equal(store.requireCall(id).state, "missed");
    assert.deepEqual(log, ["leave"]);
  }
  assert.equal(store.listCalls().length, 2);
});

test("an unanswered call stops ringing the other phone", async t => {
  const { service, store, log } = setup(t);
  const { id } = await service.dial("matrix-rtc", room);
  log.length = 0;
  await service.expireRinging(Date.now() + 1);
  assert.equal(store.requireCall(id).state, "missed");
  assert.deepEqual(log, ["leave"]);
});

test("a bridge that joins after we hung up is refused instead of ringing us", async t => {
  const { service, store } = setup(t);
  const { id } = await service.dial("matrix-rtc", room);
  await service.hangup(id);
  assert.equal(await service.admitMatrixParticipant(room, ghost), undefined);
  assert.equal(store.listCalls().length, 1);
  store.db.prepare("UPDATE calls SET endedAt = endedAt - 61000").run();
  assert.equal((await service.admitMatrixParticipant(room, ghost))?.direction, "incoming");
});

test("only the bridge removing our own membership fails the call", async t => {
  const { service, store, receive } = setup(t);
  const { id } = await service.dial("matrix-rtc", room);
  await receive(member, bot, {}, { state_key: "_@other:example.test_X_m.call" });
  await receive(member, ghost, {}, { state_key: "" });
  await receive(member, bot, {}, { state_key: ownKey, origin_server_ts: Date.now() - 60000 });
  assert.equal(store.requireCall(id).state, "ringing");
  await receive(member, bot, {}, { state_key: ownKey });
  assert.equal(store.requireCall(id).state, "failed");
});

test("our own second Matrix app joining a dialed call is not taken for the other person", async t => {
  const { service, store } = setup(t);
  const { id } = await service.dial("matrix-rtc", room);
  await service.admitMatrixParticipant(room, me);
  assert.equal(store.requireCall(id).contact, room);
});

test("dialing is refused during another call and for groups, and a Matrix failure leaves nothing open", async t => {
  const matrix = { status: 200 };
  const { service, store } = setup(t, { directory: {
    list: () => [], find: (_source, id) => id === "!settings:example.test" ? undefined
      : { name: "Chat", callable: id !== "!group:example.test" },
  } }, matrix);
  await assert.rejects(service.dial("matrix-rtc", "!group:example.test"), { status: 400 });
  await assert.rejects(service.dial("matrix-rtc", "!settings:example.test"), { status: 400 });
  await assert.rejects(service.dial("matrix-rtc", "nobody"), { status: 400 });
  const { id } = await service.dial("matrix-rtc", room);
  await assert.rejects(service.dial("matrix-rtc", "!bob:example.test"), { status: 409 });
  await service.hangup(id);
  matrix.status = 403;
  await assert.rejects(service.dial("matrix-rtc", room), { status: 502 });
  assert.equal(store.hasOpenCall("matrix-rtc"), false);
  assert.equal(store.listCalls()[0]?.state, "failed");
});

test("recording asked for while ringing starts on answer, and a failed recorder keeps the call", async t => {
  const started: string[] = [];
  const { service, store, receive } = setup(t, { autoRecordDefault: false, recorder: {
    async startRecording({ id }) { started.push(id); throw new Error("down"); },
    async stopRecording() {}, async parseRecordingIngest() { return []; },
  } });
  const { id } = await service.dial("matrix-rtc", room);
  await service.join(id, "phone", true);
  await service.admitMatrixParticipant(room, ghost);
  assert.deepEqual(started, []);
  await receive("io.commshub.call.answered");
  assert.deepEqual(started, [id]);
  assert.equal(store.requireCall(id).state, "active");
});

const left = (device: string) => ["org.matrix.msc4143.rtc.member", ghost, { sticky_key: ghost + ":" + device }] as const;

test("an answer or hang-up that arrives before the bridge asks for audio still counts", async t => {
  const { service, store, receive } = setup(t);
  const first = await service.dial("matrix-rtc", room);
  await receive("io.commshub.call.answered", me, { device_id: "WA1" });
  assert.equal(store.requireCall(first.id).state, "ringing");
  await receive("io.commshub.call.answered", ghost, { device_id: "WA1" });
  assert.deepEqual([store.requireCall(first.id).state, store.requireCall(first.id).contact], ["recording", ghost]);
  await service.hangup(first.id);
  const second = await service.dial("matrix-rtc", room);
  await receive(...left("WA2"));
  assert.equal(store.requireCall(second.id).state, "missed");
});

test("late cleanup of the last call doesn't end a quick redial", async t => {
  const { service, store, receive } = setup(t);
  const first = await service.dial("matrix-rtc", room);
  await service.admitMatrixParticipant(room, ghost, "WA1");
  await service.hangup(first.id);
  const second = await service.dial("matrix-rtc", room);
  await receive(...left("WA1"));
  await service.admitMatrixParticipant(room, ghost, "WA2");
  await receive(...left("WA1"));
  await receive(member, ghost, {}, { type: "org.matrix.msc4143.rtc.member", state_key: ghost + "_WA1" });
  assert.equal(store.requireCall(second.id).state, "ringing");
  await receive(...left("WA2"));
  assert.equal(store.requireCall(second.id).state, "missed");
});

test("late cleanup of the last call doesn't end a new incoming call", async t => {
  const { service, store, receive } = setup(t);
  const first = await service.dial("matrix-rtc", room);
  await service.admitMatrixParticipant(room, ghost, "WA1");
  await service.hangup(first.id);
  await receive("org.matrix.msc4075.rtc.notification", ghost, { notification_type: "ring" });
  const incoming = store.openCalls("matrix-rtc", room)[0];
  assert.equal(incoming?.direction, "incoming");
  await receive(member, ghost, { sticky_key: ghost + ":WA1", msc4354_sticky_key: ghost + ":WA1" }, { state_key: "" });
  assert.equal(store.requireCall(incoming.id).state, "ringing");
  await receive(member, ghost, { sticky_key: ghost + ":WA2", msc4354_sticky_key: ghost + ":WA2" }, { state_key: "" });
  assert.equal(store.requireCall(incoming.id).state, "missed");
});

test("late cleanup of a declined or missed incoming call doesn't end a quick call back", async t => {
  const { service, store, receive } = setup(t);
  for (const [end, device] of [["declined", "WA1"], ["missed", "WA2"]] as const) {
    await receive("org.matrix.msc4075.rtc.notification", ghost, { notification_type: "ring" });
    const { id } = store.openCalls("matrix-rtc", room)[0]!;
    if (end === "declined") {
      await receive(member, ghost, { application: "m.call", call_id: "", device_id: device });
      await service.decline(id);
    } else await receive(...left(device));
    assert.equal(store.requireCall(id).state, end);
    const back = await service.dial("matrix-rtc", room);
    await receive(...left(device));
    assert.equal(store.requireCall(back.id).state, "ringing");
    await service.hangup(back.id);
  }
});

test("the last call's bridge can't take over a quick redial when it asks for audio late", async t => {
  const { service, store, receive } = setup(t);
  await service.dial("matrix-rtc", room);
  await receive(...left("WA1"));
  const { id } = await service.dial("matrix-rtc", room);
  assert.equal(await service.admitMatrixParticipant(room, ghost, "WA1"), undefined);
  assert.equal(store.requireCall(id).contact, room);
  assert.equal((await service.admitMatrixParticipant(room, ghost, "WA2"))?.id, id);
});

test("a declined call doesn't ring us when its bridge joins late", async t => {
  const { service, store, receive } = setup(t);
  await service.dial("matrix-rtc", room);
  await receive(...left("WA1"));
  assert.equal(await service.admitMatrixParticipant(room, ghost, "WA1"), undefined);
  assert.equal(store.listCalls().length, 1);
  assert.equal((await service.admitMatrixParticipant(room, ghost, "WA2"))?.direction, "incoming");
});

test("an old call's hang-up that waits behind the bridge joining is ignored", async t => {
  let mint = (_token: string) => {};
  const { service, store, receive } = setup(t, { media: Object.assign(livekit(), {
    mintParticipantToken: () => new Promise<string>(resolve => { mint = resolve; }) }) });
  const { id } = await service.dial("matrix-rtc", room);
  const joining = service.join(id, "phone");
  const admitting = service.admitMatrixParticipant(room, ghost, "WA2");
  await new Promise(resolve => setImmediate(resolve));
  const leaving = receive(...left("WA1"));
  mint("token");
  await Promise.all([joining, admitting, leaving]);
  await receive("io.commshub.call.answered", ghost, { device_id: "WA2" });
  assert.equal(store.requireCall(id).state, "recording");
});

test("a bridge that joins while we hang up is refused", async t => {
  const { service } = setup(t);
  const { id } = await service.dial("matrix-rtc", room);
  const [, admitted] = await Promise.all([service.hangup(id), service.admitMatrixParticipant(room, ghost, "WA1")]);
  assert.equal(admitted, undefined);
});

test("a call closes even when Matrix and LiveKit fail, so the next one can start", async t => {
  const matrix = { status: 200 };
  const errors: unknown[] = [];
  const media = livekit();
  media.endRoom = async () => { throw new Error("down"); };
  const { service, store, log } = setup(t, { media, onError: error => errors.push(error) }, matrix);
  const { id } = await service.dial("matrix-rtc", room);
  log.length = 0;
  matrix.status = 500;
  await service.hangup(id);
  assert.equal(store.requireCall(id).state, "missed");
  assert.deepEqual([log, errors.length], [["leave", "leave"], 3]);
  assert.equal(store.hasOpenCall("matrix-rtc"), false);
});

test("a failed Matrix identity lookup is tried again", async () => {
  let down = true;
  const source = new MatrixRtcCallSource("matrix-rtc", { homeserverUrl: "https://matrix.test", accessToken: "token",
    fetch: async () => { if (down) throw new Error("offline"); return Response.json({ user_id: me }); } });
  await assert.rejects(source.isSelf(me), /offline/);
  down = false;
  assert.equal(await source.isSelf(me), true);
});
