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
  assert.equal(events.length, 1);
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
  assert.equal((await collect(adapter.syncSince(null))).length, 1);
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

test("bootstrap config keeps shim and default Mac edge separate from Matrix and Rust modes", () => {
  const build = (channels: Record<string, object>) => buildConfiguredCloudAdapters(createDefaultConfig({ channels }), {});
  assert.deepEqual(build({ imessage: { enabled: true }, upwork: { enabled: true, mode: "edge" } }), []);
  assert.equal(build({ whatsapp: { enabled: true, shimBaseUrl: "http://localhost" } })[0]?.constructor.name, "WhatsAppAdapter");
  assert.ok(build({ whatsapp: { enabled: true, mode: "matrix" } })[0] instanceof WhatsAppMatrixAdapter);
  assert.equal(build({ imessage: { enabled: true, backend: "imessage-rs" } })[0]?.manifest.hostAffinity, "cloud");
});
