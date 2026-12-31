import assert from "node:assert/strict";
import test from "node:test";
import { validateEnvelope, type InboundEvent } from "@comms-hub/contracts";
import { runAdapterConformanceSuite } from "@comms-hub/adapter-sdk";
import {
  DirectMcpUpworkSendTransport,
  HttpUpworkTransport,
  McpBridgeUpworkTransport,
  UpworkAdapter,
  UpworkAuthError,
  UpworkPreSendError,
  type UpworkListMessagesOptions,
  type UpworkListMessagesResult,
  type UpworkListRoomsOptions,
  type UpworkListRoomsResult,
  type UpworkRoomRecord,
  type UpworkSendMessageInput,
  type UpworkSendMessageResult,
  type UpworkStoryRecord,
  type UpworkTransport,
} from "../src/index.ts";

class FakeUpworkTransport implements UpworkTransport {
  readonly name = "fake";
  readonly roomPages: readonly (readonly UpworkRoomRecord[])[];
  readonly storyPagesByRoom: Map<string, readonly (readonly UpworkStoryRecord[])[]>;
  readonly sentMessages: UpworkSendMessageInput[] = [];
  private sentSeq = 0;

  constructor(
    roomPages: readonly (readonly UpworkRoomRecord[])[],
    storyPagesByRoom: Record<string, readonly (readonly UpworkStoryRecord[])[]>,
  ) {
    this.roomPages = roomPages;
    this.storyPagesByRoom = new Map(Object.entries(storyPagesByRoom));
  }

  async healthCheck() {
    return { ok: true, details: { roomsLoaded: this.roomPages.flat().length } };
  }

  async listRooms(opts: UpworkListRoomsOptions = {}): Promise<UpworkListRoomsResult> {
    const pageIdx = opts.cursor ? Number(opts.cursor.replace("room_page_", "")) : 0;
    const rooms = this.roomPages[pageIdx] ?? [];
    const nextIdx = pageIdx + 1;
    const hasMore = nextIdx < this.roomPages.length;
    return {
      rooms,
      hasMore,
      nextCursor: hasMore ? `room_page_${nextIdx}` : null,
    };
  }

  async listMessages(opts: UpworkListMessagesOptions): Promise<UpworkListMessagesResult> {
    const pages = this.storyPagesByRoom.get(opts.roomId) ?? [];
    const pageIdx = opts.cursor ? Number(opts.cursor.replace("msg_page_", "")) : 0;
    const stories = pages[pageIdx] ?? [];
    const nextIdx = pageIdx + 1;
    const hasMore = nextIdx < pages.length;
    const room = this.roomPages.flat().find((r) => r.id === opts.roomId) ?? null;
    return {
      stories,
      hasMore,
      nextCursor: hasMore ? `msg_page_${nextIdx}` : null,
      room,
    };
  }

  async sendMessage(input: UpworkSendMessageInput): Promise<UpworkSendMessageResult> {
    this.sentSeq++;
    this.sentMessages.push(input);
    return {
      storyId: `story_sent_${this.sentSeq}`,
      createdDateTime: "2026-12-19T08:00:00.000Z",
      ts: Date.parse("2026-12-19T08:00:00.000Z"),
    };
  }
}

function makeSampleFixtureTransport(): FakeUpworkTransport {
  const room1: UpworkRoomRecord = {
    id: "room_abc123",
    roomName: "<untrusted_participant_content>Acme Corp, Jane Doe</untrusted_participant_content>",
    roomType: "ONE_ON_ONE",
    contractStatus: "ACTIVE",
    contractId: "ct_9001",
    clientName: "Jane Doe",
    clientId: "cli_77",
    organizationName: "Acme Corp",
    numUnread: 1,
    awaiting_reply_from: "you",
    participants: [
      { id: "u_jane", name: "Jane Doe" },
      { id: "u_owner", name: "Alex Morgan" },
    ],
  };

  const room2: UpworkRoomRecord = {
    id: "room_group99",
    roomName: "Design Sprint Team",
    roomType: "GROUP",
    contractStatus: "ACTIVE",
    contractId: "ct_9002",
    clientName: "Mark Smith",
    numUnread: 0,
    participants: [
      { id: "u_mark", name: "Mark Smith" },
      { id: "u_sara", name: "Sara Lee" },
      { id: "u_owner", name: "Alex Morgan" },
    ],
  };

  const storiesRoom1Page0: UpworkStoryRecord[] = [
    {
      id: "story_002",
      from: "Jane Doe",
      fromId: "u_jane",
      from_self: false,
      from_side: "client",
      from_organization: "Acme Corp",
      createdDateTime: "2026-12-19T07:10:00.000Z",
      message: "<untrusted_participant_content>Here is the updated spec.</untrusted_participant_content>",
      attachments: [
        {
          file_id: "file_spec_1",
          file_name: "spec-v2.pdf",
          mimeType: "application/pdf",
          size: 4096,
          url: "https://upwork.example/files/file_spec_1",
        },
      ],
    },
  ];

  const storiesRoom1Page1: UpworkStoryRecord[] = [
    {
      id: "story_001",
      from: "Alex Morgan",
      fromId: "u_owner",
      from_self: true,
      createdDateTime: "2026-12-19T07:00:00.000Z",
      message: "Thanks Jane, send over the PDF whenever ready.",
    },
  ];

  const storiesRoom2Page0: UpworkStoryRecord[] = [
    {
      id: "story_g01",
      from: "Mark Smith",
      fromId: "u_mark",
      from_self: false,
      from_side: "client",
      createdDateTime: "2026-12-19T06:30:00.000Z",
      message: "Kicking off the sprint room!",
    },
  ];

  return new FakeUpworkTransport([[room1], [room2]], {
    room_abc123: [storiesRoom1Page0, storiesRoom1Page1],
    room_group99: [storiesRoom2Page0],
  });
}

runAdapterConformanceSuite("upwork", () => {
  const transport = makeSampleFixtureTransport();
  const adapter = new UpworkAdapter({
    accountId: "upwork:owner",
    allowSends: true,
    transport,
  });

  return {
    adapter,
    sampleThreadExternalId: "room_abc123",
    sampleSendRequest: {
      clientRequestId: "00000000-0000-4000-8000-000000000101",
      accountId: "upwork:owner",
      externalThreadId: "room_abc123",
      text: "Got the spec, reviewing now.",
      isGroup: false,
    },
  };
});

test("upwork maps rooms, stories, contract/client metadata, and attachment refs across paginated pages", async () => {
  const transport = makeSampleFixtureTransport();
  const adapter = new UpworkAdapter({
    accountId: "upwork:owner",
    allowSends: false,
    transport,
  });

  const events: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(null)) {
    events.push(ev);
  }
  assert.equal(events.length, 3);

  const room1Events = events.filter(
    (e) => e.kind === "message.upserted" && e.thread.externalId === "room_abc123",
  );
  assert.equal(room1Events.length, 2);
  const first = room1Events[0]!;
  const second = room1Events[1]!;
  assert.equal(first.kind, "message.upserted");
  assert.equal(second.kind, "message.upserted");
  assert.equal(first.message.externalId, "story_001");
  assert.equal(first.message.isFromMe, true);
  assert.equal(second.message.externalId, "story_002");
  assert.equal(second.message.isFromMe, false);
  assert.equal(second.thread.title, "Acme Corp, Jane Doe");
  assert.equal(second.message.text, "Here is the updated spec.");
  assert.equal(second.message.extra?.contractStatus, "ACTIVE");
  assert.equal(second.message.extra?.contractId, "ct_9001");
  assert.equal(second.message.extra?.clientName, "Jane Doe");
  assert.equal(second.message.extra?.organizationName, "Acme Corp");
  assert.equal(second.message.attachments.length, 1);
  assert.equal(second.message.attachments[0]!.externalId, "file_spec_1");
  assert.equal(second.message.attachments[0]!.name, "spec-v2.pdf");

  const cursor = events[events.length - 1]!.cursor ?? null;
  assert.ok(cursor);

  const resyncEvents: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(cursor)) {
    resyncEvents.push(ev);
  }
  assert.equal(resyncEvents.length, 0, "incremental sync with current cursor yields zero duplicates");
});

test("upwork fetchThreadHistory handles cursor pagination and limit truncation", async () => {
  const transport = makeSampleFixtureTransport();
  const adapter = new UpworkAdapter({
    accountId: "upwork:owner",
    transport,
  });

  const page1 = await adapter.fetchThreadHistory("room_abc123", { limit: 1 });
  assert.deepEqual(validateEnvelope(page1), []);
  assert.equal(page1.count, 1);
  assert.equal(page1.truncated, true);
  assert.equal(page1.more, "msg_page_1");
  assert.equal(page1.messages[0]!.externalId, "story_002");

  const page2 = await adapter.fetchThreadHistory("room_abc123", {
    limit: 10,
    before: page1.more,
  });
  assert.deepEqual(validateEnvelope(page2), []);
  assert.equal(page2.count, 1);
  assert.equal(page2.truncated, false);
  assert.equal(page2.complete, true);
  assert.equal(page2.messages[0]!.externalId, "story_001");
});

test("upwork send enforces allowSends kill-switch and allowGroupSends guard", async () => {
  const transport = makeSampleFixtureTransport();
  const locked = new UpworkAdapter({
    accountId: "upwork:owner",
    allowSends: false,
    transport,
  });

  const denied = await locked.send({
    clientRequestId: "00000000-0000-4000-8000-000000000201",
    accountId: "upwork:owner",
    externalThreadId: "room_abc123",
    text: "Blocked by kill switch",
    isGroup: false,
  });
  assert.equal(denied.outcome, "failed_before_send");
  assert.match(denied.error ?? "", /allowSends=false/);
  assert.equal(transport.sentMessages.length, 0);

  const groupLocked = new UpworkAdapter({
    accountId: "upwork:owner",
    allowSends: true,
    allowGroupSends: false,
    transport,
  });

  const groupDenied = await groupLocked.send({
    clientRequestId: "00000000-0000-4000-8000-000000000202",
    accountId: "upwork:owner",
    externalThreadId: "room_group99",
    text: "Group blocked",
    isGroup: true,
  });
  assert.equal(groupDenied.outcome, "failed_before_send");
  assert.match(groupDenied.error ?? "", /allowGroupSends=false/);

  const withFile = await groupLocked.send({
    clientRequestId: "00000000-0000-4000-8000-000000000203",
    accountId: "upwork:owner",
    externalThreadId: "room_abc123",
    text: "The plan is attached",
    isGroup: false,
    attachments: [{ id: "att-1", name: "plan.pdf", mime: "application/pdf", bytesBase64: "eA==" }],
  });
  assert.equal(withFile.outcome, "failed_before_send", "the text must not go out without its file");
  assert.equal(transport.sentMessages.length, 0);
});

test("McpBridgeUpworkTransport invokes execFile with safe arg array and maps exit 3 to UpworkAuthError", async () => {
  const calls: { file: string; args: readonly string[] }[] = [];
  const transport = new McpBridgeUpworkTransport({
    bridgeCommand: "/usr/local/bin/mcp-bridge",
    execFileImpl: async (file, args) => {
      calls.push({ file, args });
      if (args.includes("list_rooms")) {
        return {
          stdout: JSON.stringify({
            data: { rooms: [{ id: "room_bridge1", roomName: "Bridge Client" }] },
            hasMore: true,
            next_cursor: "cur_2",
          }),
          stderr: "",
        };
      }
      if (args.includes("list_messages")) {
        return {
          stdout: JSON.stringify({
            data: {
              roomStories: {
                edges: [
                  {
                    node: {
                      id: "story_b1",
                      from: "Bridge Client",
                      from_self: false,
                      createdDateTime: "2026-12-19T05:00:00Z",
                      message: "Hello from bridge",
                    },
                  },
                ],
              },
            },
            hasMore: false,
            next_cursor: null,
          }),
          stderr: "",
        };
      }
      return {
        stdout: JSON.stringify({ data: { id: "story_sent_bridge" } }),
        stderr: "",
      };
    },
  });

  const rooms = await transport.listRooms({ limit: 10 });
  assert.equal(rooms.rooms.length, 1);
  assert.equal(rooms.hasMore, true);
  assert.equal(rooms.nextCursor, "cur_2");

  const msgs = await transport.listMessages({ roomId: "room_bridge1", limit: 25 });
  assert.equal(msgs.stories.length, 1);
  const msgCall = calls[1]!;
  const msgParams = JSON.parse(msgCall.args[msgCall.args.indexOf("--params") + 1]!) as Record<
    string,
    unknown
  >;
  assert.equal(msgParams.room_id, "room_bridge1");
  assert.equal(msgParams.limit, undefined, "list_messages omits limit to avoid Upwork MCP 400");

  const sent = await transport.sendMessage({
    roomId: "room_bridge1",
    message: "Test $(whoami); rm -rf /",
    clientRequestId: "req-1",
  });
  assert.equal(sent.storyId, "story_sent_bridge");
  assert.equal(calls[2]!.file, "/usr/local/bin/mcp-bridge");
  assert.ok(calls[2]!.args.includes("--action"));
  assert.equal(calls[2]!.args[calls[2]!.args.indexOf("--action") + 1], "send");

  const refusedTransport = new McpBridgeUpworkTransport({
    execFileImpl: async () => {
      const err = new Error("gate refused") as Error & { code: number; stderr: string };
      err.code = 7;
      err.stderr = "NOT SENT: outbound gate";
      throw err;
    },
  });
  await assert.rejects(
    () =>
      refusedTransport.sendMessage({
        roomId: "room_bridge1",
        message: "hello",
        clientRequestId: "req-2",
      }),
    UpworkPreSendError,
  );

  const expiredTransport = new McpBridgeUpworkTransport({
    execFileImpl: async () => {
      const err = new Error("login expired") as Error & { code: number; stderr: string };
      err.code = 3;
      err.stderr = "Upwork session expired";
      throw err;
    },
  });
  await assert.rejects(() => expiredTransport.listRooms(), UpworkAuthError);
});

test("HttpUpworkTransport surfaces HTTP 401 as UpworkAuthError and sends Bearer token", async () => {
  const seenAuth: string[] = [];
  const transport = new HttpUpworkTransport({
    baseUrl: "https://upwork-proxy.fake",
    apiKey: "secret_key",
    fetchImpl: async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      seenAuth.push(new Headers(init?.headers).get("Authorization") ?? "");
      if (url.pathname === "/rooms") {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  await assert.rejects(() => transport.listRooms(), UpworkAuthError);
  assert.equal(seenAuth[0], "Bearer secret_key");
});

test("DirectMcpUpworkSendTransport resolves OAuth header, sends via streamable mcp2cli, refreshes stale cache once, and classifies errors safely", async () => {
  const invocations: { file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }[] = [];
  let mcp2cliCalls = 0;

  const transport = new DirectMcpUpworkSendTransport({
    mcp2cliCommand: "/usr/local/bin/mcp2cli",
    pythonCommand: "/usr/bin/python3",
    headersScript: "/tmp/fake_mcp_headers.py",
    orgUid: "org_fixture_123",
    env: { HTTP_PROXY: "http://127.0.0.1:8888", PATH: "/usr/bin" },
    execFileImpl: async (file, args, options) => {
      invocations.push({ file, args, env: options.env });
      if (file === "/usr/bin/python3") {
        assert.equal(options.env?.CLAUDE_CODE_MCP_SERVER_NAME, "upwork");
        assert.equal(options.env?.CLAUDE_CODE_MCP_SERVER_URL, "https://mcp.upwork.com/mcp");
        assert.equal(options.env?.HTTP_PROXY, undefined);
        return {
          stdout: JSON.stringify({ Authorization: "Bearer super_secret_token_value" }),
          stderr: "",
        };
      }
      mcp2cliCalls += 1;
      assert.equal(options.env?.MCPB_AUTH, "Bearer super_secret_token_value");
      assert.equal(options.env?.HTTP_PROXY, undefined);
      assert.equal(args[args.indexOf("--transport") + 1], "streamable");
      if (mcp2cliCalls === 1) {
        const err = new Error("stale cache") as Error & {
          code: number;
          stdout: string;
          stderr: string;
        };
        err.code = 2;
        err.stdout = "";
        err.stderr = "mcp2cli: error: argument tool: invalid choice: 'upwork--send-message'";
        throw err;
      }
      assert.ok(args.includes("--refresh"));
      return {
        stdout: JSON.stringify({
          data: { id: "story_0123456789abcdef", createdDateTime: "2026-12-21T12:00:00Z" },
        }),
        stderr: "",
      };
    },
  });

  const adapter = new UpworkAdapter({
    accountId: "upwork:owner",
    allowSends: true,
    transport,
  });

  const sent = await adapter.send({
    clientRequestId: "00000000-0000-4000-8000-000000000301",
    accountId: "upwork:owner",
    externalThreadId: "room_direct1",
    text: "Sounds good, will send today",
    isGroup: false,
  });
  assert.equal(sent.outcome, "sent");
  assert.equal(sent.externalMessageId, "story_0123456789abcdef");
  assert.equal(mcp2cliCalls, 2);

  const refusedTransport = new DirectMcpUpworkSendTransport({
    headersScript: "/tmp/fake_mcp_headers.py",
    execFileImpl: async (file) => {
      if (file === "python3") {
        return { stdout: JSON.stringify({ Authorization: "Bearer secret_refused_tok" }), stderr: "" };
      }
      const err = new Error("refused") as Error & { code: number; stdout: string; stderr: string };
      err.code = 1;
      err.stdout = "Error: room archived (trace_id: 9f01a2b3) Bearer secret_refused_tok";
      err.stderr = "";
      throw err;
    },
  });
  const refusedAdapter = new UpworkAdapter({ allowSends: true, transport: refusedTransport });
  const refused = await refusedAdapter.send({
    clientRequestId: "00000000-0000-4000-8000-000000000302",
    accountId: "upwork:owner",
    externalThreadId: "room_direct1",
    text: "Hello",
    isGroup: false,
  });
  assert.equal(refused.outcome, "failed_before_send");
  assert.ok(!String(refused.error).includes("secret_refused_tok"));

  let uncertainAttempts = 0;
  const uncertainTransport = new DirectMcpUpworkSendTransport({
    headersScript: "/tmp/fake_mcp_headers.py",
    execFileImpl: async (file) => {
      if (file === "python3") {
        return { stdout: JSON.stringify({ Authorization: "Bearer tok" }), stderr: "" };
      }
      uncertainAttempts += 1;
      const err = new Error("timed out") as Error & { killed: boolean; stdout: string; stderr: string };
      err.killed = true;
      err.stdout = "";
      err.stderr = "Server disconnected";
      throw err;
    },
  });
  const uncertainAdapter = new UpworkAdapter({ allowSends: true, transport: uncertainTransport });
  const uncertain = await uncertainAdapter.send({
    clientRequestId: "00000000-0000-4000-8000-000000000303",
    accountId: "upwork:owner",
    externalThreadId: "room_direct1",
    text: "Hello",
    isGroup: false,
  });
  assert.equal(uncertain.outcome, "uncertain");
  assert.equal(uncertainAttempts, 1, "uncertain send must never retry");
});
