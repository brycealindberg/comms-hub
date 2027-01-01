import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatwootAdapter } from "@comms-hub/adapter-chatwoot";
import { WhatsAppAdapter } from "@comms-hub/adapter-whatsapp";
import { MSGSCHEMA_VERSION, type ChannelAdapter } from "@comms-hub/contracts";
import { createMemoryHub } from "@comms-hub/core";

const BASE_TIME = 1_798_100_000_000;
const ORIGIN = "https://fixture.invalid";

test("prepareNewChat on an existing thread binds sinceMessageId and catches race conditions", async (t) => {
  let now = BASE_TIME;
  const hub = createMemoryHub({
    config: {
      channels: {
        gmail: { enabled: true, allowSends: true },
      },
    },
    nowFn: () => now,
  });
  t.after(() => hub.stop());

  const fakeGmail: ChannelAdapter = {
    manifest: {
      id: "gmail",
      displayName: "Gmail",
      hostAffinity: "cloud",
      version: "1.0.0",
      capabilities: {
        reply: true,
        react: false,
        edit: false,
        delete: false,
        markRead: true,
        attachments: true,
        voiceNotes: false,
        subject: true,
        threads: true,
        realtime: false,
        groupSend: false,
        replyAll: true,
        startChats: true,
      },
    },
    async health() {
      return {
        channel: "gmail",
        hostAffinity: "cloud",
        status: "connected",
        allowSends: true,
        allowGroupSends: false,
        lastSyncAt: now,
        lastError: null,
        queueDepth: 0,
        capabilities: this.manifest.capabilities,
        details: { accountId: "work@example.test" },
      };
    },
    async *syncSince() {},
    async fetchThreadHistory(externalThreadId) {
      return {
        schema: MSGSCHEMA_VERSION,
        channel: "gmail",
        thread: {
          externalId: externalThreadId,
          title: "",
          isGroup: false,
          participantHandles: [],
        },
        count: 0,
        complete: true,
        messages: [],
        truncated: false,
        more: null,
      };
    },
    async send() {
      return { outcome: "sent", externalMessageId: "sent-1", ts: now };
    },
  };
  hub.registerAdapter(fakeGmail);

  const ingested = hub.ingestInboundEvent({
    kind: "message.upserted",
    channel: "gmail",
    accountId: "work@example.test",
    thread: {
      externalId: "gmail-thread-1",
      accountId: "work@example.test",
      title: "Alex Rivera",
      isGroup: false,
      participantHandles: ["alex@example.test"],
      unreadCount: 1,
    },
    message: {
      channel: "gmail",
      externalId: "m-1",
      sender: "Alex Rivera",
      senderId: "alex@example.test",
      isFromMe: false,
      ts: now - 5_000,
      text: "Can you confirm the rollout window?",
      attachments: [],
      reactions: [],
      edits: [],
      deleted: false,
      truncated: false,
    },
  });
  assert.ok(ingested.thread);

  const prepared = await hub.prepareNewChat({
    channel: "gmail",
    accountId: "work@example.test",
    address: "alex@example.test",
    text: "Confirmed for Tuesday morning.",
  });
  assert.equal(prepared.newChat, false);
  assert.equal(prepared.threadId, ingested.thread.id);

  // Newer inbound message arrives before send is executed.
  now += 2_000;
  hub.ingestInboundEvent({
    kind: "message.upserted",
    channel: "gmail",
    accountId: "work@example.test",
    thread: {
      externalId: "gmail-thread-1",
      accountId: "work@example.test",
      title: "Alex Rivera",
      isGroup: false,
      participantHandles: ["alex@example.test"],
      unreadCount: 2,
    },
    message: {
      channel: "gmail",
      externalId: "m-2",
      sender: "Alex Rivera",
      senderId: "alex@example.test",
      isFromMe: false,
      ts: now,
      text: "Actually hold off, we need Wednesday instead.",
      attachments: [],
      reactions: [],
      edits: [],
      deleted: false,
      truncated: false,
    },
  });

  await assert.rejects(
    () =>
      hub.sendMessage({
        draftId: prepared.draftId,
        textHash: prepared.textHash,
        clientRequestId: "11111111-1111-4111-8111-111111111111",
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      const hubErr = err as Error & {
        code?: string;
        details?: { verdict?: { requiredConfirmations?: string[] } };
      };
      assert.equal(hubErr.code, "gate_denied");
      assert.ok(hubErr.details?.verdict?.requiredConfirmations?.includes("raceOk"));
      return true;
    },
  );
});

test("Chatwoot private notes do not clear needsReply or remove the thread from Needs You", async (t) => {
  let now = BASE_TIME;
  const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method === "GET" && url.endsWith("/conversations/42")) {
      return Response.json({ id: 42, status: "open", can_reply: true, unread_count: 1 });
    }
    if (method === "POST" && url.endsWith("/conversations/42/messages")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      posted.push({ url, body });
      return Response.json({ id: 900 + posted.length, content: body.content, private: body.private === true });
    }
    return new Response("not found", { status: 404 });
  };

  const hub = createMemoryHub({
    config: {
      channels: {
        chatwoot: { enabled: true, allowSends: true },
      },
    },
    nowFn: () => now,
  });
  t.after(() => hub.stop());

  const adapter = new ChatwootAdapter({
    accountId: "1",
    baseUrl: ORIGIN,
    token: "cw-token",
    allowSends: true,
    fetchImpl,
  });
  hub.registerAdapter(adapter);

  const ingested = hub.ingestInboundEvent({
    kind: "message.upserted",
    channel: "chatwoot",
    accountId: "1",
    thread: {
      externalId: "42",
      accountId: "1",
      title: "Jordan Lee",
      isGroup: false,
      participantHandles: ["jordan@customer.example"],
      unreadCount: 1,
    },
    message: {
      channel: "chatwoot",
      externalId: "500",
      sender: "Jordan Lee",
      senderId: "jordan@customer.example",
      isFromMe: false,
      ts: now - 10_000,
      text: "Could you please check why my invoice link failed?",
      attachments: [],
      reactions: [],
      edits: [],
      deleted: false,
      truncated: false,
    },
  });
  assert.ok(ingested.thread);
  assert.equal(ingested.thread.needsReply, true);
  const latestMsg = hub.store.getLatestMessage(ingested.thread.id);
  assert.ok(latestMsg);

  // Send an internal private note.
  now += 2_000;
  const notePrep = await hub.prepareMessage({
    threadId: ingested.thread.id,
    text: "Internal note: checking Stripe billing logs before replying.",
    replyMode: "private_note",
    sinceMessageId: latestMsg.id,
  });
  const noteSent = await hub.sendMessage({
    draftId: notePrep.draftId,
    textHash: notePrep.textHash,
    clientRequestId: "22222222-2222-4222-8222-222222222222",
    confirmations: { moneyOk: true },
  });
  assert.equal(noteSent.outbox.state, "sent");
  assert.equal(posted[0]?.body.private, true);

  const afterNote = hub.store.getThread(ingested.thread.id)!;
  assert.equal(afterNote.needsReply, true);
  assert.equal(afterNote.lastMessageFromMe, false);
  assert.equal(afterNote.unreadCount, 1);

  const needsYou = hub.listThreads({ needsReply: true });
  assert.ok(needsYou.threads.some((item) => item.id === ingested.thread!.id));
  const decisionAfterNote = hub.store.getThreadDecision(ingested.thread.id);
  assert.ok(decisionAfterNote);
  assert.notEqual(decisionAfterNote.action, "waiting_on_other");

  // Sending a real public reply clears needsReply and moves the thread to waiting_on_other.
  now += 2_000;
  const replyPrep = await hub.prepareMessage({
    threadId: ingested.thread.id,
    text: "I regenerated your invoice link and sent it over.",
  });
  const replySent = await hub.sendMessage({
    draftId: replyPrep.draftId,
    textHash: replyPrep.textHash,
    clientRequestId: "33333333-3333-4333-8333-333333333333",
    confirmations: { moneyOk: true },
  });
  assert.equal(replySent.outbox.state, "sent");
  assert.equal(posted[1]?.body.private, false);

  const afterReply = hub.store.getThread(ingested.thread.id)!;
  assert.equal(afterReply.needsReply, false);
  assert.equal(afterReply.lastMessageFromMe, true);
});

test("merging a provisional new chat into an existing thread preserves an active claim over an expired one", (t) => {
  const now = Date.now();
  const hub = createMemoryHub({ nowFn: () => now });
  t.after(() => hub.stop());

  const existing = hub.ingestInboundEvent({
    kind: "message.upserted",
    channel: "whatsapp",
    accountId: "default",
    thread: {
      externalId: "15550109999@s.whatsapp.net",
      accountId: "default",
      title: "Sam Taylor",
      isGroup: false,
      participantHandles: ["+15550109999"],
      unreadCount: 1,
    },
    message: {
      channel: "whatsapp",
      externalId: "wa-orig-1",
      sender: "Sam Taylor",
      senderId: "+15550109999",
      isFromMe: false,
      ts: now - 60_000,
      text: "Hello there",
      attachments: [],
      reactions: [],
      edits: [],
      deleted: false,
      truncated: false,
    },
  }).thread!;

  // Destination thread holds an expired claim.
  hub.store.saveThreadClaim({
    threadId: existing.id,
    assignee: "old-agent",
    assigneeType: "agent",
    claimedAt: now - 120_000,
    expiresAt: now - 10_000,
    note: "stale claim",
    issueRef: null,
  });

  // Provisional new-chat thread holds an active claim.
  const provisional = hub.store.openNewChat({
    channel: "whatsapp",
    accountId: "default",
    externalId: "+15550109999",
    address: "+15550109999",
    now,
  });
  assert.ok(provisional);
  assert.notEqual(provisional.id, existing.id);

  hub.store.saveThreadClaim({
    threadId: provisional.id,
    assignee: "active-agent",
    assigneeType: "agent",
    claimedAt: now - 5_000,
    expiresAt: now + 300_000,
    note: "working on reply",
    issueRef: "ENG-42",
  });

  // Adopting the canonical external thread ID merges provisional -> existing.
  hub.store.adoptNewChat(provisional.id, {
    externalThreadId: "15550109999@s.whatsapp.net",
    recipientIds: ["+15550109999"],
  });

  const activeClaims = hub.store.listThreadClaims({ threadId: existing.id, activeOnly: true }, now);
  assert.equal(activeClaims.length, 1);
  assert.equal(activeClaims[0]?.assignee, "active-agent");
  assert.equal(activeClaims[0]?.issueRef, "ENG-42");
});

test("WhatsApp shim sync delivers two distinct messages with the exact same timestamp across polls and restarts", async () => {
  const jid = "15550105555@s.whatsapp.net";
  const sameTsSec = Math.floor(BASE_TIME / 1000);
  const messages: Array<{ timestamp: number; text: string; messageId: string }> = [
    { timestamp: sameTsSec, text: "first in second", messageId: "msg-a" },
  ];

  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/health") return Response.json({ ok: true });
    if (url.pathname === "/contacts") return Response.json([]);
    if (url.pathname === "/chats") {
      return Response.json([{ jid, lastTimestamp: sameTsSec }]);
    }
    if (url.pathname.startsWith("/chats/") && url.pathname.endsWith("/messages")) {
      return Response.json(messages);
    }
    return new Response("not found", { status: 404 });
  };

  let cursor: string | null = String((sameTsSec - 5) * 1000);
  async function runPoll() {
    const adapter: ChannelAdapter = new WhatsAppAdapter({
      shimBaseUrl: ORIGIN,
      apiKey: "test",
      fetchImpl,
      now: () => sameTsSec * 1000 + 1_500,
    });
    const received: string[] = [];
    for await (const event of adapter.syncSince(cursor)) {
      if (event.kind === "message.upserted") received.push(event.message.text);
      if (event.cursor) cursor = event.cursor;
    }
    cursor = adapter.syncCursor ?? cursor;
    return received;
  }

  assert.deepEqual(await runPoll(), ["first in second"]);

  // Second distinct message lands with the exact same second-granularity timestamp.
  messages.push({ timestamp: sameTsSec, text: "second in same second", messageId: "msg-b" });
  assert.deepEqual(await runPoll(), ["second in same second"]);

  // Next poll with no new messages emits nothing even across a fresh adapter instance.
  assert.deepEqual(await runPoll(), []);
});

test("prepareNewChat ignores blank sinceMessageId and detects same-timestamp arrivals via rowid ordering", async (t) => {
  const fixedTs = BASE_TIME;
  const hub = createMemoryHub({
    config: { channels: { gmail: { enabled: true, allowSends: true } } },
    nowFn: () => fixedTs,
  });
  t.after(() => hub.stop());

  const fakeGmail: ChannelAdapter = {
    manifest: {
      id: "gmail",
      displayName: "Gmail",
      hostAffinity: "cloud",
      version: "1.0.0",
      capabilities: {
        reply: true,
        react: false,
        edit: false,
        delete: false,
        markRead: true,
        attachments: true,
        voiceNotes: false,
        subject: true,
        threads: true,
        realtime: false,
        groupSend: false,
        replyAll: true,
        startChats: true,
      },
    },
    async health() {
      return {
        channel: "gmail",
        hostAffinity: "cloud",
        status: "connected",
        allowSends: true,
        allowGroupSends: false,
        lastSyncAt: fixedTs,
        lastError: null,
        queueDepth: 0,
        capabilities: this.manifest.capabilities,
        details: { accountId: "work@example.test" },
      };
    },
    async *syncSince() {},
    async fetchThreadHistory(externalThreadId) {
      return {
        schema: MSGSCHEMA_VERSION,
        channel: "gmail",
        thread: { externalId: externalThreadId, title: "", isGroup: false, participantHandles: [] },
        count: 0,
        complete: true,
        messages: [],
        truncated: false,
        more: null,
      };
    },
    async send() {
      return { outcome: "sent", externalMessageId: "sent-same-ts", ts: fixedTs };
    },
  };
  hub.registerAdapter(fakeGmail);

  const first = hub.ingestInboundEvent({
    kind: "message.upserted",
    channel: "gmail",
    accountId: "work@example.test",
    thread: {
      externalId: "gmail-same-ts",
      accountId: "work@example.test",
      title: "Casey Morgan",
      isGroup: false,
      participantHandles: ["casey@example.test"],
      unreadCount: 1,
    },
    message: {
      channel: "gmail",
      externalId: "same-ts-1",
      sender: "Casey Morgan",
      senderId: "casey@example.test",
      isFromMe: false,
      ts: fixedTs,
      text: "First message at exact timestamp",
      attachments: [],
      reactions: [],
      edits: [],
      deleted: false,
      truncated: false,
    },
  });
  assert.ok(first.thread);

  const prepared = await hub.prepareNewChat({
    channel: "gmail",
    accountId: "work@example.test",
    address: "casey@example.test",
    text: "Replying right away",
    sinceMessageId: "   ",
  });

  // Ingest 8 same-timestamp arrivals so regardless of random UUID ordering, rowid advances head.
  for (let i = 2; i <= 9; i++) {
    hub.ingestInboundEvent({
      kind: "message.upserted",
      channel: "gmail",
      accountId: "work@example.test",
      thread: {
        externalId: "gmail-same-ts",
        accountId: "work@example.test",
        title: "Casey Morgan",
        isGroup: false,
        participantHandles: ["casey@example.test"],
        unreadCount: i,
      },
      message: {
        channel: "gmail",
        externalId: `same-ts-${i}`,
        sender: "Casey Morgan",
        senderId: "casey@example.test",
        isFromMe: false,
        ts: fixedTs,
        text: `Follow-up ${i} at identical timestamp`,
        attachments: [],
        reactions: [],
        edits: [],
        deleted: false,
        truncated: false,
      },
    });
  }

  const head = hub.store.getLatestMessageByArrival(first.thread.id);
  assert.equal(head?.externalId, "same-ts-9");

  await assert.rejects(
    () =>
      hub.sendMessage({
        draftId: prepared.draftId,
        textHash: prepared.textHash,
        clientRequestId: "44444444-4444-4444-8444-444444444444",
      }),
    (err: unknown) => {
      const hubErr = err as Error & { code?: string; details?: { verdict?: { requiredConfirmations?: string[] } } };
      assert.equal(hubErr.code, "gate_denied");
      assert.ok(hubErr.details?.verdict?.requiredConfirmations?.includes("raceOk"));
      return true;
    },
  );
});

test("WhatsApp shim restart beyond 10s still delivers same-timestamp message when summary metadata changes", async () => {
  const jid = "15550107777@s.whatsapp.net";
  const sameTsSec = Math.floor(BASE_TIME / 1000);
  let nowMs = sameTsSec * 1000 + 1_000;
  const messages: Array<{ timestamp: number; text: string; messageId: string }> = [
    { timestamp: sameTsSec, text: "alpha", messageId: "m-alpha" },
  ];

  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/health") return Response.json({ ok: true });
    if (url.pathname === "/contacts") return Response.json([]);
    if (url.pathname === "/chats") {
      return Response.json([
        {
          jid,
          lastTimestamp: sameTsSec,
          messageCount: messages.length,
          lastMessage: messages.at(-1)?.text ?? null,
        },
      ]);
    }
    if (url.pathname.startsWith("/chats/") && url.pathname.endsWith("/messages")) {
      return Response.json(messages);
    }
    return new Response("not found", { status: 404 });
  };

  let cursor: string | null = String((sameTsSec - 5) * 1000);
  async function runFreshAdapter() {
    const adapter: ChannelAdapter = new WhatsAppAdapter({
      shimBaseUrl: ORIGIN,
      apiKey: "test",
      fetchImpl,
      now: () => nowMs,
    });
    const received: string[] = [];
    for await (const event of adapter.syncSince(cursor)) {
      if (event.kind === "message.upserted") received.push(event.message.text);
      if (event.cursor) cursor = event.cursor;
    }
    return received;
  }

  assert.deepEqual(await runFreshAdapter(), ["alpha"]);

  // Advance clock by 20s (past the 10s active window) and simulate a restart after a second same-ts message landed.
  nowMs += 20_000;
  messages.push({ timestamp: sameTsSec, text: "beta", messageId: "m-beta" });
  assert.deepEqual(await runFreshAdapter(), ["beta"]);

  // Next poll with unchanged metadata skips cleanly.
  assert.deepEqual(await runFreshAdapter(), []);
});

test("Chatwoot private-note-only thread resets summary instead of leaking the note or marking waiting_on_other", (t) => {
  const hub = createMemoryHub({ nowFn: () => BASE_TIME });
  t.after(() => hub.stop());

  const ingested = hub.ingestInboundEvent({
    kind: "message.upserted",
    channel: "chatwoot",
    accountId: "1",
    thread: {
      externalId: "99",
      accountId: "1",
      title: "Private Note Ticket",
      isGroup: false,
      participantHandles: ["guest@customer.example"],
      unreadCount: 0,
    },
    message: {
      channel: "chatwoot",
      externalId: "cw-note-1",
      sender: "Agent",
      senderId: "agent-1",
      isFromMe: true,
      ts: BASE_TIME,
      text: "Internal triage note before customer replies",
      attachments: [],
      reactions: [],
      edits: [],
      deleted: false,
      truncated: false,
      extra: { private: true, status: "open" },
    },
  });

  assert.ok(ingested.thread);
  const thread = hub.store.getThread(ingested.thread.id)!;
  assert.equal(thread.lastMessageAt, 0);
  assert.equal(thread.lastMessagePreview, "");
  assert.equal(thread.lastMessageFromMe, false);
  assert.equal(thread.needsReply, false);
  const decision = hub.store.getThreadDecision(thread.id);
  assert.ok(decision);
  assert.equal(decision.action, "fyi_keep");
});

test("Telegram business connections with identical chat and message IDs do not overwrite each other in SQLite", async (t) => {
  const { TelegramAdapter } = await import("@comms-hub/adapter-telegram");
  const hub = createMemoryHub({ nowFn: () => BASE_TIME });
  t.after(() => hub.stop());

  const adapter = new TelegramAdapter({
    botToken: "fake",
    fetchImpl: async () =>
      Response.json({
        ok: true,
        result: [
          { update_id: 1, business_message: { message_id: 5, date: 1700000001, chat: { id: 42, type: "private" }, from: { id: 1, first_name: "Ana" }, text: "Message on conn A", business_connection_id: "connA" } },
          { update_id: 2, business_message: { message_id: 5, date: 1700000002, chat: { id: 42, type: "private" }, from: { id: 1, first_name: "Ana" }, text: "Message on conn B", business_connection_id: "connB" } },
        ],
      }),
  });

  for await (const ev of adapter.syncSince(null)) {
    hub.ingestInboundEvent(ev);
  }
  const threads = hub.listThreads({ channel: "telegram" }).threads;
  assert.equal(threads.length, 2);
  const previews = threads.map((item) => item.lastMessagePreview).sort();
  assert.deepEqual(previews, ["Message on conn A", "Message on conn B"]);
});

test("prepareNewChat on unchanged thread with two equal-timestamp messages does not trigger false raceOk", async (t) => {
  const fixedTs = BASE_TIME;
  const hub = createMemoryHub({
    config: { channels: { gmail: { enabled: true, allowSends: true } } },
    nowFn: () => fixedTs,
  });
  t.after(() => hub.stop());

  const fakeGmail: ChannelAdapter = {
    manifest: {
      id: "gmail",
      displayName: "Gmail",
      hostAffinity: "cloud",
      version: "1.0.0",
      capabilities: {
        reply: true,
        react: false,
        edit: false,
        delete: false,
        markRead: true,
        attachments: true,
        voiceNotes: false,
        subject: true,
        threads: true,
        realtime: false,
        groupSend: false,
        replyAll: true,
        startChats: true,
      },
    },
    async health() {
      return {
        channel: "gmail",
        hostAffinity: "cloud",
        status: "connected",
        allowSends: true,
        allowGroupSends: false,
        lastSyncAt: fixedTs,
        lastError: null,
        queueDepth: 0,
        capabilities: this.manifest.capabilities,
        details: { accountId: "work@example.test" },
      };
    },
    async *syncSince() {},
    async fetchThreadHistory(externalThreadId) {
      return {
        schema: MSGSCHEMA_VERSION,
        channel: "gmail",
        thread: { externalId: externalThreadId, title: "", isGroup: false, participantHandles: [] },
        count: 0,
        complete: true,
        messages: [],
        truncated: false,
        more: null,
      };
    },
    async send() {
      return { outcome: "sent", externalMessageId: "sent-ok", ts: fixedTs };
    },
  };
  hub.registerAdapter(fakeGmail);

  for (const extId of ["eq-1", "eq-2", "eq-3", "eq-4", "eq-5"]) {
    hub.ingestInboundEvent({
      kind: "message.upserted",
      channel: "gmail",
      accountId: "work@example.test",
      thread: {
        externalId: "gmail-equal-unchanged",
        accountId: "work@example.test",
        title: "Devon Brooks",
        isGroup: false,
        participantHandles: ["devon@example.test"],
        unreadCount: 1,
      },
      message: {
        channel: "gmail",
        externalId: extId,
        sender: "Devon Brooks",
        senderId: "devon@example.test",
        isFromMe: false,
        ts: fixedTs,
        text: `Equal timestamp message ${extId}`,
        attachments: [],
        reactions: [],
        edits: [],
        deleted: false,
        truncated: false,
      },
    });
  }

  const prepared = await hub.prepareNewChat({
    channel: "gmail",
    accountId: "work@example.test",
    address: "devon@example.test",
    text: "Got all of those, thanks.",
    sinceMessageId: "",
  });
  assert.ok(!prepared.verdict.requiredConfirmations.includes("raceOk"));
  const sent = await hub.sendMessage({
    draftId: prepared.draftId,
    textHash: prepared.textHash,
    clientRequestId: "55555555-5555-4555-8555-555555555555",
  });
  assert.equal(sent.outbox.state, "sent");
});

test("WhatsApp shim upgrades legacy cursor without sig on empty poll and catches later same-ts message after restart", async () => {
  const jid = "15550108888@s.whatsapp.net";
  const sameTsSec = Math.floor(BASE_TIME / 1000);
  const sameTsMs = sameTsSec * 1000;
  let nowMs = sameTsMs + 2_000;
  const messages: Array<{ timestamp: number; text: string; messageId: string }> = [
    { timestamp: sameTsSec, text: "first", messageId: "m-1" },
  ];

  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/health") return Response.json({ ok: true });
    if (url.pathname === "/contacts") return Response.json([]);
    if (url.pathname === "/chats") {
      return Response.json([
        {
          jid,
          lastTimestamp: sameTsSec,
          messageCount: messages.length,
          lastMessage: messages.at(-1)?.text ?? null,
        },
      ]);
    }
    if (url.pathname.startsWith("/chats/") && url.pathname.endsWith("/messages")) {
      return Response.json(messages);
    }
    return new Response("not found", { status: 404 });
  };

  let cursor: string | null = JSON.stringify({
    baseline: sameTsMs - 5_000,
    rooms: { [jid]: sameTsMs },
    seen: { [jid]: ["m-1"] },
  });

  async function runFreshAdapter() {
    const adapter: ChannelAdapter = new WhatsAppAdapter({
      shimBaseUrl: ORIGIN,
      apiKey: "test",
      fetchImpl,
      now: () => nowMs,
    });
    const received: string[] = [];
    for await (const event of adapter.syncSince(cursor)) {
      if (event.kind === "message.upserted") received.push(event.message.text);
      if (event.cursor) cursor = event.cursor;
    }
    cursor = adapter.syncCursor ?? cursor;
    return received;
  }

  assert.deepEqual(await runFreshAdapter(), []);
  assert.ok(cursor && JSON.parse(cursor).sig?.[jid]);

  nowMs += 20_000;
  messages.push({ timestamp: sameTsSec, text: "second", messageId: "m-2" });
  assert.deepEqual(await runFreshAdapter(), ["second"]);
});


