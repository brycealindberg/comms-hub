import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";
import type { AdapterSendRequest, InboundEvent } from "@comms-hub/contracts";
import { MatrixAdapter, type MatrixOptions } from "../src/index.ts";

const room = "!room:example";
const bot = "@bridge:example";
const bytes = Uint8Array.from([0, 255, 1, 128]);
const image = { id: "a1", name: "team photo.png", mime: "image/png", bytesBase64: Buffer.from(bytes).toString("base64") };

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: unknown;
  signal?: AbortSignal | null;
}

function joined(channel: string, timeline: object[] = []) {
  return {
    management: { state: { events: [{ type: "m.room.member", state_key: bot, content: { membership: "join" } }] } },
    [room]: {
      state: { events: [{ type: "m.bridge", content: { protocol: { id: channel }, channel: { id: "1@s.whatsapp.net" } } }] },
      timeline: { events: timeline },
    },
  };
}

function sendStatus(eventId: string, status = "SUCCESS") {
  return { type: "com.beeper.message_send_status", sender: bot, content: { status, "m.relates_to": { event_id: eventId } } };
}

function fixture(channel = "whatsapp", options: Partial<MatrixOptions> = {},
  override?: (call: Call) => Response | Promise<Response> | undefined) {
  const calls: Call[] = [];
  const state = { timeline: [] as object[], confirmAfter: 0, polls: 0, status: "SUCCESS" };
  const receipts: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? "GET", path: decodeURIComponent(url.pathname), query: url.searchParams,
      headers: new Headers(init?.headers), body: init?.body, signal: init?.signal,
    };
    calls.push(call);
    const custom = await override?.(call);
    if (custom) return custom;
    if (call.path.endsWith("/whoami")) return Response.json({ user_id: "@me:example" });
    if (call.path.endsWith("/sync")) {
      return Response.json({ next_batch: "b" + calls.length, rooms: { join: joined(channel, state.timeline) } });
    }
    if (call.path.endsWith("/upload")) return Response.json({ content_uri: "mxc://example/up" + calls.length });
    if (call.path.includes("/send/")) {
      receipts.push("$sent" + receipts.length);
      return Response.json({ event_id: receipts.at(-1) });
    }
    if (call.path.endsWith("/messages")) {
      const ready = receipts.length > 0 && state.polls++ >= state.confirmAfter;
      return Response.json({ chunk: ready ? receipts.map(id => sendStatus(id, state.status)) : [] });
    }
    throw new Error("Unexpected request " + call.path);
  };
  const adapter = new MatrixAdapter(channel, {
    homeserverUrl: "https://matrix.example", accessToken: "fixture", managementRoom: "management",
    bot, allowSends: true, fetchImpl, ...options,
  });
  const uploads = () => calls.filter(c => c.path.endsWith("/upload"));
  const sends = () => calls.filter(c => c.path.includes("/send/")).map(c => ({
    transaction: c.path.split("/").at(-1), content: JSON.parse(String(c.body)) as Record<string, unknown>,
  }));
  return { adapter, calls, state, uploads, sends };
}

async function collect(events: AsyncIterable<InboundEvent>): Promise<InboundEvent[]> {
  const out: InboundEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function request(extra: Partial<AdapterSendRequest>): AdapterSendRequest {
  return { accountId: "default", externalThreadId: room, clientRequestId: "req-1", text: "", isGroup: false, ...extra };
}

function recordDelays(t: TestContext): number[] {
  const delays: number[] = [];
  t.mock.method(globalThis, "setTimeout", ((run: () => void, ms: number) => {
    delays.push(ms);
    queueMicrotask(run);
  }) as unknown as typeof setTimeout);
  return delays;
}

test("Matrix uploads binary attachments and sends each MIME type as its own event", async () => {
  const { adapter, uploads, sends } = fixture();
  assert.equal(adapter.manifest.capabilities.attachments, true);
  assert.equal(adapter.manifest.capabilities.voiceNotes, true);
  await collect(adapter.syncSince(null));
  const result = await adapter.send(request({ replyToExternalId: "$old", attachments: [
    image, { ...image, name: "clip.mp4", mime: "video/mp4" }, { ...image, name: "song.mp3", mime: "audio/mpeg" },
    { ...image, name: "doc.pdf", mime: "application/pdf" },
  ] }));
  assert.deepEqual(result, { outcome: "sent", externalMessageId: "$sent3" });
  const [upload] = uploads();
  assert.equal(upload?.method, "POST");
  assert.equal(upload?.path, "/_matrix/media/v3/upload");
  assert.equal(upload?.query.get("filename"), "team photo.png");
  assert.equal(upload?.headers.get("content-type"), "image/png");
  assert.equal(upload?.headers.get("authorization"), "Bearer fixture");
  assert.deepEqual(upload?.body, bytes);
  assert.deepEqual(sends().map(s => s.content.msgtype), ["m.image", "m.video", "m.audio", "m.file"]);
  assert.deepEqual(sends().map(s => s.transaction), ["req-1", "req-1:1", "req-1:2", "req-1:3"]);
  const { url, ...content } = sends()[0]!.content;
  assert.match(String(url), /^mxc:\/\/example\/up\d+$/);
  assert.deepEqual(content, {
    msgtype: "m.image", body: "team photo.png", filename: "team photo.png", info: { mimetype: "image/png", size: 4 },
    "m.relates_to": { "m.in_reply_to": { event_id: "$old" } },
  });
  assert.ok(sends().slice(1).every(s => !s.content["m.relates_to"] && !s.content["org.matrix.msc3245.voice"]));
});

test("Matrix text becomes a WhatsApp caption, or its own event where a caption could be lost", async () => {
  for (const [channel, mime, expected] of [
    ["whatsapp", "image/png", ["Look"]],
    ["whatsapp", "audio/mpeg", ["team photo.png", "Look"]],
    ["telegram", "image/png", ["team photo.png", "Look"]],
  ] as const) {
    const { adapter, sends } = fixture(channel);
    await collect(adapter.syncSince(null));
    assert.equal((await adapter.send(request({ text: "Look", attachments: [{ ...image, mime }] }))).outcome, "sent");
    assert.deepEqual(sends().map(s => s.content.body), expected);
    assert.equal(sends()[0]!.content.filename, "team photo.png");
  }
});

test("Matrix voice notes carry MSC3245 and MSC1767 payloads and leave out the spoken script", async () => {
  for (const durationMs of [2400, undefined]) {
    const { adapter, uploads, sends } = fixture();
    await collect(adapter.syncSince(null));
    const result = await adapter.send(request({
      text: "spoken script", kind: "voice", voiceNote: true, audioBytes: bytes, durationMs, replyToExternalId: "$old",
    }));
    assert.equal(result.outcome, "sent");
    assert.equal(uploads()[0]?.headers.get("content-type"), "audio/ogg; codecs=opus");
    assert.equal(sends().length, 1);
    const { url, ...content } = sends()[0]!.content;
    assert.match(String(url), /^mxc:/);
    assert.deepEqual(content, {
      msgtype: "m.audio", body: "voice-note.ogg", filename: "voice-note.ogg",
      info: { mimetype: "audio/ogg; codecs=opus", size: 4, ...(durationMs ? { duration: durationMs } : {}) },
      "org.matrix.msc3245.voice": {}, "org.matrix.msc1767.audio": { duration: durationMs ?? 0 },
      "m.relates_to": { "m.in_reply_to": { event_id: "$old" } },
    });
  }
});

test("Matrix refuses empty, unreadable or unuploadable media before any event is sent", async () => {
  const { adapter, sends, uploads } = fixture();
  await collect(adapter.syncSince(null));
  for (const extra of [
    {}, { voiceNote: true, text: "script" }, { voiceNote: true, audioBytes: new Uint8Array() },
    { voiceNote: true, attachments: [image] },
    { text: "Look", attachments: [{ id: "a", name: "a", mime: "image/png" }] },
    { attachments: [{ ...image, bytesBase64: undefined, localPath: "/nonexistent/comms-hub" }] },
  ]) assert.equal((await adapter.send(request(extra))).outcome, "failed_before_send");
  assert.equal(uploads().length, 0);
  assert.equal(sends().length, 0);

  for (const response of [
    () => new Response("no", { status: 413 }), () => Response.json({ content_uri: "https://other.example/x" }),
  ]) {
    const broken = fixture("whatsapp", {}, call => call.path.endsWith("/upload") ? response() : undefined);
    await collect(broken.adapter.syncSince(null));
    assert.deepEqual(await broken.adapter.send(request({ attachments: [image] })),
      { outcome: "failed_before_send", error: "Matrix media upload failed" });
    assert.equal(broken.sends().length, 0);
  }
});

test("Matrix keeps Instagram to one event per send so pacing limits hold", async () => {
  const { adapter, uploads, sends } = fixture("instagram");
  await collect(adapter.syncSince(null));
  assert.equal((await adapter.send(request({ attachments: [image, image] }))).outcome, "failed_before_send");
  assert.equal((await adapter.send(request({ text: "Look", attachments: [image] }))).outcome, "failed_before_send");
  const refused = (count: number, hasText: boolean) =>
    adapter.refuseFiles({ files: Array(count).fill({ name: image.name, size: 4 }), hasText });
  assert.deepEqual([refused(0, true), refused(1, false)], [null, null]);
  for (const refusal of [refused(2, false), refused(1, true)]) assert.match(refusal!, /one attachment or text at a time/);
  assert.equal(fixture("whatsapp").adapter.refuseFiles({ files: [{ name: "a", size: 1 }, { name: "b", size: 1 }], hasText: true }), null);
  assert.equal(uploads().length, 0);
  assert.equal((await adapter.send(request({ attachments: [image] }))).outcome, "sent");
  assert.equal(sends().length, 1);
});

test("Matrix confirmation polls at once, then backs off 250, 500 and 1000 ms", async t => {
  const { adapter, state } = fixture();
  await collect(adapter.syncSince(null));
  const delays = recordDelays(t);
  const send = async (confirmAfter: number, extra: Partial<AdapterSendRequest> = { text: "Hi" }) => {
    Object.assign(state, { polls: 0, confirmAfter });
    delays.length = 0;
    return (await adapter.send(request(extra))).outcome;
  };
  assert.equal(await send(0), "sent");
  assert.deepEqual(delays, []);
  assert.equal(await send(1), "sent");
  assert.deepEqual(delays, [250]);
  assert.equal(await send(4), "sent");
  assert.deepEqual(delays, [250, 500, 1000, 1000]);
  assert.equal(await send(Infinity), "uncertain");
  state.status = "FAIL_PERMANENT";
  assert.equal(await send(0, { attachments: [image] }), "uncertain");
  assert.deepEqual(delays, []);
});

test("Matrix reports uncertain until every event of a multi-part send is confirmed", async t => {
  const { adapter } = fixture("whatsapp", {}, call => call.path.endsWith("/messages")
    ? Response.json({ chunk: [sendStatus("$sent0")] }) : undefined);
  await collect(adapter.syncSince(null));
  recordDelays(t);
  assert.deepEqual(await adapter.send(request({ attachments: [image, image] })), {
    outcome: "uncertain", error: "Bridge did not confirm delivery",
    pendingDelivery: { unconfirmedIds: ["$sent1"], externalMessageId: "$sent1" },
  });
});

test("Matrix sync reports a late bridge confirmation, but not an echo, a failure or someone else's status", async t => {
  const { adapter, state } = fixture();
  await collect(adapter.syncSince(null));
  recordDelays(t);
  state.confirmAfter = Infinity;
  const result = await adapter.send(request({ text: "Hi" }));
  assert.equal(result.externalMessageId, undefined);
  assert.deepEqual(result.pendingDelivery, { unconfirmedIds: ["$sent0"], externalMessageId: "$sent0" });

  const delivered = async (...timeline: object[]) => {
    state.timeline = timeline;
    return (await collect(adapter.syncSince(null))).filter(e => e.kind === "message.delivered");
  };
  const echo = { type: "m.room.message", event_id: "$sent0", sender: "@me:example", origin_server_ts: 1_700_000_000_000,
    content: { msgtype: "m.text", body: "Hi" } };
  assert.deepEqual(await delivered(echo), []);
  assert.deepEqual(await delivered(sendStatus("$sent0", "FAIL_RETRIABLE"), sendStatus("$sent0", "PENDING")), []);
  assert.deepEqual(await delivered({ ...sendStatus("$sent0"), sender: "@peer:example" }), []);
  assert.deepEqual(await delivered(sendStatus("$sent0")), [{
    kind: "message.delivered", channel: "whatsapp", accountId: "default", externalThreadId: room, externalMessageId: "$sent0",
  }]);
});

test("Matrix drops already-confirmed ids from pendingDelivery when a later part fails", async t => {
  const { adapter } = fixture("whatsapp", {}, call => call.path.endsWith("/messages")
    ? Response.json({ chunk: [sendStatus("$sent0", "SUCCESS"), sendStatus("$sent1", "FAIL_RETRIABLE")] }) : undefined);
  await collect(adapter.syncSince(null));
  recordDelays(t);
  assert.deepEqual(await adapter.send(request({ attachments: [image, image] })), {
    outcome: "uncertain", error: "Bridge did not confirm delivery",
    pendingDelivery: { unconfirmedIds: ["$sent1"], externalMessageId: "$sent1" },
  });
});

test("Matrix names no ids to wait for when a part of the send has no receipt", async t => {
  let writes = 0;
  const { adapter } = fixture("whatsapp", {}, call => call.path.includes("/send/") && ++writes === 2
    ? new Response("", { status: 502 }) : undefined);
  await collect(adapter.syncSince(null));
  recordDelays(t);
  assert.deepEqual(await adapter.send(request({ attachments: [image, image] })),
    { outcome: "uncertain", error: "Bridge did not confirm delivery" });
  assert.equal(writes, 2);
});

test("Matrix still names the ids to wait for when reading the confirmation fails", async t => {
  let offline = false;
  const { adapter } = fixture("whatsapp", {}, call => offline && call.path.endsWith("/messages")
    ? new Response("", { status: 502 }) : undefined);
  await collect(adapter.syncSince(null));
  recordDelays(t);
  offline = true;
  assert.deepEqual((await adapter.send(request({ text: "Hi" }))).pendingDelivery,
    { unconfirmedIds: ["$sent0"], externalMessageId: "$sent0" });
});

test("Matrix maps inbound images, files and voice notes to attachments", async () => {
  const { adapter, state } = fixture();
  const event = (id: string, content: object) =>
    ({ type: "m.room.message", event_id: id, sender: "@peer:example", origin_server_ts: 1_700_000_000_000, content });
  state.timeline = [
    event("$image", { msgtype: "m.image", body: "Look", filename: "a.png", url: "mxc://example/img",
      info: { mimetype: "image/png", size: 9 } }),
    event("$file", { msgtype: "m.file", url: "mxc://example/doc", filename: "a.pdf", info: { mimetype: "application/pdf" } }),
    event("$voice", { msgtype: "m.audio", body: "Voice message", url: "mxc://example/ptt", "org.matrix.msc3245.voice": {} }),
    event("$odd", { msgtype: "m.image", body: "odd", url: "mxc://example/odd", info: { mimetype: {}, size: "9" } }),
    event("$bad", { msgtype: "m.image", body: "bad", url: "https://other.example/x" }),
    event("$text", { msgtype: "m.text", body: "plain", url: "mxc://example/ignored" }),
  ];
  const events = await collect(adapter.syncSince(null));
  const messages = events.flatMap(e => e.kind === "message.upserted" ? [e.message] : []);
  assert.deepEqual(messages.map(m => m.text), ["Look", "", "Voice message", "odd", "bad", "plain"]);
  assert.deepEqual(messages.map(m => m.attachments), [
    [{ id: "whatsapp:$image:media", externalId: "mxc://example/img", name: "a.png", mime: "image/png", size: 9,
      transcriptStatus: "none" }],
    [{ id: "whatsapp:$file:media", externalId: "mxc://example/doc", name: "a.pdf", mime: "application/pdf", size: null,
      transcriptStatus: "none" }],
    [{ id: "whatsapp:$voice:media", externalId: "mxc://example/ptt", name: "Voice message", mime: "audio/ogg", size: null,
      transcriptStatus: "pending", isVoiceNote: true }],
    [{ id: "whatsapp:$odd:media", externalId: "mxc://example/odd", name: "odd", mime: null, size: null, transcriptStatus: "none" }],
    [], [],
  ]);
});

test("Matrix leaves the quoted message out of a reply's text and file name, whatever the line ends", async () => {
  const { adapter, state } = fixture();
  const quote = "> <@ana:example> Private";
  const reply = (body: string, extra: object = {}) => ({
    type: "m.room.message", event_id: "$" + state.timeline.length, sender: "@peer:example", origin_server_ts: 1_700_000_000_000,
    content: { msgtype: "m.text", body, ...extra, "m.relates_to": { "m.in_reply_to": { event_id: "$old" } } },
  });
  const media = { msgtype: "m.image", url: "mxc://example/img" };
  for (const [body, extra] of [
    [`${quote}\n> more\n\nYes`], [`${quote}\r\n> more\r\n\r\nYes\r\nand no`], [`${quote}\nYes`], [quote], ["> typed\nYes"],
    [`${quote}\r\n\r\nplan.png`, media], [`${quote}\n\n`, media], [`${quote}\n\nLook`, { ...media, filename: "a.png" }],
  ] as [string, object?][]) state.timeline.push(reply(body, extra));
  const messages = (await collect(adapter.syncSince(null))).flatMap(e => e.kind === "message.upserted" ? [e.message] : []);
  assert.deepEqual(messages.map(m => [m.text, ...m.attachments.map(a => a.name)]), [
    ["Yes"], ["Yes\nand no"], ["Yes"], [""], ["> typed\nYes"], ["plan.png", "plan.png"], ["", null], ["Look", "a.png"],
  ]);
});

test("Matrix downloads media from v1, falls back to v3 only on 404, and rejects unsafe URIs", async () => {
  let v1 = 200;
  const { adapter, calls } = fixture("whatsapp", {}, call => {
    if (call.path.startsWith("/_matrix/client/v1/media/download/")) {
      return new Response(v1 === 200 ? bytes : "no", { status: v1, headers: { "Content-Type": "audio/ogg" } });
    }
    return call.path.startsWith("/_matrix/media/v3/download/")
      ? new Response(bytes, { headers: { "Content-Type": "application/octet-stream" } }) : undefined;
  });
  const attachment = { id: "x", externalId: "mxc://example:8448/abc_-1", name: "note.ogg", mime: "audio/opus" };
  assert.deepEqual(await adapter.downloadAttachment(attachment, "default"), { bytes, mime: "audio/ogg", name: "note.ogg" });
  assert.deepEqual(calls.map(c => c.path), ["/_matrix/client/v1/media/download/example:8448/abc_-1"]);
  assert.equal(calls[0]?.headers.get("authorization"), "Bearer fixture");
  v1 = 404;
  assert.equal((await adapter.downloadAttachment(attachment, "default")).mime, "audio/opus");
  assert.equal(calls.at(-1)?.path, "/_matrix/media/v3/download/example:8448/abc_-1");
  assert.equal(calls.at(-1)?.headers.get("authorization"), "Bearer fixture");
  v1 = 403;
  await assert.rejects(adapter.downloadAttachment(attachment, "default"), /Matrix HTTP 403/);
  const count = calls.length;
  for (const externalId of ["", "https://example/abc", "mxc://example", "mxc://example/", "mxc://example/..", "mxc://../abc",
    "mxc://example/../../client/v3/sync", "mxc://example/a%2Fb", "mxc://example/a?b=1", "mxc://user@example/abc", "mxc://example/abc\n"]) {
    await assert.rejects(adapter.downloadAttachment({ id: "x", externalId }, "default"), /Invalid Matrix media URI/);
  }
  assert.equal(calls.length, count);
});

test("Matrix sync sends a small filter, returns at once by default and supports abortable long polls", async () => {
  let hang = false;
  const { adapter, calls } = fixture("whatsapp", {}, call => hang && call.path.endsWith("/sync") ?
    new Promise((_resolve, reject) => call.signal?.addEventListener("abort", () => reject(new Error("aborted")))) : undefined);
  const syncs = () => calls.filter(c => c.path.endsWith("/sync"));
  await collect(adapter.syncLongPoll(25_000));
  await collect(adapter.syncSince(null));
  await collect(adapter.syncLongPoll(25_000));
  assert.deepEqual(syncs().map(c => c.query.get("timeout")), ["0", "0", "25000"]);
  assert.ok(syncs()[2]!.query.get("since"));
  const filter = JSON.parse(syncs()[0]!.query.get("filter")!) as Record<string, { timeline?: unknown }>;
  assert.deepEqual(filter.presence, { not_types: ["*"] });
  assert.deepEqual(filter.account_data, { not_types: ["*"] });
  assert.deepEqual(filter.room?.timeline, { limit: 20 });

  hang = true;
  const abort = new AbortController();
  const waiting = collect(adapter.syncLongPoll(25_000, abort.signal));
  setImmediate(() => abort.abort());
  assert.deepEqual(await waiting, []);
  assert.equal((await adapter.health()).status, "connected");
  const count = calls.length;
  assert.deepEqual(await collect(adapter.syncLongPoll(25_000, abort.signal)), []);
  assert.equal(calls.length, count);

  const slow = fixture("whatsapp", { syncTimeoutMs: 5000 });
  await collect(slow.adapter.syncSince(null));
  await collect(slow.adapter.syncSince(null));
  assert.deepEqual(slow.calls.filter(c => c.path.endsWith("/sync")).map(c => c.query.get("timeout")), ["0", "5000"]);
});

test("Matrix media uses the pinned homeserver address for binary uploads and downloads", async t => {
  const seen: { url: string; method?: string; address: string; body: unknown }[] = [];
  const reply = (url: string): object => {
    if (url.includes("/whoami")) return { user_id: "@me:example" };
    if (url.includes("/upload")) return { content_uri: "mxc://example/up" };
    if (url.includes("/send/")) return { event_id: "$sent" };
    if (url.includes("/messages")) return { chunk: [sendStatus("$sent")] };
    return { next_batch: "b", rooms: { join: joined("whatsapp") } };
  };
  t.mock.method(https, "request", ((url: string, options: https.RequestOptions, done: (response: unknown) => void) =>
    Object.assign(new EventEmitter(), {
      end(body: unknown) {
        options.lookup?.("matrix.example", {}, (_error, address) => {
          seen.push({ url, method: options.method, address: String(address), body });
        });
        const download = url.includes("/download/");
        const response = Object.assign(new EventEmitter(), {
          statusCode: 200, headers: { "content-type": download ? "audio/ogg" : "application/json" },
        });
        done(response);
        response.emit("data", download ? Buffer.from(bytes) : Buffer.from(JSON.stringify(reply(url))));
        response.emit("end");
      },
    })) as unknown as typeof https.request);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const { adapter, calls } = fixture("whatsapp", { homeserverAddress: "127.0.0.1" });
  await collect(adapter.syncSince(null));
  assert.equal((await adapter.send(request({ attachments: [image] }))).outcome, "sent");
  const upload = seen.find(c => c.url.includes("/upload"));
  assert.equal(upload?.method, "POST");
  assert.deepEqual(upload?.body, bytes);
  assert.equal(seen.find(c => c.url.includes("/send/"))?.method, "PUT");
  assert.deepEqual(await adapter.downloadAttachment({ id: "mxc://example/up" }, "default"),
    { bytes, mime: "audio/ogg", name: "up" });
  assert.ok(seen.every(c => c.address === "127.0.0.1"));
  assert.equal(calls.length, 0);
});

test("Matrix startRealtime pushes long-polled events when enabled and stops cleanly", async () => {
  let polls = 0;
  const received: InboundEvent[] = [];
  let releaseSecondPoll: (() => void) | undefined;
  const secondPollStarted = new Promise<void>(resolve => { releaseSecondPoll = resolve; });

  const { adapter } = fixture("whatsapp", { realtime: true, syncTimeoutMs: 5000 }, call => {
    if (!call.path.endsWith("/sync")) return undefined;
    polls += 1;
    if (polls === 1) {
      return Response.json({
        next_batch: "b1",
        rooms: {
          join: joined("whatsapp", [{
            type: "m.room.message",
            event_id: "$live1",
            sender: "@peer:example",
            origin_server_ts: 1_700_000_000_000,
            content: { msgtype: "m.text", body: "Live ping" },
          }]),
        },
      });
    }
    releaseSecondPoll?.();
    return new Promise((_resolve, reject) => {
      call.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  });

  assert.equal(adapter.manifest.capabilities.realtime, true);
  const stop = adapter.startRealtime(async events => {
    received.push(...events);
  });

  await secondPollStarted;
  stop();
  const texts = received.flatMap(e => e.kind === "message.upserted" ? [e.message.text] : []);
  assert.deepEqual(texts, ["Live ping"]);
  assert.equal(polls, 2);

  const disabled = fixture("whatsapp");
  assert.equal(disabled.adapter.manifest.capabilities.realtime, false);
  const noopStop = disabled.adapter.startRealtime(async () => {
    assert.fail("realtime disabled must not push");
  });
  noopStop();
});
