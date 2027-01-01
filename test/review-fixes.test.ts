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
