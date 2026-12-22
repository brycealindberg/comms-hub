import { collect } from "./collect.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { IMessageAdapter } from "@comms-hub/adapter-imessage";
import { UpworkAdapter, UPWORK_MANIFEST } from "@comms-hub/adapter-upwork";
import { createHealthSnapshot } from "@comms-hub/adapter-sdk";
import { createMemoryHub } from "@comms-hub/core";
import { evaluateHealth, probeHealth } from "../ops/watchdog-host/watchdog.ts";

test("imessage-rs HTTP runner uses ms cursors, opaque chat ids and idempotent POST", async () => {
  const calls: string[] = [];
  const adapter = new IMessageAdapter({
    backend: "imessage-rs", token: "fixture", allowSends: true,
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      assert.ok(new Headers(init?.headers).has("authorization"));
      calls.push(url.pathname);
      if (url.pathname === "/health") return Response.json({ ok: true });
      if (url.pathname === "/chats") {
        assert.ok(url.searchParams.has("limit"));
        return Response.json({ chats: [{ id: "room/13", name: "Ada" }] });
      }
      if (url.pathname === "/chats/room%2F13/messages") {
        assert.equal(url.searchParams.get("since"), "1797999999000");
        return Response.json({ messages: [{ id: 5, text: "Hello", created_at: 1798000000123, sender: "Ada" }] });
      }
      assert.equal(init?.method, "POST");
      assert.deepEqual(JSON.parse(String(init.body)), { chatId: "room/13", text: "Hi", clientRequestId: "request" });
      return Response.json({ outcome: "sent", externalMessageId: "6" });
    },
  });
  assert.equal((await adapter.health()).hostAffinity, "cloud");
  const events = await collect(adapter.syncSince("1798000000000:4"));
  assert.equal(events.length, 1);
  const req = { clientRequestId: "request", text: "Hi", externalThreadId: "room/13", accountId: "mac-local", isGroup: false };
  assert.equal((await adapter.send(req)).outcome, "sent");
  await adapter.send(req);
  assert.deepEqual(calls, ["/health", "/chats", "/chats/room%2F13/messages", "/send"]);
});

test("Upwork seeds latest stories, fetches changed rooms only and never signals Mac connectivity", async t => {
  let id = "1";
  let reads = 0;
  const adapter = new UpworkAdapter({ useRoomSummaries: true, transport: {
    name: "fixture",
    async listRooms() {
      return { nextCursor: null, hasMore: false, rooms: [{
        id: "room", roomName: "Ada", last_message_from_self: true, numUnread: 0,
        latestStory: { id, createdDateTime: "2026-01-01T00:00:00Z", message: "Earlier" },
      }] };
    },
    async listMessages() {
      reads++;
      return { nextCursor: null, hasMore: false, stories: [{ id, message: "Latest", createdDateTime: "2026-01-02T00:00:00Z" }] };
    },
    async sendMessage() { throw new Error("Unexpected send"); },
  } });
  const first = await collect(adapter.syncSince(null));
  assert.ok(first[0]?.kind === "message.upserted" && first[0].message.isFromMe);
  const cursor = first[0].cursor!;
  assert.deepEqual(await collect(adapter.syncSince(cursor)), []);
  assert.equal(reads, 0);
  id = "2";
  const events = await collect(adapter.syncSince(cursor));
  assert.equal(reads, 1);
  const hub = createMemoryHub({ config: { channels: { upwork: { enabled: true, mode: "edge" } } } });
  t.after(() => hub.stop());
  hub.ingestEdgeBatch({ edgeId: "upwork", channels: [await adapter.health()], events });
  assert.equal((await hub.health()).macEdgeConnected, false);
  assert.equal(hub.listThreads().threads[0]?.lastMessagePreview, "Latest");
});

test("watchdog tolerates auth errors, isolated channel outages, Mac sleep and caps restart attempts", async t => {
  const hub = createMemoryHub();
  t.after(() => hub.stop());
  const health = await hub.health();
  const now = 1_798_000_000_000;
  const old = createHealthSnapshot(UPWORK_MANIFEST, { allowSends: false, status: "connected", lastSyncAt: now - 600001 });
  const fresh = { ...old, channel: "gmail", lastSyncAt: now };
  const mac = { ...old, hostAffinity: "mac" as const, channel: "imessage" };
  assert.equal(evaluateHealth(now, {}, { ...health, channels: [mac] }).restart, false);
  assert.equal(evaluateHealth(now, {}, { ...health, channels: [old, fresh, mac] }).restart, false);
  assert.equal(evaluateHealth(now, {}, "auth").restart, false);
  assert.equal(evaluateHealth(now, {}, { ...health, channels: [{ ...old, lastSyncAt: null }] }).restart, false);
  const first = evaluateHealth(now, {}, { ...health, channels: [old, mac] });
  assert.ok(first.restart);
  assert.equal(evaluateHealth(now + 300000, first.state).restart, false);
  const second = evaluateHealth(now + 1800000, first.state);
  assert.ok(second.restart);
  assert.equal(evaluateHealth(now + 3600000, second.state).restart, false);
});

function scriptedProbe(steps: Array<number | "timeout">, healthBody: unknown = { ok: true, channels: [] }) {
  const sleeps: number[] = [];
  const signals: Array<AbortSignal | null | undefined> = [];
  let calls = 0;
  const deps = {
    token: "fixture",
    sleep: async (ms: number) => { sleeps.push(ms); },
    fetchImpl: (async (_input: unknown, init?: RequestInit) => {
      signals.push(init?.signal);
      const step = steps[calls++];
      if (step === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      if (step === undefined) throw new Error("Unexpected extra attempt");
      return step === 200 ? Response.json(healthBody) : new Response("nope", { status: step });
    }) as typeof fetch,
  };
  return { deps, sleeps, signals, calls: () => calls };
}

test("probeHealth recovers from a transient timeout or 5xx so the watchdog does not restart", async t => {
  const hub = createMemoryHub();
  t.after(() => hub.stop());
  const health = await hub.health();
  for (const first of ["timeout", 502] as const) {
    const probe = scriptedProbe([first, 200], health);
    const result = await probeHealth(probe.deps);
    assert.ok(result && result !== "auth" && result.ok);
    assert.equal(probe.calls(), 2);
    assert.deepEqual(probe.sleeps, [3_000]);
    assert.equal(evaluateHealth(1_798_000_000_000, {}, result).restart, false);
  }
});

test("probeHealth reports unreachable only after every attempt fails", async () => {
  for (const steps of [["timeout", "timeout"], [503, "timeout"], [500, 502]] as const) {
    const probe = scriptedProbe([...steps]);
    assert.equal(await probeHealth(probe.deps), undefined);
    assert.equal(probe.calls(), 2);
    assert.deepEqual(probe.sleeps, [3_000]);
  }
  const custom = scriptedProbe(["timeout", "timeout", "timeout"]);
  assert.equal(await probeHealth({ ...custom.deps, attempts: 3, retryDelayMs: 5 }), undefined);
  assert.equal(custom.calls(), 3);
  assert.deepEqual(custom.sleeps, [5, 5]);
  assert.ok(evaluateHealth(1_798_000_000_000, {}, undefined).restart);
});

test("probeHealth returns auth at once on 401/403 or a missing token without retrying", async () => {
  for (const status of [401, 403]) {
    const probe = scriptedProbe([status]);
    assert.equal(await probeHealth(probe.deps), "auth");
    assert.equal(probe.calls(), 1);
    assert.deepEqual(probe.sleeps, []);
  }
  const none = scriptedProbe([]);
  assert.equal(await probeHealth({ ...none.deps, token: undefined }), "auth");
  assert.equal(none.calls(), 0);
});

test("probeHealth does not retry non-transient 4xx and uses a 12s per-attempt timeout by default", async () => {
  const notFound = scriptedProbe([404]);
  assert.equal(await probeHealth(notFound.deps), undefined);
  assert.equal(notFound.calls(), 1);
  const real = AbortSignal.timeout;
  const timeouts: number[] = [];
  AbortSignal.timeout = (ms: number) => { timeouts.push(ms); return real.call(AbortSignal, ms); };
  try {
    await probeHealth(scriptedProbe([200]).deps);
    await probeHealth({ ...scriptedProbe([200]).deps, timeoutMs: 50 });
  } finally {
    AbortSignal.timeout = real;
  }
  assert.deepEqual(timeouts, [12_000, 50]);
});
