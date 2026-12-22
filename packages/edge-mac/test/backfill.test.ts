import assert from "node:assert/strict";
import test from "node:test";
import type {
  AdapterCapabilities,
  AdapterHealth,
  BackfillOptions,
  ChannelAdapter,
  EdgeInboundBatch,
  InboundEvent,
} from "@comms-hub/contracts";
import { BACKFILL_RETRY_POLICY, MacEdgeWorker, parseCliArgs } from "../src/index.ts";

const CAPS: AdapterCapabilities = {
  reply: false, react: false, edit: false, delete: false, markRead: false, attachments: true,
  voiceNotes: false, subject: false, threads: true, realtime: false, groupSend: false,
};

const HEALTH: AdapterHealth = {
  channel: "imessage", hostAffinity: "mac", status: "connected", allowSends: false, allowGroupSends: false,
  lastSyncAt: 1, lastError: null, queueDepth: 0, capabilities: CAPS,
};

function event(chat: number, msg: number): InboundEvent {
  const accountId = "mac-local";
  return {
    kind: "message.upserted", channel: "imessage", accountId,
    thread: { externalId: String(chat), accountId, title: `chat ${chat}`, isGroup: false, participantHandles: [] },
    message: {
      channel: "imessage", externalId: `${chat}-${msg}`, sender: "x", senderId: "x", isFromMe: false,
      ts: chat * 100 + msg, text: "hi", edits: [], deleted: false, reactions: [], attachments: [], truncated: false,
    },
  };
}

function stubAdapter(chats: number, perChat: number): { adapter: ChannelAdapter; seen: BackfillOptions[] } {
  const seen: BackfillOptions[] = [];
  const adapter: ChannelAdapter = {
    manifest: { id: "imessage", displayName: "iMessage", hostAffinity: "mac", capabilities: CAPS, version: "0.1.0" },
    async health() {
      return HEALTH;
    },
    async *syncSince() {},
    async *backfill(opts: BackfillOptions = {}) {
      seen.push(opts);
      const skipped = opts.skipThreads ?? 0;
      let emitted = 0;
      for (let c = 0; c < chats; c++) {
        for (let m = 0; m < perChat; m++) {
          emitted += 1;
          yield event(skipped + c, m);
        }
        opts.onProgress?.({
          channel: "imessage", threadsProcessed: c + 1, threadsSkipped: skipped, messagesEmitted: emitted,
        });
      }
    },
    async fetchThreadHistory() {
      throw new Error("unused");
    },
    async send() {
      throw new Error("unused");
    },
  };
  return { adapter, seen };
}

type Reply = number | "abort" | "socket";

function scriptedHub(script: Reply[]) {
  const batches: EdgeInboundBatch[] = [];
  let attempts = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (!url.endsWith("/api/edge/inbound")) return new Response("{}", { status: 200 });
    attempts += 1;
    const reply = script.shift() ?? 200;
    if (reply === "abort") {
      const err = new Error("This operation was aborted");
      err.name = "AbortError";
      throw err;
    }
    if (reply === "socket") {
      const err = new TypeError("fetch failed") as TypeError & { cause?: unknown };
      err.cause = { code: "ECONNRESET", message: "socket hang up" };
      throw err;
    }
    if (reply === 429) {
      return new Response("slow down", { status: 429, headers: { "retry-after": "3" } });
    }
    if (reply !== 200) return new Response(`status ${reply}`, { status: reply });
    batches.push(JSON.parse(String(init?.body)) as EdgeInboundBatch);
    return new Response(JSON.stringify({ ok: true, ingested: 1 }), { status: 200 });
  };
  return { fetchImpl, batches, attempts: () => attempts };
}

function makeWorker(adapter: ChannelAdapter, fetchImpl: typeof fetch, sleeps: number[]) {
  return new MacEdgeWorker({
    edgeId: "macbook-pro",
    hubUrl: "http://hub.example.test:4740",
    adapters: [adapter],
    fetchImpl,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
  });
}

test("runBackfill sends mode backfill, paces batches, forwards skipThreads and reports a safe resume offset", async () => {
  const { adapter, seen } = stubAdapter(3, 2);
  const hub = scriptedHub([]);
  const sleeps: number[] = [];
  const worker = makeWorker(adapter, hub.fetchImpl, sleeps);

  const result = await worker.runBackfill({ batchSize: 3, batchDelayMs: 250, skipThreads: 10 });

  assert.equal(result.ok, true);
  assert.equal(seen[0]?.skipThreads, 10);
  assert.equal(hub.batches.length, 3);
  assert.ok(hub.batches.every((b) => b.mode === "backfill"));
  assert.deepEqual(hub.batches.map((b) => b.events.length), [3, 3, 0]);
  assert.deepEqual(hub.batches.map((b) => b.channels.length), [0, 0, 1]);
  assert.deepEqual(sleeps, [250, 250]);
  assert.equal(result.eventsPushed, 6);
  assert.equal(result.threadsProcessed, 3);
  assert.equal(result.threadsSkipped, 10);
  assert.equal(result.resumeSkipThreads, 13);
});

test("runBackfill defaults to a 150ms batch delay and no skipped threads", async () => {
  const { adapter, seen } = stubAdapter(2, 2);
  const hub = scriptedHub([]);
  const sleeps: number[] = [];
  const result = await makeWorker(adapter, hub.fetchImpl, sleeps).runBackfill({ batchSize: 2 });
  assert.equal(result.ok, true);
  assert.equal(seen[0]?.skipThreads, 0);
  assert.deepEqual(sleeps, [150, 150]);
});

test("runBackfill retries transient 502, 503, socket and timeout failures with capped exponential backoff", async () => {
  const { adapter } = stubAdapter(1, 2);
  const hub = scriptedHub([502, 503, "abort", "socket"]);
  const sleeps: number[] = [];
  const result = await makeWorker(adapter, hub.fetchImpl, sleeps).runBackfill({ batchSize: 10, batchDelayMs: 0 });

  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(hub.attempts(), 5);
  assert.deepEqual(sleeps, [1_000, 2_000, 4_000, 8_000]);
  assert.equal(hub.batches.length, 1);
  assert.equal(hub.batches[0]?.mode, "backfill");
  assert.equal(result.eventsPushed, 2);
});

test("runBackfill honors Retry-After on 429 within the backoff cap", async () => {
  const { adapter } = stubAdapter(1, 1);
  const hub = scriptedHub([429]);
  const sleeps: number[] = [];
  const result = await makeWorker(adapter, hub.fetchImpl, sleeps).runBackfill({ batchDelayMs: 0 });
  assert.equal(result.ok, true);
  assert.deepEqual(sleeps, [3_000]);
});

test("runBackfill stops after max attempts and keeps the last committed resume offset", async () => {
  const { adapter } = stubAdapter(3, 2);
  const hub = scriptedHub([200, 504, 504, 504, 504, 504]);
  const sleeps: number[] = [];
  const result = await makeWorker(adapter, hub.fetchImpl, sleeps).runBackfill({
    batchSize: 3, batchDelayMs: 50, skipThreads: 240,
  });

  assert.equal(result.ok, false);
  assert.equal(hub.attempts(), 1 + BACKFILL_RETRY_POLICY.maxAttempts);
  assert.deepEqual(sleeps, [50, 1_000, 2_000, 4_000, 8_000]);
  assert.match(result.errors[0] ?? "", /\(504\)/);
  assert.equal(result.eventsPushed, 3);
  assert.equal(result.resumeSkipThreads, 241);
});

test("runBackfill does not retry non-transient HTTP errors", async () => {
  const { adapter } = stubAdapter(1, 1);
  const hub = scriptedHub([400]);
  const sleeps: number[] = [];
  const result = await makeWorker(adapter, hub.fetchImpl, sleeps).runBackfill({ batchDelayMs: 0 });
  assert.equal(result.ok, false);
  assert.equal(hub.attempts(), 1);
  assert.deepEqual(sleeps, []);
  assert.match(result.errors[0] ?? "", /\(400\)/);
});

test("CLI parses --delay-ms and --skip-threads for backfill", () => {
  const parsed = parseCliArgs(["backfill", "--delay-ms", "0", "--skip-threads", "242", "--batch-size", "50"]);
  assert.equal(parsed.command, "backfill");
  assert.equal(parsed.delayMs, 0);
  assert.equal(parsed.skipThreads, 242);
  assert.equal(parsed.batchSize, 50);
  const defaults = parseCliArgs(["backfill"]);
  assert.equal(defaults.delayMs, undefined);
  assert.equal(defaults.skipThreads, undefined);
  assert.equal(parseCliArgs(["backfill", "--skip-threads", "-3"]).skipThreads, 0);
});
