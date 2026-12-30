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
  const saved = await saveDraft(threadId, { text, clientRequestId: randomUUID() });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const draftId = String(saved.body.draft.id);
  const send = async (body: object = {}, headers: Record<string, string> = {}) => {
    const res = await raw("POST", `/api/drafts/${draftId}/send`, { ...SAM, ...sameOrigin, ...headers }, JSON.stringify({ threadId, ...body }));
    return { status: res.status, text: res.text, body: JSON.parse(res.text) };
  };
  const mine = async () => (await get("/api/drafts")).body.drafts[0];
  return { ...context, threadId, draftId, text, send, mine };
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

test("a send check asks first, and only what was confirmed counts", async (t) => {
  const { hub, send, sent, mine } = await withSender(t, { text: "The price is $500, Sam" });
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
  assert.deepEqual([asked.flat().sort(), (await mine()).state, sent.length], [["moneyOk", "ownName", "raceOk"], "sent", 1]);
});

test("a check that only the owner can answer keeps the draft waiting for them, and says nothing about it", async (t) => {
  const contact = { id: "ct_ana", displayName: "Private Ana", identities: [{ channel: "whatsapp", handle: "ana@example.test" }] };
  for (const rule of [{ vipHold: true }, { doNotContact: true }]) {
    const { hub, send, sent, client, threadId, text, draftId } = await withSender(t);
    receive(hub, "ana", { text: "Is the plan ready?", ts: NOW - 10, externalId: "again" }, { title: "Ana Lopez", handles: ["ana@example.test"] });
    hub.store.upsertContact({ ...contact, ...rule });
    const all = ["raceOk", "typedYes", "devOk", "newChatTo", "resendOk", "moneyOk", "overrideReason"];
    const res = await send({ confirmed: all, confirmations: { typedYes: "YES" } });
    assert.deepEqual([res.body.confirm, res.body.needsOwner, res.body.draft.state, sent.length], [[], true, "waiting", 0]);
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
