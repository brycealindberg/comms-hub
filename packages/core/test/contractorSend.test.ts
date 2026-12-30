import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createContractorServer } from "../src/index.ts";
import { KIM, NOW, SAM, builtPage, fetchImpl, person, receive, receiveMail, setup, snapshot } from "./contractorHelpers.ts";

type Options = Parameters<typeof setup>[1];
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
  const { client, rpc, callTool, sent, mine, threadId } = await withSender(t);
  await client.updateContractor("sam", { canSend: false });
  await client.updateContractor("sam", { canSend: true });
  assert.deepEqual([(await mine()).state, sent], ["waiting", []]);
  const { tools } = (await rpc("tools/list")).body.result;
  assert.deepEqual(tools.map(({ name }: { name: string }) => name), [
    "comms_list_threads", "comms_read_thread", "comms_search", "comms_save_draft", "comms_list_drafts", "comms_withdraw_draft",
  ]);
  const saved = await callTool("comms_save_draft", { threadId, text: "Yes, today", clientRequestId: randomUUID() });
  assert.deepEqual([saved.value.draft.state, sent], ["waiting", []]);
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
