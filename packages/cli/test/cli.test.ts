import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  AdapterCapabilities,
  CommsThread,
  HubHealthResponse,
  ListThreadsResponse,
  PrepareMessageResponse,
  SearchResponse,
  SendMessageResponse,
  ThreadMessagesResponse,
} from "@comms-hub/contracts";
import { runCli, type CliIo } from "../src/cli.ts";
import { type JsonRpcResponse } from "../src/mcp.ts";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly auth: string | null;
  readonly body: unknown;
}

const DEFAULT_CAPABILITIES: AdapterCapabilities = {
  reply: true,
  react: true,
  edit: false,
  delete: false,
  markRead: true,
  attachments: true,
  voiceNotes: true,
  subject: false,
  threads: false,
  realtime: true,
  groupSend: true,
};

const NOW_MS = 1_735_000_000_000;

function makeHealthResponse(overrides?: Partial<HubHealthResponse>): HubHealthResponse {
  return {
    ok: true,
    version: "0.1.0",
    now: NOW_MS,
    dbMode: "sqlite",
    macEdgeConnected: true,
    macEdgeLastSeenAt: NOW_MS - 15_000,
    channels: [
      {
        channel: "whatsapp",
        hostAffinity: "cloud",
        status: "connected",
        allowSends: true,
        allowGroupSends: false,
        lastSyncAt: NOW_MS - 120_000,
        lastError: null,
        queueDepth: 0,
        capabilities: DEFAULT_CAPABILITIES,
      },
      {
        channel: "imessage",
        hostAffinity: "mac",
        status: "connected",
        allowSends: false,
        allowGroupSends: false,
        lastSyncAt: NOW_MS - 10_000,
        lastError: null,
        queueDepth: 2,
        capabilities: DEFAULT_CAPABILITIES,
      },
    ],
    ...overrides,
  };
}

function makeThread(overrides?: Partial<CommsThread>): CommsThread {
  return {
    id: "th_wa_1",
    channel: "whatsapp",
    accountId: "default",
    externalId: "!room1:matrix",
    clientId: "acme",
    clientName: "Acme Corp",
    title: "Jane Doe",
    isGroup: false,
    participantHandles: ["+15551234567"],
    lastMessageAt: NOW_MS - 300_000,
    lastMessagePreview: "Can we confirm the $2,500 invoice?",
    lastMessageSender: "Jane Doe",
    lastMessageFromMe: false,
    needsReply: true,
    unreadCount: 2,
    snoozedUntil: null,
    muted: false,
    pendingOutboxCount: 1,
    ...overrides,
  };
}

function makeFakeFetch(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
): { readonly fetchImpl: typeof fetch; readonly requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    let body: unknown = undefined;
    if (typeof init?.body === "string" && init.body.length > 0) {
      body = JSON.parse(init.body);
    }
    const recorded: RecordedRequest = {
      method,
      url,
      auth: headers.get("authorization"),
      body,
    };
    requests.push(recorded);
    return handler(recorded);
  };
  return { fetchImpl, requests };
}

function jsonResponse(payload: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function captureIo(stdinLines?: readonly string[]): {
  readonly io: CliIo;
  readonly stdout: () => string;
  readonly stderr: () => string;
} {
  let out = "";
  let err = "";
  const stdin = stdinLines
    ? (async function* () {
        for (const line of stdinLines) {
          yield `${line}\n`;
        }
      })()
    : undefined;
  return {
    io: {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      stdin,
    },
    stdout: () => out,
    stderr: () => err,
  };
}

test("CLI health and doctor render channel health, Mac Edge, queue depths, and kill switches", async () => {
  const health = makeHealthResponse({
    macEdgeConnected: false,
    macEdgeLastSeenAt: NOW_MS - 3_600_000,
    channels: [
      {
        channel: "whatsapp",
        hostAffinity: "cloud",
        status: "connected",
        allowSends: true,
        allowGroupSends: false,
        lastSyncAt: NOW_MS - 120_000,
        lastError: null,
        queueDepth: 0,
        capabilities: DEFAULT_CAPABILITIES,
      },
      {
        channel: "imessage",
        hostAffinity: "mac",
        status: "offline",
        allowSends: false,
        allowGroupSends: false,
        lastSyncAt: NOW_MS - 3_600_000,
        lastError: "Mac Edge disconnected",
        queueDepth: 3,
        capabilities: DEFAULT_CAPABILITIES,
      },
    ],
  });

  const { fetchImpl, requests } = makeFakeFetch(() => jsonResponse(health));
  const healthIo = captureIo();
  const healthCode = await runCli(["health"], {
    fetchImpl,
    io: healthIo.io,
    env: { COMMS_HUB_URL: "http://hub.test:4740", COMMS_HUB_TOKEN: "secret-tok" },
    now: () => NOW_MS,
  });

  assert.equal(healthCode, 0);
  assert.equal(healthIo.stderr(), "");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.url, "http://hub.test:4740/api/health");
  assert.equal(requests[0]!.auth, "Bearer secret-tok");
  assert.match(healthIo.stdout(), /Mac Edge:\s+disconnected/);
  assert.match(healthIo.stdout(), /whatsapp\s+cloud\s+connected\s+ON\s+OFF\s+0/);
  assert.match(healthIo.stdout(), /imessage\s+mac\s+offline\s+OFF\s+OFF\s+3/);
  assert.match(healthIo.stdout(), /total queue depth: 3/);

  const doctorIo = captureIo();
  const doctorCode = await runCli(["doctor"], {
    fetchImpl,
    io: doctorIo.io,
    now: () => NOW_MS,
  });
  assert.equal(doctorCode, 0);
  assert.match(doctorIo.stdout(), /Comms Hub Doctor/);
  assert.match(doctorIo.stdout(), /Diagnostics \(3 issue\(s\)\):/);
  assert.match(doctorIo.stdout(), /Mac Edge is disconnected \(affects: imessage\)/);
  assert.match(doctorIo.stdout(), /Channel imessage is offline/);
  assert.match(doctorIo.stdout(), /Channel imessage has 3 queued outbound item/);
});

test("CLI threads --needs-you --json sends expected query and outputs structured JSON", async () => {
  const response: ListThreadsResponse = {
    threads: [makeThread()],
    nextCursor: "cur_2",
    clients: [{ id: "acme", name: "Acme Corp" }],
    totalUnread: 2,
    totalNeedsReply: 1,
  };
  const { fetchImpl, requests } = makeFakeFetch(() => jsonResponse(response));
  const cap = captureIo();

  const code = await runCli(
    ["threads", "--channel", "whatsapp", "--client", "acme", "--needs-you", "--limit", "10", "--json"],
    { fetchImpl, io: cap.io, now: () => NOW_MS },
  );

  assert.equal(code, 0);
  assert.equal(cap.stderr(), "");
  assert.equal(requests.length, 1);
  const parsedUrl = new URL(requests[0]!.url);
  assert.equal(parsedUrl.pathname, "/api/threads");
  assert.equal(parsedUrl.searchParams.get("channel"), "whatsapp");
  assert.equal(parsedUrl.searchParams.get("clientId"), "acme");
  assert.equal(parsedUrl.searchParams.get("needsReply"), "true");
  assert.equal(parsedUrl.searchParams.get("limit"), "10");

  const output = JSON.parse(cap.stdout()) as ListThreadsResponse;
  assert.equal(output.threads.length, 1);
  assert.equal(output.threads[0]!.id, "th_wa_1");
  assert.equal(output.totalNeedsReply, 1);
});

test("CLI read prints msgschema/2 messages, attachments, and pending outbox", async () => {
  const response: ThreadMessagesResponse = {
    thread: makeThread(),
    messages: [
      {
        id: "msg_1",
        externalId: "$ext1",
        threadId: "th_wa_1",
        channel: "whatsapp",
        sender: "Jane Doe",
        isFromMe: false,
        ts: NOW_MS - 300_000,
        text: "Can we confirm the invoice?",
        replyTo: { id: "msg_0", text: "Sending invoice now" },
        edits: [{ ts: NOW_MS - 290_000, text: "Can we confirm the inv?" }],
        deleted: false,
        reactions: [{ key: "👍", sender: "Alex" }],
        attachments: [
          {
            id: "att_1",
            name: "voice.ogg",
            mime: "audio/ogg",
            transcript: "Hey Alex, quick check on the invoice",
            transcriptStatus: "ok",
          },
        ],
        truncated: false,
      },
    ],
    pendingOutbox: [
      {
        draftId: "dr_1",
        clientRequestId: "11111111-1111-4111-8111-111111111111",
        threadId: "th_wa_1",
        channel: "whatsapp",
        targetHost: "cloud",
        state: "queued",
        text: "Yes, looks good!",
        textHash: "abcdef1234567890",
        externalMessageId: null,
        error: null,
        createdAt: NOW_MS - 60_000,
        updatedAt: NOW_MS - 60_000,
      },
    ],
    complete: true,
    truncated: false,
    more: null,
  };

  const { fetchImpl, requests } = makeFakeFetch(() => jsonResponse(response));
  const cap = captureIo();
  const code = await runCli(["read", "th_wa_1", "--limit", "25"], {
    fetchImpl,
    io: cap.io,
    now: () => NOW_MS,
  });

  assert.equal(code, 0);
  assert.equal(requests[0]!.url, "http://127.0.0.1:4740/api/threads/th_wa_1/messages?limit=25");
  assert.match(cap.stdout(), /msgschema\/2/);
  assert.match(cap.stdout(), /Can we confirm the invoice\?/);
  assert.match(cap.stdout(), /\[edited 1x\]/);
  assert.match(cap.stdout(), /\[reactions: 👍 Alex\]/);
  assert.match(cap.stdout(), /transcript="Hey Alex, quick check on the invoice"/);
  assert.match(cap.stdout(), /Pending Outbox \(1\):/);
  assert.match(cap.stdout(), /dr_1 \[queued\]/);
});

test("CLI prepare displays draftId, textHash, GateFinding, and requiredConfirmations", async () => {
  const response: PrepareMessageResponse = {
    draftId: "dr_42",
    threadId: "th_wa_1",
    channel: "whatsapp",
    textHash: "sha256_deadbeef",
    expiresAt: NOW_MS + 600_000,
    verdict: {
      mode: "enforce",
      allow: false,
      wouldAllow: false,
      hardBlocked: false,
      requiredConfirmations: ["moneyOk", "raceOk"],
      findings: [
        {
          stage: "money_lock",
          severity: "confirm_required",
          code: "money_mention",
          message: "Message references a dollar amount ($2,500).",
          confirmation: "moneyOk",
        },
        {
          stage: "race_guard",
          severity: "confirm_required",
          code: "newer_inbound",
          message: "A newer inbound message arrived after msg_1.",
          confirmation: "raceOk",
        },
      ],
    },
  };

  const { fetchImpl, requests } = makeFakeFetch(() => jsonResponse(response));
  const cap = captureIo();
  const code = await runCli(
    [
      "prepare",
      "th_wa_1",
      "--text",
      "Approved for $2,500",
      "--since",
      "msg_1",
      "--subject",
      "Invoice",
      "--voice-clone",
    ],
    { fetchImpl, io: cap.io },
  );

  assert.equal(code, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.method, "POST");
  assert.equal(requests[0]!.url, "http://127.0.0.1:4740/api/messages/prepare");
  assert.deepEqual(requests[0]!.body, {
    threadId: "th_wa_1",
    text: "Approved for $2,500",
    sinceMessageId: "msg_1",
    subject: "Invoice",
    voiceClone: true,
    source: "cli",
  });

  assert.match(cap.stdout(), /Draft ID:\s+dr_42/);
  assert.match(cap.stdout(), /Text Hash:\s+sha256_deadbeef/);
  assert.match(cap.stdout(), /moneyOk \(--money-ok\), raceOk \(--race-ok\)/);
  assert.match(cap.stdout(), /\[confirm_required\] money_lock\/money_mention/);
  assert.match(cap.stdout(), /\[confirm_required\] race_guard\/race_guard|race_guard\/newer_inbound/);
  assert.match(cap.stdout(), /comms-hub send dr_42 --hash sha256_deadbeef --money-ok --race-ok/);
});

test("CLI send generates UUID clientRequestId and passes explicit confirmations to Hub", async () => {
  const fixedUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const response: SendMessageResponse = {
    outbox: {
      draftId: "dr_42",
      clientRequestId: fixedUuid,
      threadId: "th_wa_1",
      channel: "whatsapp",
      targetHost: "cloud",
      state: "sent",
      text: "Approved for $2,500",
      textHash: "sha256_deadbeef",
      externalMessageId: "$sent_99",
      error: null,
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
    },
    deduplicated: false,
  };

  const { fetchImpl, requests } = makeFakeFetch(() => jsonResponse(response));
  const cap = captureIo();
  const code = await runCli(
    [
      "send",
      "dr_42",
      "--hash",
      "sha256_deadbeef",
      "--money-ok",
      "--race-ok",
      "--override-reason",
      "Verified with client",
      "--typed-yes",
      "YES SEND",
    ],
    { fetchImpl, io: cap.io, randomUuid: () => fixedUuid },
  );

  assert.equal(code, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.method, "POST");
  assert.equal(requests[0]!.url, "http://127.0.0.1:4740/api/messages/send");
  assert.deepEqual(requests[0]!.body, {
    draftId: "dr_42",
    textHash: "sha256_deadbeef",
    clientRequestId: fixedUuid,
    confirmations: {
      moneyOk: true,
      raceOk: true,
      overrideReason: "Verified with client",
      typedYes: "YES SEND",
    },
  });
  assert.match(cap.stdout(), /State:\s+sent/);
  assert.match(cap.stdout(), /External ID:\s+\$sent_99/);
});

test("CLI search and watch stream events from fake fetchImpl", async () => {
  const searchRes: SearchResponse = {
    query: "invoice",
    hits: [
      {
        message: {
          id: "msg_1",
          externalId: "$1",
          threadId: "th_wa_1",
          channel: "whatsapp",
          sender: "Jane Doe",
          isFromMe: false,
          ts: NOW_MS - 60_000,
          text: "Invoice attached",
          edits: [],
          deleted: false,
          reactions: [],
          attachments: [],
          truncated: false,
        },
        threadTitle: "Jane Doe",
        clientId: "acme",
        snippet: "...Invoice attached...",
      },
    ],
  };

  const { fetchImpl: searchFetch } = makeFakeFetch(() => jsonResponse(searchRes));
  const searchCap = captureIo();
  const searchCode = await runCli(["search", "invoice", "--channel", "whatsapp"], {
    fetchImpl: searchFetch,
    io: searchCap.io,
    now: () => NOW_MS,
  });
  assert.equal(searchCode, 0);
  assert.match(searchCap.stdout(), /Search "invoice": 1 hit\(s\)/);
  assert.match(searchCap.stdout(), /Invoice attached/);

  const sseBody =
    'data: {"seq":6,"ts":1735000000000,"kind":"hello","version":"0.1.0"}\n\n' +
    'data: {"seq":7,"ts":1735000001000,"kind":"heartbeat"}\n\n';
  const { fetchImpl: sseFetch, requests: sseReqs } = makeFakeFetch(
    () => new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } }),
  );
  const watchCap = captureIo();
  const watchCode = await runCli(["watch", "--since", "5", "--json"], {
    fetchImpl: sseFetch,
    io: watchCap.io,
  });
  assert.equal(watchCode, 0);
  assert.equal(sseReqs[0]!.url, "http://127.0.0.1:4740/api/events?since=5");
  const lines = watchCap.stdout().trim().split("\n");
  assert.equal(lines.length, 2);
  assert.equal((JSON.parse(lines[0]!) as { kind: string }).kind, "hello");
  assert.equal((JSON.parse(lines[1]!) as { kind: string }).kind, "heartbeat");
});

test("MCP stdio JSON-RPC handles initialize, tools/list, comms_list_threads, comms_prepare_message, and safe comms_send_message", async () => {
  const listRes: ListThreadsResponse = {
    threads: [makeThread()],
    nextCursor: null,
    clients: [{ id: "acme", name: "Acme Corp" }],
    totalUnread: 2,
    totalNeedsReply: 1,
  };
  const prepareRes: PrepareMessageResponse = {
    draftId: "dr_mcp_1",
    threadId: "th_wa_1",
    channel: "whatsapp",
    textHash: "hash_mcp_1",
    expiresAt: NOW_MS + 600_000,
    verdict: {
      mode: "enforce",
      allow: true,
      wouldAllow: true,
      hardBlocked: false,
      requiredConfirmations: [],
      findings: [],
    },
  };

  const { fetchImpl, requests } = makeFakeFetch((req) => {
    const u = new URL(req.url);
    if (u.pathname === "/api/threads") return jsonResponse(listRes);
    if (u.pathname === "/api/messages/prepare") return jsonResponse(prepareRes);
    if (u.pathname === "/api/messages/send") {
      return jsonResponse({ code: "money_lock", message: "moneyOk confirmation required" }, 403);
    }
    return jsonResponse({ code: "not_found", message: "Unknown route" }, 404);
  });

  const stdinLines = [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", clientInfo: { name: "test-client", version: "1.0" } },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "comms_list_threads",
        arguments: { needsReply: true, limit: 5 },
      },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "comms_prepare_message",
        arguments: { threadId: "th_wa_1", text: "On it now!" },
      },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "comms_send_message",
        arguments: {
          draftId: "dr_mcp_1",
          textHash: "hash_mcp_1",
          clientRequestId: "not-a-uuid",
        },
      },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "comms_send_message",
        arguments: {
          draftId: "dr_mcp_1",
          textHash: "hash_mcp_1",
          clientRequestId: "11111111-2222-4333-8444-555555555555",
          confirmations: { devOk: true },
        },
      },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "unknown/method",
    }),
  ];

  const cap = captureIo(stdinLines);
  const code = await runCli(["mcp"], { fetchImpl, io: cap.io });
  assert.equal(code, 0);
  assert.equal(cap.stderr(), "");

  const responses = cap
    .stdout()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as JsonRpcResponse);

  assert.equal(responses.length, 7);

  const initResp = responses[0]!;
  assert.ok("result" in initResp);
  assert.equal(initResp.id, 1);
  const initResult = initResp.result as {
    protocolVersion: string;
    serverInfo: { name: string };
    capabilities: { tools: unknown };
  };
  assert.equal(initResult.protocolVersion, "2025-03-26");
  assert.equal(initResult.serverInfo.name, "@comms-hub/cli");
  assert.ok(initResult.capabilities.tools);

  const listResp = responses[1]!;
  assert.ok("result" in listResp);
  assert.equal(listResp.id, 2);
  const tools = (listResp.result as { tools: { name: string }[] }).tools;
  assert.deepEqual(
    tools.map((t) => t.name),
    [
      "comms_health",
      "comms_list_threads",
      "comms_read_thread",
      "comms_search",
      "comms_open_file",
      "comms_prepare_message",
      "comms_send_message",
      "comms_mark_read",
      "comms_upload_file",
    ],
  );

  const threadsResp = responses[2]!;
  assert.ok("result" in threadsResp);
  const threadsCall = threadsResp.result as { content: { text: string }[]; isError?: boolean };
  assert.equal(threadsCall.isError, undefined);
  const parsedThreads = JSON.parse(threadsCall.content[0]!.text) as ListThreadsResponse;
  assert.equal(parsedThreads.threads[0]!.id, "th_wa_1");

  const prepResp = responses[3]!;
  assert.ok("result" in prepResp);
  const prepCall = prepResp.result as { content: { text: string }[]; isError?: boolean };
  assert.equal(prepCall.isError, undefined);
  const parsedPrep = JSON.parse(prepCall.content[0]!.text) as PrepareMessageResponse;
  assert.equal(parsedPrep.draftId, "dr_mcp_1");
  assert.equal(parsedPrep.textHash, "hash_mcp_1");

  const badSendResp = responses[4]!;
  assert.ok("result" in badSendResp);
  const badSendCall = badSendResp.result as { content: { text: string }[]; isError?: boolean };
  assert.equal(badSendCall.isError, true);
  assert.match(badSendCall.content[0]!.text, /valid UUID/);

  const deniedSendResp = responses[5]!;
  assert.ok("result" in deniedSendResp);
  const deniedSendCall = deniedSendResp.result as { content: { text: string }[]; isError?: boolean };
  assert.equal(deniedSendCall.isError, true);
  assert.match(deniedSendCall.content[0]!.text, /money_lock/);

  const unknownResp = responses[6]!;
  assert.ok("error" in unknownResp);
  assert.equal(unknownResp.error.code, -32601);

  assert.equal(requests.length, 3);
  assert.equal(requests[0]!.url, "http://127.0.0.1:4740/api/threads?needsReply=true&limit=5");
  assert.equal(requests[1]!.url, "http://127.0.0.1:4740/api/messages/prepare");
  assert.deepEqual(requests[1]!.body, {
    threadId: "th_wa_1",
    text: "On it now!",
    source: "mcp",
  });
  assert.equal(requests[2]!.url, "http://127.0.0.1:4740/api/messages/send");
  assert.deepEqual(requests[2]!.body, {
    draftId: "dr_mcp_1",
    textHash: "hash_mcp_1",
    clientRequestId: "11111111-2222-4333-8444-555555555555",
    confirmations: { devOk: true },
  });
});

test("MCP covers comms_health, comms_read_thread, comms_search, comms_mark_read, and JSON-RPC error codes", async () => {
  const thread = makeThread({ unreadCount: 0 });
  const { fetchImpl, requests } = makeFakeFetch((req) => {
    const u = new URL(req.url);
    if (u.pathname === "/api/health") return jsonResponse(makeHealthResponse());
    if (u.pathname === "/api/threads/th_wa_1/messages") {
      return jsonResponse({
        thread,
        messages: [],
        pendingOutbox: [],
        complete: true,
        truncated: false,
        more: null,
      } satisfies ThreadMessagesResponse);
    }
    if (u.pathname === "/api/search") {
      return jsonResponse({ query: "hello", hits: [] } satisfies SearchResponse);
    }
    if (u.pathname === "/api/threads/th_wa_1/read" && req.method === "POST") {
      return jsonResponse({ thread });
    }
    return jsonResponse({ code: "not_found", message: "Not found" }, 404);
  });

  const stdinLines = [
    "{bad json",
    JSON.stringify({ jsonrpc: "2.0", id: "h", method: "tools/call", params: { name: "comms_health", arguments: {} } }),
    JSON.stringify({ jsonrpc: "2.0", id: "r", method: "tools/call", params: { name: "comms_read_thread", arguments: { threadId: "th_wa_1", limit: 10 } } }),
    JSON.stringify({ jsonrpc: "2.0", id: "s", method: "tools/call", params: { name: "comms_search", arguments: { query: "hello", channel: "whatsapp" } } }),
    JSON.stringify({ jsonrpc: "2.0", id: "m", method: "tools/call", params: { name: "comms_mark_read", arguments: { threadId: "th_wa_1" } } }),
    JSON.stringify({ jsonrpc: "2.0", id: "u", method: "tools/call", params: { name: "comms_nope", arguments: {} } }),
  ];

  const cap = captureIo(stdinLines);
  const code = await runCli(["mcp"], { fetchImpl, io: cap.io });
  assert.equal(code, 0);

  const responses = cap
    .stdout()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as JsonRpcResponse);

  assert.equal(responses.length, 6);
  assert.ok("error" in responses[0]! && responses[0]!.error.code === -32700);
  assert.ok("result" in responses[1]! && responses[1]!.id === "h");
  assert.ok("result" in responses[2]! && responses[2]!.id === "r");
  assert.ok("result" in responses[3]! && responses[3]!.id === "s");
  assert.ok("result" in responses[4]! && responses[4]!.id === "m");
  assert.ok("error" in responses[5]! && responses[5]!.error.code === -32602);
  assert.equal(requests.length, 4);
});

test("CLI validates usage errors and handles mark-read and API errors cleanly", async () => {
  const { fetchImpl } = makeFakeFetch((req) => {
    if (req.url.endsWith("/api/threads/th_wa_1/read")) {
      return jsonResponse({ thread: makeThread({ unreadCount: 0 }) });
    }
    return jsonResponse({ code: "hash_mismatch", message: "textHash does not match draft" }, 409);
  });

  const missingHashCap = captureIo();
  const missingHashCode = await runCli(["send", "dr_1"], { fetchImpl, io: missingHashCap.io });
  assert.equal(missingHashCode, 2);
  assert.match(missingHashCap.stderr(), /--hash/);

  const badReqIdCap = captureIo();
  const badReqIdCode = await runCli(
    ["send", "dr_1", "--hash", "abc", "--request-id", "not-uuid"],
    { fetchImpl, io: badReqIdCap.io },
  );
  assert.equal(badReqIdCode, 2);
  assert.match(badReqIdCap.stderr(), /valid UUID/);

  const apiErrCap = captureIo();
  const apiErrCode = await runCli(
    ["send", "dr_1", "--hash", "wrong", "--request-id", "11111111-1111-4111-8111-111111111111", "--json"],
    { fetchImpl, io: apiErrCap.io },
  );
  assert.equal(apiErrCode, 1);
  const errObj = JSON.parse(apiErrCap.stderr()) as { code: string; status: number };
  assert.equal(errObj.code, "hash_mismatch");
  assert.equal(errObj.status, 409);

  const markReadCap = captureIo();
  const markReadCode = await runCli(["mark-read", "th_wa_1"], { fetchImpl, io: markReadCap.io });
  assert.equal(markReadCode, 0);
  assert.match(markReadCap.stdout(), /Marked read: Jane Doe \(th_wa_1\)/);
});

test("MCP over stdio uploads a file by its path on this computer, or by its content", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "comms-hub-cli-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "plan.pdf");
  await writeFile(path, "plan");
  const plan = Buffer.from("plan").toString("base64");
  const calls = [
    { path }, { path, name: "Plan for Ana.pdf", mimeType: "application/pdf" }, { contentBase64: plan, name: "made.txt" },
    { path, contentBase64: plan }, {}, { contentBase64: plan }, { contentBase64: "?", name: "a" }, { path: join(dir, "missing.pdf") },
  ];
  const { fetchImpl, requests } = makeFakeFetch(({ body }) => jsonResponse({ attachment: { id: "att_1", name: (body as { name: string }).name } }));
  const cap = captureIo(calls.map((args, id) =>
    JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "comms_upload_file", arguments: args } })));
  assert.equal(await runCli(["mcp"], { fetchImpl, io: cap.io }), 0);
  const answers = cap.stdout().trim().split("\n").map((line) => JSON.parse(line) as { result: { isError?: boolean } });
  assert.deepEqual(answers.map(({ result }) => result.isError === true), [false, false, false, true, true, true, true, true]);
  assert.deepEqual(requests.map(({ body }) => body), [
    { name: "plan.pdf", mime: "application/octet-stream", bytesBase64: plan },
    { name: "Plan for Ana.pdf", mime: "application/pdf", bytesBase64: plan },
    { name: "made.txt", mime: "application/octet-stream", bytesBase64: plan },
  ]);
});
