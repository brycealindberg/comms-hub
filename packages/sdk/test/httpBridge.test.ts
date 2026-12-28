import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { MSGSCHEMA_VERSION, type AdapterSendRequest, type InboundEvent } from "@comms-hub/contracts";
import { HttpBridgeAdapter, MatrixAdapter, runAdapterConformanceSuite } from "../src/index.ts";

const BASE = "http://127.0.0.1:9";
const fakeCredential = () => `fixture-${randomUUID()}`;

interface Call {
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
  readonly body: unknown;
}

const inbound = {
  kind: "message.upserted",
  accountId: "default",
  thread: { externalId: "room 1", title: "Build chat", isGroup: false, participantHandles: ["user-7"] },
  message: { externalId: "m1", sender: "Sam", senderId: "user-7", text: "Is the build green?", ts: 1_700_000_000_000 },
};

function fakeBridge(override?: (call: Call) => Response | Promise<Response> | undefined) {
  const calls: Call[] = [];
  const sent = new Map<string, string>();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname + url.search,
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const custom = await override?.(call);
    if (custom) return custom;
    if (url.pathname === "/health") return Response.json({ status: "connected" });
    if (url.pathname === "/events") return Response.json({ events: [inbound], cursor: "cursor-2" });
    if (url.pathname === "/threads/room%201/messages") {
      return Response.json({
        schema: MSGSCHEMA_VERSION,
        thread: { externalId: "room 1", title: "Build chat", isGroup: false },
        messages: [{
          id: "discord:m1", externalId: "m1", threadId: "room 1", channel: "discord", sender: "Sam",
          isFromMe: false, ts: 1_700_000_000_000, text: "Is the build green?", edits: [], deleted: false,
          reactions: [], attachments: [], truncated: false,
        }],
        count: 1, complete: true, truncated: false, more: null,
      });
    }
    if (url.pathname === "/send") {
      const key = (call.body as AdapterSendRequest).clientRequestId;
      if (!sent.has(key)) sent.set(key, `ext-${sent.size + 1}`);
      return Response.json({ outcome: "sent", externalMessageId: sent.get(key), ts: 1_700_000_000_500 });
    }
    return new Response("not found", { status: 404 });
  };
  return { calls, fetchImpl };
}

const sendRequest: AdapterSendRequest = {
  clientRequestId: "00000000-0000-4000-8000-000000000001",
  accountId: "default",
  externalThreadId: "room 1",
  text: "Yes, all green",
  isGroup: false,
};

runAdapterConformanceSuite("HttpBridgeAdapter", () => ({
  adapter: new HttpBridgeAdapter("discord", {
    baseUrl: BASE, allowSends: true, displayName: "Discord", fetchImpl: fakeBridge().fetchImpl,
  }),
  sampleThreadExternalId: "room 1",
  sampleSendRequest: sendRequest,
}));

test("HttpBridgeAdapter polls events, fills the channel and keeps the cursor", async () => {
  const bridge = fakeBridge();
  const adapter = new HttpBridgeAdapter("discord", {
    baseUrl: `${BASE}/`, displayMeta: { accentHex: "#5865F2", shortLabel: "DC" }, fetchImpl: bridge.fetchImpl,
  });
  assert.equal(adapter.manifest.transport, "http-bridge");
  assert.equal(adapter.manifest.displayName, "discord");
  const events: InboundEvent[] = [];
  for await (const ev of adapter.syncSince("cursor-1")) events.push(ev);
  assert.equal(bridge.calls[0]!.path, "/events?since=cursor-1");
  assert.equal(events.length, 1);
  assert.equal(events[0]!.channel, "discord");
  assert.equal(adapter.syncCursor, "cursor-2");
  const health = await adapter.health();
  assert.equal(health.status, "connected");
  assert.equal(health.transport, "http-bridge");
  assert.deepEqual(health.displayMeta, { accentHex: "#5865F2", shortLabel: "DC" });
  assert.ok(health.lastSyncAt);
});

test("HttpBridgeAdapter accepts a plain event array and rejects other channels", async () => {
  const plain = fakeBridge(call => call.path.startsWith("/events") ? Response.json([inbound]) : undefined);
  const adapter = new HttpBridgeAdapter("discord", { baseUrl: BASE, fetchImpl: plain.fetchImpl });
  const events: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(null)) events.push(ev);
  assert.equal(plain.calls[0]!.path, "/events");
  assert.equal(events.length, 1);

  const foreign = fakeBridge(call => call.path.startsWith("/events")
    ? Response.json({ events: [{ ...inbound, channel: "slack" }] }) : undefined);
  const strict = new HttpBridgeAdapter("discord", { baseUrl: BASE, fetchImpl: foreign.fetchImpl });
  await assert.rejects(async () => {
    for await (const _ev of strict.syncSince(null)) void _ev;
  }, /different channel/);
  assert.equal((await strict.health()).status, "degraded");
});

test("HttpBridgeAdapter sends API key, custom header and bearer token without leaking them", async () => {
  const [apiKey, bearer, headerKey, leaked] = [fakeCredential(), fakeCredential(), fakeCredential(), fakeCredential()];
  const bridge = fakeBridge(call => call.path === "/health" ? new Response("down", { status: 503 }) : undefined);
  const adapter = new HttpBridgeAdapter("discord", {
    baseUrl: BASE, apiKey, bearerToken: bearer, fetchImpl: bridge.fetchImpl,
  });
  const health = await adapter.health();
  assert.equal(bridge.calls[0]!.headers.get("x-api-key"), apiKey);
  assert.equal(bridge.calls[0]!.headers.get("authorization"), `Bearer ${bearer}`);
  assert.equal(health.status, "degraded");
  assert.equal(health.lastError, "Bridge health check failed (HTTP 503)");

  const custom = fakeBridge();
  const withHeader = new HttpBridgeAdapter("discord", {
    baseUrl: BASE, apiKey: headerKey, authHeader: "X-Bridge-Key", allowSends: true, fetchImpl: custom.fetchImpl,
  });
  await withHeader.send(sendRequest);
  assert.equal(custom.calls[0]!.headers.get("x-bridge-key"), headerKey);
  assert.equal(custom.calls[0]!.headers.get("x-api-key"), null);
  assert.equal(custom.calls[0]!.headers.get("idempotency-key"), sendRequest.clientRequestId);

  const unreachable = new HttpBridgeAdapter("discord", {
    baseUrl: BASE, apiKey: leaked, fetchImpl: async () => { throw new Error(`connect failed ${BASE}?k=${leaked}`); },
  });
  const down = await unreachable.health();
  assert.equal(down.status, "degraded");
  assert.equal(down.lastError, "Bridge unreachable");
  assert.ok(!JSON.stringify(down).includes(leaked));
});

test("HttpBridgeAdapter fails closed before sending", async () => {
  const bridge = fakeBridge();
  const make = (opts: Partial<ConstructorParameters<typeof HttpBridgeAdapter>[1]> = {}) =>
    new HttpBridgeAdapter("discord", { baseUrl: BASE, allowSends: true, fetchImpl: bridge.fetchImpl, ...opts });

  const cases: [HttpBridgeAdapter, AdapterSendRequest][] = [
    [make({ allowSends: false }), sendRequest],
    [make(), { ...sendRequest, isGroup: true }],
    [make(), { ...sendRequest, clientRequestId: "" }],
    [make(), { ...sendRequest, text: "   " }],
    [make({ baseUrl: undefined }), sendRequest],
    [make({ webhookOnly: true }), sendRequest],
  ];
  for (const [adapter, req] of cases) {
    const result = await adapter.send(req);
    assert.equal(result.outcome, "failed_before_send");
    assert.ok(result.error);
  }
  assert.equal(bridge.calls.length, 0, "no request leaves the hub when a send is blocked");

  const group = await make({ allowGroupSends: true }).send({ ...sendRequest, isGroup: true });
  assert.equal(group.outcome, "sent");
});

test("HttpBridgeAdapter maps bridge send responses to outcomes", async () => {
  const respond = (res: () => Response | Promise<Response>) => new HttpBridgeAdapter("discord", {
    baseUrl: BASE, allowSends: true,
    fetchImpl: fakeBridge(call => call.path === "/send" ? res() : undefined).fetchImpl,
  });
  const rejected = await respond(() => Response.json({ error: "unknown room" }, { status: 422 })).send(sendRequest);
  assert.deepEqual(rejected, { outcome: "failed_before_send", error: "unknown room" });
  assert.equal((await respond(() => new Response("", { status: 502 })).send(sendRequest)).outcome, "uncertain");
  assert.equal((await respond(() => new Response("not json")).send(sendRequest)).outcome, "uncertain");
  assert.equal((await respond(() => Response.json({ outcome: "maybe" })).send(sendRequest)).outcome, "uncertain");
  const thrown = new HttpBridgeAdapter("discord", {
    baseUrl: BASE, allowSends: true, fetchImpl: async () => { throw new Error("socket hang up"); },
  });
  assert.equal((await thrown.send(sendRequest)).outcome, "uncertain");
  const passthrough = await respond(() => Response.json({ outcome: "uncertain", error: "queued upstream" })).send(sendRequest);
  assert.deepEqual(passthrough, { outcome: "uncertain", externalMessageId: null, error: "queued upstream" });
  const opened = await respond(() => Response.json({ outcome: "sent", externalMessageId: "m1", externalThreadId: "room 2", recipientIds: ["u-7", 7] }))
    .send(sendRequest);
  assert.equal(opened.externalThreadId, "room 2");
  assert.deepEqual(opened.recipientIds, ["u-7"]);
});

test("HttpBridgeAdapter marks read and runs thread actions through the bridge", async () => {
  const bridge = fakeBridge(call => call.path.endsWith("/actions")
    ? Response.json({ ok: true, applied: { archived: true } })
    : call.path.endsWith("/read") ? new Response(null, { status: 204 }) : undefined);
  const adapter = new HttpBridgeAdapter("discord", {
    baseUrl: BASE, capabilities: { markRead: true, archive: true }, fetchImpl: bridge.fetchImpl,
  });
  await adapter.markRead("room 1", "default");
  const result = await adapter.performThreadAction({ action: "archive", accountId: "default", externalThreadId: "room 1" });
  assert.deepEqual(result, { ok: true, applied: { archived: true } });
  assert.deepEqual(bridge.calls.map(c => `${c.method} ${c.path}`), [
    "POST /threads/room%201/read",
    "POST /threads/room%201/actions",
  ]);

  const noRead = fakeBridge();
  await new HttpBridgeAdapter("discord", { baseUrl: BASE, fetchImpl: noRead.fetchImpl }).markRead("room 1", "default");
  assert.equal(noRead.calls.length, 0);
});

test("HttpBridgeAdapter webhook-only mode never polls and validates pushed events", async () => {
  const bridge = fakeBridge();
  const adapter = new HttpBridgeAdapter("alerts", { webhookOnly: true, baseUrl: BASE, fetchImpl: bridge.fetchImpl });
  assert.equal(adapter.manifest.transport, "webhook");
  assert.equal(adapter.manifest.capabilities.realtime, true);
  const before = await adapter.health();
  assert.equal(before.status, "connected");
  assert.equal(before.lastError, null);
  for await (const _ev of adapter.syncSince(null)) assert.fail("webhook-only adapters do not poll");
  assert.equal(bridge.calls.length, 0);

  const events = await adapter.handleWebhook({ channel: "alerts", headers: {}, body: { events: [inbound] } });
  assert.equal(events.length, 1);
  assert.equal(events[0]!.channel, "alerts");
  const upserted = events[0] as Extract<InboundEvent, { kind: "message.upserted" }>;
  assert.equal(upserted.message.channel, "alerts");
  assert.deepEqual(upserted.message.attachments, []);
  assert.ok((await adapter.health()).lastSyncAt);

  const read = await adapter.handleWebhook({
    channel: "alerts", headers: {}, body: [{ kind: "thread.read", externalThreadId: "room 1", unreadCount: 0 }],
  });
  assert.equal(read[0]!.kind, "thread.read");

  for (const body of [
    { events: [{ ...inbound, channel: "slack" }] },
    [{ kind: "message.exploded" }],
    [{ ...inbound, message: { externalId: "m2" } }],
    { nothing: true },
  ]) {
    await assert.rejects(adapter.handleWebhook({ channel: "alerts", headers: {}, body }));
  }
});

test("MatrixAdapter serves any bridged protocol with custom names and bot filtering", async () => {
  const me = "@owner:example";
  const fetchImpl: typeof fetch = async input => {
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname.replace("/_matrix/client/v3", ""));
    if (path === "/account/whoami") return Response.json({ user_id: me });
    if (path === "/sync") {
      const member = (id: string, name: string) => ({
        type: "m.room.member", state_key: id, sender: id, event_id: "$m" + id, origin_server_ts: 1,
        content: { membership: "join", displayname: name },
      });
      return Response.json({ next_batch: "b1", rooms: { join: {
        "!tg:example": {
          state: { events: [
            { type: "m.bridge", sender: "@bot:example", event_id: "$b", origin_server_ts: 1,
              content: { protocol: { id: "telegram" }, channel: { id: "chat-1" } } },
            member(me, "Me"), member("@telegram_42:example", "Lee"), member("@telegrambot:example", "Bridge bot"),
          ] },
          timeline: { events: [{
            type: "m.room.message", sender: "@telegram_42:example", event_id: "$hello", origin_server_ts: 1_700_000_000_000,
            content: { body: "Hello from Telegram", msgtype: "m.text" },
          }] },
        },
        "!wa:example": {
          state: { events: [{ type: "m.bridge", sender: "@bot:example", event_id: "$w", origin_server_ts: 1,
            content: { protocol: { id: "whatsapp" }, channel: { id: "1@s.whatsapp.net" } } }] },
          timeline: { events: [] },
        },
      } } });
    }
    return new Response("unexpected", { status: 500 });
  };
  const adapter = new MatrixAdapter("tg", {
    homeserverUrl: "https://matrix.example", accessToken: fakeCredential(), managementRoom: "!mgmt:example",
    protocolId: "telegram", displayName: "Telegram", botPattern: "^@telegrambot:", fetchImpl,
    displayMeta: { accentHex: "#229ED9" },
  });
  assert.equal(adapter.manifest.id, "tg");
  assert.equal(adapter.manifest.displayName, "Telegram");
  assert.equal(adapter.manifest.transport, "matrix-bridge");
  assert.deepEqual(adapter.manifest.displayMeta, { accentHex: "#229ED9" });
  const events: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(null)) events.push(ev);
  assert.equal(events.length, 1);
  const ev = events[0] as Extract<InboundEvent, { kind: "message.upserted" }>;
  assert.equal(ev.channel, "tg");
  assert.equal(ev.thread.externalId, "!tg:example");
  assert.deepEqual([...ev.thread.participantHandles].sort(), ["@telegram_42:example", "chat-1"]);
  assert.equal(ev.message.sender, "Lee");

  const plain = new MatrixAdapter("telegram", {
    homeserverUrl: "https://matrix.example", accessToken: fakeCredential(), managementRoom: "!mgmt:example",
  });
  assert.equal(plain.manifest.displayName, "telegram");
  assert.equal(new MatrixAdapter("whatsapp", plain["options"]).manifest.displayName, "WhatsApp");
  assert.equal(new MatrixAdapter("instagram", plain["options"]).manifest.displayName, "Instagram");
});

test("HTTP bridge mutations require sends, a pull bridge and matching capabilities", async () => {
  const { calls, fetchImpl } = fakeBridge(() => Response.json({ ok: true }));
  const capabilities = { react: true, edit: true, delete: true };
  for (const overrides of [{ allowSends: false }, { webhookOnly: true }, { capabilities: {} }, {}]) {
    const bridge = new HttpBridgeAdapter("chat", { baseUrl: BASE, allowSends: true, capabilities, fetchImpl, ...overrides });
    const allowed = !Object.keys(overrides).length;
    assert.equal((await bridge.react("room", "m/1", "👍", { remove: true })).ok, allowed);
    assert.equal((await bridge.editMessage("room", "m/1", "new")).ok, allowed);
    assert.equal((await bridge.deleteMessage("room", "m/1")).ok, allowed);
    if (!allowed) assert.equal(calls.length, 0);
  }
  assert.deepEqual(calls.map(c => [c.method, c.path]), [
    ["POST", "/reactions"], ["PATCH", "/messages/m%2F1"], ["DELETE", "/messages/m%2F1"],
  ]);
  assert.deepEqual(calls[0]?.body, { externalThreadId: "room", externalMessageId: "m/1", emoji: "👍", remove: true });
});

test("Matrix folds annotations and sends guarded reactions, replacements and redactions", async () => {
  const room = "!room:example";
  const bot = "@bridge:example";
  const message = { type: "m.room.message", event_id: "$msg", sender: "@peer:example",
    origin_server_ts: 1, content: { body: "old", msgtype: "m.text" } };
  const relation = { rel_type: "m.annotation", event_id: "$msg", key: "👍" };
  const calls: { path: string; body: unknown }[] = [];
  let own: unknown[] | null = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = decodeURIComponent(new URL(String(input)).pathname);
    if (path.endsWith("/relations/$msg/m.annotation/m.reaction")) {
      return Response.json(own ? { chunk: own } : {}, { status: own ? 200 : 500 });
    }
    if (path.endsWith("/whoami")) return Response.json({ user_id: "@self:example" });
    if (path.endsWith("/sync")) return Response.json({ next_batch: "next", rooms: { join: {
      management: { state: { events: [{ type: "m.room.member", state_key: bot, content: { membership: "join" } }] } },
      [room]: { state: { events: [{ type: "m.bridge", content: { protocol: { id: "chat" } } }] },
        timeline: { events: [message] } },
    } } });
    if (path.endsWith("/messages")) return Response.json({ chunk: [
      { ...message, type: "m.reaction", event_id: "$react", content: { "m.relates_to": relation } }, message,
    ] });
    assert.equal(init?.method, "PUT");
    calls.push({ path, body: JSON.parse(String(init.body)) });
    return Response.json({ event_id: "$receipt" });
  };
  for (const allowSends of [false, true]) {
    const adapter = new MatrixAdapter("chat", { homeserverUrl: "https://matrix.example", bot,
      accessToken: fakeCredential(), managementRoom: "management", allowSends, fetchImpl });
    assert.equal((await adapter.react(room, "$msg", "👍")).ok, false);
    for await (const event of adapter.syncSince(null)) assert.equal(event.channel, "chat");
    const page = await adapter.fetchThreadHistory(room);
    assert.equal(page.messages[0]?.reactions[0]?.key, "👍");
    assert.equal((await adapter.react(room, "$msg", "👍", { remove: true })).ok, allowSends);
    assert.equal(calls.length, 0);
    own = null;
    await assert.rejects(adapter.react(room, "$msg", "👍", { remove: true }));
    assert.deepEqual(await adapter.react(room, "$msg", "👍"), allowSends ? { ok: true, externalReactionId: "$receipt" }
      : { ok: false, error: "Matrix mutation unavailable" });
    own = [{ ...message, type: "m.reaction", event_id: "$theirs", content: { "m.relates_to": relation } },
      { ...message, type: "m.reaction", event_id: "$receipt", sender: "@self:example", content: { "m.relates_to": relation } }];
    assert.equal((await adapter.react(room, "$msg", "👍", { remove: true })).ok, allowSends);
    own = [];
    assert.equal((await adapter.editMessage(room, "$msg", "new")).ok, allowSends);
    assert.equal((await adapter.deleteMessage(room, "$msg")).ok, allowSends);
  }
  assert.equal(calls.length, 4);
  assert.ok(calls[0]!.path.includes("/send/m.reaction/"));
  assert.deepEqual(calls[0]!.body, { "m.relates_to": relation });
  assert.ok(calls[1]!.path.includes("/redact/$receipt/"));
  assert.deepEqual(calls[2]!.body, { body: "* new", msgtype: "m.text",
    "m.new_content": { body: "new", msgtype: "m.text" },
    "m.relates_to": { rel_type: "m.replace", event_id: "$msg" } });
  assert.ok(calls[3]!.path.includes("/redact/$msg/"));
});

test("Matrix sends a read receipt only where the channel, chat and send settings allow it", async () => {
  const calls: { method?: string; path: string }[] = [];
  let status = 200;
  const jids = { "!direct:example": "1@s.whatsapp.net", "!group:example": "1@g.us", "!news:example": "1@newsletter" };
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = decodeURIComponent(new URL(String(input)).pathname);
    if (path.endsWith("/whoami")) return Response.json({ user_id: "@self:example" });
    if (path.endsWith("/sync")) return Response.json({ next_batch: "next", rooms: { join: Object.fromEntries(
      Object.entries(jids).map(([room, id]) => [room, { state: { events: [
        { type: "m.bridge", content: { protocol: { id: "whatsapp" }, channel: { id } } },
      ] } }])) } });
    if (path.endsWith("/messages")) return Response.json({ chunk: [] });
    calls.push({ method: init?.method, path });
    return Response.json({}, { status });
  };
  const sent = async (options: object) => {
    const adapter = new MatrixAdapter("whatsapp", { homeserverUrl: "https://matrix.example", bot: "@bridge:example",
      accessToken: fakeCredential(), managementRoom: "management", allowSends: true, readReceipts: true,
      fetchImpl, ...options });
    for await (const event of adapter.syncSince(null)) void event;
    return Promise.all([...Object.keys(jids), "!unknown:example"].map(room => adapter.sendReadReceipt(room, "$msg")));
  };
  assert.deepEqual(await sent({ readReceipts: false, allowGroupSends: true }), [false, false, false, false]);
  assert.deepEqual(await sent({ allowSends: false, allowGroupSends: true }), [false, false, false, false]);
  assert.equal(calls.length, 0);
  assert.deepEqual(await sent({}), [true, false, false, false]);
  assert.deepEqual(calls, [{ method: "POST",
    path: "/_matrix/client/v3/rooms/!direct:example/receipt/m.read/$msg" }]);
  assert.deepEqual(await sent({ allowGroupSends: true }), [true, true, false, false]);
  status = 403;
  assert.deepEqual(await sent({}), [false, false, false, false]);
});

test("Matrix sync delivers reactions, edits and redactions made on the phone", async () => {
  const room = "!room:example";
  const event = (type: string, id: string, sender: string, content: unknown, more = {}) =>
    ({ type, event_id: id, sender, origin_server_ts: 5, content, ...more });
  const fetchImpl: typeof fetch = async (input) => {
    if (String(input).endsWith("/whoami")) return Response.json({ user_id: "@self:example" });
    const page = new URL(String(input));
    if (page.pathname.endsWith("/messages")) {
      return Response.json(page.searchParams.get("from") === "older"
        ? { chunk: [event("m.room.message", "$early", "@peer:example", { msgtype: "m.text", body: "early" })] }
        : { end: "older", chunk: [event("m.reaction", "$late", "@peer:example",
          { "m.relates_to": { rel_type: "m.annotation", event_id: "$early", key: "❤️" } })] });
    }
    return Response.json({ next_batch: "next", rooms: { join: { [room]: {
      state: { events: [{ type: "m.bridge", content: { protocol: { id: "chat" } } },
        { type: "m.room.member", state_key: "@peer:example", content: { membership: "join", displayname: "Ada" } }] },
      timeline: { events: [
        event("m.room.message", "$msg", "@peer:example", { msgtype: "m.text", body: "old" }),
        event("m.reaction", "$theirs", "@peer:example", { "m.relates_to": { rel_type: "m.annotation", event_id: "$old", key: "❤️" } }),
        event("m.reaction", "$mine", "@self:example", { "m.relates_to": { rel_type: "m.annotation", event_id: "$msg", key: "👍" } }),
        event("m.room.message", "$edit", "@peer:example", { msgtype: "m.text", body: "* new",
          "m.new_content": { msgtype: "m.text", body: "new" }, "m.relates_to": { rel_type: "m.replace", event_id: "$msg" } }),
        event("m.room.redaction", "$gone", "@peer:example", {}, { redacts: "$theirs" }),
      ] },
    } } } });
  };
  const adapter = new MatrixAdapter("chat", { homeserverUrl: "https://matrix.example", bot: "@bridge:example",
    accessToken: fakeCredential(), managementRoom: "management", fetchImpl });
  const seen: unknown[] = [];
  for await (const e of adapter.syncSince(null)) {
    seen.push(e.kind === "message.upserted" ? [e.kind, e.message.text, e.partial]
      : e.kind === "message.reaction" ? [e.kind, e.externalMessageId, e.reaction]
      : e.kind === "message.edited" ? [e.kind, e.externalMessageId, e.text]
      : e.kind === "message.deleted" ? [e.kind, e.externalMessageId] : [e.kind]);
  }
  assert.deepEqual(seen, [
    ["message.upserted", "old", true],
    ["message.reaction", "$old", { key: "❤️", emoji: "❤️", ts: 5, externalId: "$theirs", senderId: "@peer:example", sender: "Ada" }],
    ["message.reaction", "$msg", { key: "👍", emoji: "👍", ts: 5, externalId: "$mine", senderId: "me", sender: "Me" }],
    ["message.edited", "$msg", "new"],
    ["message.deleted", "$theirs"],
  ]);

  const history: unknown[] = [];
  for await (const e of adapter.backfill({ pageSize: 1 })) {
    if (e.kind === "message.upserted") history.push(e.message.externalId);
    if (e.kind === "message.reaction") history.push(e.reaction.externalId);
  }
  assert.deepEqual(history, ["$early", "$late"]);
});
