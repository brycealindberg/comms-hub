import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  CommsHubApiError, CommsHubClient, MSGSCHEMA_VERSION,
  type AdapterCapabilities, type AdapterHealth, type AdapterSendRequest, type AdapterSendResult, type ChannelAdapter,
  type InboundEvent, type PrepareNewChatResponse,
} from "@comms-hub/contracts";
import { createHubServer, createMemoryHub, HubError, SqliteStore, type CommsHubConfigInput } from "../src/index.ts";

const ADA = "+15550100001";
const BEA = "+15550100002";
const NOW = 1_790_000_000_000;
const jid = (number: string) => `${number.slice(1)}@s.whatsapp.net`;

const CAPS: AdapterCapabilities = {
  reply: true, react: false, edit: false, delete: false, markRead: false, attachments: true, voiceNotes: true,
  subject: false, threads: true, realtime: false, groupSend: false,
};

const ACCOUNTS: Record<string, { caps?: Partial<AdapterCapabilities>; details?: AdapterHealth["details"] }> = {
  whatsapp: { caps: { startChats: true }, details: { accountId: "default" } },
  gmail: {
    caps: { startChats: true, subject: true },
    details: { accounts: [{ accountId: "me@hub.example", email: "me@hub.example", status: "connected" }] },
  },
  slack: {}, upwork: {}, instagram: {},
};

function health(channel: string, over: Partial<AdapterHealth> = {}): AdapterHealth {
  return {
    channel, hostAffinity: "cloud", status: "connected", allowSends: true, allowGroupSends: false, lastSyncAt: NOW,
    lastError: null, queueDepth: 0, capabilities: { ...CAPS, ...ACCOUNTS[channel]?.caps },
    details: ACCOUNTS[channel]?.details, ...over,
  };
}

const MAC = health("imessage", {
  hostAffinity: "mac", capabilities: { ...CAPS, startChats: true }, details: { accountId: "mac-local" },
});

async function setup(t: TestContext, opts: {
  policy?: CommsHubConfigInput["policy"];
  off?: string[];
  onSend?: (req: AdapterSendRequest) => Promise<AdapterSendResult> | AdapterSendResult;
} = {}) {
  const clock = { now: NOW };
  const channels = ["whatsapp", "gmail", "imessage", "slack", "upwork", "instagram"];
  const hub = createMemoryHub({
    nowFn: () => clock.now,
    config: {
      policy: opts.policy,
      channels: Object.fromEntries(channels.map((c) =>
        [c, { enabled: true, allowSends: !opts.off?.includes(c), allowGroupSends: false }])),
    },
  });
  t.after(() => hub.stop());
  const sent: AdapterSendRequest[] = [];
  for (const channel of Object.keys(ACCOUNTS)) {
    const adapter: ChannelAdapter = {
      manifest: {
        id: channel, displayName: channel, hostAffinity: "cloud", version: "0.1.0",
        capabilities: health(channel).capabilities,
      },
      health: async () => health(channel),
      async *syncSince() {},
      fetchThreadHistory: async (externalId) => ({
        schema: MSGSCHEMA_VERSION, channel, thread: { externalId, title: externalId, isGroup: false }, messages: [],
        count: 0, complete: true, truncated: false, more: null,
      }),
      async send(req) {
        sent.push(req);
        return opts.onSend ? opts.onSend(req) : { outcome: "sent", externalMessageId: "$first", ts: clock.now };
      },
    };
    hub.registerAdapter(adapter);
    await hub.syncChannel(channel);
  }
  hub.ingestEdgeBatch({ edgeId: "mac-1", channels: [MAC], events: [] });
  const contact = (id: string, displayName: string, identities: Record<string, string>, extra = {}) =>
    hub.upsertContact({
      id, displayName, identities: Object.entries(identities).map(([channel, handle]) => ({ channel, handle })), ...extra,
    });
  const confirm = (draft: PrepareNewChatResponse, more = {}, clientRequestId: string = randomUUID()) => hub.sendMessage({
    draftId: draft.draftId, textHash: draft.textHash, clientRequestId,
    confirmations: { newChatTo: draft.address, ...more },
  });
  return { hub, sent, clock, contact, confirm };
}

function message(channel: string, handle: string, over: {
  room?: string; id?: string; fromMe?: boolean; ts?: number; text?: string; name?: string; handles?: string[];
  accountId?: string;
} = {}): InboundEvent {
  const accountId = over.accountId ?? (channel === "gmail" ? "me@hub.example" : channel === "imessage" ? "mac-local" : "default");
  const sender = over.fromMe ? "Me" : over.name ?? handle;
  return {
    kind: "message.upserted", channel, accountId,
    thread: {
      externalId: over.room ?? handle, accountId, title: over.name ?? handle, isGroup: false,
      participantHandles: over.handles ?? [handle],
    },
    message: {
      channel, externalId: over.id ?? randomUUID(), sender, senderId: over.fromMe ? "me" : handle,
      isFromMe: over.fromMe ?? false, ts: over.ts ?? NOW + 1_000, text: over.text ?? "Hello",
      edits: [], deleted: false, reactions: [], attachments: [], truncated: false,
    },
  };
}

const failsWith = (code: string, confirmation?: string) => (err: unknown) => {
  assert.ok(err instanceof HubError, String(err));
  assert.equal(err.code, code, err.message);
  if (confirmation) {
    const verdict = err.details?.verdict as { requiredConfirmations: string[] };
    assert.ok(verdict.requiredConfirmations.includes(confirmation), JSON.stringify(verdict.requiredConfirmations));
  }
  return true;
};

test("lists every channel for a contact, with the account and address or a plain reason, and creates nothing", async (t) => {
  const { hub, contact, sent } = await setup(t);
  contact("c-ada", "Ada", {
    whatsapp: ADA, gmail: "Ada@Example.test", imessage: "0491 570 006", slack: "U0ADA0001", upwork: "ada", instagram: "ada",
  });
  const byChannel = Object.fromEntries(hub.newChatOptions({ contactId: "c-ada" }).options.map((o) => [o.channel, o]));
  assert.deepEqual(byChannel.whatsapp, {
    channel: "whatsapp", available: true, reason: null, address: ADA, accountId: "default",
  });
  assert.deepEqual(byChannel.gmail, {
    channel: "gmail", available: true, reason: null, address: "ada@example.test", accountId: "me@hub.example",
    accountLabel: "me@hub.example",
  });
  for (const [channel, reason] of [
    ["imessage", /country code/], ["slack", /already exists/], ["upwork", /Upwork opened/], ["instagram", /write first/],
  ] as const) {
    assert.equal(byChannel[channel]?.available, false, channel);
    assert.match(byChannel[channel]?.reason ?? "", reason);
    await assert.rejects(hub.prepareNewChat({ channel, contactId: "c-ada", text: "Hi" }), failsWith("new_chat_unavailable"));
  }
  assert.equal(hub.listThreads().threads.length, 0);
  assert.equal(sent.length, 0);

  hub.ingestEdgeBatch({
    edgeId: "mac-1", events: [], channels: [{ ...MAC, capabilities: CAPS }],
  });
  const old = hub.newChatOptions({ address: ADA }).options.find((o) => o.channel === "imessage");
  assert.match(old?.reason ?? "", /Update the Mac worker/);
});

test("a first message leaves once, and only after the exact address is confirmed, also in report mode", async (t) => {
  const { hub, sent } = await setup(t, { policy: { mode: "report" } });
  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0);
  t.after(() => server.close());
  const client = new CommsHubClient({ baseUrl });
  const { options } = await client.listNewChatOptions({ address: ADA });
  assert.ok(options.find((o) => o.channel === "whatsapp")?.available);
  const draft = await client.prepareNewChat({ channel: "whatsapp", address: "+1 (555) 010-0001", text: "Hi Ada" });
  assert.deepEqual([draft.newChat, draft.address, draft.accountId], [true, ADA, "default"]);
  assert.equal(hub.listThreads().threads.length, 0);

  const clientRequestId = randomUUID();
  const send = (newChatTo?: string) => client.sendMessage({
    draftId: draft.draftId, textHash: draft.textHash, clientRequestId, ...(newChatTo && { confirmations: { newChatTo } }),
  });
  for (const wrong of [undefined, BEA]) {
    await assert.rejects(send(wrong), (err) => err instanceof CommsHubApiError && err.code === "gate_denied");
  }
  assert.equal(sent.length, 0);

  assert.equal((await send(ADA)).outbox.state, "sent");
  assert.equal((await send(ADA)).deduplicated, true);
  assert.deepEqual(sent.map((r) => [r.externalThreadId, r.text]), [[jid(ADA), "Hi Ada"]]);
  const again = await client.prepareNewChat({ channel: "whatsapp", address: ADA, text: "One more thing" });
  assert.deepEqual([again.newChat, again.threadId], [false, draft.threadId]);
});

test("an existing one-to-one chat with the address is reused, and only that one", async (t) => {
  const { hub, contact } = await setup(t);
  contact("c-ada", "Ada", { whatsapp: ADA, gmail: "ada@example.test", slack: "U0ADA0001" });
  hub.ingestInboundEvent(message("whatsapp", BEA, { room: "!bea", ts: NOW + 9_000 }));
  const room = hub.ingestInboundEvent(message("whatsapp", ADA, { room: "!ada" })).thread!;
  const dm = hub.ingestInboundEvent(message("slack", "U0ADA0001", { room: "D0ADA0001" })).thread!;
  hub.ingestInboundEvent(message("gmail", "ada@example.test", {
    room: "with-bea", ts: NOW + 9_000, handles: ["ada@example.test", "bea@example.test"],
  }));
  const wa = await hub.prepareNewChat({ channel: "whatsapp", contactId: "c-ada", text: "Hi" });
  assert.deepEqual([wa.newChat, wa.threadId], [false, room.id]);
  const slack = await hub.prepareNewChat({ channel: "slack", contactId: "c-ada", text: "Hi" });
  assert.deepEqual([slack.newChat, slack.threadId], [false, dm.id]);

  const mail = { channel: "gmail", contactId: "c-ada", text: "Hi" };
  await assert.rejects(hub.prepareNewChat(mail), failsWith("subject_required"));
  assert.equal((await hub.prepareNewChat({ ...mail, subject: "Hello" })).newChat, true);
  const mine = hub.ingestInboundEvent(message("gmail", "ada@example.test", { room: "alone" })).thread!;
  assert.equal((await hub.prepareNewChat(mail)).threadId, mine.id);
});

test("a blocked person, channel or account creates and sends nothing", async (t) => {
  const { hub, contact, confirm, sent } = await setup(t, { off: ["gmail"], policy: { firstMessagesPerDay: 1 } });
  contact("c-dnc", "Dana", { whatsapp: BEA }, { doNotContact: true });
  const refused = async (req: Parameters<typeof hub.prepareNewChat>[0]) => {
    await assert.rejects(hub.prepareNewChat({ subject: "Hi", ...req }), failsWith("new_chat_unavailable"));
  };
  await refused({ channel: "whatsapp", contactId: "c-dnc", text: "Hi" });
  await refused({ channel: "whatsapp", address: BEA, text: "Hi" });
  await refused({ channel: "gmail", address: "ada@example.test", text: "Hi" });
  await refused({ channel: "whatsapp", address: ADA, accountId: "other", text: "Hi" });
  assert.equal(hub.store.getThreadByExternal("whatsapp", "default", jid(BEA)), null);
  assert.equal(hub.store.getThreadByExternal("gmail", "me@hub.example", "ada@example.test"), null);

  const late = await hub.prepareNewChat({ channel: "whatsapp", address: "+15550100003", text: "Hi" });
  await confirm(await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi" }));
  await assert.rejects(confirm(late), failsWith("gate_denied"));
  await refused({ channel: "whatsapp", address: "+15550100004", text: "Hi" });
  assert.equal(sent.length, 1);
});

test("a first message that waits for the Mac keeps counting until it leaves", async (t) => {
  const { hub, confirm, clock } = await setup(t, { policy: { firstMessagesPerDay: 1 } });
  await confirm(await hub.prepareNewChat({ channel: "imessage", address: ADA, text: "Hi" }));
  clock.now += 25 * 3_600_000;
  hub.ingestEdgeBatch({ edgeId: "mac-1", channels: [{ ...MAC, lastSyncAt: clock.now }], events: [] });
  const reason = () => hub.newChatOptions({ address: BEA }).options.find((o) => o.channel === "imessage")?.reason;
  assert.match(reason() ?? "", /limit 1/);
  const [item] = hub.pullEdgeOutbox({ edgeId: "mac-1", channels: ["imessage"] }).items;
  hub.ackEdgeOutbox({ edgeId: "mac-1", draftId: item!.draftId, outcome: "sent", externalMessageId: "im-1" });
  clock.now += 25 * 3_600_000;
  hub.ingestEdgeBatch({ edgeId: "mac-1", channels: [{ ...MAC, lastSyncAt: clock.now }], events: [] });
  assert.equal(reason(), null);
});

test("the chat the provider reports joins the prepared one, whatever it says first", async (t) => {
  const cases: Record<string, { result: AdapterSendResult; report: InboundEvent; messages: number }> = {
    "id in the send result": {
      result: { outcome: "sent", externalMessageId: "$first", externalThreadId: "!ada", recipientIds: ["1@lid"], ts: NOW },
      report: message("whatsapp", "1@lid", { room: "!ada" }), messages: 2,
    },
    "same number": {
      result: { outcome: "sent", externalMessageId: "$other", ts: NOW },
      report: message("whatsapp", ADA, { room: "!ada" }), messages: 2,
    },
    "same message": {
      result: { outcome: "sent", externalMessageId: "$first", recipientIds: ["1@lid"], ts: NOW },
      report: message("whatsapp", "1@lid", { room: "!ada", id: "$first", fromMe: true }), messages: 1,
    },
    "reply before the send is known": {
      result: { outcome: "uncertain", error: "no answer" },
      report: message("whatsapp", ADA, { room: "!ada" }), messages: 1,
    },
  };
  for (const [name, { result, report, messages }] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const { hub, confirm } = await setup(t, { onSend: () => result });
      const other = await hub.prepareNewChat({ channel: "whatsapp", address: BEA, text: "Hi Bea" });
      const draft = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi Ada" });
      await confirm(draft);
      hub.ingestInboundEvent(report);
      const { threads } = hub.listThreads();
      assert.deepEqual(threads.map((x) => [x.id, x.externalId]), [[draft.threadId, "!ada"]]);
      assert.equal(hub.getThreadMessages(draft.threadId).messages.length, messages);
      assert.equal(hub.store.getThread(other.threadId)?.externalId, jid(BEA));
    });
  }
});

test("a chat the hub already had under another id takes over the prepared one, and the old id still opens it", async (t) => {
  const { hub, confirm } = await setup(t, {
    onSend: () => ({ outcome: "sent", externalMessageId: "$first", externalThreadId: "!hidden", recipientIds: ["1@lid"], ts: NOW + 5_000 }),
  });
  const known = hub.ingestInboundEvent(message("whatsapp", "1@lid", { room: "!hidden", text: "Old" })).thread!;
  const bystander = hub.ingestInboundEvent(message("whatsapp", BEA, { room: "!bea" })).thread!;
  const draft = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi Ada" });
  assert.equal(draft.newChat, true);
  await confirm(draft);
  assert.deepEqual(new Set(hub.listThreads().threads.map((x) => x.id)), new Set([known.id, bystander.id]));
  const opened = hub.getThreadMessages(draft.threadId);
  assert.equal(opened.thread.id, known.id);
  assert.deepEqual(opened.messages.map((m) => m.text), ["Old", "Hi Ada"]);
  assert.equal(hub.getThreadMessages(bystander.id).messages.length, 1);
  assert.deepEqual(hub.search({ q: "Ada" }).hits.map((h) => h.message.threadId), [known.id]);
  const next = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "One more thing" });
  assert.deepEqual([next.newChat, next.threadId], [false, known.id]);
});

test("a first message that the channel confirms late joins the chat it opened", async (t) => {
  const { hub, confirm } = await setup(t, {
    onSend: () => ({ outcome: "uncertain", error: "no answer", pendingDelivery: {
      unconfirmedIds: ["$first"], externalMessageId: "$first", externalThreadId: "!hidden", recipientIds: ["1@lid"],
    } }),
  });
  const known = hub.ingestInboundEvent(message("whatsapp", "1@lid", { room: "!hidden", text: "Old" })).thread!;
  const draft = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi Ada" });
  assert.equal((await confirm(draft)).outbox.state, "uncertain");
  // A SUCCESS in some other room with the same event id must not reconcile the new-chat send.
  hub.ingestInboundEvent({
    kind: "message.delivered", channel: "whatsapp", accountId: "default",
    externalThreadId: "!elsewhere", externalMessageId: "$first",
  });
  assert.equal(hub.store.getOutboxByDraftId(draft.draftId)?.state, "uncertain",
    "another room with the same id does not count");
  const { thread } = hub.ingestInboundEvent({
    kind: "message.delivered", channel: "whatsapp", accountId: "default", externalThreadId: "!hidden", externalMessageId: "$first",
  });
  assert.deepEqual([thread?.id, thread?.pendingOutboxCount], [known.id, 0]);
  assert.deepEqual(hub.getThreadMessages(draft.threadId).messages.map((m) => m.text), ["Hi Ada", "Old"]);
});

test("a first message never joins a group or a chat that holds someone else's address", async (t) => {
  const bea = message("whatsapp", BEA, { room: "!bea", text: "Bea's chat" });
  const inGroup = (event: InboundEvent): InboundEvent =>
    event.kind === "message.upserted" ? { ...event, thread: { ...event.thread, isGroup: true } } : event;
  const mine = { room: "!bea", id: "$first", fromMe: true, text: "Hi Ada" };
  const LOOKALIKE = `+44${ADA.slice(2)}`;
  const cases: Record<string, { had?: InboundEvent; sentTo?: string; vouches?: string[]; report?: InboundEvent }> = {
    "id in the send result": { had: bea, sentTo: "!bea" },
    "id in the send result, and the channel says that number is the same person": {
      had: bea, sentTo: "!bea", vouches: [ADA, BEA],
    },
    "id in the send result, a number with the same last digits": {
      had: message("whatsapp", LOOKALIKE, { room: "!bea" }), sentTo: "!bea",
    },
    "id in the send result, only the sender is known": {
      had: message("whatsapp", BEA, { room: "!bea", handles: ["1@lid"] }), sentTo: "!bea",
    },
    "id in the send result, a group": {
      had: inGroup(message("whatsapp", "1@lid", { room: "!bea", handles: ["1@lid", ADA] })), sentTo: "!bea",
    },
    "same message": { had: bea, report: message("whatsapp", BEA, mine) },
    "same message, hidden id in the report": { had: bea, report: message("whatsapp", "1@lid", mine) },
    "same message, a chat the hub did not have": { report: message("whatsapp", BEA, mine) },
    "same message, a group": { report: inGroup(message("whatsapp", "1@lid", mine)) },
    "same number": { had: bea, report: message("whatsapp", ADA, { room: "!bea" }) },
    "same message, a group that lists only the person": { report: inGroup(message("whatsapp", ADA, mine)) },
    "id in the send result, a chat named after another number": {
      had: message("whatsapp", "1@lid", { room: "!bea", name: BEA }), sentTo: "!bea", vouches: ["1@lid"],
    },
  };
  for (const [name, { had, sentTo, vouches, report }] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const log = t.mock.method(console, "error", () => {});
      const { hub, contact, confirm, sent } = await setup(t, {
        onSend: () => ({ outcome: "sent", externalMessageId: `$${sent.length === 1 ? "first" : sent.length}`, externalThreadId: sentTo, recipientIds: vouches, ts: NOW }),
      });
      contact("c-ada", "Ada", { whatsapp: ADA });
      const other = had && hub.ingestInboundEvent(had).thread!;
      const first = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi Ada" });
      const second = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hello Ada, a question" });
      await confirm(first);
      // A channel repeats its reports on every sync.
      for (const event of report ? [report, report] : []) hub.ingestInboundEvent(event);

      assert.equal(hub.store.getThread(first.threadId)?.externalId, jid(ADA));
      assert.deepEqual(hub.getThreadMessages(first.threadId).messages.map((m) => m.text), ["Hi Ada"]);
      assert.equal(hub.store.getOutboxByDraftId(second.draftId)?.threadId, first.threadId);
      if (other) {
        assert.deepEqual(hub.store.getThread(other.id)?.participantHandles, other.participantHandles);
        assert.ok(hub.getThreadMessages(other.id).messages.every((m) => !m.isFromMe));
      } else {
        assert.equal(hub.store.getThreadByExternal("whatsapp", "default", "!bea"), null);
      }
      await assert.rejects(confirm(second, { raceOk: true }), failsWith("gate_denied", "resendOk"));

      const next = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "One more thing" });
      assert.equal(next.threadId, first.threadId);
      await confirm(next);
      assert.deepEqual(sent.map((r) => r.externalThreadId), [jid(ADA), jid(ADA)]);

      const lines = log.mock.calls.map((call) => call.arguments.join(" "));
      assert.equal(lines.length, 1, lines.join("\n"));
      assert.match(lines[0]!, /whatsapp reported a new chat/);
      assert.doesNotMatch(lines[0]!, /5550100|Ada|Bea|!bea/);
    });
  }
});

const MINE = "+15550100009";
const HIDDEN = "1@lid";
/** Each step is what the channel says about who is in the chat. `stays`: apart from the first step, or stopped after a join. */
const PEOPLE: Record<string, { steps: string[][]; confirmed?: boolean; joins: boolean; sendsAfterJoin: boolean }> = {
  "only A": { steps: [[ADA]], joins: true, sendsAfterJoin: true },
  "A and the user's own address": { steps: [[ADA, MINE]], joins: true, sendsAfterJoin: true },
  "A and B": { steps: [[ADA, BEA]], joins: false, sendsAfterJoin: false },
  "only B": { steps: [[BEA]], joins: false, sendsAfterJoin: false },
  "only a hidden id": { steps: [[HIDDEN]], joins: false, sendsAfterJoin: false },
  "only a hidden id, confirmed": { steps: [[HIDDEN]], confirmed: true, joins: true, sendsAfterJoin: true },
  "a hidden id, then A": { steps: [[HIDDEN], [HIDDEN, ADA]], joins: false, sendsAfterJoin: false },
  "a confirmed hidden id, then A": { steps: [[HIDDEN], [HIDDEN, ADA]], confirmed: true, joins: true, sendsAfterJoin: true },
  "a hidden id, then A and B": { steps: [[HIDDEN], [HIDDEN, ADA, BEA]], joins: false, sendsAfterJoin: false },
  "a confirmed hidden id, then A and B": {
    steps: [[HIDDEN], [HIDDEN, ADA, BEA]], confirmed: true, joins: true, sendsAfterJoin: false,
  },
  "an empty list": { steps: [[]], joins: false, sendsAfterJoin: true },
};

test("a first chat is tied to a channel's chat only while it holds nobody but that person, at every way in", async (t) => {
  for (const entry of ["reported chat", "send result", "participant update"] as const) {
    for (const [name, row] of Object.entries(PEOPLE)) {
      await t.test(`${entry}: ${name}`, async (t) => {
        t.mock.method(console, "error", () => {});
        const { hub, confirm, sent } = await setup(t, {
          onSend: () => ({
            outcome: "sent", externalMessageId: sent.length === 1 ? "$first" : `$${sent.length}`, ts: NOW + sent.length,
            ...(entry === "send result" && { externalThreadId: "!room" }),
            ...(row.confirmed && { recipientIds: [HIDDEN] }),
          }),
        });
        hub.store.setSelfHandles([MINE]);
        const says = (handles: string[], id: string) =>
          hub.ingestInboundEvent(message("whatsapp", HIDDEN, { room: "!room", id, handles, fromMe: true, name: "Chat", text: id }));
        const [first, ...later] = row.steps;
        if (entry === "send result") says(first!, "$old");
        const draft = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi Ada" });
        await confirm(draft);
        if (entry === "reported chat") says(first!, "$first");
        if (entry === "participant update") {
          says([ADA], "$first");
          says(first!, "$update");
        }
        later.forEach((handles, i) => says(handles, `$later${i}`));

        const isJoined = entry === "participant update" || row.joins;
        const goesOut = entry === "participant update" ? row.sendsAfterJoin : !row.joins || row.sendsAfterJoin;
        const chat = hub.store.getThread(draft.threadId)!;
        assert.equal(chat.externalId, isJoined ? "!room" : jid(ADA));
        const saved = () => hub.getThreadMessages(chat.id).messages.length;
        const before = saved();
        const next = await hub.prepareMessage({ threadId: chat.id, text: "One more thing" });
        const sending = hub.sendMessage({ draftId: next.draftId, textHash: next.textHash, clientRequestId: randomUUID() });
        if (goesOut) {
          await sending;
          assert.equal(sent.at(-1)?.externalThreadId, isJoined ? "!room" : jid(ADA));
        } else {
          await assert.rejects(sending, (err) => err instanceof HubError);
          assert.match(next.verdict.findings.map((f) => f.message).join(), /opened for \+15550100001\. It now also holds someone else/);
          assert.equal(sent.length, 1);
          assert.equal(saved(), before);
        }
      });
    }
  }
});

test("a chat that gains someone stops drafts written before that, also one that waits for the Mac", async (t) => {
  const { hub, confirm, sent } = await setup(t, { policy: { mode: "report" } });
  await confirm(await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi Ada" }));
  const chat = hub.ingestInboundEvent(message("whatsapp", ADA, { room: "!ada" })).thread!;
  const send = async (threadId: string) => {
    const draft = await hub.prepareMessage({ threadId, text: "One more thing" });
    return () => hub.sendMessage({ draftId: draft.draftId, textHash: draft.textHash, clientRequestId: randomUUID() });
  };
  const waiting = await send(chat.id);
  hub.ingestInboundEvent(message("whatsapp", BEA, { room: "!ada", handles: [], name: "Bea" }));
  await assert.rejects(waiting(), failsWith("gate_denied"));
  assert.equal(sent.length, 1);

  const first = await hub.prepareNewChat({ channel: "imessage", address: ADA, text: "Hi Ada" });
  await confirm(first);
  const pull = () => hub.pullEdgeOutbox({ edgeId: "mac-1", channels: ["imessage"] }).items;
  assert.equal(pull().length, 1);
  hub.ackEdgeOutbox({ edgeId: "mac-1", draftId: first.draftId, outcome: "sent", externalMessageId: "im-1", ts: NOW });
  const mac = hub.ingestInboundEvent(message("imessage", ADA, { room: "42" })).thread!;
  assert.equal(mac.id, first.threadId);
  const { outbox } = await (await send(mac.id))();
  assert.equal(outbox.state, "queued");
  hub.ingestInboundEvent(message("imessage", ADA, { room: "42", handles: [ADA, BEA] }));
  assert.equal(pull().length, 0);
  const stopped = hub.store.getOutboxByDraftId(outbox.draftId);
  assert.equal(stopped?.state, "failed_before_send");
  assert.match(stopped?.error ?? "", /now also holds someone else/);
});

test("a new chat does not reuse one the channel calls direct when it also holds someone else", async (t) => {
  const { hub } = await setup(t);
  const both = hub.ingestInboundEvent(message("whatsapp", ADA, { room: "!both", handles: [ADA, BEA] })).thread!;
  const draft = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi Ada" });
  assert.equal(draft.newChat, true);
  assert.notEqual(draft.threadId, both.id);
});

test("a chat under the person's own address that also holds someone else is never used for them", async (t) => {
  const others: Record<string, (channel: string, room: string) => InboundEvent> = {
    "lists someone else": (channel, room) => message(channel, ADA, { room, handles: [ADA, BEA] }),
    "someone else wrote in it": (channel, room) => message(channel, BEA, { room, handles: [ADA] }),
    "someone else joined later": (channel, room) => message(channel, ADA, { room, handles: [BEA] }),
  };
  for (const [channel, room] of [["whatsapp", jid(ADA)], ["imessage", ADA]] as const) {
    for (const [name, event] of Object.entries(others)) {
      await t.test(`${channel}, ${name}`, async (t) => {
        const { hub, contact, sent } = await setup(t);
        contact("c-ada", "Ada", { [channel]: ADA });
        const both = hub.ingestInboundEvent(event(channel, room)).thread!;
        const option = hub.newChatOptions({ address: ADA }).options.find((o) => o.channel === channel)!;
        assert.deepEqual([option.available, option.threadId], [false, both.id]);
        assert.match(option.reason ?? "", /also lists someone else/);
        for (const target of [{ address: ADA }, { contactId: "c-ada" }]) {
          await assert.rejects(hub.prepareNewChat({ channel, ...target, text: "Hi Ada" }), (err) =>
            failsWith("new_chat_unavailable")(err) && /also lists someone else/.test((err as Error).message));
        }
        assert.equal(hub.store.openNewChat({
          channel, accountId: both.accountId, externalId: room, address: ADA, now: NOW,
        }), null);
        assert.equal(hub.latestThreadForContact("c-ada").thread, null);
        assert.equal(sent.length, 0);
      });
    }
  }
});

test("a chat under the person's own address stays theirs when it lists only their other ids or the user's own", async (t) => {
  const lists: Record<string, string[]> = {
    "own hidden id": [ADA, "1@lid"],
    "own hidden Matrix user": [ADA, "@whatsapp_lid-1:example"],
    "other number of the same contact": [ADA, BEA],
    "the user's own number": [ADA, "+15550100009"],
  };
  for (const [name, handles] of Object.entries(lists)) {
    await t.test(name, async (t) => {
      const { hub } = await setup(t);
      hub.store.setSelfHandles(["+15550100009"]);
      hub.upsertContact({
        id: "c-ada", displayName: "Ada",
        identities: [ADA, ...(name.startsWith("other") ? [BEA] : [])].map((handle) => ({ channel: "whatsapp", handle })),
      });
      const known = hub.ingestInboundEvent(message("whatsapp", ADA, { room: jid(ADA), handles })).thread!;
      const draft = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi Ada" });
      assert.deepEqual([draft.newChat, draft.threadId], [false, known.id]);
      assert.equal(hub.latestThreadForContact("c-ada").thread?.id, known.id);
    });
  }
});

test("the latest chat of a contact skips a newer one that also holds someone else", async (t) => {
  const { hub, contact } = await setup(t);
  contact("c-ada", "Ada", { whatsapp: ADA });
  const own = hub.ingestInboundEvent(message("whatsapp", ADA, { room: "!own" })).thread!;
  hub.ingestInboundEvent(message("whatsapp", ADA, { room: "!both", handles: [ADA, BEA], ts: NOW + 9_000 }));
  assert.equal(hub.latestThreadForContact("c-ada").thread?.id, own.id);
});

test("a first message joins a chat with only a hidden id, or with another number of the same contact", async (t) => {
  for (const [name, handle] of [["hidden id", "1@lid"], ["same contact", BEA]] as const) {
    for (const way of ["send result", "same message"] as const) {
      await t.test(`${name}, ${way}`, async (t) => {
        const { hub, confirm } = await setup(t, {
          onSend: () => ({
            outcome: "sent", externalMessageId: "$first", ts: NOW, externalThreadId: way === "send result" ? "!known" : undefined,
            ...(name === "hidden id" && { recipientIds: ["1@lid"] }),
          }),
        });
        hub.upsertContact({
          id: "c-ada", displayName: "Ada",
          identities: [ADA, BEA].map((number) => ({ channel: "whatsapp", handle: number })),
        });
        const known = hub.ingestInboundEvent(message("whatsapp", handle, { room: "!known", text: "Old" })).thread!;
        const draft = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi Ada" });
        await confirm(draft);
        hub.ingestInboundEvent(message("whatsapp", handle, { room: "!known", id: "$first", fromMe: true, text: "Hi Ada" }));
        assert.deepEqual(hub.listThreads().threads.map((x) => x.id), [known.id]);
        const next = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "One more thing" });
        assert.deepEqual([next.newChat, next.threadId], [false, known.id]);
      });
    }
  }
});

test("a second first message says that an earlier one may have gone out, whatever became of it", async (t) => {
  const sentAs = (externalThreadId?: string): AdapterSendResult =>
    ({ outcome: "sent", externalMessageId: "$first", ts: NOW, externalThreadId, recipientIds: ["1@lid"] });
  const cases: Record<string, { result: AdapterSendResult; needs: string[] }> = {
    uncertain: { result: { outcome: "uncertain", error: "no answer" }, needs: ["newChatTo", "resendOk"] },
    recorded: { result: sentAs(), needs: ["newChatTo", "raceOk", "resendOk"] },
    "joined to a chat the channel had": { result: sentAs("!hidden"), needs: ["newChatTo", "raceOk", "resendOk"] },
  };
  for (const mode of ["enforce", "report"] as const) {
    for (const [name, { result, needs }] of Object.entries(cases)) {
      await t.test(`${name}, ${mode}`, async (t) => {
        const { hub, confirm, sent } = await setup(t, { policy: { mode }, onSend: () => result });
        hub.ingestInboundEvent(message("whatsapp", "1@lid", { room: "!hidden", text: "Old" }));
        const first = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi Ada" });
        const second = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hello Ada, a question" });
        await confirm(first);
        const all = { newChatTo: ADA, raceOk: true, resendOk: true };
        for (const missing of needs) {
          await assert.rejects(confirm(second, { ...all, [missing]: undefined }), failsWith("gate_denied", missing));
        }
        assert.equal(sent.length, 1);
        await confirm(second, Object.fromEntries(needs.map((key) => [key, all[key as keyof typeof all]])));
        assert.equal(sent.length, 2);
      });
    }
  }
});

test("the daily limit does not stop an answer to someone who wrote first", async (t) => {
  const { hub, confirm, sent } = await setup(t, { policy: { firstMessagesPerDay: 1 } });
  const waiting = await hub.prepareNewChat({ channel: "whatsapp", address: BEA, text: "Hi Bea" });
  await confirm(await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi Ada" }));
  hub.ingestInboundEvent(message("whatsapp", BEA, { room: "!bea", text: "Hi, I wrote first" }));
  await confirm(waiting, { raceOk: true });
  assert.deepEqual(sent.map((r) => r.externalThreadId), [jid(ADA), "!bea"]);
});

test("a crash between send and record does not send twice, and the reported chat still joins", async (t) => {
  let arrived = () => {};
  const reached = new Promise<void>((resolve) => { arrived = resolve; });
  const { hub, confirm, sent } = await setup(t, { onSend: () => (arrived(), new Promise(() => {})) });
  const draft = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi Ada" });
  void confirm(draft);
  await reached;
  const retry = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi again" });
  assert.equal(retry.threadId, draft.threadId);
  await assert.rejects(confirm(retry), failsWith("gate_denied", "resendOk"));
  assert.equal(sent.length, 1);

  hub.ingestInboundEvent(message("whatsapp", ADA, { room: "!ada", id: "$first", fromMe: true, text: "Hi Ada" }));
  assert.deepEqual(hub.listThreads().threads.map((x) => [x.id, x.externalId]), [[draft.threadId, "!ada"]]);
  assert.equal((await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Next" })).newChat, false);
});

test("a first message is not sent into a chat that started while it was being written", async (t) => {
  const { hub, confirm, sent } = await setup(t, { policy: { mode: "report" } });
  const draft = await hub.prepareNewChat({ channel: "whatsapp", address: ADA, text: "Hi Ada" });
  hub.ingestInboundEvent(message("whatsapp", ADA, { room: "!ada", text: "Hi, I wrote first" }));
  await assert.rejects(confirm(draft), failsWith("gate_denied", "raceOk"));
  for (const newChatTo of [undefined, BEA]) {
    await assert.rejects(confirm(draft, { raceOk: true, newChatTo }), failsWith("gate_denied", "newChatTo"));
  }
  assert.equal(sent.length, 0);
  await confirm(draft, { raceOk: true });
  assert.equal(sent[0]?.externalThreadId, "!ada");
});

test("a new email joins only the conversation it opened, not another one with the same person", async (t) => {
  const { hub, confirm } = await setup(t, {
    onSend: () => ({ outcome: "sent", externalMessageId: "g-1", externalThreadId: "conv-1", recipientIds: ["ada@example.test"], ts: NOW }),
  });
  const both = { room: "conv-0", handles: ["ada@example.test", "bea@example.test"] };
  hub.ingestInboundEvent(message("gmail", "ada@example.test", { ...both, ts: NOW - 9_000 }));
  const draft = await hub.prepareNewChat({ channel: "gmail", address: "ada@example.test", subject: "Plan", text: "Hi" });
  hub.ingestInboundEvent(message("gmail", "ada@example.test", { ...both, ts: NOW - 8_000 }));
  await confirm(draft);
  hub.ingestInboundEvent(message("gmail", "ada@example.test", { room: "conv-2", text: "Something else" }));
  hub.ingestInboundEvent(message("gmail", "ada@example.test", { room: "conv-1", text: "Answer", ts: NOW + 2_000 }));
  assert.deepEqual(hub.listThreads().threads.map((x) => x.externalId), ["conv-1", "conv-2", "conv-0"]);
  assert.deepEqual(hub.getThreadMessages(draft.threadId).messages.map((m) => m.text), ["Hi", "Answer"]);
});

test("the Mac worker gets the address, and its numeric chat id joins the same thread", async (t) => {
  const { hub, confirm } = await setup(t);
  const draft = await hub.prepareNewChat({ channel: "imessage", address: ADA, text: "Hi Ada" });
  assert.equal(hub.pullEdgeOutbox({ edgeId: "mac-1", channels: ["imessage"] }).items.length, 0);
  const second = await hub.prepareNewChat({ channel: "imessage", address: ADA, text: "Hello again" });
  await confirm(draft);
  await assert.rejects(confirm(second), failsWith("gate_denied", "resendOk"));
  const { items } = hub.pullEdgeOutbox({ edgeId: "mac-1", channels: ["imessage"] });
  assert.deepEqual(items.map((i) => i.externalThreadId), [ADA]);
  hub.ackEdgeOutbox({ edgeId: "mac-1", draftId: draft.draftId, outcome: "sent", externalMessageId: "im-1", ts: NOW });
  const listed = message("imessage", "42", { room: "42", id: "7001", fromMe: true, text: "Hi Ada", handles: [ADA] });
  hub.ingestEdgeBatch({ edgeId: "mac-1", channels: [], events: [{ ...listed, sentExternalId: "im-1" } as InboundEvent] });
  assert.deepEqual(hub.listThreads().threads.map((x) => [x.id, x.externalId]), [[draft.threadId, "42"]]);
  hub.ingestEdgeBatch({ edgeId: "mac-1", channels: [], events: [message("imessage", ADA, { room: "42" })] });
  assert.deepEqual(hub.listThreads().threads.map((x) => [x.id, x.externalId]), [[draft.threadId, "42"]]);
  assert.equal(hub.getThreadMessages(draft.threadId).messages.length, 2);
});

test("two contacts with the same name keep their own chats", async (t) => {
  const { hub, contact } = await setup(t);
  contact("c-1", "Sam Lee", { whatsapp: ADA });
  contact("c-2", "Sam Lee", { whatsapp: BEA });
  const first = hub.ingestInboundEvent(message("whatsapp", ADA, { room: "!one", name: "Sam Lee" })).thread!;
  assert.equal(hub.latestThreadForContact("c-1").thread?.id, first.id);
  assert.equal(hub.latestThreadForContact("c-2").thread, null);
  const draft = await hub.prepareNewChat({ channel: "whatsapp", contactId: "c-2", text: "Hi" });
  assert.deepEqual([draft.newChat, draft.address], [true, BEA]);

  const newer = hub.ingestInboundEvent(message("whatsapp", ADA, { room: "!two", ts: NOW + 9_000 })).thread!;
  assert.equal(hub.latestThreadForContact("c-1").thread?.id, newer.id);
  assert.equal(hub.latestThreadForContact("c-1", "gmail").thread, null);
  await assert.rejects(hub.prepareNewChat({ channel: "whatsapp", contactId: "c-1", address: BEA, text: "Hi" }),
    failsWith("new_chat_unavailable"));
});

test("an older database gains new chats and keeps its threads", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "comms-new-chat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hub.db");
  const before = new SqliteStore(path);
  const kept = before.ingestEvent(message("whatsapp", BEA, { room: "!bea" })).thread!;
  before.close();
  const old = new DatabaseSync(path);
  old.exec("DROP TABLE thread_aliases; DROP INDEX idx_threads_new_chat; ALTER TABLE threads DROP COLUMN new_chat_address");
  old.close();

  const after = new SqliteStore(path);
  t.after(() => after.close());
  assert.deepEqual(after.listThreads({}, NOW).threads.map((x) => x.id), [kept.id]);
  const opened = after.openNewChat({ channel: "whatsapp", accountId: "default", externalId: jid(ADA), address: ADA, now: NOW });
  assert.equal(after.newChatAddress(opened!.id), ADA);
  assert.equal(after.newChatAddress(kept.id), null);
});
