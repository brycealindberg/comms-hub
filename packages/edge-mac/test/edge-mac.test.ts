import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  EdgeAckRequest,
  EdgeInboundBatch,
  EdgePullItem,
  HubHealthResponse,
} from "@comms-hub/contracts";
import {
  IMessageAdapter,
  type ImsgChat,
  type ImsgMessage,
  type ImsgRunner,
  type ImsgSendParams,
  type ImsgSendResult,
  type ImsgStatus,
} from "@comms-hub/adapter-imessage";
import {
  FileEdgeStateStore,
  InMemoryEdgeStateStore,
  MacEdgeWorker,
  defaultBinaryExecutable,
  loadEdgeConfig,
  runCli,
  runDoctor,
} from "../src/index.ts";

class FakeMacImsgRunner implements ImsgRunner {
  statusResponse: ImsgStatus = {
    ok: true,
    version: "0.14.1",
    sip: "enabled",
    advanced_features: false,
    fullDiskAccess: true,
    error: null,
  };
  chats: ImsgChat[];
  messagesByChat: Map<string, ImsgMessage[]>;
  sendCalls: ImsgSendParams[] = [];
  sendImpl?: (params: ImsgSendParams) => Promise<ImsgSendResult>;
  private counter = 0;

  constructor(chats: ImsgChat[], messagesByChat: Record<string, ImsgMessage[]>) {
    this.chats = chats;
    this.messagesByChat = new Map(Object.entries(messagesByChat));
  }

  async status(): Promise<ImsgStatus> {
    return this.statusResponse;
  }

  async listChats(): Promise<readonly ImsgChat[]> {
    return this.chats;
  }

  async getHistory(chatId: string): Promise<readonly ImsgMessage[]> {
    return this.messagesByChat.get(String(chatId)) ?? [];
  }

  async send(params: ImsgSendParams): Promise<ImsgSendResult> {
    this.sendCalls.push(params);
    if (this.sendImpl) return this.sendImpl(params);
    this.counter += 1;
    return {
      outcome: "sent",
      externalMessageId: `mac-msg-${this.counter}`,
      ts: 1_760_000_100_000 + this.counter,
      error: null,
    };
  }
}

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly auth: string | null;
  readonly body: unknown;
}

class FakeHubServer {
  requests: RecordedRequest[] = [];
  inboundBatches: EdgeInboundBatch[] = [];
  acks: EdgeAckRequest[] = [];
  queuedOutbox: EdgePullItem[] = [];

  inboundMode: "ok" | "http_503" | "network_error" = "ok";
  pullMode: "ok" | "http_503" = "ok";
  ackMode: "ok" | "network_error" = "ok";
  clearQueueOnPull = true;
  healthOk = true;

  readonly fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization");
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    const parsedBody = rawBody ? JSON.parse(rawBody) : null;
    this.requests.push({ method, url, auth, body: parsedBody });

    if (url.endsWith("/api/health")) {
      if (!this.healthOk) {
        return new Response(JSON.stringify({ ok: false }), { status: 503 });
      }
      const health: HubHealthResponse = {
        ok: true,
        version: "0.1.0",
        now: Date.now(),
        dbMode: "sqlite",
        macEdgeConnected: true,
        macEdgeLastSeenAt: Date.now(),
        channels: [],
      };
      return new Response(JSON.stringify(health), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (url.endsWith("/api/edge/inbound")) {
      if (this.inboundMode === "network_error") {
        throw new Error("ECONNREFUSED hub.example.test:4740");
      }
      if (this.inboundMode === "http_503") {
        return new Response(JSON.stringify({ error: "hub_unavailable" }), { status: 503 });
      }
      this.inboundBatches.push(parsedBody as EdgeInboundBatch);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    if (url.endsWith("/api/edge/pull")) {
      if (this.pullMode === "http_503") {
        return new Response(JSON.stringify({ error: "hub_unavailable" }), { status: 503 });
      }
      const items = [...this.queuedOutbox];
      if (this.clearQueueOnPull) {
        this.queuedOutbox = [];
      }
      return new Response(JSON.stringify({ items }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (url.endsWith("/api/edge/ack")) {
      if (this.ackMode === "network_error") {
        throw new Error("ETIMEDOUT ack to hub.example.test");
      }
      this.acks.push(parsedBody as EdgeAckRequest);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    return new Response("not found", { status: 404 });
  };
}

function makeFixtureRunner(): FakeMacImsgRunner {
  return new FakeMacImsgRunner(
    [
      {
        id: 42,
        guid: "iMessage;-;+15551112222",
        identifier: "+15551112222",
        is_group: false,
        participants: ["+15551112222"],
      },
    ],
    {
      "42": [
        {
          id: 1001,
          chat_id: 42,
          sender: "+15551112222",
          is_from_me: false,
          created_at: "2026-12-19T10:00:00.000Z",
          text: "First inbound iMessage",
        },
        {
          id: 1002,
          chat_id: 42,
          sender: "+15551112222",
          is_from_me: false,
          created_at: "2026-12-19T10:01:00.000Z",
          text: "Second inbound iMessage",
        },
      ],
    },
  );
}

test("MacEdgeWorker pushes inbound sync with Bearer token and advances cursor only after HTTP 2xx", async () => {
  const runner = makeFixtureRunner();
  const adapter = new IMessageAdapter({ runner, allowSends: true });
  const hub = new FakeHubServer();
  const state = new InMemoryEdgeStateStore();

  const worker = new MacEdgeWorker({
    edgeId: "macbook-pro",
    hubUrl: "http://hub.example.test:4740",
    edgeToken: "edge-secret-token",
    adapters: [adapter],
    stateStore: state,
    fetchImpl: hub.fetchImpl,
  });

  const tick1 = await worker.runTick();
  assert.equal(tick1.hubReachable, true);
  assert.equal(tick1.inboundPushed, 2);
  assert.equal(tick1.errors.length, 0);
  assert.equal(hub.inboundBatches.length, 1);
  assert.equal(hub.inboundBatches[0]!.edgeId, "macbook-pro");
  assert.equal(hub.inboundBatches[0]!.events.length, 2);
  assert.equal(hub.inboundBatches[0]!.channels[0]!.channel, "imessage");
  assert.equal(hub.inboundBatches[0]!.channels[0]!.status, "connected");

  const inboundReq = hub.requests.find((r) => r.url.endsWith("/api/edge/inbound"));
  assert.equal(inboundReq?.auth, "Bearer edge-secret-token");

  const savedCursor = state.get("imessage");
  assert.ok(savedCursor, "cursor must be persisted after HTTP 2xx");

  const tick2 = await worker.runTick();
  assert.equal(tick2.hubReachable, true);
  assert.equal(tick2.inboundPushed, 0);
  assert.equal(hub.inboundBatches[1]!.events.length, 0);

  runner.messagesByChat.get("42")!.push({
    id: 1003,
    chat_id: 42,
    sender: "+15551112222",
    is_from_me: false,
    created_at: "2026-12-19T10:02:00.000Z",
    text: "Third inbound delta",
  });
  const tick3 = await worker.runTick();
  assert.equal(tick3.inboundPushed, 1);
  assert.equal(hub.inboundBatches[2]!.events.length, 1);
  const deltaEv = hub.inboundBatches[2]!.events[0]!;
  assert.equal(deltaEv.kind, "message.upserted");
  assert.equal(deltaEv.message.text, "Third inbound delta");
  assert.notEqual(state.get("imessage"), savedCursor);
});

test("MacEdgeWorker pulls outbox items, executes adapter.send(), and reports ack outcomes", async () => {
  const runner = makeFixtureRunner();
  const adapter = new IMessageAdapter({ runner, allowSends: true, allowGroupSends: false });
  const hub = new FakeHubServer();

  hub.queuedOutbox = [
    {
      draftId: "draft-direct-1",
      clientRequestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      channel: "imessage",
      accountId: "mac-local",
      externalThreadId: "42",
      text: "On my way!",
      isGroup: false,
    },
    {
      draftId: "draft-group-blocked",
      clientRequestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      channel: "imessage",
      accountId: "mac-local",
      externalThreadId: "99",
      text: "Group blocked",
      isGroup: true,
    },
  ];

  const worker = new MacEdgeWorker({
    edgeId: "macbook-pro",
    hubUrl: "http://hub.example.test:4740",
    edgeToken: "edge-token",
    adapters: [adapter],
    fetchImpl: hub.fetchImpl,
  });

  const tick = await worker.runTick();
  assert.equal(tick.hubReachable, true);
  assert.equal(tick.outboxPulled, 2);
  assert.equal(tick.outboxAcked, 2);

  assert.equal(runner.sendCalls.length, 1);
  assert.equal(runner.sendCalls[0]!.clientRequestId, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  assert.equal(runner.sendCalls[0]!.text, "On my way!");

  assert.equal(hub.acks.length, 2);
  assert.equal(hub.acks[0]!.draftId, "draft-direct-1");
  assert.equal(hub.acks[0]!.outcome, "sent");
  assert.equal(hub.acks[0]!.externalMessageId, "mac-msg-1");

  assert.equal(hub.acks[1]!.draftId, "draft-group-blocked");
  assert.equal(hub.acks[1]!.outcome, "failed_before_send");
  assert.match(hub.acks[1]!.error ?? "", /allowGroupSends=false/);
});

test("MacEdgeWorker handles Hub offline gracefully without cursor loss and backs off exponentially", async () => {
  const runner = makeFixtureRunner();
  const adapter = new IMessageAdapter({ runner, allowSends: false });
  const hub = new FakeHubServer();
  const state = new InMemoryEdgeStateStore();

  const worker = new MacEdgeWorker({
    edgeId: "macbook-pro",
    hubUrl: "http://hub.example.test:4740",
    edgeToken: "edge-token",
    adapters: [adapter],
    stateStore: state,
    fetchImpl: hub.fetchImpl,
    basePollMs: 1_000,
    maxBackoffMs: 10_000,
  });

  hub.inboundMode = "network_error";
  const fail1 = await worker.runTick();
  assert.equal(fail1.hubReachable, false);
  assert.equal(fail1.inboundPushed, 0);
  assert.equal(fail1.consecutiveFailures, 1);
  assert.equal(fail1.nextDelayMs, 2_000);
  assert.equal(state.get("imessage"), null, "cursor must NOT advance when Hub is offline");

  hub.inboundMode = "http_503";
  const fail2 = await worker.runTick();
  assert.equal(fail2.hubReachable, false);
  assert.equal(fail2.consecutiveFailures, 2);
  assert.equal(fail2.nextDelayMs, 4_000);
  assert.equal(state.get("imessage"), null, "cursor must NOT advance on HTTP 503");

  hub.inboundMode = "ok";
  const recovered = await worker.runTick();
  assert.equal(recovered.hubReachable, true);
  assert.equal(recovered.inboundPushed, 2);
  assert.equal(recovered.consecutiveFailures, 0);
  assert.equal(recovered.nextDelayMs, 1_000);
  assert.ok(state.get("imessage"), "cursor persisted once Hub returns HTTP 2xx");
});

test("MacEdgeWorker never double-sends or double-acks when Hub disconnects before ack completes", async () => {
  const runner = makeFixtureRunner();
  const adapter = new IMessageAdapter({ runner, allowSends: true });
  const hub = new FakeHubServer();
  const state = new InMemoryEdgeStateStore();

  const item: EdgePullItem = {
    draftId: "draft-durable-1",
    clientRequestId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    channel: "imessage",
    accountId: "mac-local",
    externalThreadId: "42",
    text: "Send exactly once",
    isGroup: false,
  };
  hub.queuedOutbox = [item];
  hub.clearQueueOnPull = false;
  hub.ackMode = "network_error";

  const worker = new MacEdgeWorker({
    edgeId: "macbook-pro",
    hubUrl: "http://hub.example.test:4740",
    edgeToken: "edge-token",
    adapters: [adapter],
    stateStore: state,
    fetchImpl: hub.fetchImpl,
  });

  const tick1 = await worker.runTick();
  assert.equal(tick1.hubReachable, false);
  assert.equal(tick1.outboxAcked, 0);
  assert.equal(runner.sendCalls.length, 1);
  assert.ok(state.getPendingAck("draft-durable-1"));

  hub.ackMode = "ok";
  const tick2 = await worker.runTick();
  assert.equal(tick2.hubReachable, true);
  assert.equal(tick2.outboxAcked, 1);
  assert.equal(runner.sendCalls.length, 1, "must NEVER invoke adapter.send twice");
  assert.equal(hub.acks.length, 1, "must NEVER double-ack the same draftId");
  assert.equal(hub.acks[0]!.outcome, "sent");
  assert.equal(state.isAcked("draft-durable-1"), true);

  const tick3 = await worker.runTick();
  assert.equal(tick3.hubReachable, true);
  assert.equal(tick3.outboxAcked, 0);
  assert.equal(runner.sendCalls.length, 1);
  assert.equal(hub.acks.length, 1);
});

test("FileEdgeStateStore persists cursors and outbox ledger across restarts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "comms-edge-mac-test-"));
  try {
    const file = path.join(dir, "edge-state.json");
    const store1 = new FileEdgeStateStore(file);
    store1.set("imessage", "1760000000000:5002");
    store1.savePendingAck({
      edgeId: "macbook",
      draftId: "d1",
      outcome: "sent",
      externalMessageId: "m1",
      ts: 12345,
    });
    store1.markAcked("d0");

    const store2 = new FileEdgeStateStore(file);
    assert.equal(store2.get("imessage"), "1760000000000:5002");
    assert.equal(store2.isAcked("d0"), true);
    assert.equal(store2.getPendingAck("d1")?.externalMessageId, "m1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor checks macOS platform, binary, adapter FDA health, and Hub /api/health", async () => {
  const runner = makeFixtureRunner();
  const adapter = new IMessageAdapter({ runner, allowSends: false });
  const hub = new FakeHubServer();
  const config = loadEdgeConfig({
    hubUrl: "http://hub.example.test:4740",
    imsgBinary: "/opt/pinned/imsg",
    env: { COMMS_HUB_EDGE_TOKEN: "tok" },
  });

  const healthy = await runDoctor(config, {
    platform: "darwin",
    binaryExists: () => true,
    adapter,
    fetchImpl: hub.fetchImpl,
  });
  assert.equal(healthy.ok, true);
  assert.equal(healthy.checks.macosPlatform.ok, true);
  assert.equal(healthy.checks.imsgBinary.ok, true);
  assert.equal(healthy.checks.imessageAdapter.ok, true);
  assert.equal(healthy.checks.hubHealth.ok, true);

  runner.statusResponse = {
    ok: false,
    version: "0.14.1",
    fullDiskAccess: false,
    error: "Operation not permitted: chat.db",
  };
  hub.healthOk = false;

  const lines: string[] = [];
  const exitCode = await runCli(["doctor", "--json", "--hub-url", "http://hub.example.test:4740"], {
    stdout: (l) => lines.push(l),
    doctorDeps: {
      platform: "darwin",
      binaryExists: () => true,
      adapter,
      fetchImpl: hub.fetchImpl,
    },
    env: {},
  });
  assert.equal(exitCode, 1);
  const parsed = JSON.parse(lines.join("\n")) as { ok: boolean; checks: Record<string, { ok: boolean }> };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.checks.imessageAdapter!.ok, false);
  assert.equal(parsed.checks.hubHealth!.ok, false);
});

test("defaultBinaryExecutable resolves bare binary names via PATH as well as explicit paths", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "comms-edge-bin-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "imsg");
  fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  assert.equal(defaultBinaryExecutable(bin, ""), true);
  assert.equal(defaultBinaryExecutable("imsg", dir), true);
  assert.equal(defaultBinaryExecutable("imsg", ""), false);
  assert.equal(defaultBinaryExecutable(path.join(dir, "missing"), dir), false);
});

test("MacEdgeWorker chunks large inbound batches and checkpoints cursor per committed chunk", async () => {
  const chats: ImsgChat[] = [
    { id: 1, guid: "iMessage;-;+15550000001", identifier: "+15550000001", is_group: false },
  ];
  const messages: ImsgMessage[] = [1, 2, 3, 4, 5].map((n) => ({
    id: 1000 + n,
    chat_id: 1,
    sender: "+15550000001",
    is_from_me: false,
    created_at: `2026-12-20T06:00:0${n}.000Z`,
    text: `Message ${n}`,
  }));
  const runner = new FakeMacImsgRunner(chats, { "1": messages });
  const adapter = new IMessageAdapter({ runner, allowSends: false });
  const hub = new FakeHubServer();
  const state = new InMemoryEdgeStateStore();

  let inboundAttempt = 0;
  const flakyFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/edge/inbound")) {
      inboundAttempt += 1;
      if (inboundAttempt === 2) {
        throw new Error("This operation was aborted");
      }
    }
    return hub.fetchImpl(input, init);
  };

  const worker = new MacEdgeWorker({
    edgeId: "macbook-pro",
    hubUrl: "http://hub.example.test:4740",
    edgeToken: "edge-token",
    adapters: [adapter],
    stateStore: state,
    fetchImpl: flakyFetch,
    maxInboundBatchSize: 2,
  });

  const tick1 = await worker.runTick();
  assert.equal(tick1.hubReachable, false);
  assert.equal(tick1.inboundPushed, 2);
  assert.equal(hub.inboundBatches.length, 1);
  assert.equal(hub.inboundBatches[0]!.channels.length, 1);
  assert.equal(hub.inboundBatches[0]!.events.length, 2);
  assert.equal(
    state.get("imessage"),
    `${Date.parse("2026-12-20T06:00:02.000Z")}:1002`,
    "first committed chunk cursor should be persisted before second chunk fails",
  );

  const tick2 = await worker.runTick();
  assert.equal(tick2.hubReachable, true);
  assert.equal(tick2.inboundPushed, 3);
  assert.equal(hub.inboundBatches.length, 3);
  assert.equal(hub.inboundBatches[1]!.events.length, 2);
  assert.equal(hub.inboundBatches[2]!.events.length, 1);
  assert.equal(hub.inboundBatches[2]!.channels.length, 0);
  assert.equal(state.get("imessage"), `${Date.parse("2026-12-20T06:00:05.000Z")}:1005`);
});

test("MacEdgeWorker retries once on transient fetch failed error without logging a warning", async () => {
  const runner = makeFixtureRunner();
  const adapter = new IMessageAdapter({ runner, allowSends: false });
  const hub = new FakeHubServer();
  const state = new InMemoryEdgeStateStore();
  const warnings: string[] = [];

  let inboundAttempts = 0;
  const flakyFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/edge/inbound")) {
      inboundAttempts += 1;
      if (inboundAttempts === 1) {
        const err = new TypeError("fetch failed") as TypeError & { cause?: unknown };
        err.cause = { code: "UND_ERR_SOCKET", message: "other side closed" };
        throw err;
      }
    }
    return hub.fetchImpl(input, init);
  };

  const worker = new MacEdgeWorker({
    edgeId: "macbook-pro",
    hubUrl: "http://hub.example.test:4740",
    adapters: [adapter],
    stateStore: state,
    fetchImpl: flakyFetch,
    logger: {
      info: () => {},
      warn: (msg) => warnings.push(msg),
      error: (msg) => warnings.push(msg),
    },
  });

  const tick = await worker.runTick();
  assert.equal(tick.hubReachable, true);
  assert.equal(tick.inboundPushed, 2);
  assert.equal(tick.consecutiveFailures, 0);
  assert.equal(inboundAttempts, 2);
  assert.deepEqual(warnings, []);
  assert.ok(state.get("imessage"));
});

test("MacEdgeWorker surfaces socket cause details when transient retry also fails", async () => {
  const runner = makeFixtureRunner();
  const adapter = new IMessageAdapter({ runner, allowSends: false });
  const hub = new FakeHubServer();
  const state = new InMemoryEdgeStateStore();

  let inboundAttempts = 0;
  const brokenFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/edge/inbound")) {
      inboundAttempts += 1;
      const err = new TypeError("fetch failed") as TypeError & { cause?: unknown };
      err.cause = { code: "ECONNRESET", message: "socket hang up" };
      throw err;
    }
    return hub.fetchImpl(input, init);
  };

  const worker = new MacEdgeWorker({
    edgeId: "macbook-pro",
    hubUrl: "http://hub.example.test:4740",
    adapters: [adapter],
    stateStore: state,
    fetchImpl: brokenFetch,
  });

  const tick = await worker.runTick();
  assert.equal(tick.hubReachable, false);
  assert.equal(tick.consecutiveFailures, 1);
  assert.equal(inboundAttempts, 2);
  assert.match(tick.errors[0] ?? "", /ECONNRESET/);
  assert.equal(state.get("imessage"), null);
});

test("MacEdgeWorker waits wakeGraceDelayMs before catch-up push after a Mac sleep gap", async () => {
  const runner = makeFixtureRunner();
  const adapter = new IMessageAdapter({ runner, allowSends: false });
  const hub = new FakeHubServer();
  const state = new InMemoryEdgeStateStore();
  const events: string[] = [];
  const warnings: string[] = [];

  let clock = 1_760_000_000_000;
  const trackingFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    events.push(`fetch:${new URL(url).pathname}`);
    return hub.fetchImpl(input, init);
  };

  const worker = new MacEdgeWorker({
    edgeId: "macbook-pro",
    hubUrl: "http://hub.example.test:4740",
    adapters: [adapter],
    stateStore: state,
    fetchImpl: trackingFetch,
    basePollMs: 1_000,
    maxBackoffMs: 10_000,
    wakeGraceDelayMs: 8_000,
    now: () => clock,
    sleepImpl: async (ms) => {
      events.push(`sleep:${ms}`);
      clock += ms;
    },
    logger: {
      info: () => {},
      warn: (msg) => warnings.push(msg),
      error: (msg) => warnings.push(msg),
    },
  });

  hub.inboundMode = "network_error";
  const failTick = await worker.runTick();
  assert.equal(failTick.hubReachable, false);
  assert.equal(failTick.consecutiveFailures, 1);

  events.length = 0;
  warnings.length = 0;
  hub.inboundMode = "ok";
  clock += 30_000;

  const wakeTick = await worker.runTick();
  assert.equal(wakeTick.hubReachable, true);
  assert.equal(wakeTick.inboundPushed, 2);
  assert.equal(wakeTick.consecutiveFailures, 0);
  assert.deepEqual(warnings, []);
  assert.deepEqual(events, [
    "sleep:8000",
    "fetch:/api/edge/inbound",
    "fetch:/api/edge/pull",
  ]);
});

test("MacEdgeWorker cancels an active wake grace delay promptly when stop() is called", async () => {
  const runner = makeFixtureRunner();
  const adapter = new IMessageAdapter({ runner, allowSends: false });
  const hub = new FakeHubServer();
  const state = new InMemoryEdgeStateStore();

  let clock = 1_760_000_000_000;
  let markWakeWaitStarted!: () => void;
  const wakeWaitStarted = new Promise<void>((resolve) => {
    markWakeWaitStarted = resolve;
  });

  const worker = new MacEdgeWorker({
    edgeId: "macbook-pro",
    hubUrl: "http://hub.example.test:4740",
    adapters: [adapter],
    stateStore: state,
    fetchImpl: hub.fetchImpl,
    basePollMs: 1_000,
    maxBackoffMs: 10_000,
    wakeGraceDelayMs: 60_000,
    now: () => clock,
    logger: {
      info: (msg) => {
        if (msg.includes("waiting for network recovery")) {
          markWakeWaitStarted();
        }
      },
      warn: () => {},
      error: () => {},
    },
  });

  await worker.runTick();
  const requestsBeforeWake = hub.requests.length;

  clock += 30_000;
  const startedAt = Date.now();
  const wakeTickPromise = worker.runTick();
  await wakeWaitStarted;
  await Promise.resolve();
  worker.stop();

  const wakeTick = await wakeTickPromise;
  const elapsedMs = Date.now() - startedAt;
  assert.equal(wakeTick.hubReachable, true);
  assert.equal(wakeTick.inboundPushed, 0);
  assert.equal(hub.requests.length, requestsBeforeWake);
  assert.ok(elapsedMs < 2_000, `expected prompt cancellation, got ${elapsedMs}ms`);
});

test("MacEdgeWorker retries a sleep-aborted idempotent request after wake grace, but not a normal timeout", async () => {
  const runner = makeFixtureRunner();
  const adapter = new IMessageAdapter({ runner, allowSends: false });
  const hub = new FakeHubServer();
  const state = new InMemoryEdgeStateStore();
  const warnings: string[] = [];
  const sleeps: number[] = [];

  let clock = 1_760_000_000_000;
  let inboundAttempts = 0;
  const sleepAbortFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/edge/inbound")) {
      inboundAttempts += 1;
      if (inboundAttempts === 1) {
        clock += 200_000;
        const err = new Error("This operation was aborted");
        err.name = "AbortError";
        throw err;
      }
    }
    return hub.fetchImpl(input, init);
  };

  const worker = new MacEdgeWorker({
    edgeId: "macbook-pro",
    hubUrl: "http://hub.example.test:4740",
    adapters: [adapter],
    stateStore: state,
    fetchImpl: sleepAbortFetch,
    requestTimeoutMs: 30_000,
    wakeGraceDelayMs: 8_000,
    now: () => clock,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    logger: {
      info: () => {},
      warn: (msg) => warnings.push(msg),
      error: (msg) => warnings.push(msg),
    },
  });

  const tick1 = await worker.runTick();
  assert.equal(tick1.hubReachable, true);
  assert.equal(tick1.inboundPushed, 2);
  assert.equal(inboundAttempts, 2);
  assert.deepEqual(sleeps, [8_000]);
  assert.deepEqual(warnings, []);

  clock += 4_000;
  const tick2 = await worker.runTick();
  assert.equal(tick2.hubReachable, true);
  assert.deepEqual(sleeps, [8_000], "follow-up tick after handled mid-request sleep must not re-trigger wake grace");

  let normalTimeoutAttempts = 0;
  let clock2 = 1_760_000_000_000;
  const normalTimeoutWorker = new MacEdgeWorker({
    edgeId: "macbook-pro",
    hubUrl: "http://hub.example.test:4740",
    adapters: [adapter],
    fetchImpl: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/edge/inbound")) {
        normalTimeoutAttempts += 1;
        clock2 += 30_000;
        const err = new Error("This operation was aborted");
        err.name = "AbortError";
        throw err;
      }
      return hub.fetchImpl(input, init);
    },
    requestTimeoutMs: 30_000,
    wakeGraceDelayMs: 8_000,
    now: () => clock2,
    sleepImpl: async () => {},
  });

  const timeoutTick = await normalTimeoutWorker.runTick();
  assert.equal(timeoutTick.hubReachable, false);
  assert.equal(normalTimeoutAttempts, 1, "normal request timeout must not retry");
});

test("loadEdgeConfig parses COMMS_EDGE_WAKE_GRACE_MS with default and zero override", () => {
  assert.equal(loadEdgeConfig({ env: {} }).wakeGraceDelayMs, 8_000);
  assert.equal(loadEdgeConfig({ env: { COMMS_EDGE_WAKE_GRACE_MS: "0" } }).wakeGraceDelayMs, 0);
  assert.equal(loadEdgeConfig({ env: { COMMS_EDGE_WAKE_GRACE_MS: "12500" } }).wakeGraceDelayMs, 12_500);
  assert.equal(loadEdgeConfig({ env: { COMMS_EDGE_WAKE_GRACE_MS: "-5" } }).wakeGraceDelayMs, 8_000);
});
