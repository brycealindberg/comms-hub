import { collect } from "./collect.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { WhatsAppMatrixAdapter } from "@comms-hub/adapter-whatsapp";
import { InstagramAdapter } from "@comms-hub/adapter-instagram";
import { createDefaultConfig } from "@comms-hub/core";
import { buildConfiguredCloudAdapters } from "../src/bootstrap.ts";

const bot = "@bridge:example";
const me = "@owner:example";
const managementRoom = "!management:example";
const portal = "!portal:example";
const initial = 1_798_000_000_123;

function fixture(channel: string, guardPath?: string) {
  const calls: string[] = [];
  const state = { now: initial, login: "CONNECTED", restricted: false, writes: 0, loginChecks: 0, empty: false };
  const msg = (sender: string, body: string) => ({
    event_id: "$" + body, origin_server_ts: initial, sender, type: "m.room.message", content: { body },
  });
  const bridged = (protocol: string) => ({
    type: "m.bridge", content: { protocol: { id: protocol }, channel: { id: "123@lid" } },
  });
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname.replace("/_matrix/client/v3", ""));
    calls.push(init?.method + " " + path);
    if (path === "/account/whoami") return Response.json({ user_id: me });
    if (path === "/sync") {
      const since = url.searchParams.get("since");
      if (since) {
        assert.equal(since, "first");
        return Response.json({ next_batch: "second", rooms: { join: { [portal]: {
          timeline: { events: [msg(me, "sent via Matrix"), msg("@whatsapp_lid-42:example", "sent on phone")] },
        } } } });
      }
      return Response.json({ next_batch: "first", rooms: { join: {
        [managementRoom]: {
          state: { events: [{ type: "m.room.member", state_key: bot, content: { membership: "join" } }] },
          timeline: { events: [msg(bot, "private")] },
        },
        "!other": { state: { events: [bridged(channel === "whatsapp" ? "instagram" : "whatsapp")] } },
        ...(!state.empty && { [portal]: {
          state: { events: [
            bridged(channel), { type: "m.room.name", content: { name: "Ada" } },
            { type: "m.room.member", state_key: "@ada:example", content: { membership: "join", displayname: "Ada C" } },
          ] },
          timeline: { events: [] }, unread_notifications: { notification_count: 6 },
        } }),
      } } });
    }
    if (path.includes("/send/")) {
      if (path.includes(managementRoom)) {
        state.loginChecks++;
        return Response.json({ event_id: "$login" });
      }
      state.writes++;
      return Response.json({ event_id: "$sent" });
    }
    if (path === "/rooms/" + managementRoom + "/messages") {
      return Response.json({ chunk: [msg(bot, "* `123` (account) - `" + state.login + "`"), { event_id: "$login" }] });
    }
    if (path === "/rooms/" + portal + "/messages") {
      return Response.json({ chunk: [
        { type: "com.beeper.message_send_status", sender: bot, content: {
          status: state.restricted ? "FAIL_PERMANENT" : "SUCCESS", "m.relates_to": { event_id: "$sent" },
          message: state.restricted ? "feedback_required" : "",
        } },
        msg("@ada:example", "The actual latest message"),
      ] });
    }
    throw new Error("Unexpected request");
  };
  return { calls, state, opts: {
    homeserverUrl: "https://matrix.invalid", managementRoom, bot, accessToken: "fixture",
    user: me, selfUsers: ["@whatsapp_lid-42:example"], fetchImpl, allowSends: true, guardPath, now: () => state.now,
  } };
}

test("Matrix WhatsApp isolates portals, loads actual history, carries unread counts and tracks both self identities", async () => {
  const { opts, calls } = fixture("whatsapp");
  const adapter = new WhatsAppMatrixAdapter(opts);
  const events = await collect(adapter.syncSince(null));
  assert.deepEqual(events.map(e => e.kind), ["message.upserted", "message.delivered"]);
  const first = events[0]!;
  assert.equal(first.kind, "message.upserted");
  assert.equal(first.thread.title, "Ada");
  assert.equal(first.thread.unreadCount, 6);
  assert.equal(first.thread.isGroup, false);
  assert.equal(first.message.sender, "Ada C");
  assert.equal(first.message.text, "The actual latest message");
  assert.equal((await adapter.fetchThreadHistory(portal)).messages[0]?.text, first.message.text);
  await assert.rejects(() => adapter.fetchThreadHistory("!other"));
  const next = await collect(adapter.syncSince(null));
  assert.equal(next.length, 2);
  assert.ok(next.every(e => e.kind === "message.upserted" && e.message.isFromMe && e.thread.unreadCount === 6));
  assert.ok(calls.every(path => path.startsWith("GET ")));
});

test("Instagram only reads its own portals without typing, receipts or login writes, and reports empty bridges", async () => {
  const { opts, calls, state } = fixture("instagram");
  const adapter = new InstagramAdapter(opts);
  assert.deepEqual((await collect(adapter.syncSince(null))).map(e => e.kind), ["message.upserted", "message.delivered"]);
  await adapter.fetchThreadHistory(portal);
  assert.ok(calls.every(path => path.startsWith("GET ") && !/receipt|typing|read_markers/.test(path)));
  state.empty = true;
  const empty = new InstagramAdapter(opts);
  assert.deepEqual(await collect(empty.syncSince(null)), []);
  assert.equal((await empty.health()).status, "degraded");
});

test("Instagram enforces fresh login, 20 s gap, persisted 24 h restriction and rolling 40 send cap", async t => {
  const dir = mkdtempSync(join(tmpdir(), "hub-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "guard.json");
  const { opts, state } = fixture("instagram", path);
  let adapter = new InstagramAdapter(opts);
  const sync = async () => collect(adapter.syncSince(null));
  const send = async (target = portal) => (await adapter.send({
    accountId: "default", externalThreadId: target, clientRequestId: randomUUID(), text: "Hello", isGroup: false,
  })).outcome;
  await sync();
  assert.equal(await send(managementRoom), "failed_before_send");
  state.login = "DISCONNECTED";
  assert.equal(await send(), "failed_before_send");
  assert.equal(state.writes, 0);
  state.login = "BACKFILLING";
  assert.equal(await send(), "sent");
  state.now += 19999;
  assert.equal(await send(), "failed_before_send");
  state.now++;
  state.restricted = true;
  assert.equal(await send(), "uncertain");
  adapter = new InstagramAdapter(opts);
  await sync();
  state.now += 86_399_999;
  await sync();
  assert.equal(await send(), "failed_before_send");
  state.restricted = false;
  state.now++;
  assert.equal(await send(), "sent");
  writeFileSync(path, JSON.stringify({ sends: Array(40).fill(state.now - 30_000), holdUntil: 0 }));
  adapter = new InstagramAdapter(opts);
  await sync();
  assert.equal(await send(), "failed_before_send");
  assert.equal(state.writes, 3);
  assert.equal(state.loginChecks, 4);
});

/** A WhatsApp adapter whose syncs return the given management notices and chat messages, one entry per sync. */
function loginFixture(syncs: readonly { management?: object; chat?: object[] }[], history: readonly object[] = []) {
  const { opts: base } = fixture("whatsapp");
  const state = { historyReads: 0, historyFails: false };
  let index = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = decodeURIComponent(new URL(String(input)).pathname.replace("/_matrix/client/v3", ""));
    if (path === `/rooms/${managementRoom}/messages`) {
      state.historyReads++;
      return state.historyFails ? new Response(null, { status: 500 }) : Response.json({ chunk: history });
    }
    if (path === `/rooms/${portal}/messages`) return Response.json({ chunk: [] });
    if (path !== "/sync") return base.fetchImpl(input, init);
    const { management, chat } = syncs[index++] ?? {};
    return Response.json({ next_batch: "batch" + index, rooms: { join: {
      ...((management || index === 1) && { [managementRoom]: { timeline: management ?? {} } }),
      ...((chat || index === 1) && { [portal]: {
        state: { events: [{ type: "m.bridge", content: { protocol: { id: "whatsapp" }, channel: { id: "123@lid" } } }] },
        timeline: { events: chat ?? [] },
      } }),
    } } });
  };
  const adapter = new WhatsAppMatrixAdapter({ ...base, fetchImpl });
  const syncedHealth = async () => {
    await collect(adapter.syncSince(null));
    const { status, lastError } = await adapter.health();
    return { status, lastError };
  };
  return { state, syncedHealth };
}

const loginNotice = (event: string, at = initial, sender = bot) => ({
  type: "m.room.message", event_id: "$" + event + at, sender, origin_server_ts: at,
  content: { body: "State update", "fi.mau.bridge_state": {
    state_event: event, ...(event === "BAD_CREDENTIALS" && { error: "wa-logged-out" }),
  } },
});
const chatMessage = (sender: string, at: number) =>
  ({ type: "m.room.message", event_id: "$chat" + at, sender, origin_server_ts: at, content: { body: "Hi" } });
const LOGGED_OUT = {
  status: "degraded", lastError: "WhatsApp is logged out of its bridge. Link the device again (wa-logged-out)",
};
const LOGGED_IN = { status: "connected", lastError: null };

test("Matrix WhatsApp health reports a logged-out bridge although the sync works, until the bridge reconnects", async () => {
  const { syncedHealth } = loginFixture([
    { management: { events: [loginNotice("CONNECTED", initial - 1), loginNotice("BAD_CREDENTIALS")] } },
    {},
    { management: { events: [loginNotice("CONNECTED", initial + 1)] } },
  ]);
  assert.deepEqual(await syncedHealth(), LOGGED_OUT);
  assert.deepEqual(await syncedHealth(), LOGGED_OUT);
  assert.deepEqual(await syncedHealth(), LOGGED_IN);
});

test("Matrix WhatsApp finds a logout that the sync no longer shows, and looks again after a failed look back", async () => {
  const history = [loginNotice("BAD_CREDENTIALS"), loginNotice("CONNECTED", initial - 1)];
  const { state, syncedHealth } = loginFixture([
    { management: { events: [chatMessage(bot, initial + 1)], limited: true } }, {}, {},
    { management: { events: [chatMessage(bot, initial + 2)], limited: true } },
  ], history);
  state.historyFails = true;
  assert.deepEqual(await syncedHealth(), LOGGED_IN);
  state.historyFails = false;
  assert.deepEqual(await syncedHealth(), LOGGED_OUT);
  assert.deepEqual(await syncedHealth(), LOGGED_OUT);
  assert.equal(state.historyReads, 2);
  history.unshift(loginNotice("CONNECTED", initial + 1));
  assert.deepEqual(await syncedHealth(), LOGGED_IN);
  assert.equal(state.historyReads, 3);
});

test("Matrix WhatsApp only lets a clearly newer message from someone else end a logout", async () => {
  const { syncedHealth } = loginFixture([
    { management: { events: [loginNotice("BAD_CREDENTIALS")] }, chat: [chatMessage("@ada:example", initial - 1)] },
    { chat: [chatMessage("@ada:example", initial + 60_000)] },
    { chat: [chatMessage(me, initial + 90_000), chatMessage("@whatsapp_lid-42:example", initial + 90_001)] },
    { chat: [chatMessage("@ada:example", initial + 60_001)] },
    { management: { events: [loginNotice("BAD_CREDENTIALS", initial + 120_000)] } },
  ]);
  for (const expected of [LOGGED_OUT, LOGGED_OUT, LOGGED_OUT, LOGGED_IN, LOGGED_OUT]) {
    assert.deepEqual(await syncedHealth(), expected);
  }
});

test("Matrix WhatsApp ignores login notices that the bridge bot did not send, and states that are no problem", async () => {
  const { syncedHealth } = loginFixture([
    { management: { events: [loginNotice("BAD_CREDENTIALS", initial, "@ada:example")] } },
    { management: { events: [loginNotice("BACKFILLING")] } },
    { management: { events: [loginNotice("TRANSIENT_DISCONNECT", initial + 1)] } },
  ]);
  assert.deepEqual(await syncedHealth(), LOGGED_IN);
  assert.deepEqual(await syncedHealth(), LOGGED_IN);
  assert.equal((await syncedHealth()).status, "degraded");
});

test("bootstrap config keeps shim and default Mac edge separate from Matrix and Rust modes", () => {
  const build = (channels: Record<string, object>) => buildConfiguredCloudAdapters(createDefaultConfig({ channels }), {});
  assert.deepEqual(build({ imessage: { enabled: true }, upwork: { enabled: true, mode: "edge" } }), []);
  assert.equal(build({ whatsapp: { enabled: true, shimBaseUrl: "http://localhost" } })[0]?.constructor.name, "WhatsAppAdapter");
  assert.ok(build({ whatsapp: { enabled: true, mode: "matrix" } })[0] instanceof WhatsAppMatrixAdapter);
  assert.equal(build({ imessage: { enabled: true, backend: "imessage-rs" } })[0]?.manifest.hostAffinity, "cloud");
});

const LOOKUP = "resolve-identifier +15550100001";
const START = "start-chat +15550100001";
const NUMBER_JID = "15550100001@s.whatsapp.net";
const found = "Found `lid-77` / Ada";
const created = "Created chat with `lid-77` / [Ada](https://matrix.to/#/@whatsapp\\_lid-77:example): " +
  "[Ada](https://matrix.to/#/%21new%3Aexample?via=example)";

type Line = readonly [sender: string, body: string, id?: string] | { readonly ends: string; readonly by?: string; readonly status?: string };
const DONE: Line = { ends: "$own" };

const ADA_HIDDEN = "@whatsapp_lid-77:example";
const ADA_NUMBER = "@whatsapp_15550100001:example";
const OWN_HIDDEN = "@whatsapp_lid-43:example";
const BEA_HIDDEN = "@whatsapp_lid-88:example";
const member = (user: string, membership = "join") =>
  ({ type: "m.room.member", sender: bot, state_key: user, content: { membership } });
/** How the bridge names the users in a room that are no real other person. */
const service = (users: string[], sender = bot) =>
  ({ type: "io.element.functional_members", sender, state_key: "", content: { service_members: users } });

/**
 * A management room where the bridge answers each command with the given lines. `$own` is the command itself.
 * `extra` is more state of the new room, `known` more state of a room the hub already has, `later` its next change.
 */
function startChatFixture(opts: {
  lookup?: readonly Line[]; start?: readonly Line[]; before?: readonly Line[]; jid?: string;
  extra?: readonly object[]; known?: readonly { type: string }[]; later?: object;
} = {}) {
  const { opts: base } = fixture("whatsapp");
  const room = "!new:example";
  const writes: [string, string][] = [];
  const paths: string[] = [];
  const timeline: object[] = [];
  const add = (lines: readonly Line[], own = "") => {
    for (const line of lines) {
      timeline.push("ends" in line ? {
        type: "com.beeper.message_send_status", event_id: "$" + timeline.length, sender: line.by ?? bot,
        content: { status: line.status ?? "SUCCESS", "m.relates_to": { event_id: line.ends === "$own" ? own : line.ends } },
      } : {
        type: "m.room.message", event_id: line[2] ?? "$" + timeline.length, sender: line[0], origin_server_ts: initial,
        content: { msgtype: "m.notice", body: line[1] },
      });
    }
  };
  add(opts.before ?? [[me, "start-chat +15550100009", "$old"], [bot, created.replace("new", "older")], { ends: "$old" }]);
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = decodeURIComponent(new URL(String(input)).pathname.replace("/_matrix/client/v3", ""));
    paths.push(path);
    if (path.includes("/send/m.room.message/")) {
      const target = path.split("/")[2]!;
      const { body } = JSON.parse(String(init?.body)) as { body: string };
      writes.push([target, body]);
      if (target !== managementRoom) return Response.json({ event_id: "$sent" });
      const own = "$command" + writes.length;
      add([[me, body, own], ...(body === LOOKUP ? opts.lookup ?? [[bot, found], DONE] : opts.start ?? [[bot, created], DONE])], own);
      return Response.json({ event_id: own });
    }
    if (path === `/rooms/${managementRoom}/messages`) return Response.json({ chunk: [...timeline].reverse() });
    if (path === `/rooms/${room}/state`) {
      return Response.json([
        { type: "m.bridge", content: { protocol: { id: "whatsapp" }, channel: { id: opts.jid ?? "77@lid" } } },
        ...[me, bot, opts.jid === NUMBER_JID ? ADA_NUMBER : ADA_HIDDEN].map(user => member(user)), ...opts.extra ?? [],
      ]);
    }
    if (path === "/sync" && opts.known) {
      const { searchParams } = new URL(String(input));
      if (searchParams.has("since")) return Response.json({ next_batch: "first", rooms: opts.later });
      const data = await (await base.fetchImpl(input, init)).json() as {
        rooms: { join: Record<string, { state: { events: object[] } }> };
      };
      // A server sends only the kinds of state the hub asks for.
      const { room: { state: { types } } } = JSON.parse(searchParams.get("filter")!) as { room: { state: { types: string[] } } };
      data.rooms.join[portal]!.state.events.push(...opts.known.filter(e => types.includes(e.type)));
      return Response.json(data);
    }
    if (path === `/rooms/${room}/messages`) {
      return Response.json({ chunk: [{ type: "com.beeper.message_send_status", sender: bot, content: {
        status: "SUCCESS", "m.relates_to": { event_id: "$sent" },
      } }] });
    }
    return base.fetchImpl(input, init);
  };
  return { room, writes, paths, options: { ...base, fetchImpl } };
}

const firstMessage = () => ({
  accountId: "default", externalThreadId: NUMBER_JID, clientRequestId: randomUUID(), text: "Hi Ada", isGroup: false,
});

test("Matrix WhatsApp looks up the number, opens its chat and sends the first message into that room", async () => {
  for (const [name, opts] of Object.entries({
    "hidden id": {},
    "phone number id": { lookup: [[bot, "Found `15550100001` / Ada"], DONE], jid: NUMBER_JID },
    "no name": { lookup: [[bot, "Found `lid-77`"], DONE] },
    "a name that looks like an answer": { lookup: [[bot, "Found `lid-77` / Found `lid-88` / Bea"], DONE] },
  } satisfies Record<string, Parameters<typeof startChatFixture>[0]>)) {
    const { room, writes, paths, options } = startChatFixture(opts);
    const adapter = new WhatsAppMatrixAdapter(options);
    await collect(adapter.syncSince(null));
    assert.deepEqual(await adapter.send(firstMessage()),
      { outcome: "sent", externalMessageId: "$sent", externalThreadId: room, recipientIds: opts.jid ?
        [NUMBER_JID, "@whatsapp_15550100001:example"] : ["77@lid", "@whatsapp_lid-77:example"] }, name);
    assert.deepEqual(writes, [[managementRoom, LOOKUP], [managementRoom, START], [room, "Hi Ada"]], name);
    assert.ok(!paths.some(path => path.startsWith("/profile/")), name);
  }
});

test("Matrix WhatsApp sends a first message into a room with only this person and the user's own identities", async () => {
  const rooms: Record<string, [Parameters<typeof startChatFixture>[0], recipients?: string[]]> = {
    "our own bridge user, as the bridge marks it": [{ extra: [member(OWN_HIDDEN), service([OWN_HIDDEN, bot])] }],
    "our own bridge user, marked before it is invited": [{ extra: [service([bot, OWN_HIDDEN]), member(OWN_HIDDEN, "invite")] }],
    "our own bridge user under our number": [
      { lookup: [[bot, "Found `15550100001` / Ada"], DONE], jid: NUMBER_JID,
        extra: [member("@whatsapp_15550100009:example"), service(["@whatsapp_15550100009:example", bot])] },
      [NUMBER_JID, ADA_NUMBER]],
    "our own bridge user next to a WhatsApp AI bot that has left": [
      { extra: [member(OWN_HIDDEN), member("@whatsapp_13135550100:example", "leave"),
        service([OWN_HIDDEN, bot, "@whatsapp_13135550100:example"])] }],
    "our own bridge user from selfUsers, unmarked": [{ extra: [member("@whatsapp_lid-42:example")] }],
    "our own bridge user, marked only in another room": [
      { extra: [member(OWN_HIDDEN)], known: [service([OWN_HIDDEN, bot])] }],
    "our own account, still invited": [{ extra: [member(me, "invite")] }],
    "the person under both forms": [{ extra: [member(ADA_NUMBER)] }, ["77@lid", ADA_HIDDEN, ADA_NUMBER]],
    "someone who left or was removed": [{ extra: [member(BEA_HIDDEN, "leave"), member("@guest:example", "ban")] }],
  };
  for (const [name, [opts, recipientIds = ["77@lid", ADA_HIDDEN]]] of Object.entries(rooms)) {
    const { room, writes, options } = startChatFixture(opts);
    const adapter = new WhatsAppMatrixAdapter(options);
    await collect(adapter.syncSince(null));
    assert.deepEqual(await adapter.send(firstMessage()),
      { outcome: "sent", externalMessageId: "$sent", externalThreadId: room, recipientIds }, name);
    assert.deepEqual(writes.at(-1), [room, "Hi Ada"], name);
  }
});

test("Matrix WhatsApp counts our own bridge user as us, never as a participant", async () => {
  const people = async (known: { type: string }[]) => {
    const { options } = startChatFixture({ known });
    const events = await collect(new WhatsAppMatrixAdapter(options).syncSince(null));
    const event = events.find(e => e.kind === "message.upserted" && e.thread.externalId === portal);
    assert.ok(event?.kind === "message.upserted");
    return event.thread.participantHandles;
  };
  const joined = [member(OWN_HIDDEN), member("@whatsapp_lid-123:example")];
  assert.deepEqual(await people([...joined, service([OWN_HIDDEN, bot])]),
    ["@ada:example", "@whatsapp_lid-123:example", "123@lid"]);
  assert.ok((await people(joined)).includes(OWN_HIDDEN));
  // The person the room belongs to is never us, whatever the list says.
  assert.ok((await people([...joined, service(["@whatsapp_lid-123:example", bot])])).includes("@whatsapp_lid-123:example"));
});

test("Matrix WhatsApp stops counting a bridge user as us once no room marks it", async () => {
  const known = [member(OWN_HIDDEN), member("@whatsapp_lid-123:example"), service([OWN_HIDDEN, bot])];
  const said = (sender: string) =>
    ({ events: [{ type: "m.room.message", event_id: "$late", sender, origin_server_ts: initial, content: { body: "Hi" } }] });
  const unmarked = { state: { events: [service([bot])] }, timeline: said(OWN_HIDDEN) };
  const beas = { timeline: said(BEA_HIDDEN), state: { events: [
    { type: "m.bridge", content: { protocol: { id: "whatsapp" }, channel: { id: "88@lid" } } }, member(BEA_HIDDEN),
  ] } };
  for (const [name, later, handles] of [
    ["the mark is gone", { join: { [portal]: unmarked } }, ["@ada:example", OWN_HIDDEN, "@whatsapp_lid-123:example", "123@lid"]],
    ["the room is gone", { leave: { [portal]: {} }, join: { "!bea:example": beas } }, [BEA_HIDDEN, "88@lid"]],
  ] as const) {
    const { writes, options } = startChatFixture({ known, later, extra: [member(OWN_HIDDEN)] });
    const adapter = new WhatsAppMatrixAdapter(options);
    await collect(adapter.syncSince(null));
    const [event] = await collect(adapter.syncSince(null));
    assert.ok(event?.kind === "message.upserted");
    assert.equal(event.message.isFromMe, false, name);
    assert.deepEqual(event.thread.participantHandles, handles, name);
    const result = await adapter.send(firstMessage());
    assert.ok(result.outcome === "failed_before_send" && /also holds someone else/.test(result.error ?? ""), name);
    assert.ok(writes.every(([target]) => target === managementRoom), name);
  }
});

test("Matrix WhatsApp sends nothing unless one finished answer names the contact of the room it opened", async t => {
  // The adapter polls for up to 16 s. Run its waits at once.
  t.mock.method(globalThis, "setTimeout", (done: () => void) => setImmediate(done));
  const older = [me, "resolve-identifier +15550100009", "$old"] as const;
  const late = [bot, "Found `lid-88` / Bea"] as const;
  const lookupFails: Record<string, [Parameters<typeof startChatFixture>[0], RegExp]> = {
    "not on WhatsApp": [
      { lookup: [[bot, "Failed to resolve identifier: the server said +15550100001 is not on WhatsApp"], DONE] }, /not on WhatsApp/],
    "not logged in": [{ lookup: [[bot, "That command requires you to be logged in."], DONE] }, /could not look up/],
    "another phone number": [{ lookup: [[bot, "Found `15550100009` / Ada"], DONE] }, /did not confirm this number/],
    "a name with a fake answer and no id": [{ lookup: [[bot, "Found Ada Found `lid-77` / Ada"], DONE] }, /could not look up/],
    "a fake answer on the second line": [{ lookup: [[bot, "Found\nFound `lid-77` / Ada"], DONE] }, /could not look up/],
    "late answer to an earlier command, instead of ours": [{ before: [older], lookup: [late, DONE] }, /earlier bridge command/],
    "late answer to an earlier command that then finishes": [
      { before: [older], lookup: [late, { ends: "$old" }, DONE] }, /earlier bridge command/],
    "late answer to an earlier command, and ours": [{ before: [older], lookup: [late, [bot, found], DONE] }, /earlier bridge command/],
    "earlier command, finished only according to someone else": [
      { before: [older, { ends: "$old", by: me }] }, /earlier bridge command/],
    "two answers": [{ lookup: [[bot, found], [bot, found], DONE] }, /one clear answer/],
    "no answer": [{ lookup: [DONE] }, /one clear answer/],
    "answer after the end": [{ lookup: [DONE, [bot, found]] }, /one clear answer/],
    "failed command": [{ lookup: [[bot, found], { ends: "$own", status: "FAIL_PERMANENT" }] }, /one clear answer/],
    "another command in between": [{ lookup: [[me, "start-chat +15550100009"], [bot, found], DONE] }, /another command/],
    "no end": [{ lookup: [[bot, found]] }, /did not finish in time/],
    "end still pending": [{ lookup: [[bot, found], { ends: "$own", status: "PENDING" }] }, /did not finish in time/],
    "end of another command": [{ lookup: [[bot, found], { ends: "$old" }] }, /did not finish in time/],
    "end from someone else": [{ lookup: [[bot, found], { ends: "$own", by: me }] }, /did not finish in time/],
  };
  const startFails: typeof lookupFails = {
    "room of another hidden id": [{ jid: "78@lid" }, /different chat/],
    "room of another number": [{ jid: "15550100002@s.whatsapp.net" }, /different chat/],
    "room of the number, but the lookup named a hidden id": [{ jid: NUMBER_JID }, /different chat/],
    "group": [{ jid: "123@g.us" }, /different chat/],
    "room of the id in a fake answer": [{ lookup: [[bot, "Found `lid-88` / Found `lid-77` / Ada"], DONE] }, /different chat/],
    "refused": [{ start: [[bot, "Failed to resolve identifier: Failed to create portal room"], DONE] }, /could not start/],
    "a name with a link to another room": [
      { start: [[bot, created.replace("[Ada]", "[Ada](https://matrix.to/#/!evil:example) [x]")], DONE] }, /could not start/],
    "two answers to start-chat": [{ start: [[bot, created], [bot, created], DONE] }, /one clear answer/],
    "another command during start-chat": [{ start: [[me, "start-chat +15550100009"], [bot, created], DONE] }, /another command/],
    "no end of start-chat": [{ start: [[bot, created]] }, /did not finish in time/],
    "another contact in the room": [{ extra: [member(BEA_HIDDEN)] }, /also holds someone else/],
    "another contact, still invited": [{ extra: [member(BEA_HIDDEN, "invite")] }, /also holds someone else/],
    "another contact by number": [{ extra: [member("@whatsapp_15550100002:example")] }, /also holds someone else/],
    "a contact whose id only starts the same": [{ extra: [member("@whatsapp_lid-777:example")] }, /also holds someone else/],
    "the same id on another server": [{ extra: [member("@whatsapp_lid-77:other.example")] }, /also holds someone else/],
    "another Matrix user": [{ extra: [member("@guest:example")] }, /also holds someone else/],
    "another contact next to our own": [
      { extra: [member(OWN_HIDDEN), member(BEA_HIDDEN), service([OWN_HIDDEN, bot])] }, /also holds someone else/],
    "a contact marked by someone else": [
      { extra: [member(BEA_HIDDEN), service([BEA_HIDDEN, bot], me)] }, /also holds someone else/],
    "two marked contacts": [
      { extra: [member(OWN_HIDDEN), member(BEA_HIDDEN), service([OWN_HIDDEN, BEA_HIDDEN, bot])] }, /also holds someone else/],
    "a WhatsApp AI bot": [
      { extra: [member("@whatsapp_13135550100:example"), service([bot, "@whatsapp_13135550100:example"])] },
      /also holds someone else/],
    "a marked user of another server": [
      { extra: [member("@whatsapp_lid-43:other.example"), service([bot, "@whatsapp_lid-43:other.example"])] },
      /also holds someone else/],
  };
  for (const [cases, commands] of [[lookupFails, [LOOKUP]], [startFails, [LOOKUP, START]]] as const) {
    for (const [name, [opts, error]] of Object.entries(cases)) {
      const { writes, options } = startChatFixture(opts);
      const adapter = new WhatsAppMatrixAdapter(options);
      await collect(adapter.syncSince(null));
      const result = await adapter.send(firstMessage());
      assert.equal(result.outcome, "failed_before_send", name);
      assert.match(result.error ?? "", error, name);
      assert.deepEqual(writes, commands.map(body => [managementRoom, body]), name);
    }
  }
  const { writes, options } = startChatFixture();
  const locked = new WhatsAppMatrixAdapter({ ...options, allowSends: false });
  await collect(locked.syncSince(null));
  assert.equal((await locked.send(firstMessage())).outcome, "failed_before_send");
  assert.equal(writes.length, 0);
});

test("Matrix resumes portal state and fills limited timelines in order before acknowledging a batch", async () => {
  const { opts } = fixture("whatsapp");
  const anchor = "$The actual latest message";
  const msg = (event_id: string) => ({
    event_id, origin_server_ts: initial, sender: "@ada:example", type: "m.room.message", content: { body: event_id },
  });
  const first = new WhatsAppMatrixAdapter(opts);
  await collect(first.syncSince(null));
  const saved = first.syncCursor;
  assert.ok(saved);
  let broken = true;
  const pages: string[] = [];
  const adapter = new WhatsAppMatrixAdapter({ ...opts, fetchImpl: async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/sync")) {
      assert.equal(url.searchParams.get("since"), "first");
      return Response.json({ next_batch: "second", rooms: { join: { [portal]: {
        timeline: { limited: true, prev_batch: "edge", events: [msg("$new")] },
      } } } });
    }
    if (decodeURIComponent(url.pathname).endsWith(portal + "/messages")) {
      const from = url.searchParams.get("from")!;
      pages.push(from);
      if (from === "edge") return Response.json({ chunk: [msg("$new"), msg("$b")], end: "older" });
      if (broken) return Response.json({ chunk: [], end: "older" });
      return Response.json({ chunk: [msg("$b"), msg("$a"), msg(anchor), msg("$old")] });
    }
    return opts.fetchImpl(input, init);
  } });
  await assert.rejects(collect(adapter.syncSince(saved)), /gap/i);
  assert.equal(adapter.syncCursor, saved);
  broken = false;
  const iter = adapter.syncSince(saved)[Symbol.asyncIterator]();
  await iter.next();
  await iter.return?.();
  assert.equal(adapter.syncCursor, saved);
  const events = await collect(adapter.syncSince(saved));
  assert.deepEqual(events.flatMap(e => e.kind === "message.upserted" ? [[e.thread.title, e.message.text]] : []),
    [["Ada", "$a"], ["Ada", "$b"], ["Ada", "$new"]]);
  assert.deepEqual(pages, ["edge", "older", "edge", "older", "edge", "older"]);
  assert.notEqual(adapter.syncCursor, saved);
});

test("Matrix persists empty batches and bounds recovery when the checkpoint is unreachable", async () => {
  const { opts } = fixture("whatsapp");
  let pages = 0;
  let gap = false;
  const adapter = new WhatsAppMatrixAdapter({ ...opts, fetchImpl: async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/sync") && url.searchParams.has("since")) {
      if (!gap) return Response.json({ next_batch: "empty" });
      assert.equal(url.searchParams.get("since"), "empty");
      return Response.json({ next_batch: "unsafe", rooms: { join: { [portal]: {
        timeline: { limited: true, prev_batch: "edge", events: [] },
      } } } });
    }
    if (gap && url.pathname.endsWith("/messages")) return Response.json({ chunk: [], end: String(++pages) });
    return opts.fetchImpl(input, init);
  } });
  await collect(adapter.syncSince(null));
  const first = adapter.syncCursor;
  assert.deepEqual(await collect(adapter.syncSince(null)), []);
  const empty = adapter.syncCursor;
  assert.notEqual(empty, first);
  gap = true;
  await assert.rejects(collect(adapter.syncSince(null)), /gap/i);
  assert.ok(pages > 0 && pages <= 20);
  assert.equal(adapter.syncCursor, empty);
});

test("Matrix realtime resumes from the cursor store and leaves rejected batches unacknowledged", async () => {
  const { opts } = fixture("whatsapp");
  const saved = new Map<string, string>();
  const cursorStore = {
    get: (key: string) => saved.get(key) ?? null,
    set: (key: string, value: string) => { saved.set(key, value); },
  };
  await collect(new WhatsAppMatrixAdapter({ ...opts, cursorStore }).syncSince(null));
  const before = saved.get("whatsapp");
  assert.ok(before);
  const realtime = new WhatsAppMatrixAdapter({ ...opts, cursorStore, realtime: true });
  let resolve!: (count: number) => void;
  const result = new Promise<number>(done => { resolve = done; });
  const stop = realtime.startRealtime(async batch => {
    stop();
    resolve(batch.length);
    throw new Error("ingest failed");
  });
  assert.equal(await result, 2);
  assert.equal(saved.get("whatsapp"), before);
  const restarted = new WhatsAppMatrixAdapter({ ...opts, cursorStore });
  const retry = await collect(restarted.syncSince(null));
  assert.equal(retry.length, 2);
  assert.notEqual(saved.get("whatsapp"), before);
});

test("abandoning a fresh Matrix batch retries the initial room history on the same adapter", async () => {
  const { opts } = fixture("whatsapp");
  const adapter = new WhatsAppMatrixAdapter(opts);
  const stream = adapter.syncSince(null)[Symbol.asyncIterator]();
  assert.equal((await stream.next()).value.kind, "message.upserted");
  await stream.return?.();
  assert.equal(adapter.syncCursor, undefined);
  const retry = await collect(adapter.syncSince(null));
  assert.deepEqual(retry.map(e => e.kind), ["message.upserted", "message.delivered"]);
});
