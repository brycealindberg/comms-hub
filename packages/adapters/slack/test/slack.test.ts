import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runAdapterConformanceSuite } from "@comms-hub/adapter-sdk";
import {
  SlackAdapter,
  formatSlackThreadId,
  parseSlackThreadId,
  type FetchLike,
} from "../src/index.ts";

interface RecordedUpload {
  readonly workspace: string | null;
  readonly channel: string | null;
  readonly threadTs: string | null;
  readonly initialComment: string | null;
  readonly filename: string | null;
  readonly fileBytes: Uint8Array;
  readonly fileMime: string;
  readonly contentTypeHeader: string | null;
}

interface FakeSlackState {
  readonly requests: { readonly method: string; readonly url: string }[];
  readonly sendPayloads: Record<string, unknown>[];
  readonly uploads: RecordedUpload[];
  readonly reactPayloads: Record<string, unknown>[];
  nextTsSeq: number;
}

function createFakeSlackBridge(opts: {
  readonly apiKey?: string;
  readonly bearerToken?: string;
  readonly channels?: readonly Record<string, unknown>[];
  readonly messagesByKey?: Readonly<Record<string, readonly Record<string, unknown>[]>>;
  readonly messageActions?: boolean;
} = {}): { readonly fetchImpl: FetchLike; readonly state: FakeSlackState } {
  const expectedApiKey = opts.apiKey ?? "test-slack-key";
  const expectedBearer = opts.bearerToken ?? null;

  const state: FakeSlackState = {
    requests: [],
    sendPayloads: [],
    uploads: [],
    reactPayloads: [],
    nextTsSeq: 100,
  };

  const defaultChannels = opts.channels ?? [
    {
      workspace: "acme",
      id: "C01ENG",
      name: "engineering",
      type: "public_channel",
      last_activity: 1734567890.123456,
      message_count: 2,
    },
    {
      workspace: "globex",
      id: "D09CLIENT",
      name: "Dana Client",
      type: "im",
      user: "U09DANA",
      last_activity: 1734567900.0001,
      message_count: 1,
    },
  ];

  const defaultMessagesByKey: Record<string, readonly Record<string, unknown>[]> = {
    "acme:C01ENG": [
      {
        ts: "1734567890.123456",
        workspace: "acme",
        channel: "C01ENG",
        channel_name: "engineering",
        user: "U01ALICE",
        sender_name: "Alice",
        is_from_me: false,
        text: "Deploy looks green",
        own_user_id: "U0ME",
        reactions: [
          { name: "white_check_mark", users: ["U02BOB", "U0ME"] },
          { name: "+1::skin-tone-3", users: ["U0ME"] },
          { name: "party-parrot", users: ["U02BOB"] },
        ],
      },
      {
        ts: "1734567895.654321",
        thread_ts: "1734567890.123456",
        workspace: "acme",
        channel: "C01ENG",
        channel_name: "engineering",
        user: "U02BOB",
        sender_name: "Bob",
        is_from_me: false,
        text: "Thread reply confirming metrics",
      },
    ],
    "acme:C01ENG:1734567890.123456": [
      {
        ts: "1734567890.123456",
        thread_ts: "1734567890.123456",
        workspace: "acme",
        channel: "C01ENG",
        channel_name: "engineering",
        user: "U01ALICE",
        sender_name: "Alice",
        text: "Deploy looks green",
      },
      {
        ts: "1734567895.654321",
        thread_ts: "1734567890.123456",
        workspace: "acme",
        channel: "C01ENG",
        channel_name: "engineering",
        user: "U02BOB",
        sender_name: "Bob",
        text: "Thread reply confirming metrics",
      },
    ],
    "globex:D09CLIENT": [
      {
        ts: "1734567900.000100",
        workspace: "globex",
        channel: "D09CLIENT",
        channel_name: "Dana Client",
        user: "U09DANA",
        sender_name: "Dana",
        text: "Can you send the staging build?",
      },
    ],
    ...(opts.messagesByKey ?? {}),
  };

  const fetchImpl: FetchLike = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(urlStr);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    state.requests.push({ method, url: urlStr });

    if (expectedApiKey && headers.get("X-Api-Key") !== expectedApiKey) {
      return Response.json({ ok: false, error: "unauthorized api key" }, { status: 401 });
    }
    if (expectedBearer && headers.get("Authorization") !== `Bearer ${expectedBearer}`) {
      return Response.json({ ok: false, error: "unauthorized bearer" }, { status: 401 });
    }

    if (parsed.pathname === "/health" && method === "GET") {
      return Response.json({
        ok: true,
        status: "ok",
        total_messages: 42,
        message_actions: opts.messageActions,
        workspaces: [
          { name: "acme", status: "connected", channels: 1, buffered_messages: 30 },
          { name: "globex", status: "connected", channels: 1, buffered_messages: 12 },
        ],
      });
    }

    if (parsed.pathname === "/channels" && method === "GET") {
      const ws = parsed.searchParams.get("workspace");
      const rows = ws
        ? defaultChannels.filter((c) => c["workspace"] === ws)
        : defaultChannels;
      return Response.json(rows);
    }

    const msgMatch = /^\/channels\/([^/]+)\/messages$/.exec(parsed.pathname);
    if (msgMatch?.[1] && method === "GET") {
      const channelId = decodeURIComponent(msgMatch[1]);
      const ws = parsed.searchParams.get("workspace") ?? "acme";
      const threadTs = parsed.searchParams.get("thread_ts");
      const key = threadTs ? `${ws}:${channelId}:${threadTs}` : `${ws}:${channelId}`;
      const rows = defaultMessagesByKey[key] ?? [];
      return Response.json(rows);
    }

    if (parsed.pathname === "/send" && method === "POST") {
      const payload =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      state.sendPayloads.push(payload);
      const seq = state.nextTsSeq++;
      return Response.json({
        ok: true,
        ts: `1734568${seq}.000100`,
      });
    }

    if (parsed.pathname === "/files/upload" && method === "POST") {
      assert.ok(
        init?.body instanceof FormData,
        "Slack attachment upload MUST use multipart FormData, never base64 JSON",
      );
      const form = init.body;
      const filePart = form.get("file");
      assert.ok(filePart instanceof Blob, "multipart form must include binary Blob 'file' part");
      const fileBytes = new Uint8Array(await filePart.arrayBuffer());
      state.uploads.push({
        workspace: typeof form.get("workspace") === "string" ? (form.get("workspace") as string) : null,
        channel: typeof form.get("channel") === "string" ? (form.get("channel") as string) : null,
        threadTs: typeof form.get("thread_ts") === "string" ? (form.get("thread_ts") as string) : null,
        initialComment:
          typeof form.get("initial_comment") === "string"
            ? (form.get("initial_comment") as string)
            : null,
        filename: typeof form.get("filename") === "string" ? (form.get("filename") as string) : null,
        fileBytes,
        fileMime: filePart.type,
        contentTypeHeader: headers.get("Content-Type"),
      });
      const seq = state.nextTsSeq++;
      return Response.json({
        ok: true,
        ts: `1734569${seq}.000200`,
        file: { id: `F${seq}` },
      });
    }

    if (parsed.pathname === "/react" && method === "POST") {
      const payload =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      state.reactPayloads.push(payload);
      return Response.json({ ok: true });
    }

    return Response.json({ ok: false, error: "not found" }, { status: 404 });
  };

  return { fetchImpl, state };
}

runAdapterConformanceSuite("slack", () => {
  const { fetchImpl } = createFakeSlackBridge();
  const adapter = new SlackAdapter({
    bridgeBaseUrl: "http://slack-bridge.local:3200",
    apiKey: "test-slack-key",
    allowSends: true,
    fetchImpl,
  });
  return {
    adapter,
    sampleThreadExternalId: "acme:C01ENG",
    sampleSendRequest: {
      clientRequestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      accountId: "acme",
      externalThreadId: "acme:C01ENG",
      text: "Confirmed on our end.",
      isGroup: true,
    },
  };
});

test("slack: declares what it can do, and reacts, edits and deletes only when the bridge can", async () => {
  const { fetchImpl } = createFakeSlackBridge({ messageActions: true });
  const adapter = new SlackAdapter({
    bridgeBaseUrl: "http://slack-bridge.local:3200",
    apiKey: "test-slack-key",
    fetchImpl,
  });

  assert.equal(adapter.manifest.hostAffinity, "cloud");
  assert.equal(adapter.manifest.capabilities.markRead, false);
  assert.equal(adapter.manifest.capabilities.threads, true);
  assert.equal(adapter.manifest.capabilities.attachments, true);
  assert.equal("markRead" in adapter, false);
  const actions = () => {
    const { react, edit, delete: remove } = adapter.manifest.capabilities;
    return [react, edit, remove];
  };
  assert.deepEqual(actions(), [false, false, false]);
  await adapter.health();
  assert.deepEqual(actions(), [true, true, true]);
  const older = new SlackAdapter({
    bridgeBaseUrl: "http://slack-bridge.local:3200",
    apiKey: "test-slack-key",
    fetchImpl: createFakeSlackBridge().fetchImpl,
  });
  await older.health();
  assert.equal(older.manifest.capabilities.react, false);
});

test("slack: handles multi-workspace thread IDs (ws:channel[:thread_ts]) across sync, history, and send", async () => {
  assert.deepEqual(parseSlackThreadId("acme:C01ENG"), {
    workspace: "acme",
    channelId: "C01ENG",
    threadTs: null,
  });
  assert.deepEqual(parseSlackThreadId("acme:C01ENG:1734567890.123456"), {
    workspace: "acme",
    channelId: "C01ENG",
    threadTs: "1734567890.123456",
  });
  assert.equal(
    formatSlackThreadId("acme", "C01ENG", "1734567890.123456"),
    "acme:C01ENG:1734567890.123456",
  );
  assert.equal(parseSlackThreadId("C01ENG"), null);
  assert.deepEqual(parseSlackThreadId("C01ENG", "acme"), {
    workspace: "acme",
    channelId: "C01ENG",
    threadTs: null,
  });

  const { fetchImpl, state } = createFakeSlackBridge({ bearerToken: "secret-bearer" });
  const adapter = new SlackAdapter({
    bridgeBaseUrl: "http://slack-bridge.local:3200",
    apiKey: "test-slack-key",
    bearerToken: "secret-bearer",
    allowSends: true,
    fetchImpl,
  });

  const events = [];
  for await (const ev of adapter.syncSince(null)) {
    events.push(ev);
  }
  const threadIds = events.map((ev) => (ev.kind === "message.upserted" ? ev.thread.externalId : ""));
  assert.deepEqual(threadIds, [
    "acme:C01ENG",
    "acme:C01ENG:1734567890.123456",
    "globex:D09CLIENT",
  ]);
  const workspaces = events.map((ev) => ev.accountId);
  assert.deepEqual(workspaces, ["acme", "acme", "globex"]);
  assert.deepEqual(events[0]?.kind === "message.upserted" && events[0].message.reactions, [
    { key: "white_check_mark", emoji: "✅", sender: "Bob", senderId: "U02BOB" },
    { key: "white_check_mark", emoji: "✅", sender: "Me", senderId: "me" },
    { key: "+1::skin-tone-3", emoji: "👍🏼", sender: "Me", senderId: "me" },
    { key: "party-parrot", sender: "Bob", senderId: "U02BOB" },
  ]);

  const threadEnv = await adapter.fetchThreadHistory("acme:C01ENG:1734567890.123456");
  assert.equal(threadEnv.thread.externalId, "acme:C01ENG:1734567890.123456");
  assert.equal(threadEnv.thread.accountId, "acme");
  assert.equal(threadEnv.messages.length, 2);
  assert.equal(threadEnv.messages[1]?.replyTo?.id, threadEnv.messages[0]?.externalId);

  const sendRes = await adapter.send({
    clientRequestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    accountId: "acme",
    externalThreadId: "acme:C01ENG:1734567890.123456",
    text: "Replying inside the thread",
    isGroup: true,
  });
  assert.equal(sendRes.outcome, "sent");
  assert.equal(state.sendPayloads.length, 1);
  assert.deepEqual(state.sendPayloads[0], {
    workspace: "acme",
    channel: "C01ENG",
    text: "Replying inside the thread",
    thread_ts: "1734567890.123456",
    idempotencyKey: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  });
  assert.equal(sendRes.externalMessageId, "acme:C01ENG:1734568100.000100");

  await adapter.send({
    clientRequestId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    accountId: "acme",
    externalThreadId: "acme:C01ENG",
    text: "Replying to one message",
    replyToExternalId: "acme:C01ENG:1734567890.123456",
    isGroup: true,
  });
  assert.equal(state.sendPayloads[1]?.["thread_ts"], "1734567890.123456");
});

test("slack: uploads binary attachments via multipart FormData (never base64 JSON) and enforces size cap", async () => {
  const { fetchImpl, state } = createFakeSlackBridge();
  const adapter = new SlackAdapter({
    bridgeBaseUrl: "http://slack-bridge.local:3200",
    apiKey: "test-slack-key",
    allowSends: true,
    maxAttachmentBytes: 1024,
    fetchImpl,
  });

  const tempDir = await mkdtemp(join(tmpdir(), "slack-adapter-test-"));
  try {
    const rawBinary = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef]);
    const filePath = join(tempDir, "screenshot.png");
    await writeFile(filePath, rawBinary);

    const req = {
      clientRequestId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      accountId: "globex",
      externalThreadId: "globex:D09CLIENT:1734567900.000100",
      text: "Here is the build screenshot",
      isGroup: false,
      attachments: [
        {
          id: "att-1",
          name: "screenshot.png",
          mime: "image/png",
          localPath: filePath,
        },
      ],
    };

    const res = await adapter.send(req);
    assert.equal(res.outcome, "sent");
    assert.equal(state.uploads.length, 1);
    const upload = state.uploads[0];
    assert.ok(upload);
    assert.equal(upload.workspace, "globex");
    assert.equal(upload.channel, "D09CLIENT");
    assert.equal(upload.threadTs, "1734567900.000100");
    assert.equal(upload.filename, "screenshot.png");
    assert.equal(upload.initialComment, "Here is the build screenshot");
    assert.equal(upload.fileMime, "image/png");
    assert.equal(upload.contentTypeHeader, null);
    assert.deepEqual(upload.fileBytes, rawBinary);

    const retryRes = await adapter.send(req);
    assert.equal(retryRes.outcome, "sent");
    assert.equal(retryRes.externalMessageId, res.externalMessageId);
    assert.equal(state.uploads.length, 1);

    const oversized = new Uint8Array(2048);
    const bigPath = join(tempDir, "too-big.bin");
    await writeFile(bigPath, oversized);
    const bigRes = await adapter.send({
      clientRequestId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      accountId: "globex",
      externalThreadId: "globex:D09CLIENT",
      text: "Too large",
      isGroup: false,
      attachments: [
        {
          id: "att-big",
          name: "too-big.bin",
          mime: "application/octet-stream",
          localPath: bigPath,
        },
      ],
    });
    assert.equal(bigRes.outcome, "failed_before_send");
    assert.match(bigRes.error ?? "", /exceeds maxAttachmentBytes/);
    assert.equal(state.uploads.length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("slack: kill-switch denies text sends, uploads, and reactions with zero HTTP calls", async () => {
  const { fetchImpl, state } = createFakeSlackBridge();
  const adapter = new SlackAdapter({
    bridgeBaseUrl: "http://slack-bridge.local:3200",
    apiKey: "test-slack-key",
    allowSends: false,
    fetchImpl,
  });

  const textRes = await adapter.send({
    clientRequestId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    accountId: "acme",
    externalThreadId: "acme:C01ENG",
    text: "Blocked message",
    isGroup: true,
  });
  assert.equal(textRes.outcome, "failed_before_send");
  assert.match(textRes.error ?? "", /allowSends=false/);

  const uploadRes = await adapter.send({
    clientRequestId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
    accountId: "acme",
    externalThreadId: "acme:C01ENG",
    text: "Blocked upload",
    isGroup: true,
    attachments: [
      {
        id: "att-2",
        name: "note.txt",
        mime: "text/plain",
        bytesBase64: Buffer.from("hello").toString("base64"),
      },
    ],
  });
  assert.equal(uploadRes.outcome, "failed_before_send");

  const reactRes = await adapter.react("acme:C01ENG", "1734567890.123456", "thumbsup");
  assert.equal(reactRes.ok, false);
  assert.match(reactRes.error ?? "", /allowSends=false/);

  assert.equal(state.sendPayloads.length, 0);
  assert.equal(state.uploads.length, 0);
  assert.equal(state.reactPayloads.length, 0);
});

test("Slack reactions, edits and deletes use the selected workspace and respect the send switch", async () => {
  const calls: unknown[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    calls.push([init?.method, new URL(String(input)).pathname, JSON.parse(String(init?.body))]);
    return Response.json({ ok: true });
  };
  for (const allowSends of [false, true]) {
    const adapter = new SlackAdapter({ bridgeBaseUrl: "https://bridge.example", fetchImpl, allowSends });
    const thread = formatSlackThreadId("ws", "C01");
    assert.equal((await adapter.editMessage(thread, "ws:C01:1.2", "new")).ok, allowSends);
    assert.equal((await adapter.deleteMessage(thread, "1.2")).ok, allowSends);
    assert.equal((await adapter.react(thread, "ws:C01:1.2", "👍")).ok, allowSends);
    for (const emoji of ["❤", "❤️", "👋🏽", "party-parrot"]) await adapter.react(thread, "1.2", emoji, { remove: true });
    assert.equal((await adapter.react(thread, "1.2", "not an emoji")).ok, false);
    assert.deepEqual(["thumbsup", "👍", "❤", "party-parrot"].map((e) => adapter.canonicalEmoji(e)),
      ["👍", "👍", "❤️", "party-parrot"]);
    if (!allowSends) assert.equal(calls.length, 0);
  }
  assert.deepEqual(calls, [
    ["POST", "/edit", { workspace: "ws", channel: "C01", ts: "1.2", text: "new" }],
    ["POST", "/delete", { workspace: "ws", channel: "C01", ts: "1.2" }],
    ["POST", "/react", { workspace: "ws", channel: "C01", ts: "1.2", emoji: "+1", remove: false }],
    ...["heart", "heart", "wave::skin-tone-4", "party-parrot"].map((emoji) =>
      ["POST", "/react", { workspace: "ws", channel: "C01", ts: "1.2", emoji, remove: true }]),
  ]);
});

test("slack: a message is never dated after it was sent", async () => {
  const { fetchImpl } = createFakeSlackBridge({
    channels: [{ workspace: "acme", id: "C01ENG", name: "engineering", type: "public_channel", last_activity: 1734567890.9999 }],
    messagesByKey: { "acme:C01ENG": ["1734567890.123000", "1734567890.999900"].map((ts) => ({ ts, user: "U02BOB", text: "Hi" })) },
  });
  const adapter = new SlackAdapter({ bridgeBaseUrl: "http://slack-bridge.local:3200", apiKey: "test-slack-key", fetchImpl });
  const dates: number[] = [];
  for await (const ev of adapter.syncSince(null)) if (ev.kind === "message.upserted") dates.push(ev.message.ts);
  assert.deepEqual(dates, [1734567890123, 1734567890999]);
});

test("slack: resolves bare <@U...> mentions from cached senders and DM metadata with no extra HTTP", async () => {
  const { fetchImpl, state } = createFakeSlackBridge({
    channels: [
      { workspace: "acme", id: "C01ENG", name: "engineering", type: "public_channel", last_activity: 1734567890.3 },
      { workspace: "globex", id: "D09CLIENT", name: "Dana Client", type: "im", user: "U09DANA", last_activity: 1734567900.1 },
      { workspace: "acme", id: "D07ZED", name: "Zed Example", type: "im", user: "U07ZED", last_activity: 1734567910.1 },
    ],
    messagesByKey: {
      "acme:C01ENG": [
        {
          ts: "1734567890.100000",
          user: "U02BOB",
          sender_name: "Bob",
          text: "<@U01ALICE> can you check? cc <@U09DANA> <@U03CAROL|carol> <@U04NOBODY> <@U01ALICE>",
        },
        { ts: "1734567890.200000", user: "U01ALICE", sender_name: "Alice", text: "On it" },
        { ts: "1734567890.300000", user: "U05EVE", sender_name: "U05EVE0000", text: "ping <@U05EVE>" },
      ],
      "globex:D09CLIENT": [
        { ts: "1734567900.000100", user: "U09DANA", sender_name: "Dana", text: "Build is ready" },
        { ts: "1734567900.000200", user: "U00SELF", is_from_me: true, sender_name: "Me", text: "Thanks <@U09DANA>!" },
      ],
      "acme:D07ZED": [
        { ts: "1734567910.000100", user: "U00SELF", is_from_me: true, text: "Hey <@U07ZED>, see <@U02BOB>'s note" },
      ],
    },
  });
  const adapter = new SlackAdapter({
    bridgeBaseUrl: "http://slack-bridge.local:3200",
    apiKey: "test-slack-key",
    fetchImpl,
  });

  const extras = new Map<string, Readonly<Record<string, unknown>> | undefined>();
  for await (const ev of adapter.syncSince(null)) {
    if (ev.kind === "message.upserted") extras.set(ev.message.externalId, ev.message.extra);
  }

  assert.deepEqual(extras.get("acme:C01ENG:1734567890.100000")?.["mentionNames"], { U01ALICE: "Alice" });
  assert.equal("mentionNames" in (extras.get("acme:C01ENG:1734567890.200000") ?? {}), false);
  assert.equal("mentionNames" in (extras.get("acme:C01ENG:1734567890.300000") ?? {}), false);
  assert.deepEqual(extras.get("globex:D09CLIENT:1734567900.000200")?.["mentionNames"], { U09DANA: "Dana" });
  assert.deepEqual(extras.get("acme:D07ZED:1734567910.000100")?.["mentionNames"], {
    U07ZED: "Zed Example",
    U02BOB: "Bob",
  });
  assert.deepEqual(
    state.requests.map((r) => new URL(r.url).pathname),
    ["/channels", "/channels/C01ENG/messages", "/channels/D09CLIENT/messages", "/channels/D07ZED/messages"],
  );

  const before = state.requests.length;
  const history = await adapter.fetchThreadHistory("acme:C01ENG");
  assert.equal(state.requests.length, before + 1);
  assert.deepEqual(history.messages[0]?.extra?.["mentionNames"], { U01ALICE: "Alice" });
  assert.equal("mentionNames" in (history.messages[1]?.extra ?? {}), false);
});

test("slack: omits mentionNames when nothing is cached or mentions carry inline labels", async () => {
  const { fetchImpl } = createFakeSlackBridge({
    messagesByKey: {
      "acme:C01ENG:1734567890.123456": [
        { ts: "1734567890.123456", thread_ts: "1734567890.123456", user: "U08ZOE", text: "<@U01NEW> and <@U02OLD|old>" },
      ],
    },
  });
  const adapter = new SlackAdapter({
    bridgeBaseUrl: "http://slack-bridge.local:3200",
    apiKey: "test-slack-key",
    fetchImpl,
  });
  const env = await adapter.fetchThreadHistory("acme:C01ENG:1734567890.123456");
  assert.equal(env.messages.length, 1);
  assert.deepEqual(env.messages[0]?.extra, {
    workspace: "acme",
    channelId: "C01ENG",
    slackTs: "1734567890.123456",
    threadTs: "1734567890.123456",
  });
});
