import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import test, { type TestContext } from "node:test";
import { createContractorServer } from "../src/index.ts";
import { KIM, NOW, SAM, builtPage, fetchImpl, person, receive, receiveMail, setup, snapshot } from "./contractorHelpers.ts";

type Options = Parameters<typeof setup>[1];
type Rpc = Awaited<ReturnType<typeof setup>>["rpc"];
const DRAFT_TOOLS = [
  "comms_list_threads", "comms_read_thread", "comms_search", "comms_save_draft", "comms_list_files", "comms_upload_file",
  "comms_list_drafts", "comms_withdraw_draft",
];
const toolNames = async (rpc: Rpc): Promise<string[]> =>
  (await rpc("tools/list")).body.result.tools.map(({ name }: { name: string }) => name);
const WHOLE = new Date(0).toISOString();

/** One conversation, one draft that Sam saved in it, and Sam may send. */
async function withSender(t: TestContext, { opts, text = "Thanks Ana, the plan is ready.", mail = false }: {
  readonly opts?: Options; readonly text?: string; readonly mail?: boolean;
} = {}) {
  const context = await setup(t, opts);
  const { hub, share, saveDraft, client, raw, get, sameOrigin } = context;
  const { threadId } = mail
    ? receiveMail(hub, { externalId: "m1", text: "Is the plan ready?", ts: NOW - 10 })
    : receive(hub, "ana", { text: "Is the plan ready?", ts: NOW - 10 }, { title: "Ana Lopez" });
  share(person("sam", [threadId], WHOLE), person("kim", [threadId], WHOLE));
  await client.updateContractor("sam", { canSend: true });
  const write = async (words: string, more: object = {}) => {
    const saved = await saveDraft(threadId, { text: words, clientRequestId: randomUUID(), ...more });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    return String(saved.body.draft.id);
  };
  const draftId = await write(text);
  const sendDraft = async (id: string, body: object = {}, headers: Record<string, string> = {}) => {
    const res = await raw("POST", `/api/drafts/${id}/send`, { ...SAM, ...sameOrigin, ...headers }, JSON.stringify({ threadId, ...body }));
    return { status: res.status, text: res.text, body: JSON.parse(res.text) };
  };
  const send = (body?: object, headers?: Record<string, string>) => sendDraft(draftId, body, headers);
  const mine = async () => (await get("/api/drafts")).body.drafts[0];
  return { ...context, threadId, draftId, text, write, sendDraft, send, mine };
}

test("someone who may send sends their reply at once and only once, and the owner sees that they did", async (t) => {
  const { hub, client, sent, get, send, mine, draftId, text } = await withSender(t);
  assert.equal((await get("/api/me")).body.canSend, true);
  const first = await send();
  assert.deepEqual([first.status, first.body.confirm, first.body.needsOwner], [200, [], false]);
  assert.deepEqual([first.body.draft.state, first.body.draft.sentByMe, first.body.draft.changed], ["sent", true, false]);
  assert.deepEqual((await Promise.all([send(), send()])).map(({ body }) => body), [first.body, first.body]);
  assert.deepEqual([sent.map((req) => req.text), await mine()], [[text], first.body.draft]);

  const [draft] = (await client.listContractorDrafts({ state: "approved" })).drafts;
  assert.deepEqual([draft!.id, draft!.sentByContractor, draft!.sentText, draft!.delivery?.state], [draftId, true, text, "sent"]);
  assert.equal(hub.store.getOutboxByDraftId(hub.store.getContractorDraft(draftId)!.outboxDraftId!)!.source, "contractor-direct");
});

test("two sends of one draft at the same moment send once", async (t) => {
  const { send, sent } = await withSender(t);
  const answers = await Promise.all([send(), send(), send()]);
  assert.deepEqual([answers.map(({ status }) => status), sent.length], [[200, 200, 200], 1]);
});

test("nobody else can send it: not from another site, not another person, and not once the owner turned it off", async (t) => {
  const { hub, client, sent, get, send, mine, draftId, threadId, text } = await withSender(t);
  await get("/api/me", KIM);
  const before = snapshot(hub);
  await client.updateContractor("sam", { canSend: true });
  assert.equal((await send({}, { origin: "https://evil.example.test", "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await send({}, { "content-type": "text/plain" })).status, 415);
  assert.equal(snapshot(hub), before);

  assert.equal((await send({}, KIM)).status, 403, "Kim sees the conversation and may not send");
  await client.updateContractor("kim", { canSend: true });
  assert.equal((await send({}, KIM)).status, 404, "the draft is Sam's");
  await client.updateContractor("sam", { canSend: false });
  const off = await send();
  assert.deepEqual([off.status, off.body.error?.code ?? off.body.code], [403, "sending_off"]);
  assert.deepEqual([(await mine()).state, sent], ["waiting", []]);

  const approved = await client.approveContractorDraft(draftId, { threadId, text, clientRequestId: randomUUID() });
  assert.deepEqual([approved.draft.sentByContractor, (await mine()).sentByMe, sent.length], [false, false, 1]);
});

test("a send check asks first, also in report mode, and only what was confirmed counts", async (t) => {
  for (const mode of ["enforce", "report"] as const) {
    const { hub, send, sent, mine } = await withSender(t, { text: "The price is $500, Sam", opts: { config: { policy: { mode } } } });
    receive(hub, "ana", { text: "One more thing", ts: NOW });
    const asked: unknown[] = [];
    const confirmed: string[] = [];
    for (;;) {
      const { status, body } = await send({ confirmed });
      assert.equal(status, 200);
      if (body.confirm.length === 0) break;
      assert.deepEqual([body.needsOwner, body.draft.state, body.draft.failed, sent.length], [false, "waiting", false, 0]);
      asked.push(body.confirm);
      confirmed.push(...body.confirm);
      assert.ok(asked.length < 5, "it must not keep asking");
    }
    assert.deepEqual([asked.flat().sort(), (await mine()).state, sent.length], [["moneyOk", "ownName", "raceOk"], "sent", 1], mode);
  }
});

test("a repeated text and an unusual style ask too, and go out once they are confirmed", async (t) => {
  const { write, sendDraft, send, sent, text } = await withSender(t);
  await send();
  for (const [words, check] of [[text, "resendOk"], ["word ".repeat(200).trim(), "overrideReason"]] as const) {
    const before = sent.length;
    const id = await write(words);
    const asked = (await sendDraft(id)).body;
    assert.deepEqual([asked.confirm, asked.needsOwner, sent.length], [[check], false, before]);
    assert.equal((await sendDraft(id, { confirmed: [check] })).body.draft.state, "sent");
    assert.equal(sent.length, before + 1);
  }
});

test("a message that was not on the screen yet asks, and the newest one that was shown does not", async (t) => {
  const { hub, get, write, sendDraft, threadId, sent } = await withSender(t);
  const lastShownMessageId = (await get(`/api/threads/${threadId}/messages`)).body.messages.at(-1).id;
  const asked = async (words: string, more: object) => (await sendDraft(await write(words, more))).body.confirm;
  receive(hub, "ana", { text: "Stop, do not send it", ts: NOW - 1 });
  assert.deepEqual(await asked("Sending it now", { lastShownMessageId }), ["raceOk"]);
  assert.deepEqual(await asked("Here it is", { lastShownMessageId: null }), ["raceOk"]);
  assert.deepEqual(sent, []);
  const newest = (await get(`/api/threads/${threadId}/messages`)).body.messages.at(-1).id;
  assert.deepEqual([await asked("I have stopped", { lastShownMessageId: newest }), sent.length], [[], 1]);
});

test("a name with a hyphen or an apostrophe is found too, and a reply that went out is not asked about again", async (t) => {
  for (const [name, text] of [["Jean-Luc Example", "Best, Jean-Luc"], ["D'Arcy Example", "Best, D\u2019Arcy"]] as const) {
    const { client, send, sent } = await withSender(t, { text });
    await client.updateContractor("sam", { name });
    assert.deepEqual([(await send()).body.confirm, sent.length], [["ownName"], 0], name);
    assert.equal((await send({ confirmed: ["ownName"] })).body.draft.state, "sent");
    const again = (await send()).body;
    assert.deepEqual([again.confirm, again.draft.state, sent.length], [[], "sent", 1]);
  }
});

test("turning it on sends no draft that waits, and gives AI tools no way to send", async (t) => {
  const { client, rpc, sent, mine, callTool, draftId, threadId } = await withSender(t);
  await client.updateContractor("sam", { canSend: false });
  await client.updateContractor("sam", { canSend: true });
  assert.deepEqual([(await mine()).state, sent], ["waiting", []]);
  assert.deepEqual(await toolNames(rpc), DRAFT_TOOLS);
  const call = (await rpc("tools/call", { name: "comms_send_draft", arguments: { draftId, threadId, lastMessageId: "" } })).body;
  assert.deepEqual([call.error?.code, sent], [-32602, []]);
  const saved = await callTool("comms_save_draft", { threadId, text: "Yes, today", clientRequestId: randomUUID() });
  assert.deepEqual([saved.value.draft.state, sent], ["waiting", []]);
});

/** Sam's AI tools may send too. `sendWithTool` first reads the conversation, as a tool has to. */
async function withAiSender(t: TestContext, options: Parameters<typeof withSender>[1] = {}) {
  const context = await withSender(t, options);
  const { client, callTool, threadId, draftId } = context;
  await client.updateContractor("sam", { aiCanSend: true });
  const newestId = async (): Promise<string> =>
    (await callTool("comms_read_thread", { threadId })).value.messages.at(-1).id;
  const sendWithTool = async (more: object = {}) =>
    callTool("comms_send_draft", { draftId, threadId, lastMessageId: await newestId(), ...more });
  return { ...context, newestId, sendWithTool };
}

test("an AI tool that may send sends a saved draft once, and the owner sees that the tool did it", async (t) => {
  const { hub, client, rpc, sent, get, callTool, threadId, newestId, sendWithTool, send } = await withAiSender(t);
  assert.deepEqual([(await get("/api/me")).body.aiCanSend, await toolNames(rpc)], [true, [...DRAFT_TOOLS, "comms_send_draft"]]);
  const text = "Yes, today";
  const saved = await callTool("comms_save_draft", { threadId, text, clientRequestId: randomUUID() });
  const { id } = saved.value.draft;
  assert.deepEqual([saved.value.draft.state, sent], ["waiting", []], "saving does not send");

  const call = { draftId: id, lastMessageId: await newestId() };
  const answers = await Promise.all([sendWithTool(call), sendWithTool(call), sendWithTool(call)]);
  assert.deepEqual([answers.map(({ isError }) => isError), sent.map((req) => req.text)], [[false, false, false], [text]]);
  const again = await sendWithTool(call);
  assert.deepEqual([again.value.draft.state, again.value.draft.sentByMe, again.value.note, sent.length], ["sent", true, "It was sent.", 1]);

  assert.equal((await send({ confirmed: ["raceOk"] })).body.draft.state, "sent", "the page still sends the other draft");
  const { drafts } = await client.listContractorDrafts({ state: "approved" });
  assert.deepEqual(drafts.map((draft) => [draft.id === id, draft.sentByContractor, draft.sentByAiTool]).sort(), [[false, true, false], [true, true, true]]);
  assert.equal(hub.store.getOutboxByDraftId(hub.store.getContractorDraft(id)!.outboxDraftId!)!.source, "contractor-ai");
});

test("an AI tool can confirm nothing: what a check asks waits for the person, who can still send it", async (t) => {
  const cases = [
    ["The price is $500", "moneyOk", /names a price/], ["Best, Sam", "ownName", /own name/],
    ["word ".repeat(200).trim(), "overrideReason", /other messages/],
  ] as const;
  for (const mode of ["enforce", "report"] as const) {
    for (const [text, check, why] of cases) {
      const { sendWithTool, send, sent, mine } = await withAiSender(t, { text, opts: { config: { policy: { mode } } } });
      const { isError, value } = await sendWithTool();
      assert.deepEqual([isError, value.draft.state, (await mine()).state, sent], [false, "waiting", "waiting", []], `${mode} ${check}`);
      assert.match(value.note, why);
      assert.match(value.note, /^Not sent\. The person has to check/);
      const forced = await sendWithTool({ confirmed: [check] });
      assert.deepEqual([forced.isError, forced.value.code, sent], [true, "invalid_arguments", []]);
      assert.equal((await send({ confirmed: [check] })).body.draft.state, "sent");
    }
  }
  const repeated = await withAiSender(t);
  await repeated.sendWithTool();
  const twin = await repeated.sendWithTool({ draftId: await repeated.write(repeated.text) });
  assert.deepEqual([twin.value.draft.state, repeated.sent.length], ["waiting", 1]);
  assert.match(twin.value.note, /same text/);
});

test("an AI tool sends nothing past a message it did not read, or one that came after the draft", async (t) => {
  const { hub, newestId, sendWithTool, write, sent } = await withAiSender(t);
  const old = await newestId();
  receive(hub, "ana", { text: "Stop, do not send it", ts: NOW - 1 });
  for (const lastMessageId of [old, "", undefined, null]) {
    const { value } = await sendWithTool({ lastMessageId });
    assert.deepEqual([value.draft.state, sent], ["waiting", []]);
    assert.match(value.note, /lastMessageId is not the newest message/);
  }
  const late = await sendWithTool();
  assert.deepEqual([late.value.draft.state, sent], ["waiting", []]);
  assert.match(late.value.note, /arrived after this draft was saved/);
  assert.equal((await sendWithTool({ draftId: await write("I have stopped") })).value.draft.state, "sent");
  assert.deepEqual(sent.map(({ text }) => text), ["I have stopped"]);
});

test("an AI tool cannot send what the owner has to approve, and does not learn why", async (t) => {
  const { hub, sendWithTool, sent } = await withAiSender(t);
  receive(hub, "ana", { text: "Is the plan ready?", ts: NOW - 10, externalId: "again" }, { title: "Ana Lopez", handles: ["ana@example.test"] });
  hub.store.upsertContact({
    id: "ct_ana", displayName: "Private Ana", identities: [{ channel: "whatsapp", handle: "ana@example.test" }], vipHold: true,
  });
  const { value } = await sendWithTool({ draftId: undefined });
  assert.equal(value.code, "not_found");
  const held = await sendWithTool();
  assert.deepEqual([held.value.draft.state, sent], ["waiting", []]);
  assert.match(held.value.note, /^Not sent\. \w+ has to approve this reply\. The draft waits for them\.$/);
});

test("an AI tool sends an email only to the address it names, and nothing for another person or conversation", async (t) => {
  const { hub, client, callTool, sendWithTool, threadId, draftId, newestId, sent } = await withAiSender(t, { mail: true });
  const refusal = async (more: object) => {
    const { isError, value } = await sendWithTool(more);
    return [isError, value.code];
  };
  assert.deepEqual(await refusal({}), [true, "recipient_required"]);
  assert.deepEqual(await refusal({ recipient: "ben@example.test" }), [true, "draft_recipient_changed"]);
  assert.deepEqual(await refusal({ recipient: "ana@example.test", threadId: "th_other" }), [true, "not_found"]);
  const { threadId: private_ } = receive(hub, "ben", { text: "Private" });
  assert.deepEqual(await refusal({ recipient: "ana@example.test", threadId: private_ }), [true, "not_found"]);
  await client.updateContractor("kim", { canSend: true });
  await client.updateContractor("kim", { aiCanSend: true });
  const call = { draftId, threadId, lastMessageId: await newestId(), recipient: "ana@example.test" };
  assert.equal((await callTool("comms_send_draft", call, KIM)).value.code, "not_found", "the draft is Sam's");
  assert.deepEqual(sent, []);
  assert.equal((await sendWithTool({ recipient: "ana@example.test" })).value.draft.state, "sent");
  assert.equal(sent.length, 1);
});

test("an AI tool whose right to send ends while its request is still on the way sends nothing", async (t) => {
  const { hub, baseUrl, threadId, draftId, newestId, sent, mine } = await withAiSender(t);
  const { hostname, port } = new URL(baseUrl);
  const { store } = hub;
  const sam = store.getContractorPerson("sam")!;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
    name: "comms_send_draft", arguments: { draftId, threadId, lastMessageId: await newestId() },
  } });
  const answer = await new Promise<string>((resolve, reject) => {
    const req = httpRequest({
      hostname, port, method: "POST", path: "/mcp", agent: false, headers: {
        ...SAM, "content-type": "application/json", accept: "application/json, text/event-stream",
        "content-length": Buffer.byteLength(body),
      },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (part) => { text += part; }).on("end", () => resolve(text));
    });
    req.on("error", reject).flushHeaders();
    const find = t.mock.method(store, "findContractorByEmail", (email: string) => {
      find.mock.restore();
      setImmediate(() => {
        store.updateContractorPerson(sam, { ...sam, aiCanSend: false }, NOW);
        req.end(body);
      });
      return store.findContractorByEmail(email);
    });
  });
  assert.match(answer, /sending_off/);
  assert.deepEqual([(await mine()).state, sent], ["waiting", []]);
});

test("a request with many sends stops at the first one after the owner turned something off", async (t) => {
  for (const off of [{ aiCanSend: false }, { canSend: false }, { mcpEnabled: false }, { enabled: false }]) {
    const { hub, client, share, raw, saveDraft, sent } = await setup(t, { onSend: async () => {
      await turnOff();
      return { outcome: "sent", externalMessageId: randomUUID(), ts: NOW - 5 };
    } });
    const turnOff = () => client.updateContractor("sam", off);
    const chats = ["ana", "ben", "cat"].map((room) => receive(hub, room, { text: "Ready?", ts: NOW - 10 }));
    share(person("sam", chats.map(({ threadId }) => threadId), WHOLE));
    await client.updateContractor("sam", { canSend: true });
    await client.updateContractor("sam", { aiCanSend: true });
    const calls = await Promise.all(chats.map(async ({ threadId, messageId }, id) => {
      const draftId = (await saveDraft(threadId, { text: `Reply number ${id}`, clientRequestId: randomUUID() })).body.draft.id;
      const call = { name: "comms_send_draft", arguments: { draftId, threadId, lastMessageId: messageId } };
      return { jsonrpc: "2.0", id, method: "tools/call", params: call };
    }));
    const { status, text } = await raw("POST", "/mcp", { ...SAM, "content-type": "application/json" }, JSON.stringify(calls));
    assert.deepEqual([status, sent.length], [200, 1], `${JSON.stringify(off)} ${text}`);
  }
});

test("a reply that a queue could not deliver asks about the person's name again", async (t) => {
  const { hub, client, share, saveDraft, callTool, raw, sameOrigin } = await setup(t, {
    config: { channels: { imessage: { enabled: true, allowSends: true } } },
  });
  const { threadId, messageId } = receive(hub, "ana", { text: "Is it ready?", ts: NOW - 5 }, { channel: "imessage" });
  share(person("sam", [threadId], WHOLE));
  await client.updateContractor("sam", { canSend: true });
  await client.updateContractor("sam", { aiCanSend: true });
  const draftId = (await saveDraft(threadId, { text: "It is ready. Best, Sam", clientRequestId: randomUUID() })).body.draft.id;
  const queue = () => hub.pullEdgeOutbox({ edgeId: "mac-edge", channels: ["imessage"] }).items;
  const ways = {
    tool: async () => (await callTool("comms_send_draft", { draftId, threadId, lastMessageId: messageId })).value.note,
    page: async () => (await raw("POST", `/api/drafts/${draftId}/send`, { ...SAM, ...sameOrigin }, JSON.stringify({ threadId }))).text,
  };
  for (const [way, asked] of [["tool", /own name/], ["page", /"confirm":\["ownName"\]/]] as const) {
    await client.approveContractorDraft(draftId, { threadId, text: "It is ready.", clientRequestId: randomUUID() });
    const [item] = queue();
    hub.ackEdgeOutbox({ edgeId: "mac-edge", draftId: item!.draftId, outcome: "failed_before_send", error: "closed" });
    assert.match(await ways[way](), asked);
    assert.deepEqual(queue(), [], way);
  }
});

test("a check that only the owner can answer keeps the draft waiting for them, and says nothing about it", async (t) => {
  const contact = { id: "ct_ana", displayName: "Private Ana", identities: [{ channel: "whatsapp", handle: "ana@example.test" }] };
  const rules = [{ vipHold: true }, { doNotContact: true }, { neverTell: true }];
  for (const { mode, neverTell, ...rule } of rules.flatMap((each) =>
    (["enforce", "report"] as const).map((mode) => ({ vipHold: false, neverTell: false, ...each, mode })))) {
    const opts = { config: { policy: { mode, neverTellTerms: neverTell ? ["plan"] : [] } } };
    const { hub, send, sent, client, threadId, text, draftId } = await withSender(t, { opts });
    receive(hub, "ana", { text: "Is the plan ready?", ts: NOW - 10, externalId: "again" }, { title: "Ana Lopez", handles: ["ana@example.test"] });
    hub.store.upsertContact({ ...contact, ...rule });
    const all = ["raceOk", "typedYes", "devOk", "newChatTo", "resendOk", "moneyOk", "overrideReason"];
    const res = await send({ confirmed: all, confirmations: { typedYes: "YES" } });
    assert.deepEqual([res.body.confirm, res.body.needsOwner, res.body.draft.state, sent.length], [[], true, "waiting", 0], `${mode} ${JSON.stringify(rule)}`);
    assert.ok(!/private ana|vip|contact/i.test(res.text), res.text);
    if (!rule.vipHold) continue;
    await client.approveContractorDraft(draftId, {
      threadId, text, clientRequestId: randomUUID(), confirmations: { raceOk: true, typedYes: "YES" },
    });
    assert.equal(sent.length, 1);
  }
});

test("an email goes out only to the address that was on the screen", async (t) => {
  const { hub, get, send, sent, mine } = await withSender(t, { mail: true });
  const replyTo = async (who = SAM) => (await get("/api/threads", who)).body.threads[0].replyTo;
  assert.deepEqual(await replyTo(), { name: "Ana Lopez", address: "ana@example.test" });
  assert.deepEqual(await replyTo(KIM), { name: "Ana Lopez", address: null }, "only someone who sends sees the address");
  assert.equal((await send()).status, 409);

  receiveMail(hub, {
    externalId: "m2", text: "Answer me", ts: NOW, sender: "Ben Ortiz", answers: [{ name: "Ben Ortiz", email: "ben@example.test" }],
  });
  const moved = await send({ recipient: "ana@example.test", confirmed: ["raceOk"] });
  assert.deepEqual([moved.status, moved.body.error?.code ?? moved.body.code], [409, "draft_recipient_changed"]);
  assert.ok(!moved.text.includes("@"), moved.text);
  assert.deepEqual([(await mine()).state, sent], ["waiting", []]);

  const { address } = await replyTo();
  assert.equal(address, "ben@example.test");
  assert.equal((await send({ recipient: address, confirmed: ["raceOk"] })).body.draft.state, "sent");
  assert.equal(sent.length, 1);
});

test("a draft that moved to another conversation is not sent from the old one", async (t) => {
  const { send, sent, mine } = await withSender(t);
  const res = await send({ threadId: "th_other" });
  assert.deepEqual([res.status, res.body.error?.code ?? res.body.code, (await mine()).state, sent], [409, "draft_thread_changed", "waiting", []]);
});

test("a try that reached nobody can be repeated, and one with an unclear outcome never goes out again", async (t) => {
  const outcomes = [
    { outcome: "failed_before_send", error: "Not connected to +15550100077" },
    { outcome: "uncertain", error: "No answer from +15550100077" },
  ] as const;
  const { send, sent, mine } = await withSender(t, { opts: { onSend: () => outcomes[sent.length - 1]! } });
  const failed = await send();
  assert.deepEqual([failed.body.draft.state, failed.body.draft.failed, failed.body.draft.sentByMe], ["waiting", true, false]);
  await send();
  const unclear = await mine();
  assert.deepEqual([unclear.state, unclear.sentByMe, sent.length], ["uncertain", true, 2]);
  const again = await send();
  assert.deepEqual([again.body.draft.state, sent.length], ["uncertain", 2]);
  assert.ok(!(failed.text + again.text).includes("5550100077"));
});

test("a new build of the page has another version, so an open tab can tell", async (t) => {
  const { hub, get } = await withSender(t);
  const versionOf = async (html: string) => {
    const server = createContractorServer(hub, { fetchImpl, pageDir: builtPage(t, { "index.html": html }) });
    const { baseUrl } = await server.listen();
    t.after(() => server.close());
    return (await (await fetch(`${baseUrl}/api/me`, { headers: SAM })).json() as { pageVersion: string }).pageVersion;
  };
  const [first, same, next] = [await versionOf("one"), await versionOf("one"), await versionOf("two")];
  assert.match(first, /^[0-9a-f]{12}$/);
  assert.deepEqual([same === first, next === first], [true, false]);
  assert.equal((await get("/api/me")).body.pageVersion.length, 12);
});
