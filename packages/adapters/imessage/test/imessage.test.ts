import assert from "node:assert/strict";
import test from "node:test";
import { validateEnvelope, type AdapterSendRequest, type InboundEvent } from "@comms-hub/contracts";
import { runAdapterConformanceSuite } from "@comms-hub/adapter-sdk";
import {
  CliImsgRunner,
  IMESSAGE_CAPABILITIES,
  IMessageAdapter,
  extractAttributedBodyText,
  extractMessageText,
  normalizeIMessageHandle,
  type ExecFileLike,
  type ImsgChat,
  type ImsgMessage,
  type ImsgRunner,
  type ImsgSendParams,
  type ImsgSendResult,
  type ImsgStatus,
} from "../src/index.ts";

function buildStreamtypedBlob(text: string): Uint8Array {
  const payload = new TextEncoder().encode(text);
  const prefix = new TextEncoder().encode("\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01+");
  let lenBytes: Uint8Array;
  if (payload.length < 0x80) {
    lenBytes = Uint8Array.of(payload.length);
  } else {
    lenBytes = Uint8Array.of(0x81, payload.length & 0xff, (payload.length >> 8) & 0xff);
  }
  const suffix = Uint8Array.of(0x86, 0x84, 0x02, 0x69, 0x49);
  const out = new Uint8Array(prefix.length + lenBytes.length + payload.length + suffix.length);
  out.set(prefix, 0);
  out.set(lenBytes, prefix.length);
  out.set(payload, prefix.length + lenBytes.length);
  out.set(suffix, prefix.length + lenBytes.length + payload.length);
  return out;
}

class FakeImsgRunner implements ImsgRunner {
  statusResponse: ImsgStatus = {
    ok: true,
    version: "0.14.1",
    sip: "enabled",
    advanced_features: false,
    fullDiskAccess: true,
    error: null,
  };
  statusError: Error | null = null;
  chats: ImsgChat[];
  historyByChat: Map<string, ImsgMessage[]>;
  historyCalls: string[] = [];
  sendCalls: ImsgSendParams[] = [];
  nextSendResult: ImsgSendResult | null = null;
  private sendCounter = 0;

  constructor(chats: ImsgChat[], historyByChat: Record<string, ImsgMessage[]>) {
    this.chats = chats;
    this.historyByChat = new Map(Object.entries(historyByChat));
  }

  async status(): Promise<ImsgStatus> {
    if (this.statusError) throw this.statusError;
    return this.statusResponse;
  }

  async listChats(opts?: { limit?: number; unreadOnly?: boolean }): Promise<readonly ImsgChat[]> {
    const limit = opts?.limit ?? 50;
    const filtered = opts?.unreadOnly
      ? this.chats.filter((c) => (c.unread_count ?? 0) > 0)
      : this.chats;
    return filtered.slice(0, limit);
  }

  async getHistory(
    chatId: string,
    opts?: { limit?: number; since?: string; until?: string; attachments?: boolean },
  ): Promise<readonly ImsgMessage[]> {
    this.historyCalls.push(String(chatId));
    const rows = [...(this.historyByChat.get(String(chatId)) ?? [])];
    rows.sort((a, b) => Date.parse(String(b.created_at ?? 0)) - Date.parse(String(a.created_at ?? 0)));
    const filtered = rows.filter((r) => {
      const ts = Date.parse(String(r.created_at ?? 0));
      if (opts?.since && Number.isFinite(ts) && ts < Date.parse(opts.since)) return false;
      if (opts?.until && Number.isFinite(ts) && ts >= Date.parse(opts.until)) return false;
      return true;
    });
    return filtered.slice(0, opts?.limit ?? 50);
  }

  async send(params: ImsgSendParams): Promise<ImsgSendResult> {
    this.sendCalls.push(params);
    if (this.nextSendResult) return this.nextSendResult;
    this.sendCounter += 1;
    return {
      outcome: "sent",
      externalMessageId: `imsg-msg-${this.sendCounter}`,
      ts: 1_760_000_000_000 + this.sendCounter,
      error: null,
    };
  }
}

function createSampleRunner(): FakeImsgRunner {
  return new FakeImsgRunner(
    [
      {
        id: 104,
        guid: "iMessage;-;+15550100001",
        identifier: "(555) 010-0001",
        service: "iMessage",
        is_group: false,
        participants: ["(555) 010-0001"],
        last_message_at: "2026-12-19T08:05:00.000Z",
        unread_count: 1,
      },
    ],
    {
      "104": [
        {
          id: 5001,
          chat_id: 104,
          sender: "(555) 010-0001",
          is_from_me: false,
          created_at: "2026-12-19T08:00:00.000Z",
          text: "Hey Alex, are we still on for 3pm?",
        },
        {
          id: 5002,
          chat_id: 104,
          sender: "(555) 010-0001",
          is_from_me: true,
          created_at: "2026-12-19T08:05:00.000Z",
          text: "Yep, see you then!",
        },
      ],
    },
  );
}

runAdapterConformanceSuite("imessage", () => {
  const runner = createSampleRunner();
  const adapter = new IMessageAdapter({
    runner,
    allowSends: true,
    allowGroupSends: false,
  });
  const sampleSendRequest: AdapterSendRequest = {
    clientRequestId: "11111111-1111-4111-8111-111111111111",
    accountId: "mac-local",
    externalThreadId: "104",
    text: "Sounds good!",
    isGroup: false,
  };
  return {
    adapter,
    sampleThreadExternalId: "104",
    sampleSendRequest,
  };
});

test("IMessageAdapter declares honest macOS SIP capability flags", () => {
  const adapter = new IMessageAdapter({ runner: createSampleRunner() });
  assert.equal(adapter.manifest.hostAffinity, "mac");
  assert.deepEqual(adapter.manifest.capabilities, {
    reply: false,
    react: false,
    edit: false,
    delete: false,
    markRead: false,
    attachments: true,
    voiceNotes: false,
    subject: false,
    threads: true,
    realtime: false,
    groupSend: false,
    startChats: true,
  });
  assert.deepEqual(adapter.manifest.capabilities, IMESSAGE_CAPABILITIES);
});

test("E.164 phone and email normalization plus Apple Contacts resolver hook", async () => {
  assert.equal(normalizeIMessageHandle("(555) 010-0001"), "+15550100001");
  assert.equal(normalizeIMessageHandle("imessage:+61 491 570 006"), "+61491570006");
  assert.equal(normalizeIMessageHandle("sms:555-010-0002"), "+15550100002");
  assert.equal(normalizeIMessageHandle("Jane <Jane.Doe@Example.TEST>"), "jane.doe@example.test");

  const contacts = new Map<string, string>([["+15550100001", "Sarah Connor"]]);
  const adapter = new IMessageAdapter({
    runner: createSampleRunner(),
    resolveContact: (handle) => contacts.get(handle) ?? null,
  });

  const events: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(null)) {
    events.push(ev);
  }
  assert.equal(events.length, 2);

  const inbound = events[0]!;
  assert.equal(inbound.kind, "message.upserted");
  assert.equal(inbound.thread.title, "Sarah Connor");
  assert.deepEqual(inbound.thread.participantHandles, ["+15550100001"]);
  assert.equal(inbound.message.sender, "Sarah Connor");
  assert.equal(inbound.message.senderId, "+15550100001");
  assert.equal(inbound.message.isFromMe, false);

  const outbound = events[1]!;
  assert.equal(outbound.kind, "message.upserted");
  assert.equal(outbound.message.isFromMe, true);
  assert.equal(outbound.message.sender, "me");
  assert.equal(outbound.message.senderId, null);

  const cursor = outbound.cursor ?? null;
  assert.ok(cursor);
  const delta: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(cursor)) {
    delta.push(ev);
  }
  assert.equal(delta.length, 0);
});

test("handles NULL text / attributedBody fallback cleanly (plain, short streamtyped, >127-byte streamtyped)", async () => {
  const shortText = "Recovered from short streamtyped blob!";
  const longText = "A".repeat(160) + " — recovered from 0x81 uint16 streamtyped blob";
  const shortB64 = Buffer.from(buildStreamtypedBlob(shortText)).toString("base64");
  const longBlob = buildStreamtypedBlob(longText);

  assert.equal(extractAttributedBodyText(shortB64), shortText);
  assert.equal(extractAttributedBodyText(longBlob), longText);

  const runner = new FakeImsgRunner(
    [
      {
        id: 201,
        guid: "iMessage;-;+15550100005",
        identifier: "+15550100005",
        is_group: false,
        participants: ["+15550100005"],
      },
    ],
    {
      "201": [
        {
          id: 9001,
          chat_id: 201,
          sender: "+15550100005",
          is_from_me: false,
          created_at: "2026-12-19T09:00:00.000Z",
          text: null,
          attributed_body_base64: shortB64,
        },
        {
          id: 9002,
          chat_id: 201,
          sender: "+15550100005",
          is_from_me: false,
          created_at: "2026-12-19T09:01:00.000Z",
          text: "\ufffc",
          attributedBody: longBlob,
        },
        {
          id: 9003,
          chat_id: 201,
          sender: "+15550100005",
          is_from_me: false,
          created_at: "2026-12-19T09:02:00.000Z",
          text: null,
          attributedBody: "Plain fallback text",
        },
      ],
    },
  );

  const adapter = new IMessageAdapter({ runner });
  const env = await adapter.fetchThreadHistory("201", { limit: 10 });
  assert.deepEqual(validateEnvelope(env), []);
  assert.equal(env.messages.length, 3);
  assert.equal(env.messages[0]!.text, shortText);
  assert.equal(env.messages[1]!.text, longText);
  assert.equal(env.messages[2]!.text, "Plain fallback text");
});

test("reports offline health cleanly when macOS Full Disk Access is missing", async () => {
  const runner = createSampleRunner();
  runner.statusResponse = {
    ok: false,
    version: "0.14.1",
    fullDiskAccess: false,
    error: "sqlite3: unable to open database ~/Library/Messages/chat.db (Operation not permitted)",
  };

  const adapter = new IMessageAdapter({ runner });
  const health = await adapter.health();
  assert.equal(health.status, "offline");
  assert.equal(health.details?.fullDiskAccess, false);
  assert.match(health.lastError ?? "", /Operation not permitted/i);

  runner.statusError = new Error("EPERM: Full Disk Access required for chat.db");
  const thrownHealth = await adapter.health();
  assert.equal(thrownHealth.status, "offline");
  assert.equal(thrownHealth.details?.fullDiskAccess, false);
  assert.match(thrownHealth.lastError ?? "", /Full Disk Access/i);
});

test("enforces allowSends kill switch, group-send refusal, and clientRequestId idempotency", async () => {
  const runner = createSampleRunner();

  const readOnlyAdapter = new IMessageAdapter({ runner, allowSends: false });
  const blocked = await readOnlyAdapter.send({
    clientRequestId: "22222222-2222-4222-8222-222222222222",
    accountId: "mac-local",
    externalThreadId: "104",
    text: "Should be blocked",
    isGroup: false,
  });
  assert.equal(blocked.outcome, "failed_before_send");
  assert.match(blocked.error ?? "", /allowSends=false/);
  assert.equal(runner.sendCalls.length, 0);

  const directOnlyAdapter = new IMessageAdapter({
    runner,
    allowSends: true,
    allowGroupSends: false,
  });
  const groupBlocked = await directOnlyAdapter.send({
    clientRequestId: "33333333-3333-4333-8333-333333333333",
    accountId: "mac-local",
    externalThreadId: "999",
    text: "Hello group",
    isGroup: true,
  });
  assert.equal(groupBlocked.outcome, "failed_before_send");
  assert.match(groupBlocked.error ?? "", /allowGroupSends=false/);
  assert.equal(runner.sendCalls.length, 0);

  const req: AdapterSendRequest = {
    clientRequestId: "44444444-4444-4444-8444-444444444444",
    accountId: "mac-local",
    externalThreadId: "(555) 010-0001",
    text: "Hello direct",
    isGroup: false,
  };
  const first = await directOnlyAdapter.send(req);
  const second = await directOnlyAdapter.send(req);
  assert.equal(first.outcome, "sent");
  assert.equal(second.outcome, "sent");
  assert.equal(second.externalMessageId, first.externalMessageId);
  assert.equal(runner.sendCalls.length, 1);
  assert.equal(runner.sendCalls[0]!.to, "+15550100001");
});

test("CliImsgRunner passes safe execFile arg arrays with zero shell interpolation", async () => {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const fakeExecFile: ExecFileLike = async (file, args) => {
    calls.push({ file, args });
    if (args[0] === "--version") return { stdout: "0.14.1\n", stderr: "" };
    if (args[0] === "status") {
      return { stdout: JSON.stringify({ sip: "enabled", advanced_features: false }) + "\n", stderr: "" };
    }
    if (args[0] === "chats") {
      return { stdout: JSON.stringify({ id: 7, identifier: "+15550100007" }) + "\n", stderr: "" };
    }
    if (args[0] === "send") {
      return { stdout: JSON.stringify({ ok: true, message_id: "row-42" }) + "\n", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };

  const runner = new CliImsgRunner({
    binaryPath: "/opt/pinned/imsg",
    execFileImpl: fakeExecFile,
  });

  const status = await runner.status();
  assert.equal(status.ok, true);
  assert.equal(status.version, "0.14.1");
  assert.equal(status.fullDiskAccess, true);

  const dangerousText = "hi $(whoami); rm -rf / && `id`";
  const sent = await runner.send({
    chatId: "7",
    text: dangerousText,
    clientRequestId: "55555555-5555-4555-8555-555555555555",
  });
  assert.equal(sent.outcome, "sent");
  assert.equal(sent.externalMessageId, "row-42");

  const sendCall = calls.find((c) => c.args[0] === "send");
  assert.ok(sendCall);
  assert.equal(sendCall.file, "/opt/pinned/imsg");
  assert.deepEqual(sendCall.args, ["send", "--chat-id", "7", "--text", dangerousText, "--json"]);
});

test("a send that ran out of time stays uncertain and its error never repeats the message", async () => {
  const send = (failure: { killed: boolean; stderr: string }) => new CliImsgRunner({
    execFileImpl: async (_file, args) => {
      throw Object.assign(new Error(`Command failed: imsg ${args.join(" ")}\n${failure.stderr}`), failure);
    },
  }).send({ chatId: "7", text: "Data usage: see file", file: "/tmp/Private.pdf", clientRequestId: "1" });
  const late = await send({ killed: true, stderr: "" });
  assert.equal(late.outcome, "uncertain");
  assert.doesNotMatch(late.error ?? "", /Data usage|Private/);
  assert.equal((await send({ killed: false, stderr: "unknown flag --file" })).outcome, "failed_before_send");
});

test("syncSince skips getHistory for chats older than cursor minus skew buffer", async () => {
  const runner = new FakeImsgRunner(
    [
      {
        id: 1,
        guid: "iMessage;-;+15550100008",
        identifier: "+15550100008",
        is_group: false,
        last_message_at: "2026-12-19T12:00:00.000Z",
      },
      {
        id: 2,
        guid: "iMessage;-;+15550100009",
        identifier: "+15550100009",
        is_group: false,
        last_message_at: "2026-12-20T06:00:30.000Z",
      },
      {
        id: 3,
        guid: "iMessage;-;+15550100010",
        identifier: "+15550100010",
        is_group: false,
      },
    ],
    {
      "1": [
        {
          id: 100,
          chat_id: 1,
          sender: "+15550100008",
          is_from_me: false,
          created_at: "2026-12-19T12:00:00.000Z",
          text: "Old message",
        },
      ],
      "2": [
        {
          id: 200,
          chat_id: 2,
          sender: "+15550100009",
          is_from_me: false,
          created_at: "2026-12-20T06:00:30.000Z",
          text: "New message",
        },
      ],
      "3": [],
    },
  );

  const adapter = new IMessageAdapter({ runner });
  const cursor = `${Date.parse("2026-12-20T06:00:00.000Z")}:150`;
  const events: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(cursor)) {
    events.push(ev);
  }

  assert.deepEqual(runner.historyCalls, ["2", "3"]);
  assert.equal(events.length, 1);
  const first = events[0]!;
  assert.equal(first.kind, "message.upserted");
  assert.equal(first.message.externalId, "200");
});

test("extractMessageText strips U+FFFC placeholders from text and body, not only attributedBody", () => {
  assert.equal(extractMessageText({ text: "\ufffcLook at this photo" }), "Look at this photo");
  assert.equal(extractMessageText({ text: null, body: "Two files \ufffc\ufffc" }), "Two files");
  assert.equal(extractMessageText({ text: "\ufffc", body: "Body \ufffc wins" }), "Body  wins");
  assert.equal(extractMessageText({ text: "\ufffc", attributedBody: buildStreamtypedBlob("From blob") }), "From blob");
  assert.equal(extractMessageText({ text: "  plain text kept as-is  " }), "  plain text kept as-is  ");
  assert.equal(extractMessageText({ text: "\ufffc", body: " \ufffc " }), "");
});

function createMultiChatRunner(count: number): FakeImsgRunner {
  const chats: ImsgChat[] = [];
  const history: Record<string, ImsgMessage[]> = {};
  for (let i = 0; i < count; i++) {
    const id = 200 + i;
    const handle = `+1555010${String(i).padStart(4, "0")}`;
    chats.push({
      id,
      guid: `iMessage;-;${handle}`,
      identifier: handle,
      service: "iMessage",
      is_group: false,
      participants: [handle],
      last_message_at: `2026-12-${String(19 - i).padStart(2, "0")}T08:00:00.000Z`,
      unread_count: 0,
    });
    history[String(id)] = i === 2
      ? []
      : [{
        id: 9000 + i,
        chat_id: id,
        sender: handle,
        is_from_me: false,
        created_at: `2026-12-${String(19 - i).padStart(2, "0")}T08:00:00.000Z`,
        text: `hello from chat ${i}`,
      }];
  }
  return new FakeImsgRunner(chats, history);
}

test("my own messages carry the id their send returned, in live sync and in history", async () => {
  const runner = createSampleRunner();
  runner.historyByChat.set("104", runner.historyByChat.get("104")!.map((r) => ({ ...r, guid: `guid-${r.id}` })));
  const adapter = new IMessageAdapter({ runner });
  for (const source of [adapter.syncSince(null), adapter.backfill()]) {
    const ids: unknown[] = [];
    for await (const ev of source) if (ev.kind === "message.upserted") ids.push([ev.message.externalId, ev.sentExternalId]);
    assert.deepEqual(ids, [["5001", undefined], ["5002", "guid-5002"]]);
  }
});

test("only a message with a date says it is dated, and a file is never named by its path on the Mac", async () => {
  const runner = createSampleRunner();
  const [first, second] = runner.historyByChat.get("104")!;
  runner.historyByChat.set("104", [
    { ...first!, service: "iMessage" },
    { ...second!, service: "SMS", created_at: undefined, attachments: [{ filename: "/Users/olive/Library/Messages/Plan.pdf" }] } as ImsgMessage,
  ]);
  const adapter = new IMessageAdapter({ runner });
  for (const source of [adapter.syncSince(null), adapter.backfill()]) {
    const seen: unknown[] = [];
    for await (const ev of source) {
      if (ev.kind === "message.upserted") seen.push([ev.message.externalId, ev.message.extra, ev.message.attachments.map((a) => a.name)]);
    }
    assert.deepEqual(seen, [["5001", { service: "iMessage", dated: true }, []], ["5002", { service: "SMS" }, ["Plan.pdf"]]]);
  }
});

test("IMessageAdapter.backfill skipThreads resumes after the first N chats with absolute progress", async () => {
  const runner = createMultiChatRunner(6);
  const adapter = new IMessageAdapter({ runner });
  const progress: { threadsProcessed: number; threadsSkipped: number; detail?: string }[] = [];
  const events: InboundEvent[] = [];
  for await (const ev of adapter.backfill({
    skipThreads: 3,
    onProgress: (p) => progress.push({ threadsProcessed: p.threadsProcessed, threadsSkipped: p.threadsSkipped, detail: p.detail }),
  })) {
    events.push(ev);
  }

  assert.deepEqual(runner.historyCalls, ["203", "204", "205"]);
  assert.deepEqual(events.map((e) => (e.kind === "message.upserted" ? e.thread.externalId : null)), ["203", "204", "205"]);
  assert.deepEqual(progress[0], {
    threadsProcessed: 0, threadsSkipped: 3, detail: "resume: skipped first 3 of 6 chats",
  });
  const last = progress.at(-1)!;
  assert.equal(last.threadsProcessed + last.threadsSkipped, 6);
  assert.equal(last.threadsProcessed, 3);
});

test("IMessageAdapter.backfill skipThreads combines with maxThreads and tolerates invalid or oversized values", async () => {
  const collect = async (opts: Parameters<IMessageAdapter["backfill"]>[0]) => {
    const runner = createMultiChatRunner(6);
    const adapter = new IMessageAdapter({ runner });
    for await (const ev of adapter.backfill(opts)) void ev;
    return runner.historyCalls;
  };

  assert.deepEqual(await collect({ skipThreads: 1, maxThreads: 2 }), ["201", "202"]);
  assert.deepEqual(await collect({ skipThreads: 0 }), ["200", "201", "202", "203", "204", "205"]);
  assert.deepEqual(await collect({ skipThreads: -4 }), ["200", "201", "202", "203", "204", "205"]);
  assert.deepEqual(await collect({ skipThreads: 2.9 }), ["202", "203", "204", "205"]);
  assert.deepEqual(await collect({ skipThreads: 50 }), []);
});

test("only the Mac worker offers new chats, and it names the account that sends them", async () => {
  const mac = new IMessageAdapter({ runner: createSampleRunner(), accountId: "mac-test" });
  const health = await mac.health();
  assert.equal(health.capabilities.startChats, true);
  assert.equal(health.details?.accountId, "mac-test");
  const daemon = new IMessageAdapter({ runner: createSampleRunner(), backend: "imessage-rs" });
  assert.equal(daemon.manifest.capabilities.startChats, false);
});
