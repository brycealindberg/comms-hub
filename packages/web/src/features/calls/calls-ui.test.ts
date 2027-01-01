import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { EventEmitter } from "node:events";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

import { createDemoCallsApiClient, createHttpCallsApiClient } from "./api.ts";
import { createLiveKitCallRtcAdapter, type LiveKitSdkLike } from "./livekitAdapter.ts";
import { checkMicrophone, noticeSettings, testSetup, type CallSetup } from "./useCallSetup.ts";
import type { CallController } from "./useCallController.ts";
import type { CallSettings } from "./types.ts";
import { requestRecording } from "./recording.ts";
import { activeTurnIndex, formatCallTime, recordingTime, trackTime } from "./timing.ts";

test("clock truncates fractional seconds and handles unknown durations", () => {
  assert.equal(formatCallTime(-10), "00:00");
  assert.equal(formatCallTime(Infinity), "00:00");
  assert.equal(formatCallTime(65.93), "01:05");
  assert.equal(formatCallTime(3601), "01:00:01");
});

test("turn lookup uses millisecond boundaries and leaves silence unhighlighted", () => {
  const turns = [
    { start: 0.12, end: 1.2 },
    { start: 1.2, end: 1.8 },
    { start: 2.345, end: 3.456 },
  ];
  assert.equal(activeTurnIndex([], 0), -1);
  assert.deepEqual(
    [0, 0.12, 1.199, 1.2, 1.9, 2.345, 3.456].map((seconds) => activeTurnIndex(turns, seconds)),
    [-1, 0, 0, 1, -1, 2, -1],
  );
});

test("demo calls are isolated, deterministic, and publish state changes until unsubscribe", async () => {
  const client = createDemoCallsApiClient();
  const events: string[] = [];
  const stop = client.subscribeCallEvents((event) => events.push(event.type));
  const first = client.simulateRing();
  assert.equal(first.state, "ringing");
  await client.decline(first.id);
  assert.equal((await client.getCall(first.id)).state, "declined");
  await assert.rejects(client.join(first.id));
  const outgoing = await client.dial({ sourceId: "webrtc", contact: "Room" });
  const grant = await client.join(outgoing.id);
  assert.equal(grant.call.state, "recording");
  assert.equal(outgoing.state, "ringing");
  await client.hangup(outgoing.id);
  assert.equal((await client.listCalls())[0]?.state, "completed");
  stop();
  client.simulateRing();
  assert.deepEqual(events, ["ring", "ended", "updated", "ended"]);
  assert.deepEqual(createDemoCallsApiClient().simulateRing(), first);
});

test("demo speaker tracks have distinct samples on the same timeline", async () => {
  const client = createDemoCallsApiClient();
  const sample = (await client.listCalls())[0]!;
  const [mix, remote, local] = await Promise.all(
    sample.tracks!.map(async (track) => {
      const blob = await client.getTrack(sample.id, track.name);
      assert.equal(blob.type, "audio/wav");
      assert.equal(blob.size, track.size);
      return new Uint8Array(await blob.arrayBuffer());
    }),
  );
  assert.deepEqual(mix!.slice(44, 1000), remote!.slice(44, 1000));
  assert.ok(local!.slice(44, 1000).every((sample) => sample === 128));
  assert.notDeepEqual(remote!.slice(24044, 25000), local!.slice(24044, 25000));
});

test("HTTP uses the API prefix once, refreshes authorization and encodes IDs", async () => {
  const requests: string[] = [];
  const client = createHttpCallsApiClient({
    baseUrl: "https://hub.invalid/prefix/api/",
    getToken: async () => "sample-" + requests.length,
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer sample-" + requests.length);
      assert.equal(headers.get("accept"), "application/json");
      if (init?.method === "POST") assert.equal(headers.get("content-type"), "application/json");
      if (String(url).endsWith("/dial")) {
        assert.deepEqual(JSON.parse(String(init?.body)), { sourceId: "sip", contact: "desk" });
      }
      if (String(url).endsWith("/join")) {
        const joinBody = JSON.parse(String(init?.body)) as { clientId?: string };
        assert.match(joinBody.clientId ?? "", /^web-[a-z0-9-]+$/i);
      }
      requests.push(init?.method + " " + url);
      return Response.json([]);
    },
  });
  const id = "room/a ?";
  await client.listCalls();
  await client.dial({ sourceId: "sip", contact: "desk" });
  await client.getCall(id);
  await client.join(id);
  await client.decline(id);
  await client.hangup(id);
  const root = "https://hub.invalid/prefix/api/calls";
  const call = root + "/room%2Fa%20%3F";
  assert.deepEqual(requests, [
    "GET " + root,
    "POST " + root + "/dial",
    "GET " + call,
    "POST " + call + "/join",
    "POST " + call + "/decline",
    "POST " + call + "/hangup",
  ]);
});

test("unauthenticated requests omit the header and errors do not expose response bodies", async () => {
  const client = createHttpCallsApiClient({
    baseUrl: "",
    fetch: async (url, init) => {
      assert.equal(url, "/api/calls");
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      return new Response("private response", { status: 403 });
    },
  });
  await assert.rejects(client.listCalls(), { message: "Call request failed (403)" });
});

test("authenticated SSE reads chunked CRLF frames, ignores comments and cancels on unsubscribe", async () => {
  const incoming = createDemoCallsApiClient().simulateRing();
  const received: string[] = [];
  let signal: AbortSignal | undefined;
  const client = createHttpCallsApiClient({
    baseUrl: "/api",
    getToken: () => "demo",
    fetch: async (url, init) => {
      assert.equal(url, "/api/calls/events");
      signal = init?.signal ?? undefined;
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer demo");
      assert.equal(headers.get("accept"), "text/event-stream");
      const stream = new ReadableStream({
        start(controller) {
          for (const part of [
            ": ping\r\n\r\nevent: call\r\nda",
            "ta: " + JSON.stringify(incoming) + "\r\n\r",
            "\n",
          ]) {
            controller.enqueue(new TextEncoder().encode(part));
          }
          controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const stop = client.subscribeCallEvents((event) => received.push(event.type + ":" + event.call.id));
  await new Promise((resolve) => setImmediate(resolve));
  stop();
  assert.deepEqual(received, ["ring:" + incoming.id]);
  assert.equal(signal?.aborted, true);
});

test("SSE backs off after a failed connection and stops reconnecting after disposal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const client = createHttpCallsApiClient({
    baseUrl: "",
    fetch: async () => {
      attempts++;
      return new Response(null, { status: 503 });
    },
  });
  const stop = client.subscribeCallEvents(() => assert.fail("Unexpected call"));
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  await flush();
  assert.equal(attempts, 1);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(attempts, 2);
  t.mock.timers.tick(1999);
  await flush();
  assert.equal(attempts, 2);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(attempts, 3);
  stop();
  t.mock.timers.tick(30000);
  await flush();
  assert.equal(attempts, 3);
});

test("recording URLs use fresh bearer credentials and expire on track switch and unmount", async () => {
  const paths: string[] = [];
  const client = createHttpCallsApiClient({
    baseUrl: "/api/",
    getToken: () => "sample-" + paths.length,
    fetch: async (url, init) => {
      assert.equal(init?.method, "GET");
      const headers = new Headers(init.headers);
      assert.equal(headers.get("authorization"), "Bearer sample-" + paths.length);
      assert.equal(headers.get("accept"), "audio/*");
      paths.push(String(url));
      return new Response(new Blob(["audio"], { type: "audio/ogg" }));
    },
  });
  const mix = new AbortController();
  const url = await client.getAudioBlobUrl("test/id", undefined, mix.signal);
  assert.equal(await resolveObjectURL(url)?.text(), "audio");
  mix.abort();
  assert.equal(resolveObjectURL(url), undefined);
  const speaker = new AbortController();
  const next = await client.getAudioBlobUrl("test/id", "a/b ?", speaker.signal);
  assert.equal(resolveObjectURL(next)?.type, "audio/ogg");
  assert.deepEqual(paths, ["/api/calls/test%2Fid/audio", "/api/calls/test%2Fid/tracks/a%2Fb%20%3F/audio"]);
  speaker.abort();
  assert.equal(resolveObjectURL(next), undefined);
});

test("cookie playback streams directly and cancelled downloads never allocate a URL", async (t) => {
  const direct = createHttpCallsApiClient({
    baseUrl: "",
    fetch: async () => assert.fail("unexpected fetch"),
  });
  assert.equal(await direct.getAudioBlobUrl("mix"), "/api/calls/mix/audio");
  assert.equal(await direct.getAudioBlobUrl("mix", "local.ogg"), "/api/calls/mix/tracks/local.ogg/audio");
  const create = t.mock.method(URL, "createObjectURL");
  const controller = new AbortController();
  const client = createHttpCallsApiClient({
    baseUrl: "",
    getToken: () => "sample",
    fetch: async () => {
      controller.abort();
      return new Response("audio");
    },
  });
  await assert.rejects(client.getAudioBlobUrl("mix", undefined, controller.signal), { name: "AbortError" });
  assert.equal(create.mock.callCount(), 0);
});

function fakeLiveKit() {
  const mic: boolean[] = [];
  const output: string[][] = [];
  const connections: string[][] = [];
  let disconnects = 0;
  class Room extends EventEmitter {
    remoteParticipants = new Map<string, object>();
    localParticipant = {
      setMicrophoneEnabled: async (enabled: boolean) => {
        mic.push(enabled);
      },
    };
    async connect(url: string, token: string) {
      connections.push([url, token]);
    }
    async disconnect() {
      disconnects++;
      this.emit("disconnected");
    }
    async switchActiveDevice(kind: string, id: string) {
      output.push([kind, id]);
      return true;
    }
  }
  const room = new Room();
  const sdk = {
    Room: class extends Room {
      constructor() {
        super();
        return room;
      }
    },
    RoomEvent: {
      TrackSubscribed: "trackSubscribed",
      TrackUnsubscribed: "trackUnsubscribed",
      ParticipantConnected: "participantConnected",
      ParticipantDisconnected: "participantDisconnected",
      Disconnected: "disconnected",
      Reconnecting: "reconnecting",
      Reconnected: "reconnected",
    },
    Track: { Kind: { Audio: "audio" } },
  } as const satisfies LiveKitSdkLike;
  const adapter = createLiveKitCallRtcAdapter(async () => sdk, "wss://rtc.invalid");
  const grant = {
    call: createDemoCallsApiClient().simulateRing(),
    consent: "off",
    room: "test",
    token: "sample",
  } as const;
  const controller = new AbortController();
  const events: (string | number)[] = [];
  const options = {
    signal: controller.signal,
    onDisconnect: () => events.push("disconnected"),
    onReconnecting: () => events.push("reconnecting"),
    onReconnected: () => events.push("reconnected"),
    onParticipantCount: (count: number) => events.push(count),
  };
  return {
    room,
    adapter,
    grant,
    options,
    events,
    controller,
    connections,
    mic,
    output,
    disconnects: () => disconnects,
  };
}

function fakeTrack() {
  const events: string[] = [];
  const element = {
    remove: () => events.push("remove"),
    setSinkId: async (id: string) => {
      events.push(id);
    },
  };
  return {
    kind: "audio",
    events,
    attach() {
      events.push("attach");
      return element;
    },
    detach(attached: unknown) {
      assert.equal(attached, element);
      events.push("detach");
    },
  };
}

test("LiveKit joins, publishes the mic, switches devices, counts peers and reports reconnects", async () => {
  const { room, adapter, grant, options, events, connections, mic, output, disconnects } = fakeLiveKit();
  const session = await adapter.connect({ ...grant, url: "wss://grant.invalid" }, options);
  assert.deepEqual(connections, [["wss://grant.invalid", "sample"]]);
  assert.deepEqual(mic, [true]);
  await session.setMuted(true);
  await session.setMicEnabled(true);
  await session.setAudioOutputDevice("speaker");
  assert.deepEqual(mic, [true, false, true]);
  assert.deepEqual(output, [["audiooutput", "speaker"]]);
  room.remoteParticipants.set("peer", {});
  room.emit("participantConnected");
  room.emit("reconnecting");
  room.emit("reconnected");
  room.remoteParticipants.clear();
  room.emit("participantDisconnected");
  room.emit("disconnected");
  assert.deepEqual(events, [0, 1, "reconnecting", "reconnected", 1, 0, "disconnected"]);
  assert.deepEqual(room.eventNames(), []);
  await session.disconnect();
  assert.equal(disconnects(), 0);
});

test("LiveKit plays recorder notice audio without counting recorders as people", async () => {
  const { adapter, grant, options, room, events } = fakeLiveKit();
  const recorder = { identity: "recorder-sample" };
  room.remoteParticipants.set("notice", recorder);
  room.remoteParticipants.set("other", { permissions: { recorder: true } });
  const session = await adapter.connect(grant, options);
  const notice = { ...fakeTrack(), name: "recording-notice" };
  room.emit("trackSubscribed", notice, {}, recorder);
  room.remoteParticipants.set("guest", { identity: "guest", permissions: { recorder: false } });
  room.emit("participantConnected");
  room.emit("reconnected");
  assert.deepEqual(events, [0, 1, "reconnected", 1]);
  assert.deepEqual(notice.events, ["attach"]);
  await session.disconnect();
  assert.deepEqual(notice.events, ["attach", "detach", "remove"]);
});

test("LiveKit counts size-only participant collections", async () => {
  const { adapter, grant, options, room, events } = fakeLiveKit();
  Object.defineProperty(room, "remoteParticipants", { value: { size: 2 } });
  const session = await adapter.connect(grant, options);
  assert.deepEqual(events, [2]);
  await session.disconnect();
});

test("LiveKit owns one element per audio track and cleans up on unsubscribe and local disconnect", async () => {
  const { adapter, grant, options, room, disconnects, events, connections } = fakeLiveKit();
  const session = await adapter.connect(grant, options);
  assert.deepEqual(connections, [["wss://rtc.invalid", "sample"]]);
  const first = fakeTrack();
  const second = fakeTrack();
  room.emit("trackSubscribed", { ...first, kind: "video" });
  room.emit("trackSubscribed", first);
  room.emit("trackSubscribed", first);
  room.switchActiveDevice = async () => false;
  await session.setOutputDevice("headset");
  room.emit("trackUnsubscribed", first);
  room.emit("trackSubscribed", second);
  await session.disconnect();
  await session.disconnect();
  assert.deepEqual(first.events, ["attach", "headset", "detach", "remove"]);
  assert.deepEqual(second.events, first.events);
  assert.equal(disconnects(), 1);
  assert.deepEqual(room.eventNames(), []);
  assert.deepEqual(events, [0]);
});

test("denied mic permission releases the room and remote audio without reporting a dropped call", async () => {
  const { adapter, grant, options, room, disconnects, events } = fakeLiveKit();
  const track = fakeTrack();
  room.localParticipant.setMicrophoneEnabled = async () => {
    room.emit("trackSubscribed", track);
    throw new DOMException("denied", "NotAllowedError");
  };
  await assert.rejects(adapter.connect(grant, options), { name: "NotAllowedError", message: /microphone/i });
  assert.deepEqual(track.events, ["attach", "detach", "remove"]);
  assert.deepEqual(room.eventNames(), []);
  assert.equal(disconnects(), 1);
  assert.ok(!events.includes("disconnected"));
});

test("abort during LiveKit connection prevents mic publication and removes listeners", async () => {
  const { adapter, grant, options, room, controller, mic, disconnects } = fakeLiveKit();
  room.connect = async () => controller.abort();
  await assert.rejects(adapter.connect(grant, options), { name: "AbortError" });
  assert.deepEqual(mic, []);
  assert.deepEqual(room.eventNames(), []);
  assert.equal(disconnects(), 1);
});

test("unsupported output selection fails clearly and a dropped room releases remaining audio", async () => {
  const { adapter, grant, options, room, events } = fakeLiveKit();
  const session = await adapter.connect(grant, options);
  room.switchActiveDevice = async () => {
    throw new Error("unsupported");
  };
  await assert.rejects(session.setOutputDevice("speaker"), /Audio output selection is unavailable/);
  const remote = fakeTrack();
  room.emit("trackSubscribed", remote);
  room.emit("disconnected");
  room.emit("disconnected");
  assert.deepEqual(remote.events, ["attach", "detach", "remove"]);
  assert.deepEqual(events, [0, "disconnected"]);
});

test("the unified join URL takes priority over the adapter fallback", async () => {
  const { adapter, grant, options, connections } = fakeLiveKit();
  const session = await adapter.connect({ ...grant, livekitUrl: "wss://public.invalid" }, options);
  assert.deepEqual(connections, [["wss://public.invalid", "sample"]]);
  await session.disconnect();
});

test("a disabled calls endpoint stops SSE retries", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const client = createHttpCallsApiClient({ baseUrl: "", fetch: async () => {
    attempts++;
    return Response.json({ error: "calls_disabled" }, { status: 404 });
  } });
  const stop = client.subscribeCallEvents(() => assert.fail("Unexpected call"));
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(60000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 1);
  stop();
});

test("a disabled response cannot replace the call list with an error object", async () => {
  const client = createHttpCallsApiClient({
    baseUrl: "",
    fetch: async () => Response.json({ ok: false, error: "calls_disabled" }),
  });
  await assert.rejects(client.listCalls(), /history unavailable/);
});

test("late speaker playback, transcript seeks and track switches share the recording clock", () => {
  const turns = [{ start: 5, end: 9 }, { start: 35, end: 40 }];
  const recorded = recordingTime(5, 30000);
  assert.equal(recorded, 35);
  assert.equal(activeTurnIndex(turns, recorded), 1);
  assert.equal(trackTime(turns[1]!.start, 30000), 5);
  assert.equal(trackTime(turns[0]!.start, 30000), 0);
  assert.equal(trackTime(recorded, 0), 35);
  assert.equal(trackTime(recorded, 12000), 23);
  assert.equal(trackTime(recorded, 30000, 4), 4);
});

test("setup reads and tests with fresh credentials and saves only the chosen settings", async () => {
  const demo = createDemoCallsApiClient();
  const requests: string[] = [];
  const patches: Partial<CallSettings>[] = [];
  const signal = new AbortController().signal;
  const client = createHttpCallsApiClient({
    baseUrl: "/api/",
    getToken: () => "sample-" + requests.length,
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer sample-" + requests.length);
      requests.push(init?.method + " " + url);
      if (init?.method === "GET") {
        assert.equal(init.signal, signal);
        return Response.json(await demo.getSetupStatus());
      }
      assert.equal(headers.get("content-type"), "application/json");
      const body = JSON.parse(String(init?.body));
      if (init?.method === "PATCH") {
        patches.push(body);
        return Response.json(await demo.updateSettings(body));
      }
      assert.deepEqual(body, {});
      return Response.json(await demo.runSelfTest());
    },
  });
  assert.equal((await client.getSetupStatus(signal)).ready, true);
  assert.equal((await client.runSelfTest()).ok, true);
  assert.equal((await client.updateSettings({ autoRecord: false })).autoRecord, false);
  for (const notice of ["beep", "announcement", "off"] as const) {
    await client.updateSettings(noticeSettings(notice));
  }
  for (const retentionDays of [0, 30, 90, 365]) {
    assert.equal((await client.updateSettings({ retentionDays })).retentionDays, retentionDays);
  }
  assert.deepEqual(patches, [
    { autoRecord: false },
    { consentMode: "beep", requireConsentConfirmation: false },
    { consentMode: "announcement", requireConsentConfirmation: true },
    { consentMode: "off", requireConsentConfirmation: false },
    { retentionDays: 0 }, { retentionDays: 30 }, { retentionDays: 90 }, { retentionDays: 365 },
  ]);
  assert.deepEqual(requests, [
    "GET /api/calls/setup-status", "POST /api/calls/self-test",
    ...patches.map(() => "PATCH /api/calls/settings"),
  ]);
});

test("Test my setup checks the microphone, releases every track and runs the self-test even on denial", async (t) => {
  const client = createDemoCallsApiClient();
  const run = t.mock.method(client, "runSelfTest");
  const stop = t.mock.fn();
  const devices = {
    async getUserMedia(options: MediaStreamConstraints) {
      assert.deepEqual(options, { audio: true });
      return { getTracks: () => [{ stop }, { stop }] };
    },
  } as unknown as MediaDevices;
  const success = await testSetup(client, devices);
  assert.equal(success.microphone, "");
  assert.equal(success.result?.ok, true);
  assert.equal(stop.mock.callCount(), 2);
  const denied = await testSetup(client, {
    async getUserMedia() { throw new DOMException("denied", "NotAllowedError"); },
  } as unknown as MediaDevices);
  assert.match(denied.microphone, /Allow microphone access/);
  assert.equal(denied.result?.ok, true);
  assert.equal(run.mock.callCount(), 2);
  assert.match(await checkMicrophone({} as MediaDevices), /browser/);
  client.runSelfTest = async () => { throw new Error("unavailable"); };
  const failed = await testSetup(client, devices);
  assert.equal(failed.result, undefined);
  assert.equal(stop.mock.callCount(), 4);
});

test("demo reflects automatic, confirmation-first and disabled recording on new joins", async () => {
  const client = createDemoCallsApiClient();
  const join = () => client.join(client.simulateRing().id);
  const first = await join();
  assert.equal(first.call.recordingStatus, "recording");
  assert.equal(first.requireConsentConfirmation, false);
  assert.equal(first.consent, "beep");
  await client.hangup(first.call.id);
  await client.updateSettings(noticeSettings("announcement"));
  const manual = await join();
  assert.equal(manual.call.state, "active");
  assert.equal(manual.requireConsentConfirmation, true);
  assert.equal((await client.confirmConsent(manual.call.id, manual.consent)).recordingStatus, "recording");
  await client.hangup(manual.call.id);
  await client.updateSettings(noticeSettings("off"));
  const silent = await join();
  assert.equal(silent.consent, "off");
  assert.equal(silent.call.recordingStatus, "recording");
  await client.hangup(silent.call.id);
  await client.updateSettings({ autoRecord: false });
  assert.equal((await client.runSelfTest()).ok, false);
  assert.equal((await join()).call.recordingStatus, null);
  assert.equal((await createDemoCallsApiClient().getSetupStatus()).ready, true);
});

test("only consent 400s with a valid notice can request a retry", async () => {
  for (const [status, requiredNotice] of [[400, "unknown"], [403, "off"], [400, null]] as const) {
    const client = createHttpCallsApiClient({
      baseUrl: "",
      fetch: async () => Response.json({ error: "private", requiredNotice }, { status }),
    });
    await assert.rejects(client.confirmConsent("id", "beep"), { message: "Call request failed (" + status + ")" });
  }
});

async function recordingFixture(confirmation: boolean, changes: CallSettings["consentMode"][]) {
  const demo = createDemoCallsApiClient();
  await demo.updateSettings({ autoRecord: false, requireConsentConfirmation: confirmation });
  const active = await demo.join(demo.simulateRing().id);
  const notices: string[] = [];
  const client = createHttpCallsApiClient({
    baseUrl: "",
    fetch: async (url, init) => {
      assert.equal(url, "/api/calls/" + active.call.id + "/consent");
      const body = JSON.parse(String(init?.body));
      const { notice } = body;
      const gated = confirmation && notice !== "off";
      assert.deepEqual(body, gated ? { granted: true, notice } : { manual: true, notice });
      notices.push(notice);
      const requiredNotice = changes.shift();
      if (requiredNotice) return Response.json({ error: "changed", requiredNotice }, { status: 400 });
      await demo.updateSettings({ consentMode: notice });
      return Response.json(await demo.confirmConsent(active.call.id, notice, gated));
    },
  });
  const abort = new AbortController();
  const start = (joined: Parameters<typeof requestRecording>[0] = active) =>
    requestRecording(joined, client.confirmConsent, abort.signal);
  return { start, notices, abort };
}

test("manual start records with one click, retrying a changed notice at most once", async () => {
  for (const changes of [[], ["announcement"], ["off"]] as CallSettings["consentMode"][][]) {
    const expected = ["beep", ...changes];
    const { start, notices } = await recordingFixture(false, changes);
    const result = await start();
    assert.deepEqual(notices, expected);
    assert.equal(result?.active.consent, expected.at(-1));
    assert.equal(result?.active.call.recordingStatus, "recording");
    assert.equal(result?.active.startedManually, true);
    assert.equal(result?.error, "");
  }
  const { start, notices } = await recordingFixture(false, ["announcement", "off"]);
  const result = await start();
  assert.deepEqual(notices, ["beep", "announcement"]);
  assert.equal(result?.active.consent, "off");
  assert.match(result!.error, /Start recording/);
});

test("a notice change during confirmation updates the next click without recording early", async () => {
  for (const changed of ["announcement", "off"] as const) {
    const { start, notices } = await recordingFixture(true, [changed]);
    const first = await start();
    assert.ok(first);
    assert.deepEqual(notices, ["beep"]);
    assert.equal(first.active.consent, changed);
    assert.equal(first.active.requireConsentConfirmation, changed !== "off");
    assert.match(first.error, changed === "off" ? /Start recording/ : /Confirm consent and record/);
    const second = await start(first.active);
    assert.deepEqual(notices, ["beep", changed]);
    assert.equal(second?.active.call.recordingStatus, "recording");
    assert.equal(second?.error, "");
  }
});

test("hanging up during a notice change cancels the recording retry", async () => {
  const { start, notices, abort } = await recordingFixture(false, ["announcement"]);
  const pending = start();
  abort.abort();
  assert.equal(await pending, undefined);
  assert.deepEqual(notices, ["beep"]);
});

test("silent demo calls bypass confirmation even if the stored flag is set", async () => {
  const client = createDemoCallsApiClient();
  await client.updateSettings({ consentMode: "off", requireConsentConfirmation: true });
  assert.equal((await client.getSetupStatus()).ready, true);
  const grant = await client.join(client.simulateRing().id);
  assert.equal(grant.requireConsentConfirmation, false);
  assert.equal(grant.call.recordingStatus, "recording");
});

test("rendered setup and recording controls", async (t) => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const vite = await createServer({
    root,
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    resolve: { alias: { "@": root + "src" } },
    esbuild: { jsx: "automatic" },
  });
  t.after(() => vite.close());
  const { CallSetupWizard, ActiveCallDock, IncomingCallBanner } = await vite.ssrLoadModule("/src/features/calls/index.ts");
  const client = createDemoCallsApiClient();
  const status = await client.getSetupStatus();
  const setup: CallSetup = {
    status, checks: status.checks, ready: true, loadFailed: false, retry() {},
    feedback: undefined, testing: false, saveState: "idle", async save() {}, async runTest() {},
  };
  const wizard = (patch: Partial<CallSetup>) =>
    renderToStaticMarkup(createElement(CallSetupWizard, { setup: { ...setup, ...patch } }));

  await t.test("ready setup shows the test, switch and recording choices", () => {
    const html = wizard({});
    assert.match(html, /Automatic call recording is ready/);
    assert.match(html, /Test my setup/);
    assert.match(html, /role="switch"/);
    assert.match(html, /aria-checked="true"/);
    assert.match(html, /Recording notice/);
    assert.match(html, /Automatic gentle beep \(Recommended\)/);
    assert.match(html, /Ask me to confirm before recording/);
    assert.match(html, /Automatic without a beep/);
    assert.match(html, /Keep recordings for/);
    assert.match(html, />Ready</);
    assert.match(html, />Optional</);
  });

  await t.test("setup and incoming calls agree on all notice and confirmation combinations", () => {
    const controller = {
      incoming: { ...client.simulateRing(), autoRecord: undefined, requireConsentConfirmation: undefined },
      canConnect: true,
    };
    for (const [consentMode, requireConsentConfirmation, preset, confirm] of [
      ["beep", false, "beep", false],
      ["beep", true, null, true],
      ["announcement", false, null, false],
      ["announcement", true, "announcement", true],
      ["off", false, "off", false],
      ["off", true, "off", false],
    ] as const) {
      const settings = { ...status.settings, consentMode, requireConsentConfirmation };
      const html = wizard({ status: { ...status, settings } });
      const incoming = renderToStaticMarkup(createElement(IncomingCallBanner, { controller, settings }));
      const checked = [...html.matchAll(/<input [^>]*type="radio"[^>]*>/g)]
        .filter(([tag]) => tag.includes("checked=")).map(([tag]) => tag.match(/value="([^"]+)"/)?.[1]);
      assert.deepEqual(checked, preset ? [preset] : []);
      assert.equal(html.includes("Automatic call recording is ready"), !confirm);
      assert.equal(html.includes("We’ll wait for you to confirm"), confirm);
      assert.equal(html.includes("Answer or start any call"), !confirm);
      assert.equal(incoming.includes("You’ll confirm before recording"), confirm);
      assert.equal(incoming.includes("Recording starts when you answer"), !confirm);
      if (preset) assert.doesNotMatch(html, /Current setting/);
      else if (confirm) assert.match(html, /Current setting: .*confirm.*gentle beep/);
      else assert.match(html, /Current setting: .*automatically.*announcement/);
    }
    const settings = { ...status.settings, autoRecord: false, consentMode: "announcement" as const };
    assert.match(wizard({ status: { ...status, settings } }), /Current setting: .*Start recording.*announcement/);
    const incoming = renderToStaticMarkup(createElement(IncomingCallBanner, { controller, settings }));
    assert.doesNotMatch(incoming, /Recording starts when you answer|You’ll confirm/);
  });

  await t.test("incoming contact overrides take precedence over global confirmation in either direction", () => {
    for (const [consentMode, willConfirm] of [["off", true], ["announcement", false]] as const) {
      const settings = { ...status.settings, consentMode, requireConsentConfirmation: !willConfirm };
      const incoming = { ...client.simulateRing(), contact: "alice", requireConsentConfirmation: willConfirm };
      const html = renderToStaticMarkup(createElement(IncomingCallBanner, { controller: { incoming }, settings }));
      assert.equal(html.includes("You’ll confirm before recording."), willConfirm);
      assert.equal(html.includes("Recording starts when you answer."), !willConfirm);
    }
  });

  await t.test("enabling confirmation mid-call stops manual start until the dock gets an explicit click", async () => {
    for (const consentMode of ["beep", "announcement"] as const) {
      const demo = createDemoCallsApiClient();
      await demo.updateSettings({ autoRecord: false });
      const grant = await demo.join(demo.simulateRing().id);
      await demo.updateSettings({ consentMode, requireConsentConfirmation: true });
      const bodies: unknown[] = [];
      const http = createHttpCallsApiClient({
        baseUrl: "",
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body));
          bodies.push(body);
          try {
            return Response.json(await demo.confirmConsent(grant.call.id, body.notice, body.granted === true));
          } catch (error) {
            return Response.json(error, { status: 400 });
          }
        },
      });
      const dock = (active: Parameters<typeof requestRecording>[0]) => renderToStaticMarkup(
        createElement(ActiveCallDock, { controller: { active, outputs: [], output: "default", elapsed: 0 } }),
      );
      const signal = new AbortController().signal;
      assert.match(dock(grant), /Start recording/);
      const first = await requestRecording(grant, http.confirmConsent, signal);
      assert.deepEqual(bodies, [{ manual: true, notice: "beep" }]);
      assert.equal((await demo.getCall(grant.call.id)).state, "active");
      assert.ok(first);
      assert.equal(first.active.consent, consentMode);
      assert.match(first.error, /Recording now requires confirmation/);
      assert.match(dock(first.active), /Ask everyone if it’s okay to record first.*Confirm consent and record/);
      const second = await requestRecording(first.active, http.confirmConsent, signal);
      assert.deepEqual(bodies, [{ manual: true, notice: "beep" }, { granted: true, notice: consentMode }]);
      assert.equal(second?.active.call.recordingStatus, "recording");
      assert.equal(second?.error, "");
    }
  });

  await t.test("attention and errors show actionable checks and recovery messages", () => {
    const html = wizard({
      ready: false,
      checks: [
        { id: "livekit", status: "error", label: "LiveKit", summary: "SFU error", action: "Check WebSocket." },
        { id: "recorder", status: "error", label: "Recording", summary: "Unavailable", action: "Try again." },
        { id: "autoRecord", status: "attention", label: "Automatic recording", summary: "Off" },
      ],
      saveState: "failed",
      feedback: { microphone: "Allow microphone access." },
    });
    assert.match(html, /One quick check before your first call/);
    assert.match(html, />Issue</);
    assert.match(html, /Call audio/);
    assert.doesNotMatch(html, /LiveKit|SFU|WebSocket/);
    assert.match(html, /Try again/);
    assert.match(html, /Needs attention/);
    assert.match(html, /Allow microphone access/);
    assert.match(html, /role="alert"/);
    assert.match(html, /Couldn’t save/);
    assert.doesNotMatch(html, /Automatic call recording is ready/);
  });

  await t.test("the dock asks only when confirmation is required and never while capture starts", async () => {
    const grant = await client.join(client.simulateRing().id);
    function dock(required: boolean, recordingStatus: typeof grant.call.recordingStatus, consent = grant.consent) {
      const active = {
        ...grant, consent, requireConsentConfirmation: required,
        call: { ...grant.call, state: recordingStatus === "recording" ? "recording" : "active", recordingStatus },
      };
      const controller = { active, outputs: [], output: "default", elapsed: 0 } as unknown as CallController;
      return renderToStaticMarkup(createElement(ActiveCallDock, { controller }));
    }
    const unavailable = { active: { ...grant, canRecord: false, call: { ...grant.call, state: "active", recordingStatus: null } },
      outputs: [], output: "default", elapsed: 0 };
    assert.doesNotMatch(renderToStaticMarkup(createElement(ActiveCallDock, { controller: unavailable })),
      /Start recording|Confirm consent/);
    assert.match(dock(false, null), /Start recording/);
    assert.doesNotMatch(dock(false, null), /Confirm consent|Ask everyone/);
    assert.match(dock(true, null, "off"), /Start recording/);
    assert.doesNotMatch(dock(true, null, "off"), /Confirm consent|Ask everyone/);
    assert.match(dock(true, null), /Ask everyone if it’s okay to record first/);
    for (const state of ["starting", "recording", "failed", "processing", "completed"] as const) {
      assert.doesNotMatch(dock(false, state), /Start recording|Confirm consent/);
    }
    assert.match(dock(true, null), /Confirm consent and record/);
    assert.doesNotMatch(dock(true, "starting"), /Confirm consent/);
    assert.match(dock(false, "starting"), /Starting recording automatically/);
    assert.match(dock(false, "recording"), /Recording automatically/);
    assert.match(dock(false, "recording"), /Gentle beep notice enabled/);
    assert.doesNotMatch(dock(false, "recording"), /Gentle beep played/);
    assert.doesNotMatch(dock(false, "recording", "off"), /Gentle beep/);
    assert.match(dock(true, "recording"), /Recording/);
    assert.doesNotMatch(dock(true, "recording"), /Recording automatically|Confirm consent/);
    assert.doesNotMatch(dock(false, "failed"), /Confirm consent|Recording automatically|Gentle beep/);
  });

  await t.test("incoming banner follows live per-call autoRecord and demo updates republish ringing calls", async () => {
    const freshDemo = createDemoCallsApiClient();
    const updates: Array<{ type: string; autoRecord?: boolean; requireConsentConfirmation?: boolean }> = [];
    const unsubscribe = freshDemo.subscribeCallEvents(({ type, call }) => {
      updates.push({ type, autoRecord: call.autoRecord, requireConsentConfirmation: call.requireConsentConfirmation });
    });
    const ringing = freshDemo.simulateRing();
    assert.equal(ringing.autoRecord, true);
    assert.equal(ringing.requireConsentConfirmation, false);
    updates.length = 0;
    await freshDemo.updateSettings({ autoRecord: false, consentMode: "announcement", requireConsentConfirmation: true });
    assert.deepEqual(updates, [{ type: "updated", autoRecord: false, requireConsentConfirmation: true }]);
    updates.length = 0;
    await freshDemo.updateSettings({ autoRecord: true, consentMode: "announcement", requireConsentConfirmation: true });
    assert.deepEqual(updates, [{ type: "updated", autoRecord: true, requireConsentConfirmation: true }]);
    unsubscribe();

    const staleOff = { autoRecord: false, consentMode: "beep" as const, requireConsentConfirmation: false, retentionDays: 0 };
    const staleOn = { autoRecord: true, consentMode: "beep" as const, requireConsentConfirmation: false, retentionDays: 0 };
    const liveOnBanner = renderToStaticMarkup(createElement(IncomingCallBanner, {
      controller: { incoming: { ...ringing, autoRecord: true, requireConsentConfirmation: false }, canConnect: true } as unknown as CallController,
      settings: staleOff,
    }));
    assert.match(liveOnBanner, /Recording starts when you answer/);
    const liveOffBanner = renderToStaticMarkup(createElement(IncomingCallBanner, {
      controller: { incoming: { ...ringing, autoRecord: false, requireConsentConfirmation: false }, canConnect: true } as unknown as CallController,
      settings: staleOn,
    }));
    assert.doesNotMatch(liveOffBanner, /Recording starts when you answer|You’ll confirm before recording/);
  });
});
