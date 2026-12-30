import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { CommsHubApiError, type ChannelAdapter, type CommsMessage } from "@comms-hub/contracts";
import { createContractorServer, type CommsHub, type DncEntryConfig } from "../src/index.ts";
import {
  KIM, NOW, SAM, database, fetchImpl, file, person, receive, receiveMail, setup, snapshot,
} from "./contractorHelpers.ts";

type Options = Parameters<typeof setup>[1];
type Json = Record<string, unknown>;
type Writable<T> = { -readonly [K in keyof T]: T[K] };

const WHOLE = new Date(0).toISOString();
/** Long enough before the last sync that the next one does not report it. */
const EARLIER = NOW - 600_000;
const HIDDEN_LABELS = ["DRAFT", "TRASH", "SPAM"];
const BEN = { name: "Ben Ortiz", email: "ben@example.test" };

const refusedWith = (status: number, code: string) => (err: unknown) => {
  assert.ok(err instanceof CommsHubApiError, String(err));
  assert.deepEqual([err.status, err.code], [status, code]);
  return true;
};

const stored = (hub: CommsHub, threadId: string) => hub.store.getThreadMessages(threadId, { limit: 100 })!.messages;

const relabeled = (message: CommsMessage, ...labelIds: readonly string[]): CommsMessage =>
  ({ ...message, extra: { ...message.extra, labelIds } });

const reportLabels = (hub: CommsHub, externalMessageId: string, change: { readonly added?: readonly string[]; readonly removed?: readonly string[] }) =>
  hub.ingestInboundEvent({
    kind: "message.labels", channel: "gmail", accountId: "default", externalThreadId: "mail", externalMessageId, ...change,
  });

/** One email conversation that Sam sees whole, with one email from Ana. */
async function withMail(t: TestContext, opts: Options = {}) {
  const context = await setup(t, opts);
  const { threadId, messageId } = receiveMail(context.hub, { externalId: "m1", text: "Is the plan ready?", ts: NOW - 10 });
  context.share(person("sam", [threadId], WHOLE));
  return { ...context, threadId, messageId };
}

/** The same, with a draft that waits for approval. */
async function withMailDraft(t: TestContext, opts: Options = {}, text = "Thanks Ana, it is ready.") {
  const context = await withMail(t, opts);
  const saved = await context.saveDraft(context.threadId, { text, clientRequestId: randomUUID() });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const draftId = String(saved.body.draft.id);
  const listed = async () => (await context.client.listContractorDrafts()).drafts.find(({ id }) => id === draftId)!;
  const approve = (recipient?: string, over: object = {}) => context.client.approveContractorDraft(draftId, {
    threadId: context.threadId, text, clientRequestId: randomUUID(), ...(recipient !== undefined && { recipient }), ...over,
  });
  return { ...context, draftId, text, listed, approve };
}

/** Everything a contractor can get at in one conversation, over HTTP and over MCP. */
async function everythingSeen({ get, callTool }: Awaited<ReturnType<typeof setup>>, threadId: string, words: readonly string[]) {
  return [
    (await get("/api/threads")).text, (await get(`/api/threads/${threadId}/messages`)).text,
    JSON.stringify((await callTool("comms_list_threads")).value),
    JSON.stringify((await callTool("comms_read_thread", { threadId })).value),
    ...await Promise.all(words.flatMap((word) => [
      get(`/api/search?q=${word}`).then(({ body }) => JSON.stringify(body)),
      callTool("comms_search", { query: word }).then(({ value }) => JSON.stringify(value)),
    ])),
  ].join("\n");
}

test("an email conversation can be shared, and everything a contractor can do works on it", async (t) => {
  const { hub, client, get, raw, callTool } = await setup(t);
  const old = receiveMail(hub, { externalId: "m1", text: "The oldest words", ts: 5, attachments: [file("contract")] });
  receiveMail(hub, { externalId: "m2", text: "Is the plan ready?", ts: NOW + 1 });
  const { threadId } = old;
  const { person: { id } } = await client.createContractor({ name: "Sam", email: "sam@example.test" });
  assert.equal((await client.listContractorThreadOptions({ channel: "gmail" })).threads[0]!.blocked, null);
  await client.updateContractorGrants(id, { set: [{ threadId, visibleFrom: 0 }] });
  assert.equal((await client.listContractors()).threads[0]!.blocked, null);

  const [thread] = (await get("/api/threads")).body.threads;
  assert.deepEqual([thread.id, thread.channel, thread.title, thread.lastMessagePreview, thread.unreadCount, thread.replyTo],
    [threadId, "gmail", "Launch plan", "Is the plan ready?", 1, { name: "Ana Lopez", address: null }]);
  assert.deepEqual((await callTool("comms_list_threads")).value.threads[0], thread);
  const read = (await get(`/api/threads/${threadId}/messages`)).body.messages;
  assert.deepEqual(read.map((message: Json) => message.text), ["The oldest words", "Is the plan ready?"]);
  assert.deepEqual((await callTool("comms_read_thread", { threadId })).value.messages.map((message: Json) => message.id),
    read.map((message: Json) => message.id));
  assert.equal((await raw("GET", `/api/attachments/${old.messageId}.0`, SAM)).text, "bytes of contract.pdf");
  assert.equal((await get("/api/search?q=oldest&channel=gmail")).body.hits.length, 1);
  assert.equal((await callTool("comms_search", { query: "oldest" })).value.hits.length, 1);
  assert.equal((await callTool("comms_save_draft", { threadId, text: "Yes", clientRequestId: randomUUID() })).isError, false);
  assert.ok(!(await everythingSeen({ get, callTool } as never, threadId, ["plan"])).includes("ana@example.test"));
});

test("email is shared only as a whole, also next to other conversations", async (t) => {
  const { hub, client, share, get } = await setup(t);
  const chat = receive(hub, "ana", { text: "Hello" }).threadId;
  const mail = receiveMail(hub, { text: "Hello" }).threadId;
  const other = receiveMail(hub, { text: "Hello" }, "other").threadId;
  share(person("sam", []));
  const before = snapshot(hub);
  for (const set of [
    [{ threadId: mail, visibleFrom: 1 }], [{ threadId: mail, visibleFrom: NOW }],
    [{ threadId: chat, visibleFrom: 5 }, { threadId: mail, visibleFrom: 0 }, { threadId: other, visibleFrom: 5 }],
  ]) {
    await assert.rejects(client.updateContractorGrants("sam", { set }), (err) => {
      assert.match(String(err), /email.*whole.*visibleFrom must be 0/i);
      return refusedWith(400, "invalid_request")(err);
    });
  }
  assert.equal(snapshot(hub), before);
  await client.updateContractorGrants("sam", { set: [{ threadId: chat, visibleFrom: 5 }, { threadId: mail, visibleFrom: 0 }] });
  assert.equal((await get("/api/threads")).body.threads.length, 2);
});

test("an email grant that was stored with a date shows nothing, and the hub says so at the start", async (t) => {
  const context = await setup(t);
  const { hub, share, raw, get, saveDraft, callTool, pageDir } = context;
  const { threadId, messageId } = receiveMail(hub, { text: "Secret plan", attachments: [file("plan")] });
  share(person("sam", [threadId]));
  assert.deepEqual((await get("/api/threads")).body.threads, []);
  assert.deepEqual((await callTool("comms_list_threads")).value.threads, []);
  assert.deepEqual((await get("/api/search?q=secret")).body.hits, []);
  assert.deepEqual((await callTool("comms_search", { query: "secret" })).value.hits, []);
  assert.equal((await raw("GET", `/api/threads/${threadId}/messages`, SAM)).status, 404);
  assert.equal((await callTool("comms_read_thread", { threadId })).value.code, "not_found");
  assert.equal((await raw("GET", `/api/attachments/${messageId}.0`, SAM)).status, 404);
  assert.equal((await saveDraft(threadId, { text: "Hi", clientRequestId: randomUUID() })).status, 404);

  const warn = t.mock.method(console, "warn", () => {});
  createContractorServer(hub, { fetchImpl, pageDir });
  assert.match(String(warn.mock.calls[0]?.arguments[0]), new RegExp(`${threadId}, because email is shared only as a whole`));
});

test("an email that is a draft, in the trash or spam never shows, and one that becomes that disappears at once", async (t) => {
  for (const label of HIDDEN_LABELS) {
    const context = await setup(t);
    const { hub, share, get, raw, callTool } = context;
    const { threadId } = receiveMail(hub, { externalId: "m1", text: "Shown words", ts: NOW + 1 });
    const hidden = receiveMail(hub, {
      externalId: "m2", text: "Hidden words", sender: "Mallory", subject: "Hidden subject", ts: NOW + 2, labelIds: ["INBOX", label],
      attachments: [file("hidden")], answers: [BEN],
    });
    receiveMail(hub, { externalId: "m3", text: "Later words", ts: NOW + 3, labelIds: ["SENT"], isFromMe: true, replyTo: { id: "m2" } });
    share(person("sam", [threadId], WHOLE));
    const seen = () => everythingSeen(context, threadId, ["hidden", "words", "mallory"]);
    assert.doesNotMatch(await seen(), /hidden|mallory/i, label);
    const [thread] = (await get("/api/threads")).body.threads;
    assert.deepEqual([thread.unreadCount, thread.replyTo], [1, { name: "Ana Lopez", address: null }], label);
    assert.equal((await raw("GET", `/api/attachments/${hidden.messageId}.0`, SAM)).status, 404, label);
    assert.equal((await get(`/api/threads/${threadId}/messages?before=${hidden.messageId}`)).body.messages.length, 0, label);
    assert.ok((await get(`/api/threads/${threadId}/messages`)).body.messages.every((message: Json) => message.quote === null), label);

    // Gmail reports a label that was added or taken away later.
    const relabel = (externalMessageId: string, change: object) => hub.ingestInboundEvent({
      kind: "message.labels", channel: "gmail", accountId: "default", externalThreadId: "mail", externalMessageId, ...change,
    });
    const updated: string[] = [];
    const live = hub.broker.subscribe(undefined, (event) => {
      if (event.kind === "message.updated") updated.push(event.message.externalId);
    });
    relabel("m2", { removed: [label] });
    assert.match(await seen(), /Hidden words/, label);
    relabel("m2", { added: [label] });
    relabel("m2", { added: [label] });
    live.unsubscribe();
    // The owner's page follows each change, and a repeat is none.
    assert.deepEqual(updated, ["m2", "m2"], label);
    assert.doesNotMatch(await seen(), /hidden|mallory/i, label);
    assert.equal((await callTool("comms_read_thread", { threadId })).value.messages.length, 2, label);
    relabel("m1", { added: [label] });
    relabel("never-stored", { added: [label] });
    assert.doesNotMatch(await seen(), /shown/i, label);
  }
});

test("the title of an email conversation never comes from an email that is hidden", async (t) => {
  const { hub, share, get } = await setup(t);
  const title = async () => (await get("/api/threads")).body.threads[0].title;
  const { threadId } = receiveMail(hub, { externalId: "m1", text: "a", subject: "Secret", ts: NOW - 2, labelIds: ["DRAFT"] }, "mail", { title: "Secret" });
  share(person("sam", [threadId], WHOLE));
  assert.equal(await title(), "Unnamed conversation");
  receiveMail(hub, { externalId: "m2", text: "b", subject: "Launch plan", ts: NOW - 1 }, "mail", { title: "Secret" });
  assert.equal(await title(), "Launch plan");
});

test("moving a conversation to the trash from the hub hides it at once", async (t) => {
  const { hub, get, threadId } = await withMail(t);
  const adapter = (hub as unknown as { adapters: Map<string, Writable<ChannelAdapter>> }).adapters.get("gmail")!;
  adapter.manifest = { ...adapter.manifest, capabilities: { ...adapter.manifest.capabilities, trash: true, labels: true } };
  adapter.performThreadAction = async () => ({ ok: true });
  await hub.performThreadAction(threadId, { action: "trash" });
  assert.deepEqual((await get(`/api/threads/${threadId}/messages`)).body.messages, []);
});

test("sharing reads the email again first, so what was deleted or trashed before is not shown", async (t) => {
  let messages: readonly CommsMessage[] | Error = [];
  const { hub, client, share, get } = await setup(t, {
    onHistory: () => {
      if (messages instanceof Error) throw messages;
      return messages;
    },
  });
  const { threadId } = receiveMail(hub, { externalId: "m1", text: "Still here", ts: NOW - 2, answers: null });
  receiveMail(hub, { externalId: "m2", text: "Trashed since", ts: NOW - 1, answers: null });
  share(person("sam", []));
  const before = snapshot(hub);
  messages = new Error("Gmail is down");
  const set = [{ threadId, visibleFrom: 0 }];
  await assert.rejects(client.updateContractorGrants("sam", { set }), refusedWith(503, "email_unavailable"));
  assert.equal(snapshot(hub), before);

  const stored = hub.store.getThreadMessages(threadId, { limit: 10 })!.messages;
  messages = stored.map((message) => ({
    ...message, extra: { labelIds: message.externalId === "m2" ? ["TRASH"] : ["INBOX"], replyTo: [{ name: "Ana Lopez", email: "ana@example.test" }] },
  }));
  await client.updateContractorGrants("sam", { set });
  assert.deepEqual((await get(`/api/threads/${threadId}/messages`)).body.messages.map((message: Json) => message.text), ["Still here"]);
  assert.deepEqual((await get("/api/threads")).body.threads[0].replyTo, { name: "Ana Lopez", address: null });
});

test("sharing takes over what Gmail has: what is gone there goes, and a new email counts for the reply", async (t) => {
  let answer: readonly CommsMessage[] = [];
  const { hub, client, share, get, raw, saveDraft } = await setup(t, { onHistory: () => answer });
  const { threadId } = receiveMail(hub, { externalId: "m1", text: "Still here", ts: EARLIER - 5 });
  const gone = receiveMail(hub, { externalId: "m2", text: "Removed words", ts: EARLIER - 4, attachments: [file("removed")] });
  receiveMail(hub, { externalId: "local_1", text: "Just sent", ts: EARLIER - 3, isFromMe: true, labelIds: ["SENT"] });
  receiveMail(hub, { externalId: "m3", text: "Arrives now", ts: NOW - 2, answers: [BEN] }, "elsewhere");
  const { threadId: elsewhere } = receiveMail(hub, { externalId: "m4", text: "Elsewhere", ts: NOW - 2 }, "elsewhere");
  const [kept] = stored(hub, threadId);
  answer = [kept!, { ...kept!, externalId: "m5", text: "The newest", ts: EARLIER - 1, extra: { labelIds: ["INBOX"], replyTo: [BEN] } }];
  share(person("sam", []));
  await client.updateContractorGrants("sam", { set: [{ threadId, visibleFrom: 0 }] });

  const { messages } = (await get(`/api/threads/${threadId}/messages`)).body;
  assert.deepEqual(messages.filter((message: Json) => !message.deleted).map((message: Json) => message.text),
    ["Still here", "Just sent", "The newest"]);
  assert.doesNotMatch(JSON.stringify(messages), /Removed words|removed\.pdf/);
  assert.equal((await raw("GET", `/api/attachments/${gone.messageId}.0`, SAM)).status, 404);
  assert.deepEqual((await get("/api/search?q=removed")).body.hits, []);
  assert.deepEqual((await get("/api/threads")).body.threads[0].replyTo, { name: "Ben Ortiz", address: null });
  await saveDraft(threadId, { text: "Hi", clientRequestId: randomUUID() });
  assert.equal((await client.listContractorDrafts()).drafts[0]!.recipient!.address, "ben@example.test");
  assert.equal(stored(hub, elsewhere).some(({ deleted }) => deleted), false);
});

for (const lastSyncAt of [NOW, null]) test(`emails that sharing adds are history, except a new one, last sync ${lastSyncAt}`, async (t) => {
  let answer: readonly CommsMessage[] = [];
  const { hub, client, share, get } = await setup(t, { onHistory: () => answer });
  const { threadId } = receiveMail(hub, { externalId: "m1", text: "Known", ts: EARLIER - 9 });
  receiveMail(hub, { externalId: "m2", text: "Removed since", ts: EARLIER - 8 });
  await hub.markThreadRead(threadId);
  const known = stored(hub, threadId).find(({ externalId }) => externalId === "m1");
  const email = (externalId: string, ts: number, ...labelIds: readonly string[]) =>
    ({ ...relabeled(known!, ...labelIds), externalId, text: externalId, ts });
  answer = [
    known!, email("spam", EARLIER - 8, "SPAM"), email("draft", EARLIER - 7, "DRAFT"), email("read", EARLIER - 6, "INBOX"),
    email("just-now", NOW - 1000, "INBOX", "UNREAD"),
  ];
  answer = answer.map((message) => message.externalId === "draft" ? { ...message, isFromMe: true } : message);
  share(person("sam", []));
  const health = hub.store.listChannelHealth().find(({ channel }) => channel === "gmail")!;
  hub.store.upsertChannelHealth({ ...health, lastSyncAt });
  const received = () => database(hub).prepare("SELECT count(*) AS n FROM inbound_receipts").get()!.n;
  const receivedBefore = received();
  const events: string[] = [];
  const live = hub.broker.subscribe(undefined, (event) => {
    if (event.kind === "message.created") events.push(`new ${event.message.text}`);
    else if (/^(message|thread)/.test(event.kind)) events.push(event.kind);
  });
  await client.updateContractorGrants("sam", { set: [{ threadId, visibleFrom: 0 }] });
  assert.deepEqual(events, ["new just-now", "message.updated", "thread.updated"]);
  assert.equal(received(), Number(receivedBefore) + 1);
  assert.equal(hub.store.getThread(threadId)!.unreadCount, 1, "the owner has read all others in Gmail");
  const texts = (await get(`/api/threads/${threadId}/messages`)).body.messages
    .filter((message: Json) => !message.deleted).map((message: Json) => message.text);
  assert.deepEqual(texts, ["Known", "read", "just-now"]);

  receiveMail(hub, { externalId: "just-now", text: "just-now", ts: NOW - 1000, labelIds: ["INBOX", "UNREAD"] });
  live.unsubscribe();
  assert.deepEqual([events.filter((event) => event.startsWith("new")), received()], [["new just-now"], Number(receivedBefore) + 1],
    "the sync that lists it later does not report it again");
});

test("an email that cannot be read whole is not shared, and nothing changes", async (t) => {
  const { hub, client, share } = await setup(t);
  const { threadId } = receiveMail(hub, { externalId: "m1", text: "Hello" });
  share(person("sam", []));
  const before = snapshot(hub);
  const adapters = (hub as unknown as { adapters: Map<string, Writable<ChannelAdapter>> }).adapters;
  const gmail = adapters.get("gmail")!;
  const read = gmail.fetchThreadHistory;
  const refused = async (why: string) => {
    await assert.rejects(client.updateContractorGrants("sam", { set: [{ threadId, visibleFrom: 0 }] }), refusedWith(503, "email_unavailable"), why);
    assert.equal(snapshot(hub), before, why);
  };
  gmail.fetchThreadHistory = async (...args) => ({ ...await read(...args), complete: false });
  await refused("half an answer");
  gmail.fetchThreadHistory = async (...args) => ({ ...await read(...args), messages: [] });
  await refused("an empty answer");
  gmail.fetchThreadHistory = async (...args) => {
    const answer = await read(...args);
    return { ...answer, messages: answer.messages.map((message) => ({ ...message, externalId: `other-${message.externalId}` })) };
  };
  await refused("an answer without any email the hub holds");
  adapters.delete("gmail");
  await refused("no one here reads Gmail");
});

test("an answer from before a change does not undo it", async (t) => {
  let reads = 0;
  let keepsChanging = false;
  const { hub, client, share, get } = await setup(t, {
    onHistory: () => {
      reads += 1;
      const answer = stored(hub, threadId);
      if (reads === 1 || keepsChanging) reportLabels(hub, "m1", reads % 2 ? { added: ["TRASH"] } : { removed: ["TRASH"] });
      return answer;
    },
  });
  const { threadId } = receiveMail(hub, { externalId: "m1", text: "Moved to the trash", ts: NOW - 2 });
  receiveMail(hub, { externalId: "m2", text: "Hello", ts: NOW - 1 });
  share(person("sam", []));
  const set = [{ threadId, visibleFrom: 0 }];
  await client.updateContractorGrants("sam", { set });
  assert.equal(reads, 2);
  assert.deepEqual((await get(`/api/threads/${threadId}/messages`)).body.messages.map((message: Json) => message.text), ["Hello"]);

  await client.updateContractorGrants("sam", { remove: [threadId] });
  keepsChanging = true;
  await assert.rejects(client.updateContractorGrants("sam", { set }), refusedWith(503, "email_unavailable"));
});

test("an answer from before another read of the same conversation does not undo it", async (t) => {
  const waiting: ((messages: readonly CommsMessage[]) => void)[] = [];
  const { hub, client, share, get } = await setup(t, { onHistory: () => new Promise((resolve) => waiting.push(resolve)) });
  const { threadId } = receiveMail(hub, { externalId: "m1", text: "Now in spam", ts: NOW - 2 });
  receiveMail(hub, { externalId: "m2", text: "Hello", ts: NOW - 1 });
  const before = stored(hub, threadId);
  const now = before.map((message) => message.externalId === "m1" ? relabeled(message, "SPAM") : message);
  share(person("sam", []), person("kim", []));
  const reads = async (count: number) => {
    for (let i = 0; i < 1000 && waiting.length < count; i += 1) await new Promise(setImmediate);
    assert.equal(waiting.length, count);
  };
  const slow = client.updateContractorGrants("sam", { set: [{ threadId, visibleFrom: 0 }] });
  await reads(1);
  const fast = client.updateContractorGrants("kim", { set: [{ threadId, visibleFrom: 0 }] });
  await reads(2);
  waiting[1]!(now);
  await fast;
  waiting[0]!(before);
  await reads(3);
  waiting[2]!(now);
  await slow;
  assert.deepEqual((await get(`/api/threads/${threadId}/messages`)).body.messages.map((message: Json) => message.text), ["Hello"]);
});

test("shared email that was not read from Gmail stays hidden until a sync has read it", async (t) => {
  let answer: readonly CommsMessage[] | null = null;
  const { hub, get, raw, callTool } = await setup(t, {
    onHistory: () => {
      if (!answer) throw new Error("Gmail is down");
      return answer;
    },
  });
  const { threadId } = receiveMail(hub, { externalId: "m1", text: "Still here", ts: NOW - 2 });
  receiveMail(hub, { externalId: "m2", text: "Trashed since", ts: NOW - 1 });
  // As the config list does it, so without the check that the app makes.
  hub.store.addContractorPerson(person("sam", []), NOW);
  hub.store.updateContractorGrants("sam", [{ threadId, visibleFrom: 0 }], [], NOW);
  const isHidden = async (why: string) => {
    assert.deepEqual((await get("/api/threads")).body.threads, [], why);
    assert.equal((await raw("GET", `/api/threads/${threadId}/messages`, SAM)).status, 404, why);
    assert.deepEqual((await callTool("comms_search", { query: "still" })).value.hits, [], why);
  };
  const errors = t.mock.method(console, "error", () => {});
  await isHidden("before the first sync");
  await hub.syncChannel("gmail");
  await hub.syncChannel("gmail");
  await isHidden("Gmail did not answer");
  assert.equal(errors.mock.callCount(), 1, "one line for the conversation, not one for each sync");

  const [first, second] = stored(hub, threadId);
  answer = [first!, relabeled(second!, "TRASH")];
  await hub.syncChannel("gmail");
  const texts = async () => (await get(`/api/threads/${threadId}/messages`)).body.messages.map((message: Json) => message.text);
  assert.deepEqual(await texts(), ["Still here"]);

  // Gmail no longer has every change since the last sync, so what the hub holds proves nothing.
  answer = null;
  hub.ingestInboundEvent({ kind: "history.lost", channel: "gmail", accountId: "someone-else" });
  assert.deepEqual(await texts(), ["Still here"]);
  hub.ingestInboundEvent({ kind: "history.lost", channel: "gmail", accountId: "default" });
  await isHidden("after the history was lost");
  answer = [relabeled(first!, "SPAM"), relabeled(second!, "INBOX")];
  await hub.syncChannel("gmail");
  assert.deepEqual(await texts(), ["Trashed since"]);
});

test("a hub that only gets pushes reads shared email at the start, and tries again without a push", async (t) => {
  let isDown = true;
  const { hub, get } = await setup(t, {
    config: { channels: { gmail: { enabled: true, allowSends: true, mode: "webhook" } } },
    onHistory: () => {
      if (isDown) throw new Error("Gmail is down");
      return stored(hub, threadId);
    },
  });
  const { threadId } = receiveMail(hub, { externalId: "m1", text: "Hello" });
  hub.store.addContractorPerson(person("sam", []), NOW);
  hub.store.updateContractorGrants("sam", [{ threadId, visibleFrom: 0 }], [], NOW);
  const errors = t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await hub.start();
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(setImmediate); };
  await settle();
  const listed = async () => (await get("/api/threads")).body.threads.length;
  assert.deepEqual([await listed(), errors.mock.callCount()], [0, 1]);
  isDown = false;
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(await listed(), 1);
});

async function failedPush(hub: CommsHub) {
  const { adapters } = hub as unknown as { adapters: Map<string, Writable<ChannelAdapter>> };
  adapters.get("gmail")!.handleWebhook = async () => { throw new Error("Gmail stopped halfway"); };
  await assert.rejects(hub.handleWebhook({ channel: "gmail", headers: {}, body: {} }), /stopped halfway/);
}

test("a push that fails hides shared email until it is read again, because it can have found a gap", async (t) => {
  let isDown = false;
  const { hub, get, threadId } = await withMail(t, {
    onHistory: () => {
      if (isDown) throw new Error("Gmail is down");
      return stored(hub, threadId).map((message) => relabeled(message, "SPAM"));
    },
  });
  t.mock.method(console, "error", () => {});
  isDown = true;
  await failedPush(hub);
  assert.deepEqual((await get("/api/threads")).body.threads, []);
  isDown = false;
  await failedPush(hub);
  assert.deepEqual((await get(`/api/threads/${threadId}/messages`)).body.messages, []);
});

const gaps: Readonly<Record<string, (hub: CommsHub) => unknown>> = {
  "Gmail lost its history": (hub) => hub.ingestInboundEvent({ kind: "history.lost", channel: "gmail", accountId: "default" }),
  "a push failed": failedPush,
};
for (const [gap, happen] of Object.entries(gaps)) {
  test(`an answer from before ${gap} does not count`, async (t) => {
    let reads = 0;
    const { hub, client, share, get } = await setup(t, {
      onHistory: async () => {
        reads += 1;
        const answer = stored(hub, threadId).map((message) => reads === 1 ? message : relabeled(message, "SPAM"));
        if (reads === 1) await happen(hub);
        return answer;
      },
    });
    const { threadId } = receiveMail(hub, { externalId: "m1", text: "Hello" });
    share(person("sam", []));
    await client.updateContractorGrants("sam", { set: [{ threadId, visibleFrom: 0 }] });
    assert.deepEqual([reads, (await get(`/api/threads/${threadId}/messages`)).body.messages], [2, []]);
  });
}

test("the page can tell that a message it loaded earlier was taken away", async (t) => {
  const { hub, get, threadId } = await withMail(t);
  const revision = async () => (await get(`/api/threads/${threadId}/messages`)).body.revision as string;
  const first = await revision();
  receiveMail(hub, { externalId: "m2", text: "One more", ts: NOW });
  receiveMail(hub, { externalId: "m3", text: "The owner is writing", ts: NOW, isFromMe: true, labelIds: ["DRAFT"] });
  receiveMail(hub, { externalId: "m3", text: "The owner is still writing", ts: NOW, isFromMe: true, labelIds: ["DRAFT"] });
  assert.equal(await revision(), first, "a new email or an unsent one takes nothing away");
  reportLabels(hub, "m2", { added: ["DRAFT"] });
  assert.notEqual(await revision(), first, "one that was shown became a draft");
  reportLabels(hub, "m2", { removed: ["DRAFT"] });
  assert.equal(await revision(), first);
  reportLabels(hub, "m1", { added: ["TRASH"] });
  const second = await revision();
  assert.notEqual(second, first);
  reportLabels(hub, "m1", { removed: ["TRASH"] });
  assert.equal(await revision(), first);
  reportLabels(hub, "m2", { added: ["SPAM"] });
  assert.ok(![first, second].includes(await revision()), "another email than before");
  reportLabels(hub, "m2", { removed: ["SPAM"] });
  hub.ingestInboundEvent({ kind: "message.deleted", channel: "gmail", accountId: "default", externalThreadId: "mail", externalMessageId: "m1" });
  assert.notEqual(await revision(), first);
});

test("hidden emails do not use up the matches that a search checks", async (t) => {
  const { hub, threadId } = await withMail(t);
  receiveMail(hub, { externalId: "m2", text: "The plan in the trash", ts: NOW, labelIds: ["TRASH"] });
  const hits = [...hub.store.searchVisibleMessages("sam", "plan", null, 1)];
  assert.deepEqual(hits.map(({ thread, message }) => [thread.id, message.externalId]), [[threadId, "m1"]]);
});

test("what changed while the email was read again counts when it is shared", async (t) => {
  const context = await setup(t, {
    onHistory: () => {
      context.hub.store.removeContractorPerson(context.hub.store.listContractorPeople().find(({ id }) => id === "sam")!, NOW);
      return stored(context.hub, threadId);
    },
  });
  const { threadId } = receiveMail(context.hub, { text: "Hello" });
  context.share(person("sam", []));
  await assert.rejects(context.client.updateContractorGrants("sam", { set: [{ threadId, visibleFrom: 0 }] }), refusedWith(404, "contractor_not_found"));
});

test("a reply needs one visible email from someone else, and exactly one address to send it to", async (t) => {
  const { hub, share, get, saveDraft, callTool } = await setup(t);
  const nobody: readonly (readonly [string, readonly Parameters<typeof receiveMail>[1][]])[] = [
    ["only the owner wrote", [{ text: "a", isFromMe: true, labelIds: ["SENT"] }]],
    ["the only email is hidden", [{ text: "a", labelIds: ["TRASH"] }]],
    ["the newest one names two people", [{ text: "a", ts: NOW - 2 }, { text: "b", ts: NOW - 1, answers: [{ name: "Ana", email: "ana@example.test" }, BEN] }]],
    ["the newest one names nobody else", [{ text: "a", ts: NOW - 2 }, { text: "b", ts: NOW - 1, answers: [] }]],
    ["who it answers was never stored", [{ text: "a", answers: null }]],
    ["the newest one was deleted", [{ text: "a", deleted: true }]],
    ["it names something that is no address", [{ text: "a", answers: [{ name: "Ana", email: "undisclosed" }] }]],
  ];
  for (const [why, mails] of nobody) {
    const threadId = mails.map((mail) => receiveMail(hub, mail, why).threadId)[0]!;
    share(person("sam", [threadId], WHOLE));
    const refused = await saveDraft(threadId, { text: "Hi", clientRequestId: randomUUID() });
    assert.deepEqual([refused.status, refused.body.error?.code ?? refused.body.code], [409, "no_recipient"], why);
    const tool = await callTool("comms_save_draft", { threadId, text: "Hi", clientRequestId: randomUUID() });
    assert.deepEqual([tool.isError, tool.value.code], [true, "no_recipient"], why);
    assert.deepEqual(hub.store.listContractorDrafts(), [], why);
    assert.deepEqual((await get("/api/threads")).body.threads[0].replyTo, { name: null, address: null }, why);
  }
});

test("the owner sees the exact name and address, and the reply goes to that one person", async (t) => {
  const { hub, listed, approve, sent, threadId, text } = await withMailDraft(t);
  // Newer, but not an email the contractor can answer.
  receiveMail(hub, { externalId: "m2", text: "Unsent", ts: NOW - 1, labelIds: ["DRAFT"], isFromMe: true, answers: [BEN] });
  receiveMail(hub, { externalId: "m3", text: "Junk", ts: NOW - 1, labelIds: ["SPAM"], answers: [BEN] });
  assert.deepEqual((await listed()).recipient, { name: "Ana Lopez", address: "ana@example.test" });

  const { draft, prepared } = await approve("ana@example.test", { confirmations: { raceOk: true } });
  assert.deepEqual([prepared, draft.state, draft.delivery?.state, draft.recipient], [null, "approved", "sent", null]);
  assert.equal(sent.length, 1);
  const { text: sentText, replyToExternalId, replyMode, expectedRecipient, cc, excludeRecipients, isGroup } = sent[0]!;
  assert.deepEqual([sentText, replyToExternalId, replyMode, expectedRecipient, cc, excludeRecipients, isGroup],
    [text, "m1", "reply", "ana@example.test", undefined, undefined, false]);
  assert.equal(hub.store.getThread(threadId)!.lastMessageFromMe, true);
});

test("invisible characters in a sender's name are not shown to the owner", async (t) => {
  const { hub, listed } = await withMailDraft(t);
  receiveMail(hub, { externalId: "m2", text: "b", ts: NOW, answers: [{ name: "Ana\u202e Lopez\u200b", email: "ana@example.test" }] });
  assert.deepEqual((await listed()).recipient, { name: "Ana  Lopez", address: "ana@example.test" });
});

test("an approval without the address, or with another one, sends nothing and leaves the draft open", async (t) => {
  const { hub, approve, listed, sent } = await withMailDraft(t);
  for (const bad of [undefined, "", 5 as never, null as never]) {
    await assert.rejects(approve(bad), refusedWith(400, "invalid_request"), String(bad));
  }
  await assert.rejects(approve("ben@example.test"), refusedWith(409, "draft_recipient_changed"));
  assert.deepEqual([sent, (await listed()).state, database(hub).prepare("SELECT * FROM outbox").all()], [[], "pending", []]);
  assert.equal((await approve("Ana@Example.test")).draft.delivery?.state, "sent");
});

test("when a newer email arrives, the owner sees who the reply goes to now, and only that address is used", async (t) => {
  const { hub, approve, listed, sent } = await withMailDraft(t);
  receiveMail(hub, { externalId: "m2", text: "Please answer me instead", sender: "Ben Ortiz", ts: NOW, answers: [BEN] });
  await assert.rejects(approve("ana@example.test", { confirmations: { raceOk: true } }), refusedWith(409, "draft_recipient_changed"));
  assert.deepEqual((await listed()).recipient, { name: "Ben Ortiz", address: "ben@example.test" });

  const asked = await approve("ben@example.test");
  assert.deepEqual([asked.prepared?.verdict.requiredConfirmations, asked.draft.state, sent.length], [["raceOk"], "pending", 0]);
  await approve("ben@example.test", { confirmations: { raceOk: true } });
  assert.deepEqual(sent.map(({ expectedRecipient, replyToExternalId }) => [expectedRecipient, replyToExternalId]), [["ben@example.test", "m2"]]);
});

test("when the email it answers is gone, the approval is refused and the draft stays open", async (t) => {
  const { hub, approve, listed, sent } = await withMailDraft(t);
  hub.ingestInboundEvent({
    kind: "message.labels", channel: "gmail", accountId: "default", externalThreadId: "mail", externalMessageId: "m1", added: ["TRASH"],
  });
  await assert.rejects(approve("ana@example.test"), refusedWith(409, "draft_recipient_changed"));
  const { state, recipient } = await listed();
  assert.deepEqual([state, recipient, sent], ["pending", null, []]);
});

test("a repeat of a saved request gets the same draft, also when there is no one to answer any more", async (t) => {
  const { hub, threadId, saveDraft } = await withMail(t);
  const request = { text: "Thanks", clientRequestId: randomUUID() };
  const first = await saveDraft(threadId, request);
  reportLabels(hub, "m1", { added: ["TRASH"] });
  const again = await saveDraft(threadId, request);
  assert.deepEqual([first.status, again.status, again.body], [201, 200, first.body]);
  const other = await saveDraft(threadId, { ...request, text: "Something else" });
  assert.deepEqual([other.status, other.body.error?.code ?? other.body.code], [409, "client_request_id_conflict"]);
  const fresh = await saveDraft(threadId, { ...request, clientRequestId: randomUUID() });
  assert.deepEqual([fresh.status, fresh.body.error?.code ?? fresh.body.code], [409, "no_recipient"]);
});

test("the contact rules count for the address a reply goes to, also when only Reply-To names it", async (t) => {
  const HELD = { name: "Ana Lopez", email: "Ana.Private@example.test" };
  const answersHeld = { externalId: "m2", text: "Answer me here", ts: NOW, answers: [{ ...HELD, email: "ana.private@example.test" }] };
  const blocked = [{ name: "Private Ana", handles: [HELD.email] }];
  const byConfig = { config: { channels: { gmail: { enabled: true, allowSends: true, allowGroupSends: true } }, policy: { doNotContact: blocked } } };
  for (const isGroup of [false, true]) {
    const { hub, approve, sent, listed } = await withMailDraft(t, byConfig);
    receiveMail(hub, answersHeld, "mail", { isGroup });
    const { prepared } = await approve("ana.private@example.test", { confirmations: { raceOk: true } });
    assert.deepEqual([prepared?.verdict.hardBlocked, prepared?.verdict.findings.some(({ code }) => code === "dnc_blocked")], [true, true]);
    assert.deepEqual([sent, (await listed()).state], [[], "pending"]);
  }

  const { hub, approve, sent } = await withMailDraft(t);
  receiveMail(hub, answersHeld);
  const contact = { id: "ct_ana", displayName: "Private Ana", identities: [{ channel: "gmail", handle: HELD.email }] };
  hub.store.upsertContact({ ...contact, vipHold: true });
  const held = await approve("ana.private@example.test", { confirmations: { raceOk: true } });
  assert.deepEqual([held.prepared?.verdict.requiredConfirmations, sent.length], [["typedYes"], 0]);
  hub.store.upsertContact({ ...contact, vipHold: true, doNotContact: true });
  const stopped = await approve("ana.private@example.test", { confirmations: { raceOk: true, typedYes: "YES" } });
  assert.deepEqual([stopped.prepared?.verdict.hardBlocked, sent.length], [true, 0]);
  hub.store.upsertContact({ ...contact, vipHold: true, doNotContact: false });
  const yes = await approve("ana.private@example.test", { confirmations: { raceOk: true, typedYes: "YES" } });
  assert.deepEqual([yes.draft.delivery?.state, sent.length], ["sent", 1]);
});

test("a rule for the address and a rule for the conversation both count, and the stricter one decides", async (t) => {
  const rules = (...doNotContact: readonly DncEntryConfig[]) => ({
    config: { channels: { gmail: { enabled: true, allowSends: true, allowGroupSends: true } }, policy: { doNotContact } },
  });
  const byReplyTo = { externalId: "m2", text: "Answer me here", ts: NOW, answers: [BEN] };
  const severities = async (opts: Options, isGroup: boolean, prepare?: (hub: CommsHub) => void) => {
    const { hub, approve, sent } = await withMailDraft(t, opts);
    receiveMail(hub, byReplyTo, "mail", { isGroup, handles: ["ana@example.test"] });
    prepare?.(hub);
    const { prepared } = await approve(BEN.email, { confirmations: { raceOk: true } });
    assert.equal(sent.length, prepared ? 0 : 1);
    return prepared?.verdict.findings.filter(({ stage }) => stage === "dnc_and_holds").map(({ severity }) => severity);
  };
  const ben = { name: "Ben", handles: [BEN.email] };
  // Someone else in the group is on the list, which is only a note there. The address is blocked by the config.
  assert.deepEqual(await severities(rules(ben), true, (hub) => hub.store.upsertContact({
    id: "ct_ana", displayName: "Ana", doNotContact: true, identities: [{ channel: "gmail", handle: "ana@example.test" }],
  })), ["hard_block"]);
  // The address is only noted. The same person is blocked under the address in the conversation.
  assert.deepEqual(await severities(rules({ ...ben, mode: "log" }, { ...ben, handles: ["ana@example.test"] }), false),
    ["advisory", "hard_block"]);
  assert.equal(await severities(rules({ ...ben, mode: "log" }), false), undefined);
});

test("what a developer must not read counts for the address a reply goes to", async (t) => {
  const config = { policy: { developers: [{ name: "Ben Ortiz", handles: [BEN.email], neverTellTerms: ["client budget"] }] } };
  const { hub, approve, sent } = await withMailDraft(t, { config }, "The client budget is fine.");
  receiveMail(hub, { externalId: "m2", text: "Answer me here", ts: NOW, answers: [BEN] });
  const held = await approve(BEN.email, { confirmations: { raceOk: true } });
  assert.deepEqual([held.prepared?.verdict.requiredConfirmations, sent.length], [["devOk"], 0]);
  const yes = await approve(BEN.email, { confirmations: { raceOk: true, devOk: true } });
  assert.deepEqual([yes.draft.delivery?.state, sent.length], ["sent", 1]);
});

test("an email that Gmail refused to answer is hidden, also when it cannot be read again", async (t) => {
  let isDown = true;
  const { hub, get, approve, threadId } = await withMailDraft(t, {
    onSend: () => ({ outcome: "failed_before_send", error: "The email this answers is in the spam now" }),
    onHistory: () => {
      if (isDown) throw new Error("Gmail is down");
      return stored(hub, threadId).map((message) => relabeled(message, "SPAM"));
    },
  });
  t.mock.method(console, "error", () => {});
  await approve("ana@example.test");
  assert.deepEqual((await get("/api/threads")).body.threads, []);
  isDown = false;
  await hub.syncChannel("gmail");
  assert.deepEqual((await get(`/api/threads/${threadId}/messages`)).body.messages, []);
});

test("when Gmail refuses because the answered email is gone, the owner sees who is next", async (t) => {
  const { hub, approve, listed, threadId } = await withMailDraft(t, {
    onSend: () => ({ outcome: "failed_before_send", error: "The email this answers is in the trash now" }),
    onHistory: () => stored(hub, threadId).map((message) => message.externalId === "m1" ? relabeled(message, "TRASH") : message),
  });
  receiveMail(hub, { externalId: "m0", text: "Earlier", ts: NOW - 20, answers: [BEN] });
  const { draft } = await approve("ana@example.test", { confirmations: { raceOk: true } });
  assert.deepEqual([draft.state, draft.delivery?.state, draft.recipient?.address, (await listed()).recipient?.address],
    ["pending", "failed_before_send", "ben@example.test", "ben@example.test"]);
});

test("when Gmail would send it to someone else, nothing goes out and the draft can be approved again", async (t) => {
  let error: string | null = "The reply would go to ben@example.test";
  const { approve, listed, contractorState } = await (async () => {
    const context = await withMailDraft(t, {
      onSend: () => error ? { outcome: "failed_before_send", error } : { outcome: "sent", externalMessageId: "s1", ts: NOW },
    });
    return { ...context, contractorState: async () => (await context.get("/api/drafts")).body.drafts[0].state };
  })();
  const { draft } = await approve("ana@example.test");
  assert.deepEqual([draft.state, draft.delivery, draft.recipient?.address], ["pending", { state: "failed_before_send", error }, "ana@example.test"]);
  assert.equal(await contractorState(), "waiting");
  error = null;
  assert.equal((await approve("ana@example.test")).draft.delivery?.state, "sent");
  assert.equal((await listed()).recipient, null);
});

test("the owner's own email carries no expected recipient, and the API cannot set one", async (t) => {
  const { client, sent, threadId } = await withMail(t);
  const { draftId, textHash } = await client.prepareMessage(
    { threadId, text: "From me", replyMode: "reply", expectedRecipient: "ben@example.test" } as never);
  await client.sendMessage({ draftId, textHash, clientRequestId: randomUUID() });
  assert.equal(sent.length, 1);
  assert.equal("expectedRecipient" in sent[0]!, false);
});

test("a hub that hands email to another worker does not send a contractor's reply, because it cannot check the address", async (t) => {
  const { hub, approve, listed, sent } = await withMailDraft(t);
  t.mock.method(hub as unknown as { resolveTargetHost: () => string }, "resolveTargetHost", () => "mac-edge");
  await assert.rejects(approve("ana@example.test"), refusedWith(501, "unsupported_capability"));
  assert.deepEqual([sent, (await listed()).state], [[], "pending"]);
  assert.deepEqual(database(hub).prepare("SELECT state FROM outbox").all().map(({ state }) => state), ["denied"]);
});

test("a chat draft names no recipient and needs none", async (t) => {
  const { hub, share, saveDraft, client, sent, get } = await setup(t);
  const { threadId } = receive(hub, "ana", { text: "Hello" });
  share(person("sam", [threadId]));
  assert.equal((await get("/api/threads")).body.threads[0].replyTo, null);
  await saveDraft(threadId, { text: "Hi Ana", clientRequestId: randomUUID() });
  const [draft] = (await client.listContractorDrafts()).drafts;
  assert.equal(draft!.recipient, null);
  await client.approveContractorDraft(draft!.id, { threadId, text: "Hi Ana", clientRequestId: randomUUID() });
  assert.deepEqual([sent.length, sent[0]!.replyMode, "expectedRecipient" in sent[0]!], [1, undefined, false]);
});

test("an email shows its quoted text and signature like the owner's app, as text and safe links only", async (t) => {
  const { hub, share, get, callTool } = await setup(t);
  const text = "Looks good.\n\n![logo](https://track.example.test/open.gif) <img src=x onerror=alert(1)>\n\n[site](javascript:alert(1))\n\n" +
    "-- \nAna Lopez\nExample Studio\n\nOn Mon, Jan 5, 2026 at 9:00 AM Ben <ben@example.test> wrote:\n> The older words\n> https://team.slack.com/archives/C0123ABCD";
  const { threadId } = receiveMail(hub, { text, extra: { labelIds: ["INBOX"], replyTo: [BEN] } });
  share(person("sam", [threadId], WHOLE), person("kim", []));
  const [message] = (await get(`/api/threads/${threadId}/messages`)).body.messages;
  assert.equal(message.formatted.layout, "email");
  assert.match(message.formatted.signature.rawText, /Example Studio/);
  assert.match(JSON.stringify(message.formatted.quoted.blocks), /The older words/);
  assert.match(message.text, /Looks good[^]*The older words/);
  assert.doesNotMatch(JSON.stringify(message), /C0123ABCD/);
  const kinds = new Set<string>();
  const hrefs: string[] = [];
  JSON.stringify(message.formatted, (key, value) => {
    if (key === "kind") kinds.add(value);
    if (key === "href") hrefs.push(value);
    return value;
  });
  assert.ok(![...kinds].some((kind) => /image|html/i.test(kind)), [...kinds].join());
  assert.ok(hrefs.every((href) => /^https?:/.test(href)), hrefs.join());
  assert.equal((await get("/api/threads")).body.threads[0].lastMessagePreview.includes("older words"), false);
  assert.equal((await callTool("comms_read_thread", { threadId })).value.messages[0].text, message.text);
  assert.equal((await get("/api/threads", KIM)).body.threads.length, 0);
});
