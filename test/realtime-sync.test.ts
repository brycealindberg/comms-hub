import assert from "node:assert/strict";
import { test } from "node:test";
import { GmailAdapter } from "@comms-hub/adapter-gmail";
import { SlackAdapter } from "@comms-hub/adapter-slack";
import { WhatsAppAdapter } from "@comms-hub/adapter-whatsapp";
import { collect } from "./collect.ts";

const email = "owner@inbox.example";
const origin = "https://bridge.example";
const accounts = [{ email, accessToken: "fixture" }];
const day = 86_400_000;

test("Gmail persists watch expiry, renews before expiry and never skips to the watch history ID", async () => {
  let now = 1_798_000_000_000;
  let watches = 0;
  const watchTopicName = "projects/example/topics/inbox";
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/watch")) {
      watches++;
      assert.equal(init?.method, "POST");
      assert.deepEqual(JSON.parse(String(init?.body)), { topicName: watchTopicName });
      return Response.json({ expiration: String(now + 7 * day), historyId: "999" });
    }
    assert.equal(url.searchParams.get("startHistoryId"), "20");
    return Response.json({ historyId: "20" });
  };
  let cursor = JSON.stringify({ v: 1, accounts: { [email]: "20" } });
  for (const [advance, count] of [[0, 1], [day, 1], [5 * day, 2]] as const) {
    now += advance;
    const adapter = new GmailAdapter({ accounts, now: () => now, fetchImpl, watchTopicName });
    await collect(adapter.syncSince(cursor));
    cursor = adapter.syncCursor!;
    assert.equal(watches, count);
    assert.ok(JSON.parse(cursor).watchExpirationMs[email] > now + day);
    assert.equal(JSON.parse(cursor).accounts[email], "20");
  }
});

test("Gmail falls back from expired history to a bounded list and resumes even with no messages", async () => {
  const paths: string[] = [];
  const adapter = new GmailAdapter({ accounts, maxThreadsPerSync: 7, fetchImpl: async input => {
    const url = new URL(String(input));
    paths.push(url.pathname.split("/").at(-1)!);
    if (url.pathname.endsWith("/history")) {
      return url.searchParams.get("startHistoryId") === "1" ? new Response(null, { status: 404 }) : Response.json({ historyId: "33" });
    }
    if (url.pathname.endsWith("/profile")) return Response.json({ historyId: "32" });
    assert.equal(url.searchParams.get("maxResults"), "7");
    return Response.json({ threads: [], nextPageToken: "ignore" });
  } });
  const events = await collect(adapter.syncSince(JSON.stringify({ v: 1, accounts: { [email]: "1" } })));
  assert.ok(events.some(e => e.kind === "history.lost"));
  assert.equal(JSON.parse(adapter.syncCursor!).accounts[email], "32");
  await collect(adapter.syncSince(adapter.syncCursor!));
  assert.deepEqual(paths, ["history", "profile", "threads", "history"]);
  assert.equal(JSON.parse(adapter.syncCursor!).accounts[email], "33");
});

for (const channel of ["slack", "whatsapp"]) {
  test(channel + " bounds parallel history reads, retries 429 and isolates a rejected room", async t => {
    const slack = channel === "slack";
    const ids = Array.from({ length: 8 }, (_, i) => slack ? "C" + i : "1555010000" + i + "@s.whatsapp.net");
    const time = 1_798_000_000;
    let active = 0, peak = 0, limited = true, offline = true;
    const waits: number[] = [];
    t.mock.method(globalThis, "setTimeout", (done: () => void, ms: number) => {
      waits.push(ms);
      return setImmediate(done);
    });
    const fetched: string[] = [];
    const fetchImpl: typeof fetch = async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/contacts") return Response.json([]);
      if (path === (slack ? "/channels" : "/chats")) {
        return Response.json(ids.map(id => slack ? { id, workspace: "work", last_activity: time } : { jid: id, lastTimestamp: time }));
      }
      const id = decodeURIComponent(path.split("/")[2]!);
      fetched.push(id);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      if (id === ids[0] && limited) {
        limited = false;
        return new Response(null, { status: 429, headers: { "Retry-After": "2" } });
      }
      if (id === ids[1] && offline) throw new Error("offline");
      return Response.json([slack ? { ts: String(time), text: id } : { timestamp: time, text: id, messageId: id }]);
    };
    const adapter = slack ? new SlackAdapter({ bridgeBaseUrl: origin, fetchImpl })
      : new WhatsAppAdapter({ shimBaseUrl: origin, apiKey: "fixture", fetchImpl });
    const events = await collect(adapter.syncSince(null));
    assert.equal(peak, 4);
    assert.ok(waits.includes(2000));
    assert.equal(events.length, 7);
    offline = false;
    fetched.length = 0;
    assert.equal((await collect(adapter.syncSince(events.at(-1)!.cursor!))).length, 1);
    assert.deepEqual(fetched, [ids[1]]);
  });
}

test("watch failures leave polling active and report degraded health until renewal recovers", async () => {
  let now = 1_798_000_000_000;
  let watches = 0;
  let polls = 0;
  const adapter = new GmailAdapter({
    accounts, now: () => now, probeOnHealth: false, watchTopicName: "projects/example/topics/inbox",
    fetchImpl: async input => {
      if (String(input).endsWith("/watch")) {
        return ++watches === 1 ? new Response(null, { status: 503 }) : Response.json({ expiration: now + 7 * day });
      }
      polls++;
      return Response.json({ historyId: String(20 + polls) });
    },
  });
  await collect(adapter.syncSince(JSON.stringify({ v: 1, accounts: { [email]: "20" } })));
  assert.equal((await adapter.health()).status, "degraded");
  await collect(adapter.syncSince(adapter.syncCursor!));
  assert.equal(watches, 1);
  now += 60_000;
  await collect(adapter.syncSince(adapter.syncCursor!));
  assert.equal(watches, 2);
  assert.equal(polls, 3);
  assert.equal(JSON.parse(adapter.syncCursor!).accounts[email], "23");
  assert.equal((await adapter.health()).status, "connected");
});
