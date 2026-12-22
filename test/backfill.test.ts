import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  GmailAdapter,
  HUMAN_GMAIL_BACKFILL_QUERY,
  isRealPersonEmailThread,
} from "@comms-hub/adapter-gmail";
import { IMessageAdapter, type ImsgRunner } from "@comms-hub/adapter-imessage";
import { SlackAdapter } from "@comms-hub/adapter-slack";
import { UpworkAdapter, type UpworkTransport } from "@comms-hub/adapter-upwork";
import { MatrixAdapter } from "@comms-hub/adapter-sdk";
import { CommsHub, createHubServer, loadConfig } from "@comms-hub/core";
import { MacEdgeWorker, InMemoryEdgeStateStore } from "@comms-hub/edge-mac";
import { UpworkEdgeWorker } from "../src/upwork-edge.ts";

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

test("isRealPersonEmailThread keeps real human threads and filters bulk/promo/automated noise", () => {
  const baseThread = {
    externalId: "t1",
    accountId: "me@example.com",
    title: "Project sync",
    isGroup: false,
    participantHandles: ["alice@example.org", "me@example.com"],
  };

  assert.equal(
    isRealPersonEmailThread(
      baseThread,
      [
        {
          externalId: "m1",
          channel: "gmail",
          sender: "Alice Smith",
          senderId: "alice@example.org",
          isFromMe: false,
          ts: 1_700_000_000_000,
          text: "Hey, are we still on for Thursday at 2pm?",
          subject: "Project sync",
          replyTo: null,
          edits: [],
          deleted: false,
          reactions: [],
          attachments: [],
          truncated: false,
          more: null,
          extra: { labelIds: ["INBOX"] },
        },
      ],
      { selfEmail: "me@example.com" },
    ),
    true,
  );

  // Newsletter with List-Unsubscribe is rejected when unknown & unanswered
  assert.equal(
    isRealPersonEmailThread(
      { ...baseThread, participantHandles: ["digest@news.example.net"] },
      [
        {
          externalId: "m2",
          channel: "gmail",
          sender: "Weekly Digest",
          senderId: "digest@news.example.net",
          isFromMe: false,
          ts: 1_700_000_000_000,
          text: "Top stories this week. Unsubscribe here.",
          subject: "Weekly Digest",
          replyTo: null,
          edits: [],
          deleted: false,
          reactions: [],
          attachments: [],
          truncated: false,
          more: null,
          extra: { listUnsubscribe: "<mailto:unsub@example.net>", labelIds: ["INBOX"] },
        },
      ],
      { selfEmail: "me@example.com" },
    ),
    false,
  );

  // Thread where owner replied is ALWAYS kept even if initial email had a list header
  assert.equal(
    isRealPersonEmailThread(
      baseThread,
      [
        {
          externalId: "m3",
          channel: "gmail",
          sender: "Alice Smith",
          senderId: "alice@example.org",
          isFromMe: false,
          ts: 1_700_000_000_000,
          text: "Checking in on the draft",
          subject: "Draft",
          replyTo: null,
          edits: [],
          deleted: false,
          reactions: [],
          attachments: [],
          truncated: false,
          more: null,
          extra: { listUnsubscribe: "<mailto:unsub@example.org>" },
        },
        {
          externalId: "m4",
          channel: "gmail",
          sender: "Me",
          senderId: "me@example.com",
          isFromMe: true,
          ts: 1_700_000_001_000,
          text: "Looks good, sending updates today.",
          subject: "Re: Draft",
          replyTo: null,
          edits: [],
          deleted: false,
          reactions: [],
          attachments: [],
          truncated: false,
          more: null,
          extra: { labelIds: ["SENT"] },
        },
      ],
      { selfEmail: "me@example.com" },
    ),
    true,
  );

  // Calendar auto-RSVP is skipped
  assert.equal(
    isRealPersonEmailThread(
      { ...baseThread, title: "Accepted: Weekly Sync" },
      [
        {
          externalId: "m5",
          channel: "gmail",
          sender: "Alice Smith",
          senderId: "alice@example.org",
          isFromMe: false,
          ts: 1_700_000_000_000,
          text: "Alice has accepted this invitation.",
          subject: "Accepted: Weekly Sync",
          replyTo: null,
          edits: [],
          deleted: false,
          reactions: [],
          attachments: [],
          truncated: false,
          more: null,
          extra: {},
        },
      ],
      { selfEmail: "me@example.com", knownHumanEmails: new Set(["alice@example.org"]) },
    ),
    false,
  );
});

test("GmailAdapter.backfill paginates threads and skips non-human emails when humanOnly=true", async () => {
  const seenQueries: string[] = [];
  const adapter = new GmailAdapter({
    accounts: [{ accountId: "acct1", email: "owner@example.com", accessToken: "tok" }],
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/users/me/threads")) {
        seenQueries.push(url.searchParams.get("q") ?? "");
        const pt = url.searchParams.get("pageToken");
        if (!pt) {
          return new Response(
            JSON.stringify({ threads: [{ id: "th_human" }, { id: "th_promo" }], nextPageToken: "p2" }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ threads: [{ id: "th_sent" }] }),
          { status: 200 },
        );
      }
      if (url.pathname.endsWith("/users/me/threads/th_human")) {
        return new Response(
          JSON.stringify({
            id: "th_human",
            messages: [
              {
                id: "m_h1",
                threadId: "th_human",
                internalDate: "1700000001000",
                labelIds: ["INBOX"],
                payload: {
                  mimeType: "text/plain",
                  headers: [
                    { name: "From", value: "Sam <sam@partner.test>" },
                    { name: "To", value: "owner@example.com" },
                    { name: "Subject", value: "Quick question" },
                  ],
                  body: { data: b64("Can you review the proposal?") },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.pathname.endsWith("/users/me/threads/th_promo")) {
        return new Response(
          JSON.stringify({
            id: "th_promo",
            messages: [
              {
                id: "m_p1",
                threadId: "th_promo",
                internalDate: "1700000002000",
                labelIds: ["INBOX"],
                payload: {
                  mimeType: "text/plain",
                  headers: [
                    { name: "From", value: "Store <hello@emails.store.test>" },
                    { name: "To", value: "owner@example.com" },
                    { name: "Subject", value: "50% off sale" },
                    { name: "List-Unsubscribe", value: "<mailto:unsub@store.test>" },
                  ],
                  body: { data: b64("Click to save 50% off today!") },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.pathname.endsWith("/users/me/threads/th_sent")) {
        return new Response(
          JSON.stringify({
            id: "th_sent",
            messages: [
              {
                id: "m_s1",
                threadId: "th_sent",
                internalDate: "1700000003000",
                labelIds: ["SENT"],
                payload: {
                  mimeType: "text/plain",
                  headers: [
                    { name: "From", value: "owner@example.com" },
                    { name: "To", value: "client@acme.test" },
                    { name: "Subject", value: "Contract attached" },
                  ],
                  body: { data: b64("Sending over the signed PDF.") },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });

  const events = [];
  let lastProgress = { threadsProcessed: 0, threadsSkipped: 0, messagesEmitted: 0 };
  for await (const ev of adapter.backfill({
    humanOnly: true,
    onProgress: (p) => {
      lastProgress = p;
    },
  })) {
    events.push(ev);
  }

  assert.equal(seenQueries[0], HUMAN_GMAIL_BACKFILL_QUERY);
  assert.equal(events.length, 2);
  assert.deepEqual(
    events.map((e) => (e.kind === "message.upserted" ? e.thread.externalId : "")),
    ["th_human", "th_sent"],
  );
  assert.equal(lastProgress.threadsProcessed, 2);
  assert.equal(lastProgress.threadsSkipped, 1);
});

test("MatrixAdapter.backfill paginates backwards across all joined portals", async () => {
  const adapter = new MatrixAdapter("whatsapp", {
    homeserverUrl: "https://matrix.test",
    accessToken: "tok",
    managementRoom: "!mgmt:test",
    bot: "@whatsappbot:test",
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/account/whoami")) {
        return new Response(JSON.stringify({ user_id: "@owner:test" }), { status: 200 });
      }
      if (url.pathname.endsWith("/sync")) {
        return new Response(
          JSON.stringify({
            next_batch: "s1",
            rooms: {
              join: {
                "!room1:test": {
                  state: {
                    events: [
                      {
                        type: "m.bridge",
                        sender: "@whatsappbot:test",
                        event_id: "$b1",
                        origin_server_ts: 1,
                        content: { protocol: { id: "whatsapp" }, channel: { id: "15551234567@s.whatsapp.net", displayname: "Jordan" } },
                      },
                      {
                        type: "m.room.member",
                        sender: "@whatsapp_1:test",
                        state_key: "@whatsapp_1:test",
                        event_id: "$m1",
                        origin_server_ts: 1,
                        content: { membership: "join", displayname: "Jordan" },
                      },
                    ],
                  },
                  timeline: {
                    events: [
                      {
                        type: "m.room.message",
                        sender: "@whatsapp_1:test",
                        event_id: "$ev3",
                        origin_server_ts: 3000,
                        content: { msgtype: "m.text", body: "newest" },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.pathname.includes("/messages")) {
        const from = url.searchParams.get("from");
        if (!from) {
          return new Response(
            JSON.stringify({
              chunk: [
                { type: "m.room.message", sender: "@whatsapp_1:test", event_id: "$ev3", origin_server_ts: 3000, content: { msgtype: "m.text", body: "newest" } },
                { type: "m.room.message", sender: "@owner:test", event_id: "$ev2", origin_server_ts: 2000, content: { msgtype: "m.text", body: "middle" } },
              ],
              end: "tok_p2",
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            chunk: [
              { type: "m.room.message", sender: "@whatsapp_1:test", event_id: "$ev1", origin_server_ts: 1000, content: { msgtype: "m.text", body: "oldest" } },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });

  const ids = new Set<string>();
  for await (const ev of adapter.backfill({ pageSize: 2 })) {
    if (ev.kind === "message.upserted") {
      ids.add(ev.message.externalId);
      assert.equal(ev.cursor, undefined);
    }
  }
  assert.deepEqual([...ids].sort(), ["$ev1", "$ev2", "$ev3"]);
});

test("SlackAdapter.backfill paginates channels with before cursor", async () => {
  const adapter = new SlackAdapter({
    bridgeBaseUrl: "https://slack-bridge.test",
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/channels") {
        return new Response(
          JSON.stringify([{ workspace: "ws1", id: "C1", name: "general", type: "channel" }]),
          { status: 200 },
        );
      }
      if (url.pathname === "/channels/C1/messages") {
        const before = url.searchParams.get("before");
        if (!before) {
          return new Response(
            JSON.stringify({
              messages: [{ ts: "1700000002.000100", user: "U1", sender_name: "Alex", text: "second" }],
              has_more: true,
              next_cursor: "c2",
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            messages: [{ ts: "1700000001.000100", user: "U1", sender_name: "Alex", text: "first" }],
            has_more: false,
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });

  const texts: string[] = [];
  for await (const ev of adapter.backfill({ pageSize: 1 })) {
    if (ev.kind === "message.upserted") texts.push(ev.message.text);
  }
  assert.deepEqual(texts, ["second", "first"]);
});

test("IMessageAdapter.backfill and MacEdgeWorker.runBackfill stream paginated history", async () => {
  const runner: ImsgRunner = {
    async status() {
      return { ok: true, fullDiskAccess: true, version: "0.14.1" };
    },
    async listChats() {
      return [{ id: 101, identifier: "+15550001111", display_name: "Taylor" }];
    },
    async getHistory(_chatId, opts) {
      if (!opts?.until) {
        return [
          { id: 3, sender: "+15550001111", is_from_me: false, created_at: "2026-01-03T00:00:00.000Z", text: "msg3" },
          { id: 2, sender: "+15550001111", is_from_me: false, created_at: "2026-01-02T00:00:00.000Z", text: "msg2" },
        ];
      }
      return [
        { id: 1, sender: "+15550001111", is_from_me: true, created_at: "2026-01-01T00:00:00.000Z", text: "msg1" },
      ];
    },
    async send() {
      return { outcome: "failed_before_send", error: "disabled" };
    },
  };

  const adapter = new IMessageAdapter({ runner });
  const pushedBatches: number[] = [];
  const worker = new MacEdgeWorker({
    edgeId: "mac-test",
    hubUrl: "http://hub.test",
    adapters: [adapter],
    stateStore: new InMemoryEdgeStateStore(),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { events?: unknown[] };
      pushedBatches.push(body.events?.length ?? 0);
      return new Response(JSON.stringify({ ok: true, ingested: body.events?.length ?? 0 }), { status: 200 });
    },
  });

  const res = await worker.runBackfill({ pageSize: 2, batchSize: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.threadsProcessed, 1);
  assert.equal(res.eventsPushed, 3);
  assert.deepEqual(pushedBatches, [2, 1]);
});

test("UpworkAdapter.backfill and UpworkEdgeWorker.backfillOnce paginate all rooms and stories", async () => {
  const transport: UpworkTransport = {
    name: "fake",
    async listRooms(opts) {
      if (!opts?.cursor) {
        return {
          rooms: [{ id: "room_1", roomName: "Client A" }],
          hasMore: true,
          nextCursor: "rc2",
        };
      }
      return {
        rooms: [{ id: "room_2", roomName: "Client B" }],
        hasMore: false,
        nextCursor: null,
      };
    },
    async listMessages(opts) {
      if (opts.roomId === "room_1" && !opts.cursor) {
        return {
          stories: [{ id: "s2", message: "later", createdDateTime: "2026-01-02T00:00:00Z", from: "Client A" }],
          hasMore: true,
          nextCursor: "mc2",
        };
      }
      if (opts.roomId === "room_1") {
        return {
          stories: [{ id: "s1", message: "earlier", createdDateTime: "2026-01-01T00:00:00Z", from: "Me", from_self: true }],
          hasMore: false,
          nextCursor: null,
        };
      }
      return {
        stories: [{ id: "s3", message: "hello", createdDateTime: "2026-01-03T00:00:00Z", from: "Client B" }],
        hasMore: false,
        nextCursor: null,
      };
    },
    async sendMessage() {
      return { storyId: "sent_1" };
    },
  };

  const dir = mkdtempSync(join(tmpdir(), "upwork-bf-"));
  try {
    const adapter = new UpworkAdapter({ transport, useRoomSummaries: true });
    let totalPushed = 0;
    const worker = new UpworkEdgeWorker({
      hubUrl: "http://hub.test",
      edgeToken: "tok",
      adapter,
      stateDir: dir,
      allowSends: false,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { events?: unknown[] };
        totalPushed += body.events?.length ?? 0;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const out = await worker.backfillOnce({ batchSize: 2 });
    assert.equal(out.rooms, 2);
    assert.equal(out.events, 3);
    assert.equal(totalPushed, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/backfill runs registered cloud adapters and ingests messages", async () => {
  const cfg = loadConfig(undefined, {
    COMMS_HUB_DB_PATH: ":memory:",
  });
  const config = {
    ...cfg,
    server: {
      ...cfg.server,
      dbPath: ":memory:",
      insecureTestMode: true,
    },
    channels: {
      ...cfg.channels,
      slack: { enabled: true, allowSends: false, allowGroupSends: false, bridgeBaseUrl: "https://slack.test" },
    },
  };
  const hub = new CommsHub({ config });
  hub.registerAdapter(
    new SlackAdapter({
      bridgeBaseUrl: "https://slack.test",
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/channels") {
          return new Response(JSON.stringify([{ workspace: "w1", id: "C9", name: "eng", type: "channel" }]), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            messages: [{ ts: "1700000100.000000", user: "U9", sender_name: "Casey", text: "Backfilled hello" }],
            has_more: false,
          }),
          { status: 200 },
        );
      },
    }),
  );

  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0, "127.0.0.1");
  try {
    const res = await fetch(`${baseUrl}/api/backfill`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channels: ["slack"] }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { ok: boolean; results: Array<{ channel: string; ingested: number }> };
    assert.equal(json.ok, true);
    assert.equal(json.results.length, 1);
    assert.equal(json.results[0]?.channel, "slack");
    assert.equal(json.results[0]?.ingested, 1);
    const list = hub.listThreads({ channel: "slack" });
    assert.equal(list.threads.length, 1);
    assert.equal(list.threads[0]?.lastMessagePreview, "Backfilled hello");
  } finally {
    await server.close();
    await hub.stop();
  }
});
