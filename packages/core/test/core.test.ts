import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  CommsHubApiError,
  CommsHubClient,
  MSGSCHEMA_VERSION,
  type AdapterCapabilities,
  type AdapterSendRequest,
  type AdapterSendResult,
  type ChannelAdapter,
  type CommsHubEvent,
  type InboundEvent,
} from "@comms-hub/contracts";
import {
  HubError,
  SqliteStore,
  computeTextHash,
  createDefaultConfig,
  createHubServer,
  createMemoryHub,
  validateConfig,
} from "../src/index.ts";

const FULL_CAPS: AdapterCapabilities = {
  reply: true,
  react: true,
  edit: true,
  delete: true,
  markRead: true,
  attachments: true,
  voiceNotes: true,
  subject: false,
  threads: true,
  realtime: false,
  groupSend: true,
};

function makeFakeCloudAdapter(opts?: {
  channel?: string;
  events?: InboundEvent[];
  onSend?: (req: AdapterSendRequest) => Promise<AdapterSendResult> | AdapterSendResult;
}): {
  adapter: ChannelAdapter;
  sentRequests: AdapterSendRequest[];
  markedRead: string[];
} {
  const channel = opts?.channel ?? "whatsapp";
  const sentRequests: AdapterSendRequest[] = [];
  const markedRead: string[] = [];
  const adapter: ChannelAdapter = {
    manifest: {
      id: channel,
      displayName: channel.toUpperCase(),
      hostAffinity: "cloud",
      capabilities: FULL_CAPS,
      version: "0.1.0",
    },
    async health() {
      return {
        channel,
        hostAffinity: "cloud",
        status: "connected",
        allowSends: true,
        allowGroupSends: false,
        lastSyncAt: Date.now(),
        lastError: null,
        queueDepth: 0,
        capabilities: FULL_CAPS,
      };
    },
    async *syncSince() {
      for (const ev of opts?.events ?? []) {
        yield ev;
      }
    },
    async fetchThreadHistory(externalThreadId) {
      return {
        schema: MSGSCHEMA_VERSION,
        channel,
        thread: { externalId: externalThreadId, title: externalThreadId, isGroup: false },
        messages: [],
        count: 0,
        complete: true,
        truncated: false,
        more: null,
      };
    },
    async send(req) {
      sentRequests.push(req);
      if (opts?.onSend) return opts.onSend(req);
      return {
        outcome: "sent",
        externalMessageId: `ext_${req.clientRequestId}`,
        ts: Date.now(),
      };
    },
    async markRead(externalThreadId) {
      markedRead.push(externalThreadId);
    },
  };
  return { adapter, sentRequests, markedRead };
}

function makeInboundMsg(overrides?: {
  channel?: string;
  accountId?: string;
  threadExternalId?: string;
  title?: string;
  isGroup?: boolean;
  participantHandles?: string[];
  msgExternalId?: string;
  sender?: string;
  isFromMe?: boolean;
  ts?: number;
  text?: string;
  subject?: string | null;
}): InboundEvent {
  const channel = overrides?.channel ?? "whatsapp";
  const accountId = overrides?.accountId ?? "default";
  const ts = overrides?.ts ?? 1_700_000_000_000;
  return {
    kind: "message.upserted",
    channel,
    accountId,
    thread: {
      externalId: overrides?.threadExternalId ?? "!room1:wa",
      accountId,
      title: overrides?.title ?? "Jane Doe",
      isGroup: overrides?.isGroup ?? false,
      participantHandles: overrides?.participantHandles ?? ["+15551234567"],
    },
    message: {
      externalId: overrides?.msgExternalId ?? `m_${randomUUID()}`,
      channel,
      sender: overrides?.sender ?? "Jane Doe",
      senderId: "+15551234567",
      isFromMe: overrides?.isFromMe ?? false,
      ts,
      text: overrides?.text ?? "Hey Alex, checking in on the rollout",
      subject: overrides?.subject ?? null,
      replyTo: null,
      edits: [],
      deleted: false,
      reactions: [],
      attachments: [],
      truncated: false,
      more: null,
    },
  };
}

test("config validates defaults and fails closed on unknown policy mode", () => {
  const cfg = validateConfig(
    {
      policy: { mode: "typo_disabled" as never },
      auth: { bearerTokenEnv: "TEST_HUB_TOK" },
    },
    { TEST_HUB_TOK: "secret-123" },
  );
  assert.equal(cfg.policy.mode, "enforce");
  assert.equal(cfg.auth.bearerToken, "secret-123");
  assert.ok(cfg.clients.some((c) => c.id === "unsorted"));
});

test("SQLite store: ingest, idempotent dedup, client routing + unsorted fallback, FTS5 search, WAL file mode", () => {
  const hub = createMemoryHub({
    config: {
      clients: [
        {
          id: "acme",
          name: "Acme Corp",
          rules: [{ domain: "acme.com" }, { handle: "+15550001111" }],
        },
      ],
    },
  });

  const first = hub.ingestInboundEvent(
    makeInboundMsg({
      threadExternalId: "chat_acme",
      title: "Alice Acme",
      participantHandles: ["+1 (555) 000-1111"],
      msgExternalId: "m1",
      ts: 1_700_000_001_000,
      text: "Deployment pipeline looks green across staging",
    }),
  );
  assert.equal(first.ingested, true);
  assert.equal(first.thread?.clientId, "acme");
  assert.equal(first.thread?.needsReply, true);
  assert.equal(first.thread?.unreadCount, 1);

  hub.ingestInboundEvent(
    makeInboundMsg({
      threadExternalId: "chat_acme",
      title: "Alice Acme",
      participantHandles: ["+1 (555) 000-1111"],
      msgExternalId: "m1",
      ts: 1_700_000_001_000,
      text: "Deployment pipeline looks green across staging (edited)",
    }),
  );
  const threadMsgs = hub.getThreadMessages(first.thread!.id);
  assert.equal(threadMsgs.messages.length, 1);
  assert.match(threadMsgs.messages[0]!.text, /\(edited\)/);

  const unknown = hub.ingestInboundEvent(
    makeInboundMsg({
      channel: "gmail",
      threadExternalId: "g_thread_99",
      title: "Stranger",
      participantHandles: ["stranger@random.org"],
      msgExternalId: "gm1",
      ts: 1_700_000_002_000,
      text: "Can we discuss a brand new kubernetes cluster?",
      subject: "Kubernetes inquiry",
    }),
  );
  assert.equal(unknown.thread?.clientId, "unsorted");

  const search1 = hub.search({ q: "kubernetes" });
  assert.equal(search1.hits.length, 1);
  assert.equal(search1.hits[0]!.clientId, "unsorted");
  assert.equal(search1.hits[0]!.message.channel, "gmail");

  const searchFiltered = hub.search({ q: "staging", clientId: "acme" });
  assert.equal(searchFiltered.hits.length, 1);
  assert.equal(searchFiltered.hits[0]!.threadTitle, "Alice Acme");

  const page1 = hub.listThreads({ limit: 1 });
  assert.equal(page1.threads.length, 1);
  assert.ok(page1.nextCursor);
  const page2 = hub.listThreads({ limit: 1, cursor: page1.nextCursor! });
  assert.equal(page2.threads.length, 1);
  assert.notEqual(page1.threads[0]!.id, page2.threads[0]!.id);

  hub.updateThreadState(unknown.thread!.id, { snoozedUntil: Date.now() + 60_000 });
  assert.equal(hub.listThreads().threads.length, 1);
  assert.equal(hub.listThreads({ includeSnoozed: true }).threads.length, 2);

  hub.ingestInboundEvent({
    kind: "message.deleted",
    channel: "gmail",
    accountId: "default",
    externalThreadId: "g_thread_99",
    externalMessageId: "gm1",
  });
  assert.equal(hub.search({ q: "kubernetes" }).hits.length, 0);

  const dir = mkdtempSync(join(tmpdir(), "comms-hub-wal-"));
  try {
    const fileStore = new SqliteStore(join(dir, "hub.sqlite"));
    assert.ok(fileStore.listClients().some((c) => c.id === "unsorted"));
    fileStore.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PolicyGate: stage 1 markup, invisible unicode, private keys hard-block even in report mode", async () => {
  const hub = createMemoryHub({
    config: {
      policy: { mode: "report" },
      channels: { whatsapp: { enabled: true, allowSends: true, allowGroupSends: false } },
    },
  });
  const { thread } = hub.ingestInboundEvent(makeInboundMsg());

  const invokeTag = "<" + "invoke name=\"bash\">rm -rf</" + "invoke>";
  const fnCallsTag = "<" + "function_calls></" + "function_calls>";
  const paramTag = "<" + "parameter name=\"x\">1</" + "parameter>";
  const pemBlock = "-----BEGIN RSA " + "PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----";
  const invisible = "Hi there\u200Bfriend";

  for (const badText of [invokeTag, fnCallsTag, paramTag, pemBlock, invisible]) {
    const prep = await hub.prepareMessage({ threadId: thread!.id, text: badText });
    assert.equal(prep.verdict.hardBlocked, true, `Expected hardBlocked for: ${badText}`);
    assert.equal(prep.verdict.allow, false, `Expected allow=false even in report mode`);
    assert.ok(prep.verdict.findings.some((f) => f.stage === "markup_and_secrets"));

    await assert.rejects(
      () =>
        hub.sendMessage({
          draftId: prep.draftId,
          clientRequestId: randomUUID(),
          textHash: prep.textHash,
        }),
      (err: unknown) => err instanceof HubError && err.code === "draft_denied",
    );
  }
  assert.ok(hub.listGateAudit().length >= 5);
});

test("PolicyGate: kill switch, DNC, VIP hold, quiet hours, race guard, dev guard, style budget", async () => {
  let fakeNow = Date.UTC(2026, 5, 1, 23, 30, 0);
  const hub = createMemoryHub({
    nowFn: () => fakeNow,
    config: {
      policy: {
        mode: "enforce",
        maxWords: 5,
        doNotContact: [{ name: "Blocked Person", handles: ["+15559990000"], reason: "Legal hold" }],
        neverTellTerms: ["secret-margin"],
        developers: [{ name: "Viktor", aliases: ["Vik"], handles: ["+15557778888"] }],
        quietHours: { enabled: true, timezone: "UTC", startHour: 22, endHour: 7 },
      },
      channels: {
        whatsapp: { enabled: true, allowSends: true, allowGroupSends: false },
        slack: { enabled: true, allowSends: false, allowGroupSends: false },
      },
    },
  });
  const { adapter } = makeFakeCloudAdapter({ channel: "whatsapp" });
  hub.registerAdapter(adapter);

  const slackThread = hub.ingestInboundEvent(
    makeInboundMsg({ channel: "slack", threadExternalId: "C123", title: "General" }),
  ).thread!;
  const killPrep = await hub.prepareMessage({ threadId: slackThread.id, text: "Hello" });
  assert.equal(killPrep.verdict.hardBlocked, true);
  assert.ok(killPrep.verdict.findings.some((f) => f.stage === "kill_switch"));

  const groupThread = hub.ingestInboundEvent(
    makeInboundMsg({
      channel: "whatsapp",
      threadExternalId: "!group:wa",
      title: "Team Chat",
      isGroup: true,
    }),
  ).thread!;
  const groupPrep = await hub.prepareMessage({ threadId: groupThread.id, text: "Hi team" });
  assert.equal(groupPrep.verdict.hardBlocked, true);
  assert.ok(groupPrep.verdict.findings.some((f) => f.code === "group_sends_disabled"));

  const dncThread = hub.ingestInboundEvent(
    makeInboundMsg({
      threadExternalId: "dnc_chat",
      title: "Blocked Person",
      participantHandles: ["+15559990000"],
    }),
  ).thread!;
  const dncPrep = await hub.prepareMessage({ threadId: dncThread.id, text: "Hello" });
  assert.equal(dncPrep.verdict.hardBlocked, true);
  assert.ok(dncPrep.verdict.findings.some((f) => f.code === "dnc_blocked"));

  hub.upsertContact({
    displayName: "VIP Client",
    vipHold: true,
    identities: [{ channel: "whatsapp", handle: "+15552223333" }],
  });
  const vipIngest = hub.ingestInboundEvent(
    makeInboundMsg({
      threadExternalId: "vip_chat",
      title: "VIP Client",
      participantHandles: ["+15552223333"],
      msgExternalId: "vip_m1",
      ts: fakeNow - 10_000,
    }),
  );
  const vipThread = vipIngest.thread!;
  const firstMsgId = hub.getThreadMessages(vipThread.id).messages[0]!.id;

  const multiPrep = await hub.prepareMessage({
    threadId: vipThread.id,
    text: "One two three four five six Viktor secret-margin",
    sinceMessageId: firstMsgId,
  });
  assert.equal(multiPrep.verdict.allow, false);
  assert.equal(multiPrep.verdict.hardBlocked, false);
  assert.ok(multiPrep.verdict.requiredConfirmations.includes("typedYes"));
  assert.ok(multiPrep.verdict.requiredConfirmations.includes("devOk"));
  assert.ok(multiPrep.verdict.requiredConfirmations.includes("overrideReason"));
  assert.ok(!multiPrep.verdict.requiredConfirmations.includes("raceOk"));

  hub.ingestInboundEvent(
    makeInboundMsg({
      threadExternalId: "vip_chat",
      title: "VIP Client",
      participantHandles: ["+15552223333"],
      msgExternalId: "vip_m2",
      ts: fakeNow - 1_000,
      text: "Wait, hold off!",
    }),
  );

  await assert.rejects(
    () =>
      hub.sendMessage({
        draftId: multiPrep.draftId,
        clientRequestId: randomUUID(),
        textHash: multiPrep.textHash,
        confirmations: {
          typedYes: "YES",
          devOk: true,
          overrideReason: "Client asked for full detail",
        },
      }),
    (err: unknown) =>
      err instanceof HubError &&
      err.code === "gate_denied" &&
      (err.details?.verdict as { requiredConfirmations: string[] }).requiredConfirmations.includes(
        "raceOk",
      ),
  );

  fakeNow = Date.UTC(2026, 5, 2, 12, 0, 0);
  const freshPrep = await hub.prepareMessage({
    threadId: vipThread.id,
    text: "One two three four five six Viktor secret-margin",
    sinceMessageId: firstMsgId,
  });
  assert.ok(freshPrep.verdict.requiredConfirmations.includes("raceOk"));

  const sent = await hub.sendMessage({
    draftId: freshPrep.draftId,
    clientRequestId: randomUUID(),
    textHash: freshPrep.textHash,
    confirmations: {
      typedYes: "YES",
      devOk: true,
      raceOk: true,
      overrideReason: "Approved by owner",
    },
  });
  assert.equal(sent.outbox.state, "sent");
  assert.equal(sent.deduplicated, false);
});

test("a prepared draft is announced with all that would go out, and a blocked one is not", async () => {
  const hub = createMemoryHub({
    config: { channels: { gmail: { enabled: true, allowSends: true } } },
  });
  const thread = hub.ingestInboundEvent(makeInboundMsg({ channel: "gmail" })).thread!;
  const events: CommsHubEvent[] = [];
  hub.broker.subscribe(undefined, (event) => events.push(event));

  const prepared = await hub.prepareMessage({
    threadId: thread.id,
    text: "Tuesday works for me",
    subject: "Re: Tuesday",
    cc: ["copied@example.test"],
    source: "mcp",
  });
  const [announced] = events.filter((event) => event.kind === "draft.prepared");
  assert.ok(announced);
  assert.equal(announced.thread.id, thread.id);
  assert.deepEqual(announced.outbox, hub.getThreadMessages(thread.id).pendingOutbox[0]);
  assert.equal(announced.outbox.draftId, prepared.draftId);
  assert.equal(announced.outbox.source, "mcp");
  assert.equal(announced.outbox.subject, "Re: Tuesday");
  assert.deepEqual(announced.outbox.cc, ["copied@example.test"]);
  assert.deepEqual(announced.outbox.attachmentIds, []);
  assert.deepEqual(announced.outbox.verdict, prepared.verdict);
  assert.ok(!("accountId" in announced.outbox) && !("options" in announced.outbox));

  events.length = 0;
  hub.upsertContact({
    displayName: "Do Not Contact",
    doNotContact: true,
    identities: [{ channel: "gmail", handle: thread.participantHandles[0]! }],
  });
  const blocked = await hub.prepareMessage({ threadId: thread.id, text: "Hello" });
  assert.equal(blocked.verdict.hardBlocked, true);
  assert.deepEqual(events.filter((event) => event.kind === "draft.prepared"), []);
});

test("PolicyGate: money lock, exact textHash mismatch, duplicate send (24h & 10m short), UUID idempotency, fail-closed error", async () => {
  let fakeNow = 1_700_000_000_000;
  let shouldThrowExtra = false;
  const hub = createMemoryHub({
    nowFn: () => fakeNow,
    extraPolicyChecks: [
      () => {
        if (shouldThrowExtra) throw new Error("simulated check crash");
      },
    ],
    config: {
      policy: {
        mode: "enforce",
        duplicateWindowSeconds: 86400,
        duplicateShortWindowSeconds: 600,
        duplicateShortMaxChars: 15,
      },
      channels: { whatsapp: { enabled: true, allowSends: true, allowGroupSends: false } },
    },
  });
  const { adapter, sentRequests } = makeFakeCloudAdapter({ channel: "whatsapp" });
  hub.registerAdapter(adapter);

  const thread = hub.ingestInboundEvent(makeInboundMsg()).thread!;

  const moneyText = "Sending over the invoice for $1,250 upfront";
  const moneyPrep = await hub.prepareMessage({ threadId: thread.id, text: moneyText });
  assert.equal(moneyPrep.textHash, computeTextHash(moneyText));
  assert.equal(moneyPrep.verdict.allow, false);
  assert.deepEqual(moneyPrep.verdict.requiredConfirmations, ["moneyOk"]);

  await assert.rejects(
    () =>
      hub.sendMessage({
        draftId: moneyPrep.draftId,
        clientRequestId: "not-a-uuid",
        textHash: moneyPrep.textHash,
        confirmations: { moneyOk: true },
      }),
    (err: unknown) => err instanceof HubError && err.code === "invalid_client_request_id",
  );

  await assert.rejects(
    () =>
      hub.sendMessage({
        draftId: moneyPrep.draftId,
        clientRequestId: randomUUID(),
        textHash: computeTextHash("tampered text"),
        confirmations: { moneyOk: true },
      }),
    (err: unknown) => err instanceof HubError && err.code === "text_hash_mismatch",
  );

  await assert.rejects(
    () =>
      hub.sendMessage({
        draftId: moneyPrep.draftId,
        clientRequestId: randomUUID(),
        textHash: moneyPrep.textHash,
      }),
    (err: unknown) => err instanceof HubError && err.code === "gate_denied",
  );

  const reqId = randomUUID();
  const send1 = await hub.sendMessage({
    draftId: moneyPrep.draftId,
    clientRequestId: reqId,
    textHash: moneyPrep.textHash,
    confirmations: { moneyOk: true },
  });
  assert.equal(send1.outbox.state, "sent");
  assert.equal(send1.deduplicated, false);
  assert.equal(sentRequests.length, 1);

  const sendReplay = await hub.sendMessage({
    draftId: moneyPrep.draftId,
    clientRequestId: reqId,
    textHash: moneyPrep.textHash,
    confirmations: { moneyOk: true },
  });
  assert.equal(sendReplay.deduplicated, true);
  assert.equal(sendReplay.outbox.draftId, send1.outbox.draftId);
  assert.equal(sentRequests.length, 1);

  fakeNow += 3_600_000;
  const dupPrep = await hub.prepareMessage({ threadId: thread.id, text: moneyText });
  assert.ok(dupPrep.verdict.requiredConfirmations.includes("duplicate_send" as never) === false);
  assert.ok(dupPrep.verdict.requiredConfirmations.includes("resendOk"));
  assert.ok(dupPrep.verdict.requiredConfirmations.includes("moneyOk"));

  const resend = await hub.sendMessage({
    draftId: dupPrep.draftId,
    clientRequestId: randomUUID(),
    textHash: dupPrep.textHash,
    confirmations: { moneyOk: true, resendOk: true },
  });
  assert.equal(resend.outbox.state, "sent");

  const short1 = await hub.prepareMessage({ threadId: thread.id, text: "Sounds good" });
  await hub.sendMessage({
    draftId: short1.draftId,
    clientRequestId: randomUUID(),
    textHash: short1.textHash,
  });
  fakeNow += 5 * 60_000;
  const shortDup = await hub.prepareMessage({ threadId: thread.id, text: "Sounds good" });
  assert.ok(shortDup.verdict.requiredConfirmations.includes("resendOk"));
  fakeNow += 6 * 60_000;
  const shortAllowed = await hub.prepareMessage({ threadId: thread.id, text: "Sounds good" });
  assert.equal(shortAllowed.verdict.allow, true);

  fakeNow += 20 * 60_000;
  await assert.rejects(
    () =>
      hub.sendMessage({
        draftId: shortAllowed.draftId,
        clientRequestId: randomUUID(),
        textHash: shortAllowed.textHash,
      }),
    (err: unknown) => err instanceof HubError && err.status === 410 && err.code === "draft_expired",
  );

  shouldThrowExtra = true;
  const reportHub = createMemoryHub({
    extraPolicyChecks: [
      () => {
        if (shouldThrowExtra) throw new Error("boom");
      },
    ],
    config: {
      policy: { mode: "report" },
      channels: { whatsapp: { enabled: true, allowSends: true } },
    },
  });
  const rt = reportHub.ingestInboundEvent(makeInboundMsg()).thread!;
  const errPrep = await reportHub.prepareMessage({ threadId: rt.id, text: "Normal message" });
  assert.equal(errPrep.verdict.allow, false);
  assert.equal(errPrep.verdict.hardBlocked, true);
  assert.ok(errPrep.verdict.findings.some((f) => f.severity === "error" && f.stage === "gate_error"));
});

const delivered = (externalMessageId: string, channel = "whatsapp"): InboundEvent => ({
  kind: "message.delivered", channel, accountId: "default", externalThreadId: "!room1:wa", externalMessageId,
});

async function sendUnconfirmed(t: TestContext, ids: string[], opts: {
  duringSend?: (hub: ReturnType<typeof createMemoryHub>) => void;
  dbPath?: string;
} = {}) {
  const hub = createMemoryHub({ config: {
    channels: { whatsapp: { enabled: true, allowSends: true } }, server: { dbPath: opts.dbPath ?? ":memory:" },
  } });
  t.after(() => hub.stop());
  hub.registerAdapter(makeFakeCloudAdapter({
    onSend: async () => {
      await Promise.resolve();
      opts.duringSend?.(hub);
      return {
        outcome: "uncertain", error: "Bridge did not confirm delivery",
        pendingDelivery: { unconfirmedIds: ids, externalMessageId: ids.at(-1)! },
      };
    },
  }).adapter);
  const threadId = hub.ingestInboundEvent(makeInboundMsg()).thread!.id;
  const events: CommsHubEvent[] = [];
  hub.broker.subscribe(undefined, (event) => events.push(event));
  const send = async (text: string) => {
    const { draftId, textHash } = await hub.prepareMessage({ threadId, text });
    return (await hub.sendMessage({ draftId, textHash, clientRequestId: randomUUID() })).outbox;
  };
  const outbox = await send("On my way");
  const stored = () => hub.store.getOutboxByDraftId(outbox.draftId)!;
  const pendingCount = () => hub.store.getThread(threadId)!.pendingOutboxCount;
  return { hub, threadId, events, outbox, stored, pendingCount };
}

test("a late bridge confirmation turns an uncertain send into a sent one and announces it", async (t) => {
  const { hub, threadId, events, outbox, stored, pendingCount } = await sendUnconfirmed(t, ["$one"]);
  assert.deepEqual([outbox.state, pendingCount()], ["uncertain", 1]);
  hub.ingestInboundEvent(makeInboundMsg({ msgExternalId: "$one", isFromMe: true, text: "On my way", ts: Date.now() }));
  assert.deepEqual([stored().state, pendingCount()], ["uncertain", 1], "an echo alone proves nothing");
  hub.ingestInboundEvent(delivered("$other"));
  hub.ingestInboundEvent(delivered("$one", "instagram"));
  assert.equal(stored().state, "uncertain");

  events.length = 0;
  hub.ingestInboundEvent(delivered("$one"));
  const sent = stored();
  assert.deepEqual([sent.state, sent.externalMessageId, sent.error, pendingCount()], ["sent", "$one", null, 0]);
  assert.deepEqual(events.map((e) => e.kind), ["outbox.updated", "thread.updated"]);
  const [updated, thread] = events;
  assert.ok(updated?.kind === "outbox.updated" && thread?.kind === "thread.updated");
  assert.deepEqual([updated.outbox.state, updated.outbox.externalMessageId], ["sent", "$one"]);
  assert.deepEqual([thread.thread.id, thread.thread.pendingOutboxCount], [threadId, 0]);
  assert.equal(hub.getThreadMessages(threadId).messages.filter((m) => m.isFromMe).length, 1);

  events.length = 0;
  hub.ingestInboundEvent(delivered("$one"));
  assert.deepEqual(events, [], "a repeated confirmation changes nothing");
});

test("a confirmed send whose echo never came is stored as a message", async (t) => {
  const { hub, threadId } = await sendUnconfirmed(t, ["$one"]);
  hub.ingestInboundEvent(delivered("$one"));
  const mine = hub.getThreadMessages(threadId).messages.filter((m) => m.isFromMe);
  assert.deepEqual(mine.map((m) => [m.externalId, m.text]), [["$one", "On my way"]]);
});

test("a send in several parts stays uncertain until the bridge confirms each one", async (t) => {
  const { hub, events, stored, pendingCount } = await sendUnconfirmed(t, ["$one", "$two"]);
  events.length = 0;
  hub.ingestInboundEvent(delivered("$two"));
  hub.ingestInboundEvent(delivered("$two"));
  assert.deepEqual([stored().state, stored().externalMessageId, pendingCount(), events.length], ["uncertain", null, 1, 0]);
  hub.ingestInboundEvent(delivered("$one"));
  assert.deepEqual([stored().state, stored().externalMessageId, pendingCount()], ["sent", "$two", 0]);
});

test("a confirmation that arrives before the uncertain result is saved still counts", async (t) => {
  const all = await sendUnconfirmed(t, ["$one", "$two"], {
    duringSend: (hub) => ["$one", "$two"].forEach((id) => hub.ingestInboundEvent(delivered(id))),
  });
  assert.deepEqual([all.outbox.state, all.outbox.externalMessageId, all.outbox.error], ["sent", "$two", null]);
  assert.equal(all.pendingCount(), 0);

  const some = await sendUnconfirmed(t, ["$one", "$two"], { duringSend: (hub) => hub.ingestInboundEvent(delivered("$one")) });
  assert.equal(some.outbox.state, "uncertain");
  some.hub.ingestInboundEvent(delivered("$two"));
  assert.equal(some.stored().state, "sent");
});

test("a send left uncertain before a hub restart is still confirmed after it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "hub.sqlite");
  const { hub, outbox } = await sendUnconfirmed(t, ["$one", "$two"], { dbPath });
  hub.ingestInboundEvent(delivered("$one"));
  await hub.stop();
  const store = new SqliteStore(dbPath);
  t.after(() => store.close());
  assert.equal(store.confirmDelivery("whatsapp", "default", "!room1:wa", "$two", Date.now())?.outbox.state, "sent");
  assert.equal(store.getOutboxByDraftId(outbox.draftId)?.externalMessageId, "$two");
});

test("a SUCCESS in a different room or account with a colliding id does not reconcile an uncertain send", async (t) => {
  const { hub, stored, pendingCount } = await sendUnconfirmed(t, ["$one"]);
  assert.deepEqual([stored().state, pendingCount()], ["uncertain", 1]);
  hub.ingestInboundEvent({
    kind: "message.delivered", channel: "whatsapp", accountId: "default",
    externalThreadId: "!other-room:wa", externalMessageId: "$one",
  });
  assert.deepEqual([stored().state, pendingCount()], ["uncertain", 1], "another room's id does not count");
  hub.ingestInboundEvent({
    kind: "message.delivered", channel: "whatsapp", accountId: "other-account",
    externalThreadId: "!room1:wa", externalMessageId: "$one",
  });
  assert.deepEqual([stored().state, pendingCount()], ["uncertain", 1], "another account's id does not count");
  hub.ingestInboundEvent(delivered("$one"));
  assert.equal(stored().state, "sent", "the real room and account do count");
});

test("a late confirmation keeps newer inbound messages' unread count", async (t) => {
  const { hub, threadId, stored } = await sendUnconfirmed(t, ["$one"]);
  const laterTs = Date.now() + 60_000;
  hub.ingestInboundEvent(makeInboundMsg({ msgExternalId: "$in1", text: "first new", ts: laterTs }));
  hub.ingestInboundEvent(makeInboundMsg({ msgExternalId: "$in2", text: "second new", ts: laterTs + 1 }));
  const before = hub.store.getThread(threadId)!.unreadCount;
  assert.ok(before >= 2, `expected unread >= 2 before confirmation, got ${before}`);
  hub.ingestInboundEvent(delivered("$one"));
  assert.equal(stored().state, "sent");
  assert.equal(hub.store.getThread(threadId)!.unreadCount, before,
    "unread is preserved across a late confirmation");
});

test("an uncertain send never shows the ids it waits for", async (t) => {
  const { hub, threadId, events, outbox, stored } = await sendUnconfirmed(t, ["$one", "$two"]);
  const { clientRequestId, draftId, textHash } = outbox;
  const retried = await hub.sendMessage({ draftId, textHash, clientRequestId: clientRequestId! });
  assert.deepEqual([retried.deduplicated, retried.outbox.externalMessageId], [true, null]);
  assert.equal(outbox.externalMessageId, null);
  const shown = JSON.stringify([outbox, retried, stored(), hub.getThreadMessages(threadId), events]);
  assert.match(shown, /"uncertain"/);
  assert.doesNotMatch(shown, /\$one|\$two|pendingDelivery|unconfirmedIds/);
});

test("Cloud adapter uncertain failure + Mac Edge queued -> pull -> ack lifecycle", async () => {
  const hub = createMemoryHub({
    config: {
      channels: {
        whatsapp: { enabled: true, allowSends: true, hostAffinity: "cloud" },
        imessage: { enabled: true, allowSends: true, hostAffinity: "mac" },
      },
    },
  });

  const { adapter: flakyWa } = makeFakeCloudAdapter({
    channel: "whatsapp",
    onSend: async () => {
      throw new Error("socket reset after write");
    },
  });
  hub.registerAdapter(flakyWa);
  const waThread = hub.ingestInboundEvent(makeInboundMsg({ channel: "whatsapp" })).thread!;
  const waPrep = await hub.prepareMessage({ threadId: waThread.id, text: "Hello there" });
  const waRes = await hub.sendMessage({
    draftId: waPrep.draftId,
    clientRequestId: randomUUID(),
    textHash: waPrep.textHash,
  });
  assert.equal(waRes.outbox.state, "uncertain");
  assert.match(waRes.outbox.error ?? "", /socket reset/);

  const edgeIngest = hub.ingestEdgeBatch({
    edgeId: "mac-studio",
    channels: [
      {
        channel: "imessage",
        hostAffinity: "mac",
        status: "connected",
        allowSends: true,
        allowGroupSends: false,
        lastSyncAt: Date.now(),
        lastError: null,
        queueDepth: 0,
        capabilities: FULL_CAPS,
      },
    ],
    events: [
      makeInboundMsg({
        channel: "imessage",
        threadExternalId: "+15554443333",
        title: "Sam iMsg",
        participantHandles: ["+15554443333"],
        msgExternalId: "imsg_1",
        text: "Are we still on for 3pm?",
      }),
    ],
  });
  assert.equal(edgeIngest.ingested, 1);
  const health = await hub.health();
  assert.equal(health.macEdgeConnected, true);

  const imThread = hub.listThreads({ channel: "imessage" }).threads[0]!;
  const imPrep = await hub.prepareMessage({ threadId: imThread.id, text: "Yep, see you at 3pm!" });
  const imSend = await hub.sendMessage({
    draftId: imPrep.draftId,
    clientRequestId: randomUUID(),
    textHash: imPrep.textHash,
  });
  assert.equal(imSend.outbox.state, "queued");
  assert.equal(imSend.outbox.targetHost, "mac-edge");

  const pulled = hub.pullEdgeOutbox({ edgeId: "mac-studio", channels: ["imessage"] });
  assert.equal(pulled.items.length, 1);
  assert.equal(pulled.items[0]!.draftId, imPrep.draftId);
  assert.equal(pulled.items[0]!.externalThreadId, "+15554443333");

  const pulledAgain = hub.pullEdgeOutbox({ edgeId: "mac-studio", channels: ["imessage"] });
  assert.equal(pulledAgain.items.length, 0);

  const acked = hub.ackEdgeOutbox({
    edgeId: "mac-studio",
    draftId: imPrep.draftId,
    outcome: "sent",
    externalMessageId: "imsg_sent_99",
    ts: Date.now(),
  });
  assert.equal(acked.outbox.state, "sent");
  assert.equal(acked.outbox.externalMessageId, "imsg_sent_99");

  const msgs = hub.getThreadMessages(imThread.id);
  assert.equal(msgs.messages.length, 2);
  assert.equal(msgs.thread.needsReply, false);
  assert.equal(msgs.thread.lastMessageFromMe, true);
});

test("MediaStore: size & MIME guards + Whisper STT hook", async () => {
  const whisperCalls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    whisperCalls.push(String(input));
    return new Response(JSON.stringify({ text: "Hey Alex, quick voice note" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const hub = createMemoryHub({
    fetchImpl: fakeFetch,
    config: {
      media: { maxAttachmentBytes: 64, whisperUrl: "http://127.0.0.1:9999/transcribe" },
    },
  });

  await assert.rejects(
    () => hub.saveAttachment({ bytes: new Uint8Array(65), name: "big.bin", mime: "application/octet-stream" }),
    (err: unknown) => err instanceof HubError && err.code === "attachment_too_large",
  );

  await assert.rejects(
    () => hub.saveAttachment({ bytes: new Uint8Array([1, 2, 3]), name: "evil.sh", mime: "application/x-sh" }),
    (err: unknown) => err instanceof HubError && err.code === "blocked_mime",
  );

  const saved = await hub.saveAttachment({
    bytes: new Uint8Array([0, 1, 2, 3]),
    name: "voice.ogg",
    mime: "audio/ogg",
  });
  assert.equal(saved.transcriptStatus, "ok");
  assert.equal(saved.transcript, "Hey Alex, quick voice note");
  assert.equal(whisperCalls.length, 1);

  const loaded = await hub.readAttachment(saved.id);
  assert.ok(loaded);
  assert.equal(loaded.bytes.byteLength, 4);
});

test("End-to-end HTTP + SSE via CommsHubClient + auth middleware (Bearer, Tailscale, Cloudflare Access, Edge token)", async () => {
  const hub = createMemoryHub({
    config: {
      server: { insecureTestMode: false },
      auth: {
        bearerToken: "api-secret-token",
        edgeToken: "edge-secret-token",
        tailscaleAllowedLogins: ["alex@example.com"],
        cloudflareAccess: { enabled: true, teamDomain: "team.cloudflareaccess.com", audience: "aud123" },
      },
      channels: {
        whatsapp: { enabled: true, allowSends: true, hostAffinity: "cloud" },
        imessage: { enabled: true, allowSends: true, hostAffinity: "mac" },
      },
    },
  });
  const { adapter, markedRead } = makeFakeCloudAdapter({ channel: "whatsapp" });
  const receipts: string[] = [];
  adapter.sendReadReceipt = async (room, message) => receipts.push(`${room} ${message}`) > 0;
  hub.registerAdapter(adapter);
  hub.upsertContact({
    displayName: "Jane Doe",
    identities: [{ channel: "whatsapp", handle: "+15551234567" }],
  });

  const server = createHubServer(hub, {
    heartbeatMs: 60_000,
    verifyCloudflareJwt: async (jwt) => jwt === "valid-cf-jwt",
  });
  const { baseUrl } = await server.listen(0, "127.0.0.1");

  try {
    const unauthClient = new CommsHubClient({ baseUrl });
    await assert.rejects(
      () => unauthClient.health(),
      (err: unknown) => err instanceof CommsHubApiError && err.status === 401,
    );

    const tsRes = await fetch(`${baseUrl}/api/health`, {
      headers: { "Tailscale-User-Login": "alex@example.com" },
    });
    assert.equal(tsRes.status, 200);

    const cfBad = await fetch(`${baseUrl}/api/health`, {
      headers: { "Cf-Access-Jwt-Assertion": "bad-jwt" },
    });
    assert.equal(cfBad.status, 401);
    const cfOk = await fetch(`${baseUrl}/api/health`, {
      headers: { "Cf-Access-Jwt-Assertion": "valid-cf-jwt" },
    });
    assert.equal(cfOk.status, 200);

    const edgeWrong = await fetch(`${baseUrl}/api/edge/pull`, {
      method: "POST",
      headers: {
        authorization: "Bearer api-secret-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ edgeId: "mac-1" }),
    });
    assert.equal(edgeWrong.status, 401);

    const edgeOk = await fetch(`${baseUrl}/api/edge/pull`, {
      method: "POST",
      headers: {
        authorization: "Bearer edge-secret-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ edgeId: "mac-1" }),
    });
    assert.equal(edgeOk.status, 200);

    const client = new CommsHubClient({ baseUrl, token: "api-secret-token" });
    const ac = new AbortController();
    const sseEvents: CommsHubEvent[] = [];
    const sseReady = new Promise<void>((resolve) => {
      void (async () => {
        try {
          for await (const ev of client.subscribeEvents({ since: 0, signal: ac.signal })) {
            sseEvents.push(ev);
            if (ev.kind === "hello") resolve();
            if (sseEvents.length >= 4) {
              ac.abort();
              break;
            }
          }
        } catch {
          return;
        }
      })();
    });
    await sseReady;

    const { thread } = hub.ingestInboundEvent(
      makeInboundMsg({
        threadExternalId: "!e2e:wa",
        title: "Jane Doe",
        msgExternalId: "e2e_1",
        text: "Hello over HTTP and SSE!",
      }),
    );

    const health = await client.health();
    assert.equal(health.ok, true);
    assert.equal(health.dbMode, "sqlite");

    const listed = await client.listThreads();
    assert.equal(listed.threads.length, 1);
    assert.equal(listed.threads[0]!.id, thread!.id);

    const msgs = await client.getThreadMessages(thread!.id);
    assert.equal(msgs.messages.length, 1);

    const search = await client.search({ q: "HTTP" });
    assert.equal(search.hits.length, 1);

    const contacts = await client.listContacts();
    assert.equal(contacts.contacts.length, 1);

    const readRes = await client.markRead(thread!.id);
    assert.equal(readRes.thread.unreadCount, 0);
    assert.deepEqual(markedRead, ["!e2e:wa"]);
    assert.deepEqual(receipts, []);

    const seen = msgs.messages[0]!.id;
    assert.equal((await client.markSeen(thread!.id, seen)).readReceiptSent, true);
    assert.deepEqual(receipts, ["!e2e:wa e2e_1"]);
    const other = hub.ingestInboundEvent(makeInboundMsg({
      threadExternalId: "!other:wa", msgExternalId: "mine", isFromMe: true, text: "From me",
    }));
    await assert.rejects(client.markSeen(other.thread!.id, seen),
      (err: unknown) => err instanceof CommsHubApiError && err.status === 400);
    const mine = (await client.getThreadMessages(other.thread!.id)).messages[0]!.id;
    assert.equal((await client.markSeen(other.thread!.id, mine)).readReceiptSent, false);
    assert.equal(receipts.length, 1);
    adapter.sendReadReceipt = async () => { throw new Error("bridge offline"); };
    const offline = await client.markSeen(thread!.id, seen);
    assert.deepEqual([offline.readReceiptSent, offline.thread.unreadCount], [false, 0]);

    const patched = await client.updateThread(thread!.id, { muted: true });
    assert.equal(patched.thread.muted, true);

    const upRes = await fetch(`${baseUrl}/api/attachments`, {
      method: "POST",
      headers: {
        authorization: "Bearer api-secret-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "note.txt",
        mime: "text/plain",
        bytesBase64: Buffer.from("hello attachment", "utf8").toString("base64"),
      }),
    });
    assert.equal(upRes.status, 201);
    const upJson = (await upRes.json()) as { attachment: { id: string } };
    const dlRes = await fetch(client.attachmentUrl(upJson.attachment.id), {
      headers: { authorization: "Bearer api-secret-token" },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), "hello attachment");
    assert.equal(dlRes.headers.get("x-content-type-options"), "nosniff");

    const prep = await client.prepareMessage({
      threadId: thread!.id,
      text: "Replying over HTTP API",
    });
    assert.equal(prep.verdict.allow, true);
    const send = await client.sendMessage({
      draftId: prep.draftId,
      clientRequestId: randomUUID(),
      textHash: prep.textHash,
    });
    assert.equal(send.outbox.state, "sent");

    await new Promise((r) => setTimeout(r, 50));
    ac.abort();
    const kinds = new Set(sseEvents.map((e) => e.kind));
    assert.ok(kinds.has("hello"));
    assert.ok(kinds.has("message.created"));
    assert.ok(kinds.has("thread.updated"));
  } finally {
    await server.close();
    await hub.stop();
  }
});

test("Auth middleware fails closed when no auth is configured and insecureTestMode is false", async () => {
  const hub = createMemoryHub({
    config: createDefaultConfig({
      server: { insecureTestMode: false, dbPath: ":memory:", mediaDir: ":memory:" },
    }),
  });
  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0, "127.0.0.1");
  try {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 401);
  } finally {
    await server.close();
    await hub.stop();
  }
});

test("voice policy runs before TTS, then checks TTL, byte integrity, head and concurrent idempotency", async t => {
  let now = 100;
  let calls = 0;
  const hub = createMemoryHub({
    config: {
      channels: { whatsapp: { enabled: true, allowSends: true } },
      policy: { draftTtlMs: 100, doNotContact: ["blocked"] },
    },
    nowFn: () => now,
    tts: { async synthesize() {
      calls++;
      return { bytes: Uint8Array.of(calls, 2, 3), mimeType: "audio/ogg", durationMs: 50, waveform: [1] };
    } },
  });
  t.after(() => hub.stop());
  const { adapter, sentRequests } = makeFakeCloudAdapter();
  hub.registerAdapter(adapter);
  const threadId = hub.ingestInboundEvent(makeInboundMsg()).thread!.id;
  const blocked = hub.ingestInboundEvent(makeInboundMsg({
    title: "blocked", threadExternalId: "blocked", participantHandles: ["blocked"],
  })).thread!.id;
  for (const [id, text, stage] of [
    [blocked, "Hello", "dnc_and_holds"], [threadId, "Pay $10", "money_lock"], [threadId, "Hi — there", "draft_style"],
  ] as const) {
    const draft = await hub.prepareMessage({ threadId: id, text, kind: "voice", profileId: "concise-chat" });
    assert.ok(draft.verdict.findings.some(f => f.stage === stage));
    assert.equal(draft.audioAttachmentId, undefined);
  }
  assert.equal(calls, 0);
  const prepare = async () => ({
    ...await hub.prepareMessage({ threadId, text: "Ready to start", kind: "voice" }),
    clientRequestId: randomUUID(),
  });
  const first = await prepare();
  await assert.rejects(hub.sendMessage({ ...first, audioSha256: undefined }), { code: "audio_hash_mismatch" });
  await assert.rejects(hub.sendMessage({ ...first, threadHeadSeq: -1 }), { code: "stale_preview" });
  now = first.expiresAt;
  await assert.rejects(hub.sendMessage(first), { code: "draft_expired", status: 409 });
  const broken = await prepare();
  const cached = await hub.readAttachment(broken.audioAttachmentId!);
  cached!.bytes[0] = 123;
  await assert.rejects(hub.sendMessage(broken), { code: "audio_hash_mismatch" });
  const stale = await prepare();
  hub.ingestInboundEvent(makeInboundMsg({ ts: 1 }));
  await assert.rejects(hub.sendMessage({ ...stale, confirmations: { raceOk: true } }), { code: "stale_preview" });
  assert.equal(sentRequests.length, 0);
  const fresh = await prepare();
  hub.ingestInboundEvent(makeInboundMsg({ threadExternalId: "other" }));
  const results = await Promise.all([hub.sendMessage(fresh), hub.sendMessage(fresh)]);
  assert.deepEqual(results.map(r => r.deduplicated).sort(), [false, true]);
  assert.equal(sentRequests.length, 1);
  assert.equal(calls, 4);
  assert.deepEqual(sentRequests[0]!.audioBytes, Uint8Array.of(4, 2, 3));
});

test("profile blocks require an audited reason and cannot override other policy stages", async t => {
  const hub = createMemoryHub({ config: { channels: { whatsapp: { enabled: true, allowSends: true } } } });
  t.after(() => hub.stop());
  const { adapter, sentRequests } = makeFakeCloudAdapter();
  hub.registerAdapter(adapter);
  const threadId = hub.ingestInboundEvent(makeInboundMsg()).thread!.id;
  const draft = await hub.prepareMessage({ threadId, text: "Hi — $20", profileId: "concise-chat" });
  assert.equal(draft.styleFindings?.[0]?.code, "em_dash");
  const req = { ...draft, clientRequestId: randomUUID() };
  await assert.rejects(hub.sendMessage({ ...req, confirmations: { moneyOk: true } }), { code: "gate_denied" });
  const overrideStyleReason = "Keep the original wording";
  await assert.rejects(hub.sendMessage({ ...req, overrideStyleReason }), { code: "gate_denied" });
  await hub.sendMessage({ ...req, overrideStyleReason, confirmations: { moneyOk: true } });
  assert.equal(sentRequests.length, 1);
  assert.ok(hub.listGateAudit().some(a => a.phase === "send" && a.allow &&
    a.verdict.findings.some(f => f.details?.overrideStyleReason === overrideStyleReason)));
});

test("inbound audio transcription is searchable, survives replay and leaves other messages untouched", async t => {
  let calls = 0;
  const event = makeInboundMsg({ text: "", msgExternalId: "sample" });
  assert.equal(event.kind, "message.upserted");
  const audio: InboundEvent = { ...event, message: { ...event.message, attachments: [
    { id: "audio", mime: "audio/ogg", transcriptStatus: "pending" },
  ] } };
  const hub = createMemoryHub({
    config: { channels: { whatsapp: { enabled: true } } },
    stt: { async transcribe(bytes) {
      calls++;
      assert.deepEqual(bytes, Uint8Array.of(10, 11));
      return { text: "Transcribed lighthouse" };
    } },
  });
  t.after(() => hub.stop());
  const { adapter } = makeFakeCloudAdapter({ events: [audio] });
  hub.registerAdapter({ ...adapter, async downloadAttachment() {
    return { bytes: Uint8Array.of(10, 11), name: "voice.ogg", mime: "audio/ogg" };
  } });
  hub.ingestInboundEvent(makeInboundMsg({ text: "Separate message" }));
  await hub.syncChannel("whatsapp");
  await hub.syncChannel("whatsapp");
  assert.equal(calls, 1);
  const hits = hub.search({ q: "lighthouse" }).hits;
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.message.attachments[0]?.transcriptStatus, "ok");
  assert.match(hits[0]!.snippet, /lighthouse/);
  assert.equal(hub.search({ q: "Separate" }).hits[0]?.message.attachments.length, 0);
});

test("authenticated client syncs, uploads and persists message mutations with SSE and FTS", async t => {
  const token = randomUUID();
  const hub = createMemoryHub({ config: {
    auth: { bearerToken: token }, server: { insecureTestMode: false },
    channels: { whatsapp: { enabled: true, allowSends: true } },
  } });
  const calls: unknown[] = [];
  const record = async (...args: unknown[]) => { calls.push(args); return { ok: true }; };
  const { adapter } = makeFakeCloudAdapter({ events: [
    makeInboundMsg({ isFromMe: true, text: "initialword", msgExternalId: "m/1" }),
  ] });
  hub.registerAdapter({ ...adapter, react: record, editMessage: record, deleteMessage: record });
  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0);
  t.after(async () => { await server.close(); await hub.stop(); });
  const client = new CommsHubClient({ baseUrl, token });
  await assert.rejects(new CommsHubClient({ baseUrl }).syncNow(), { status: 401 });
  await assert.rejects(client.syncNow({ channel: "missing" }), { status: 404 });
  assert.equal((await client.syncNow()).ingested.whatsapp, 1);
  assert.deepEqual((await client.syncNow({ channel: "whatsapp" })).ingested, { whatsapp: 1 });
  const { id, threadId } = hub.search({ q: "initialword" }).hits[0]!.message;
  const thread = hub.store.getThread(threadId)!;
  const upload = await client.uploadAttachment({ name: "sample.txt", mime: "text/plain", bytesBase64: "YQ==" });
  assert.equal(upload.attachment.size, 1);
  const start = hub.broker.currentSeq;
  await assert.rejects(client.reactMessage(id, { emoji: " " }), { status: 400 });
  await assert.rejects(client.editMessage(id, { text: "" }), { status: 400 });
  await client.reactMessage(id, { emoji: "👍" });
  assert.deepEqual(calls[0], [thread.externalId, "m/1", "👍", { remove: false, accountId: thread.accountId }]);
  assert.equal(hub.store.getMessageById(id)?.reactions[0]?.senderId, "me");
  await client.reactMessage(id, { emoji: "👍", remove: true });
  assert.equal(hub.store.getMessageById(id)?.reactions.length, 0);
  const edited = await client.editMessage(id, { text: "replacementword" });
  assert.equal(edited.message.edits[0]?.text, "initialword");
  assert.equal(hub.search({ q: "initialword" }).hits.length, 0);
  assert.equal(hub.search({ q: "replacementword" }).hits.length, 1);
  assert.equal((await client.deleteMessage(id)).message.deleted, true);
  assert.equal(hub.store.getMessageById(id)?.deleted, true);
  assert.equal(hub.search({ q: "replacementword" }).hits.length, 0);
  assert.equal(hub.broker.replaySince(start).filter(e => e.kind === "message.updated").length, 4);
  assert.equal(calls.length, 4);
});

test("reactions and edits from the channel survive a re-sync and can be taken back by their id", async t => {
  const hub = createMemoryHub({ config: { channels: { whatsapp: { enabled: true, allowSends: true } } } });
  t.after(() => hub.stop());
  const calls: unknown[] = [];
  const { adapter } = makeFakeCloudAdapter();
  let echoFirst = () => {};
  hub.registerAdapter({ ...adapter, react: async (_thread, id, emoji, opts) => {
    calls.push([id, emoji, opts?.remove, opts?.externalReactionId]);
    echoFirst();
    return opts?.remove ? { ok: true } : { ok: true, externalReactionId: calls.length > 1 ? `$mine${calls.length}` : "$mine" };
  } });
  const sent = { ...makeInboundMsg({ isFromMe: true, text: "first", msgExternalId: "m1" }), partial: true };
  assert.equal(sent.kind, "message.upserted");
  const { thread } = hub.ingestInboundEvent(sent);
  const target = { channel: "whatsapp", accountId: thread!.accountId, externalThreadId: thread!.externalId,
    externalMessageId: "m1" } as const;
  const stored = () => hub.getThreadMessages(thread!.id).messages[0]!;
  const ids = () => stored().reactions.map(r => r.externalId);
  const echo = { kind: "message.reaction", ...target,
    reaction: { key: "❤️", emoji: "❤️", sender: "Me", senderId: "me", externalId: "$mine" } } as const;

  hub.ingestInboundEvent({ kind: "message.reaction", ...target,
    reaction: { key: "❤️", emoji: "❤️", sender: "Ada", senderId: "@ada", externalId: "$ada" } });
  await hub.reactMessage(stored().id, { emoji: "❤" });
  assert.equal(hub.ingestInboundEvent(echo).ingested, false);
  await hub.reactMessage(stored().id, { emoji: "❤️" });
  assert.equal(calls.length, 1);
  const second = { kind: "message.edited", ...target, text: "second", ts: 9 } as const;
  const third = { ...second, text: "third", ts: 12 };
  for (const ev of [second, third, sent, second, third]) hub.ingestInboundEvent(ev);
  assert.deepEqual(ids(), ["$ada", "$mine"]);
  assert.equal(stored().text, "third");
  assert.deepEqual(stored().edits.map(e => e.text), ["first", "second"]);

  await hub.reactMessage(stored().id, { emoji: "❤️", remove: true });
  assert.deepEqual(calls[1], ["m1", "❤", true, "$mine"]);
  hub.ingestInboundEvent({ kind: "message.deleted", ...target, externalMessageId: "$ada" });
  assert.deepEqual(ids(), []);
  assert.equal(stored().deleted, false);

  hub.ingestInboundEvent({ kind: "message.reaction", ...target,
    reaction: { key: "👍", emoji: "👍", sender: "Ada", senderId: "@ada", externalId: "$ada2" } });
  for (const emoji of ["👍", "🙏", "👍"]) await hub.reactMessage(stored().id, { emoji });
  assert.deepEqual(calls.slice(2).map(call => (call as unknown[])[1]), ["👍", "🙏", "👍"]);
  assert.deepEqual(stored().reactions.map(r => [r.sender, r.emoji]), [["Ada", "👍"], ["Me", "👍"]]);

  echoFirst = () => hub.ingestInboundEvent({ ...echo,
    reaction: { ...echo.reaction, key: "🎉", emoji: "🎉", externalId: "$mine6" } });
  await hub.reactMessage(stored().id, { emoji: "🎉" });
  assert.deepEqual(stored().reactions.map(r => [r.sender, r.emoji]), [["Ada", "👍"], ["Me", "🎉"]]);
});

test("a sent reply stays in its conversation when the channel files it under a thread of its own", t => {
  const hub = createMemoryHub();
  t.after(() => hub.stop());
  const reply = { channel: "slack", accountId: "acme", isFromMe: true, msgExternalId: "acme:C1:2.0", text: "On it" };
  const { thread } = hub.ingestInboundEvent(makeInboundMsg({ ...reply, threadExternalId: "acme:C1", title: "#eng" }));
  const synced = { ...reply, threadExternalId: "acme:C1:1.0", title: "#eng (thread)" };
  assert.equal(hub.ingestInboundEvent(makeInboundMsg(synced)).thread?.id, thread!.id);
  assert.deepEqual(hub.listThreads({}).threads.map(item => [item.title, item.unreadCount]), [["#eng", 0]]);

  const answer = hub.ingestInboundEvent(makeInboundMsg({ ...synced, isFromMe: false, msgExternalId: "acme:C1:3.0" }));
  assert.equal(answer.thread?.title, "#eng (thread)");
  assert.equal(hub.ingestInboundEvent(makeInboundMsg(synced)).thread?.title, "#eng");
  assert.equal(hub.getThreadMessages(thread!.id).messages.length, 1);
});

test("a sent message is one message whichever of its two ids the hub saves first", t => {
  const mine = { channel: "imessage", isFromMe: true, text: "On my way" };
  const saved = makeInboundMsg({ ...mine, msgExternalId: "guid-1" });
  const unlinked = makeInboundMsg({ ...mine, msgExternalId: "7001", ts: 1_700_000_000_039 });
  const listed = { ...unlinked, sentExternalId: "guid-1" };
  const again = { ...makeInboundMsg({ ...mine, msgExternalId: "7002", ts: 1_700_000_060_000 }), sentExternalId: "guid-2" };
  for (const order of [[saved, listed], [listed, saved], [saved, unlinked, listed]]) {
    const hub = createMemoryHub();
    t.after(() => hub.stop());
    const { thread } = hub.ingestInboundEvent(order[0]!);
    for (const ev of [...order, ...order, again]) hub.ingestInboundEvent(ev);
    assert.deepEqual(hub.getThreadMessages(thread!.id).messages.map(m => [m.externalId, m.ts]),
      [["7001", 1_700_000_000_039], ["7002", 1_700_000_060_000]]);
    assert.equal(hub.search({ q: "way" }).hits.length, 2);
  }
});

test("once a send is reported as sent, later reports leave the message and its state alone", async t => {
  let now = 1_760_000_000_000;
  const hub = createMemoryHub({ nowFn: () => now, config: { channels: { imessage: { enabled: true, allowSends: true } } } });
  t.after(() => hub.stop());
  const { thread } = hub.ingestInboundEvent(makeInboundMsg({ channel: "imessage" }));
  const { draftId, textHash } = await hub.prepareMessage({ threadId: thread!.id, text: "On my way" });
  await hub.sendMessage({ draftId, textHash, clientRequestId: randomUUID() });
  hub.pullEdgeOutbox({ edgeId: "mac-edge" });
  const report = (over: object = {}) =>
    hub.ackEdgeOutbox({ edgeId: "mac-edge", draftId, outcome: "sent", externalMessageId: "sent-1", ...over }).outbox;
  const mine = () => hub.getThreadMessages(thread!.id).messages.filter(m => m.isFromMe);
  const first = report();
  const [message] = mine();
  hub.store.applyMessageEdit(message!.id, "Almost there", now);
  hub.store.updateMessageReaction(message!.id, { key: "👍", sender: "Ana" }, false);
  const edited = mine();
  now += 86_400_000;
  for (const over of [{}, { externalMessageId: null }, { outcome: "failed_before_send", error: "offline" }, { outcome: "uncertain" }]) {
    assert.deepEqual(report(over), first);
  }
  assert.deepEqual(mine(), edited);
  assert.deepEqual([edited.length, edited[0]!.text, edited[0]!.reactions.length], [1, "Almost there", 1]);
  assert.equal(hub.search({ q: "almost" }).hits.length, 1);
});

test("a sent message that could not be stored is stored and announced once, when it is reported again", async t => {
  const hub = createMemoryHub({ config: { channels: { imessage: { enabled: true, allowSends: true } } } });
  t.after(() => hub.stop());
  const { thread } = hub.ingestInboundEvent(makeInboundMsg({ channel: "imessage" }));
  const { draftId, textHash } = await hub.prepareMessage({ threadId: thread!.id, text: "On my way" });
  await hub.sendMessage({ draftId, textHash, clientRequestId: randomUUID() });
  hub.pullEdgeOutbox({ edgeId: "mac-edge" });
  const events: CommsHubEvent[] = [];
  hub.broker.subscribe(undefined, (event) => events.push(event));
  const announced = () => events.flatMap(event => event.kind === "message.created" ? [event.message.externalId] : []);
  const mine = () => hub.getThreadMessages(thread!.id).messages.filter(m => m.isFromMe).map(m => m.externalId);
  const db = (hub.store as unknown as { db: import("node:sqlite").DatabaseSync }).db;
  const report = () => hub.ackEdgeOutbox({ edgeId: "mac-edge", draftId, outcome: "sent", externalMessageId: "sent-1" });

  db.exec("CREATE TRIGGER disk_full BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  assert.throws(report, /disk full/);
  assert.deepEqual([hub.store.getOutboxByDraftId(draftId)!.state, mine(), announced()], ["sent", [], []]);
  db.exec("DROP TRIGGER disk_full");
  assert.equal(report().outbox.state, "sent");
  report();
  assert.deepEqual([mine(), announced()], [["sent-1"], ["sent-1"]]);
  assert.equal(events.filter(event => event.kind === "outbox.updated").length, 1);
});

test("a sent message never gets a later date than its real one, also when the channel reports none", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_760_000_000_000 });
  const wait = (ms: number) => t.mock.timers.tick(ms);
  const send = { enabled: true, allowSends: true };
  const hub = createMemoryHub({ config: { channels: { whatsapp: send, imessage: send } } });
  t.after(() => hub.stop());
  const mine = (channel: string, id: string, ts: number) => makeInboundMsg({ channel, isFromMe: true, msgExternalId: id, text: id, ts });
  const { adapter } = makeFakeCloudAdapter({ onSend: ({ text }) => {
    if (text === "synced first") hub.ingestInboundEvent(mine("whatsapp", text, Date.now() + 1_000));
    wait(30_000);
    return { outcome: "sent", externalMessageId: text };
  } });
  hub.registerAdapter(adapter);
  const start = async (channel: string, text: string) => {
    const { thread } = hub.ingestInboundEvent(makeInboundMsg({ channel, ts: Date.now() - 1_000 }));
    const preparedAt = Date.now();
    const { draftId, textHash } = await hub.prepareMessage({ threadId: thread!.id, text });
    wait(5_000);
    const sentAt = Date.now();
    await hub.sendMessage({ draftId, textHash, clientRequestId: randomUUID(), confirmations: { resendOk: true, raceOk: true } });
    const stored = () => hub.getThreadMessages(thread!.id).messages.filter(m => m.text === text).map(m => m.ts);
    return { draftId, preparedAt, sentAt, stored };
  };

  const synced = await start("whatsapp", "synced first");
  assert.deepEqual(synced.stored(), [synced.sentAt + 1_000]);
  const unsynced = await start("whatsapp", "not synced yet");
  assert.deepEqual(unsynced.stored(), [unsynced.sentAt]);

  const claim = async (text: string) => {
    const sent = await start("imessage", text);
    wait(5_000);
    const claimedAt = Date.now();
    assert.equal(hub.pullEdgeOutbox({ edgeId: "mac-edge" }).items.length, 1);
    wait(5_000);
    const report = (outcome: "sent" | "uncertain", over: object = {}) =>
      hub.ackEdgeOutbox({ edgeId: "mac-edge", draftId: sent.draftId, outcome, externalMessageId: text, ...over });
    return { ...sent, claimedAt, report };
  };
  const undated = await claim("no date");
  undated.report("sent");
  assert.deepEqual(undated.stored(), [undated.claimedAt]);

  const unclear = await claim("unclear at first");
  unclear.report("uncertain");
  wait(60_000);
  unclear.report("sent");
  assert.deepEqual(unclear.stored(), [unclear.preparedAt]);

  // The Mac lists a message under a row number, and reports the send under another id.
  const listed = await claim("listed first");
  const { message } = mine("imessage", "7001", listed.claimedAt + 10) as Extract<InboundEvent, { kind: "message.upserted" }>;
  const stored = hub.ingestInboundEvent({
    ...makeInboundMsg({ channel: "imessage" }), message: { ...message, text: "listed first" }, sentExternalId: "listed first",
  } as InboundEvent);
  const id = hub.getThreadMessages(stored.thread!.id).messages.find(m => m.externalId === "7001")!.id;
  hub.store.applyMessageEdit(id, "Edited since", Date.now());
  listed.report("sent", { ts: Date.now() });
  assert.deepEqual(listed.stored(), []);
  assert.deepEqual([hub.store.getMessageById(id)?.text, hub.store.getMessageById(id)?.ts], ["Edited since", listed.claimedAt + 10]);
});

test("after a transaction that could not be committed, the next one still works as one", t => {
  const store = new SqliteStore(":memory:");
  t.after(() => store.close());
  const db = (store as unknown as { db: import("node:sqlite").DatabaseSync }).db;
  db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES notes(id) DEFERRABLE INITIALLY DEFERRED)");
  const add = (id: number, parent: number | null) => db.prepare("INSERT INTO notes VALUES (?, ?)").run(id, parent);
  assert.throws(() => store.inTransaction(() => add(1, 99)), /FOREIGN KEY/);
  assert.throws(() => store.inTransaction(() => {
    add(2, null);
    throw new Error("stop");
  }), /stop/);
  // SQLite can end a transaction itself, for example on a full disk. The first error must still be the one reported.
  assert.throws(() => store.inTransaction(() => {
    db.exec("ROLLBACK");
    throw new Error("disk full");
  }), /disk full/);
  store.inTransaction(() => store.inTransaction(() => add(3, null)));
  assert.deepEqual(db.prepare("SELECT id FROM notes").all().map(row => row.id), [3]);
});

test("message endpoints reject disabled sends, groups, non-authors and unsupported operations", async t => {
  for (const mode of ["disabled", "group", "other", "unsupported", "failure"]) {
    const hub = createMemoryHub({ config: {
      channels: { whatsapp: { enabled: true, allowSends: mode !== "disabled", allowGroupSends: false } },
    } });
    let calls = 0;
    const reject = async () => { calls++; return { ok: false, error: "rejected" }; };
    const { adapter } = makeFakeCloudAdapter();
    hub.registerAdapter(mode === "unsupported" ? adapter : { ...adapter, react: reject, editMessage: reject, deleteMessage: reject });
    const { thread } = hub.ingestInboundEvent(makeInboundMsg({ isFromMe: mode !== "other", isGroup: mode === "group" }));
    const { id } = hub.getThreadMessages(thread!.id).messages[0]!;
    const server = createHubServer(hub);
    const { baseUrl } = await server.listen(0);
    t.after(async () => { await server.close(); await hub.stop(); });
    const client = new CommsHubClient({ baseUrl });
    const status = mode === "unsupported" ? 501 : mode === "failure" ? 502 : 403;
    if (mode !== "other") await assert.rejects(client.reactMessage(id, { emoji: "👍" }), { status });
    await assert.rejects(client.editMessage(id, { text: "changed" }), { status });
    await assert.rejects(client.deleteMessage(id), { status });
    assert.equal(calls, mode === "failure" ? 3 : 0);
    assert.equal(hub.store.getMessageById(id)?.deleted, false);
  }
});

test("full sync starts enabled cloud adapters together and skips webhook channels", async t => {
  const hub = createMemoryHub({ config: { channels: {
    slack: { enabled: true }, whatsapp: { enabled: true }, gmail: { enabled: true, mode: "webhook" },
  } } });
  t.after(() => hub.stop());
  const started: string[] = [];
  for (const channel of ["slack", "whatsapp", "gmail"]) {
    const { adapter } = makeFakeCloudAdapter({ channel });
    hub.registerAdapter({ ...adapter, async *syncSince() {
      started.push(channel);
      yield makeInboundMsg({ channel });
    } });
  }
  const done = hub.syncAll();
  assert.deepEqual(started.sort(), ["slack", "whatsapp"]);
  await done;
});

test("race approval only covers the head shown by prepare and failed queued sends remain inspectable", async t => {
  const hub = createMemoryHub({ config: { channels: { imessage: { enabled: true, allowSends: true } } } });
  t.after(() => hub.stop());
  const receive = (id: number) => hub.ingestInboundEvent(makeInboundMsg({
    channel: "imessage", msgExternalId: "incoming-" + id, ts: Date.now() + id * 1000,
  }));
  const threadId = receive(1).thread!.id;
  const sinceMessageId = hub.getThreadMessages(threadId).messages[0]!.id;
  const prepare = () => hub.prepareMessage({ threadId, sinceMessageId, text: "On my way" });
  const send = ({ draftId, textHash }: Awaited<ReturnType<typeof prepare>>) =>
    hub.sendMessage({ draftId, textHash, clientRequestId: randomUUID(), confirmations: { raceOk: true } });
  receive(2);
  const draft = await prepare();
  assert.ok(draft.verdict.requiredConfirmations.includes("raceOk"));
  receive(3);
  await assert.rejects(send(draft), { code: "stale_preview" });
  const { outbox } = await send(await prepare());
  assert.equal(outbox.state, "queued");
  hub.pullEdgeOutbox({ edgeId: "mac-edge" });
  hub.ackEdgeOutbox({ edgeId: "mac-edge", draftId: outbox.draftId, outcome: "failed_before_send", error: "Offline" });
  const page = hub.getThreadMessages(threadId);
  assert.equal(page.deliveryFailures?.[0]?.draftId, outbox.draftId);
  assert.equal(page.deliveryFailures?.[0]?.error, "Offline");
  assert.ok(!page.pendingOutbox.some(o => o.draftId === outbox.draftId));
});
