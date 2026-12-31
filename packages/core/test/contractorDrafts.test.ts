import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CommsHubApiError, type AdapterSendResult } from "@comms-hub/contracts";
import { approveContractorDraft } from "../src/contractor/approvals.ts";
import { computeTextHash, SqliteStore } from "../src/index.ts";
import { MAX_CONTRACTOR_DRAFT_CHARS } from "../src/contractor/workspace.ts";
import { MAX_CONTRACTOR_BODY_BYTES } from "../src/server/contractorHttp.ts";
import { FLOOR, KIM, NOW, SAM, database, person, receive, setup, snapshot } from "./contractorHelpers.ts";

type Options = Parameters<typeof setup>[1];

/** One conversation that Sam may read, and one draft Sam saved in it. */
async function withDraft(t: TestContext, opts: Options = {}, text = "Thanks Ana, the plan is ready.") {
  const context = await setup(t, opts);
  const { hub, share, saveDraft } = context;
  const { threadId, messageId } = receive(hub, "ana", { text: "Is the plan ready?", ts: NOW - 5 }, { title: "Ana Lopez" });
  share(person("sam", [threadId]));
  const saved = await saveDraft(threadId, { text, clientRequestId: randomUUID() });
  assert.equal(saved.status, 201);
  const draftId = String(saved.body.draft.id);
  const contractorState = async () => (await context.get("/api/drafts")).body.drafts[0].state;
  const stored = () => hub.store.getContractorDraft(draftId)!;
  return { ...context, threadId, messageId, draftId, text, contractorState, stored };
}

const refusedWith = (status: number, code: string) => (err: unknown) => {
  assert.ok(err instanceof CommsHubApiError, String(err));
  assert.deepEqual([err.status, err.code], [status, code]);
  return true;
};
const outboxRows = (hub: Parameters<typeof database>[0]) =>
  database(hub).prepare("SELECT state FROM outbox ORDER BY created_at, draft_id").all().map((row) => row.state);

test("saving a draft sends nothing, creates no outbox row, and a repeat saves it once", async (t) => {
  const { hub, sent, get, saveDraft, share, threadId, messageId } = await withDraft(t);
  const other = receive(hub, "ben", { text: "Hello" });
  share(person("sam", [threadId, other.threadId]));
  const request = { text: "One more thing", clientRequestId: randomUUID() };
  const first = await saveDraft(threadId, request);
  const again = await saveDraft(threadId, request);
  assert.deepEqual([first.status, again.status], [201, 200]);
  assert.deepEqual(again.body, first.body);
  assert.equal((await saveDraft(threadId, { ...request, text: "Changed" })).status, 409);
  assert.equal((await saveDraft(other.threadId, request)).status, 409);

  const saved = hub.store.listContractorDrafts();
  assert.deepEqual(saved.map((draft) => [draft.personId, draft.personName, draft.state, draft.sinceMessageId]),
    [["sam", "Sam Example", "pending", messageId], ["sam", "Sam Example", "pending", messageId]]);
  assert.ok(saved.every((draft) => draft.textHash === computeTextHash(draft.text)));
  assert.deepEqual([outboxRows(hub), sent], [[], []]);
  assert.deepEqual((await get("/api/drafts")).body.drafts.map((draft: { state: string }) => draft.state), ["waiting", "waiting"]);
});

test("the same request id from another person is another draft, and people see only their own", async (t) => {
  const { hub, share, get, saveDraft, threadId } = await withDraft(t);
  share(person("kim", [threadId]));
  const clientRequestId = randomUUID();
  await saveDraft(threadId, { text: "From Sam", clientRequestId });
  const kim = await saveDraft(threadId, { text: "From Kim", clientRequestId }, KIM);
  assert.equal(kim.status, 201);
  assert.deepEqual((await get("/api/drafts", KIM)).body.drafts.map((draft: { text: string }) => draft.text), ["From Kim"]);
  assert.equal(hub.store.listContractorDrafts({ personId: "sam" }).length, 2);
});

test("a draft is refused from another site, in another format, or when it is too long, and nothing is stored", async (t) => {
  const { hub, baseUrl, raw, sameOrigin, threadId, saveDraft } = await withDraft(t);
  const before = snapshot(hub);
  const good = { text: "Hello", clientRequestId: randomUUID() };
  const body = JSON.stringify(good);
  const post = async (headers: Record<string, string>, payload = body) =>
    (await raw("POST", `/api/threads/${threadId}/drafts`, { ...SAM, ...headers }, payload)).status;
  const { origin, "sec-fetch-site": _site, ...noSite } = sameOrigin;
  const { origin: _origin, ...noOrigin } = sameOrigin;
  for (const headers of [
    { ...sameOrigin, origin: "https://evil.example.test" }, { ...sameOrigin, origin: "null" }, noOrigin, { ...noSite, origin },
    { ...sameOrigin, "sec-fetch-site": "cross-site" }, { ...sameOrigin, "sec-fetch-site": "same-site" },
    { ...sameOrigin, origin: `${new URL(baseUrl).protocol}//${new URL(baseUrl).hostname}:1` },
  ]) assert.equal(await post(headers), 403, JSON.stringify(headers));
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data", "application/jsonx", ""]) {
    assert.equal(await post({ ...sameOrigin, "content-type": type }), 415, type);
  }
  assert.equal(await post(sameOrigin, `${body}${" ".repeat(MAX_CONTRACTOR_BODY_BYTES)}`), 413);
  assert.equal(await post(sameOrigin, "not json"), 400);
  for (const [status, bad] of [
    [413, { ...good, text: "x".repeat(MAX_CONTRACTOR_DRAFT_CHARS + 1) }], [400, { ...good, text: " \n" }], [400, { ...good, text: 5 }],
    [400, { ...good, clientRequestId: "1" }], [400, { text: "Hello" }], [400, null], [400, []],
  ] as const) assert.equal((await saveDraft(threadId, bad)).status, status, JSON.stringify(bad)?.slice(0, 80));
  assert.equal(snapshot(hub), before);

  assert.equal((await saveDraft(threadId, { ...good, text: "x".repeat(MAX_CONTRACTOR_DRAFT_CHARS) })).status, 201);
});

test("a body with no stated length is refused at the cap", async (t) => {
  const { hub, baseUrl, sameOrigin, threadId } = await withDraft(t);
  const before = snapshot(hub);
  // `fetch` drops the same-origin header, and the request would be refused for that instead.
  const { hostname, port } = new URL(baseUrl);
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest({
      hostname, port, method: "POST", path: `/api/threads/${threadId}/drafts`, agent: false, signal: AbortSignal.timeout(10_000),
      headers: { ...SAM, ...sameOrigin, "transfer-encoding": "chunked" },
    }, (res) => {
      resolve(res.statusCode);
      req.destroy();
    });
    req.on("error", reject);
    req.write(Buffer.alloc(MAX_CONTRACTOR_BODY_BYTES + 1, " "));
  });
  assert.equal(status, 413);
  assert.equal(snapshot(hub), before);
});

test("a draft is refused when access ends while its text is still on the way", async (t) => {
  const { hub, baseUrl, sameOrigin, share, threadId, draftId, sent } = await withDraft(t);
  const { store } = hub;
  store.updateContractorPerson(store.getContractorPerson("sam")!, { ...store.getContractorPerson("sam")!, canSend: true }, NOW);
  const { hostname, port } = new URL(baseUrl);
  const draft = { text: "Too late", clientRequestId: randomUUID() };
  const page = { path: `/api/threads/${threadId}/drafts`, body: JSON.stringify(draft) };
  const send = { path: `/api/drafts/${draftId}/send`, body: JSON.stringify({ threadId }) };
  const tool = { path: "/mcp", body: JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "comms_save_draft", arguments: { threadId, ...draft } },
  }) };
  const sam = store.getContractorPerson("sam")!;
  const change = (part: Partial<typeof sam>) => {
    const changed = { ...sam, ...part };
    return [() => store.updateContractorPerson(sam, changed, NOW), () => store.updateContractorPerson(changed, sam, NOW)] as const;
  };
  for (const [{ path, body }, expected, end, undo] of [
    [page, 404, () => share(person("sam", [])), () => share(person("sam", [threadId]))],
    [page, 401, ...change({ enabled: false })],
    [page, 401, ...change({ email: "someone.else@example.test" })],
    [tool, 401, ...change({ email: "someone.else@example.test" })],
    [tool, 403, ...change({ mcpEnabled: false })],
    [send, 404, () => share(person("sam", [])), () => share(person("sam", [threadId]))],
    [send, 401, ...change({ enabled: false })],
    [send, 403, ...change({ canSend: false })],
    [page, 401, () => store.removeContractorPerson(sam, NOW), () => {}],
  ] as const) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest({
        hostname, port, method: "POST", path, agent: false,
        headers: { ...SAM, ...sameOrigin, "content-length": Buffer.byteLength(body) },
      }, (res) => resolve(res.resume().statusCode));
      req.on("error", reject).flushHeaders();
      const find = t.mock.method(store, "findContractorByEmail", (email: string) => {
        find.mock.restore();
        setImmediate(() => {
          end();
          req.end(body);
        });
        return store.findContractorByEmail(email);
      });
    });
    assert.equal(status, expected, `${path} ${String(end)}`);
    undo();
  }
  assert.deepEqual([store.listContractorDrafts().map(({ state }) => state), sent], [["pending"], []]);
});

test("approving goes through the policy, sends the owner's exact text once, and a repeat returns that result", async (t) => {
  const { hub, client, sent, get, draftId, threadId, text, stored } = await withDraft(t);
  const { enabled, drafts } = await client.listContractorDrafts({ state: "pending" });
  assert.equal(enabled, true);
  assert.deepEqual(drafts, [{
    id: draftId, personId: "sam", personName: "Sam Example", threadId, threadTitle: "Ana Lopez", channel: "whatsapp", text, files: [],
    state: "pending", sentText: null, sentByContractor: false, sentByAiTool: false, recipient: null, delivery: null, reason: null, createdAt: NOW,
    decidedAt: null,
  }]);

  const edited = "Thanks Ana, the plan is ready now.";
  const request = { threadId, text: edited, clientRequestId: randomUUID() };
  const first = await client.approveContractorDraft(draftId, request);
  assert.equal(first.prepared, null);
  assert.deepEqual([first.draft.state, first.draft.text, first.draft.sentText, first.draft.delivery],
    ["approved", text, edited, { state: "sent", error: null }]);
  assert.deepEqual(sent.map((req) => req.text), [edited]);
  const outbox = hub.store.getOutboxByDraftId(stored().outboxDraftId!)!;
  assert.deepEqual([outbox.source, outbox.text, outbox.verdict?.allow], ["contractor", edited, true]);
  const [shown] = (await get("/api/drafts")).body.drafts;
  assert.deepEqual([shown.state, shown.text, shown.changed], ["sent", text, true]);

  assert.deepEqual(await client.approveContractorDraft(draftId, request), first);
  await assert.rejects(client.approveContractorDraft(draftId, { ...request, clientRequestId: randomUUID() }),
    refusedWith(409, "draft_already_decided"));
  await assert.rejects(client.approveContractorDraft(draftId, { ...request, text: "Other words" }),
    refusedWith(409, "draft_already_decided"), "the same request id with other text must not look like a success");
  await assert.rejects(client.rejectContractorDraft(draftId), refusedWith(409, "draft_already_decided"));
  assert.equal(sent.length, 1);
  assert.deepEqual((await client.listContractorDrafts({ state: "pending" })).drafts, []);
});

test("a hard block returns the verdict, sends nothing and leaves the draft pending", async (t) => {
  const { hub, client, sent, draftId, threadId, text, stored, contractorState } = await withDraft(t, {
    config: { channels: { whatsapp: { enabled: true, allowSends: false } } },
  });
  const { draft, prepared } = await client.approveContractorDraft(draftId, { threadId, text, clientRequestId: randomUUID() });
  assert.equal(prepared?.verdict.hardBlocked, true);
  assert.deepEqual([draft.state, draft.sentText, stored().state, await contractorState()], ["pending", null, "pending", "waiting"]);
  assert.deepEqual([sent, outboxRows(hub)], [[], ["denied"]]);
});

test("a newer message makes the race check ask, also in report mode, and the confirmed approval sends", async (t) => {
  for (const mode of ["enforce", "report"] as const) {
    const { hub, client, sent, draftId, threadId, text, stored } = await withDraft(t, { config: { policy: { mode } } });
    receive(hub, "ana", { text: "Never mind, it is cancelled", ts: NOW });
    const request = { threadId, text, clientRequestId: randomUUID() };
    const asked = await client.approveContractorDraft(draftId, request);
    assert.deepEqual([asked.prepared?.verdict.mode, asked.prepared?.verdict.requiredConfirmations], [mode, ["raceOk"]]);
    assert.deepEqual([asked.draft.state, asked.draft.delivery, stored().state], ["pending", null, "pending"]);
    assert.deepEqual([sent, outboxRows(hub)], [[], ["denied"]], "the message that was not sent must not stay ready to send");

    const confirmed = await client.approveContractorDraft(draftId, { ...request, confirmations: { raceOk: true } });
    assert.deepEqual([confirmed.prepared, confirmed.draft.state], [null, "approved"]);
    assert.equal(sent.length, 1);
  }
});

test("a message that arrives late asks too, although its date is older than the newest one or equal to it", async (t) => {
  for (const ts of [NOW - 86_400_000, NOW - 5]) {
    const { hub, client, saveDraft, sent, share } = await setup(t);
    const { threadId } = receive(hub, "ana", { text: "Is it ready?", ts: NOW - 5 });
    share(person("sam", [threadId]));
    const { body } = await saveDraft(threadId, { text: "Hello Ana", clientRequestId: randomUUID() });
    const late = receive(hub, "ana", { text: "Wait", ts });
    // Ids are random and decide the order of equal dates. This one sorts before every other id.
    database(hub).exec(`PRAGMA foreign_keys = OFF; UPDATE messages SET id = 'a' WHERE id = '${late.messageId}'; PRAGMA foreign_keys = ON`);
    assert.equal(hub.store.getLatestMessage(threadId)?.text, "Is it ready?");
    const asked = await client.approveContractorDraft(body.draft.id, { threadId, text: "Hello Ana", clientRequestId: randomUUID() });
    assert.deepEqual([asked.prepared?.verdict.requiredConfirmations, sent], [["raceOk"], []]);
  }
});

test("a draft from someone who could see no message always asks about the ones there are", async (t) => {
  const { hub, client, share, saveDraft, sent } = await setup(t);
  const { threadId } = receive(hub, "ana", { text: "Before their time", ts: NOW - 5 });
  share(person("sam", [threadId], new Date(NOW).toISOString()));
  const { body } = await saveDraft(threadId, { text: "Hello Ana", clientRequestId: randomUUID() });
  const asked = await client.approveContractorDraft(body.draft.id, { threadId, text: "Hello Ana", clientRequestId: randomUUID() });
  assert.deepEqual(asked.prepared?.verdict.requiredConfirmations, ["raceOk"]);
  assert.deepEqual(sent, []);
});

test("two approvals at the same moment send once", async (t) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { hub, sent, draftId, threadId, text } = await withDraft(t, {
    onSend: async (): Promise<AdapterSendResult> => {
      await held;
      return { outcome: "sent", externalMessageId: "one", ts: NOW };
    },
  });
  // Called directly, so that all of them find the draft pending. Requests over HTTP arrive one after another.
  const approve = (clientRequestId: string) => approveContractorDraft(hub, draftId, { threadId, text, clientRequestId });
  const same = randomUUID();
  const attempts = [approve(same), approve(same), approve(randomUUID()), approve(randomUUID())];
  let unsettled = attempts.length;
  await new Promise<void>((resolve) => {
    const settle = () => { if (--unsettled === 1) resolve(); };
    for (const attempt of attempts) attempt.then(settle, settle);
  });
  release();
  const results = await Promise.allSettled(attempts);
  assert.equal(sent.length, 1);
  const refused = results.filter((result) => result.status === "rejected");
  assert.ok(refused.length >= 2, "an approval with another request id must be refused");
  for (const { reason } of refused) assert.deepEqual([reason.status, reason.code], [409, "draft_already_decided"]);
  assert.equal(outboxRows(hub).filter((state) => state === "sent").length, 1);
  assert.ok(!outboxRows(hub).includes("prepared"));
});

test("an uncertain outcome keeps the draft approved and is never sent again", async (t) => {
  const { client, sent, draftId, threadId, text, contractorState } = await withDraft(t, {
    onSend: () => { throw new Error("connection lost"); },
  });
  const request = { threadId, text, clientRequestId: randomUUID() };
  const first = await client.approveContractorDraft(draftId, request);
  assert.deepEqual([first.draft.state, first.draft.delivery?.state], ["approved", "uncertain"]);
  assert.deepEqual(await client.approveContractorDraft(draftId, request), first);
  await assert.rejects(client.approveContractorDraft(draftId, { threadId, text, clientRequestId: randomUUID() }), refusedWith(409, "draft_already_decided"));
  assert.equal(sent.length, 1);
  assert.equal(await contractorState(), "approved");
});

test("a send that fails before it leaves puts the draft back, and a new approval can send it", async (t) => {
  let failing = true;
  const { client, sent, draftId, threadId, text, stored, contractorState } = await withDraft(t, {
    onSend: () => failing ? { outcome: "failed_before_send", error: "Not connected" } : { outcome: "sent", externalMessageId: "two", ts: NOW },
  });
  const request = { threadId, text, clientRequestId: randomUUID() };
  const failed = await client.approveContractorDraft(draftId, request);
  assert.deepEqual([failed.draft.state, failed.draft.sentText, failed.draft.delivery],
    ["pending", null, { state: "failed_before_send", error: "Not connected" }]);
  assert.deepEqual([stored().state, await contractorState()], ["pending", "waiting"]);

  failing = false;
  assert.deepEqual(await client.approveContractorDraft(draftId, request), failed, "a repeated request must not try again");
  assert.equal(sent.length, 1);
  const retried = await client.approveContractorDraft(draftId, { threadId, text, clientRequestId: randomUUID() });
  assert.deepEqual([retried.draft.state, retried.draft.delivery?.state, sent.length], ["approved", "sent", 2]);
});

test("a channel with no connection puts the draft back and says why", async (t) => {
  const { client, draftId, threadId, text } = await withDraft(t, { withoutAdapter: true });
  const { draft, prepared } = await client.approveContractorDraft(draftId, { threadId, text, clientRequestId: randomUUID() });
  assert.equal(prepared, null);
  assert.deepEqual([draft.state, draft.delivery?.state], ["pending", "failed_before_send"]);
  assert.match(draft.delivery!.error!, /No cloud adapter/);
});

test("a send that waits for the Mac stays approved, and goes back to pending when the Mac could not send it", async (t) => {
  const { hub, client, share, saveDraft, get } = await setup(t, {
    config: { channels: { imessage: { enabled: true, allowSends: true } } },
  });
  const { threadId } = receive(hub, "ana", { text: "Hi", ts: NOW - 5 }, { channel: "imessage" });
  share(person("sam", [threadId]));
  const { body } = await saveDraft(threadId, { text: "Hello Ana", clientRequestId: randomUUID() });
  const approved = await client.approveContractorDraft(body.draft.id, { threadId, text: "Hello Ana", clientRequestId: randomUUID() });
  assert.deepEqual([approved.draft.state, approved.draft.delivery?.state], ["approved", "queued"]);
  assert.equal((await get("/api/drafts")).body.drafts[0].state, "approved");

  const [item] = hub.pullEdgeOutbox({ edgeId: "mac-edge", channels: ["imessage"] }).items;
  hub.ackEdgeOutbox({ edgeId: "mac-edge", draftId: item!.draftId, outcome: "failed_before_send", error: "Messages is closed" });
  assert.equal((await get("/api/drafts")).body.drafts[0].state, "waiting");
  const [pending] = (await client.listContractorDrafts({ state: "pending" })).drafts;
  assert.deepEqual([pending?.id, pending?.delivery], [body.draft.id, { state: "failed_before_send", error: "Messages is closed" }]);
});

test("an iMessage reply that was approved shows in the contractor's chat, and a repeated report does not change it", async (t) => {
  const { hub, client, share, saveDraft, get } = await setup(t, {
    config: { channels: { imessage: { enabled: true, allowSends: true } } },
  });
  const { threadId } = receive(hub, "ana", { text: "Hi", ts: NOW - 5 }, { channel: "imessage" });
  share(person("sam", [threadId]));
  const { body } = await saveDraft(threadId, { text: "Hello Ana", clientRequestId: randomUUID() });
  await client.approveContractorDraft(body.draft.id, { threadId, text: "Hello Ana", clientRequestId: randomUUID() });
  const [item] = hub.pullEdgeOutbox({ edgeId: "mac-edge", channels: ["imessage"] }).items;
  const shown = async () => (await get(`/api/threads/${threadId}/messages`)).body.messages
    .map((message: { text: string; sentAt: number }) => [message.text, message.sentAt]);
  for (const ts of [NOW, NOW + 60_000]) {
    hub.ackEdgeOutbox({ edgeId: "mac-edge", draftId: item!.draftId, outcome: "sent", externalMessageId: "guid-1", ts });
    assert.deepEqual(await shown(), [["Hi", NOW - 5], ["Hello Ana", NOW]]);
  }
});

test("a send that may have gone out is never sent again, whatever is reported later", async (t) => {
  const { hub, client, share, saveDraft, get } = await setup(t, {
    config: { channels: { imessage: { enabled: true, allowSends: true } } },
  });
  const { threadId } = receive(hub, "ana", { text: "Hi", ts: NOW - 5 }, { channel: "imessage" });
  share(person("sam", [threadId]));
  for (const reports of [["uncertain", "failed_before_send"], ["sent", "failed_before_send"], ["failed_before_send", "uncertain"]] as const) {
    const name = reports.join(", then ");
    const { body } = await saveDraft(threadId, { text: name, clientRequestId: randomUUID() });
    const id = body.draft.id as string;
    const request = { threadId, text: name, clientRequestId: randomUUID(), confirmations: { raceOk: true } } as const;
    await client.approveContractorDraft(id, request);
    const [item] = hub.pullEdgeOutbox({ edgeId: "mac-edge", channels: ["imessage"] }).items;
    for (const outcome of reports) {
      hub.ackEdgeOutbox({ edgeId: "mac-edge", draftId: item!.draftId, outcome, error: outcome === "sent" ? null : outcome });
      await client.listContractorDrafts();
    }
    const strongest = reports.find((outcome) => outcome !== "failed_before_send");
    const { state, sentText, reported } = hub.store.getContractorDraft(id)!;
    assert.deepEqual([state, sentText, reported], ["approved", name, strongest], name);
    const shown = (await get("/api/drafts")).body.drafts.find((draft: { id: string }) => draft.id === id);
    assert.equal(shown.state, strongest === "sent" ? "sent" : "approved", name);
    const owners = (await client.listContractorDrafts()).drafts.find((draft) => draft.id === id);
    const isLast = reports.at(-1) === strongest;
    assert.deepEqual(owners?.delivery, { state: strongest, error: isLast ? strongest : null }, name);
    if (strongest === "sent") assert.equal(hub.store.getOutboxByDraftId(item!.draftId)!.state, "sent");
    await assert.rejects(client.approveContractorDraft(id, { ...request, clientRequestId: randomUUID() }), refusedWith(409, "draft_already_decided"), name);
    assert.deepEqual(hub.pullEdgeOutbox({ edgeId: "mac-edge", channels: ["imessage"] }).items, [], name);
  }
});

test("a late report about an earlier attempt stops the newer one", async (t) => {
  const { hub, client, share, saveDraft, get } = await setup(t, {
    config: { channels: { imessage: { enabled: true, allowSends: true } } },
  });
  const { threadId } = receive(hub, "ana", { text: "Hi", ts: NOW - 5 }, { channel: "imessage" });
  share(person("sam", [threadId]));
  const pull = () => hub.pullEdgeOutbox({ edgeId: "mac-edge", channels: ["imessage"] }).items.map((item) => item.draftId);
  const report = (draftId: string, outcome: "sent" | "uncertain" | "failed_before_send") =>
    hub.ackEdgeOutbox({ edgeId: "mac-edge", draftId, outcome });
  /** The first attempt failed, and the owner approved again with other words. */
  const retried = async (name: string) => {
    const { body } = await saveDraft(threadId, { text: name, clientRequestId: randomUUID() });
    const id = body.draft.id as string;
    const approve = (text: string) => client.approveContractorDraft(id, {
      threadId, text, clientRequestId: randomUUID(), confirmations: { raceOk: true },
    });
    await approve(`${name}, first`);
    const [first] = pull();
    report(first!, "failed_before_send");
    await approve(`${name}, second`);
    const second = hub.store.getContractorDraft(id)!.outboxDraftId!;
    assert.notEqual(second, first);
    const now = () => {
      const { state, sentText, reported, outboxDraftId } = hub.store.getContractorDraft(id)!;
      return [state, sentText, reported, outboxDraftId === first ? "first" : "second"];
    };
    return { id, first: first!, second, approve, now };
  };

  for (const outcome of ["uncertain", "sent"] as const) {
    const waiting = await retried(`waiting ${outcome}`);
    const updates: unknown[] = [];
    const { unsubscribe } = hub.broker.subscribe(undefined, (event) => {
      if (event.kind === "outbox.updated") updates.push([event.outbox.draftId, event.outbox.state]);
    });
    report(waiting.first, outcome);
    unsubscribe();
    assert.deepEqual(updates, [[waiting.first, outcome], [waiting.second, "denied"]], "the owner's app must not keep it as queued");
    assert.deepEqual(pull(), [], "the second attempt had not started, so it must not go out");
    assert.equal(hub.store.getOutboxByDraftId(waiting.second)!.state, "denied");
    hub.store.releaseContractorDraft(waiting.id, waiting.first);
    assert.deepEqual(waiting.now(), ["approved", `waiting ${outcome}, first`, outcome, "first"]);
    await assert.rejects(waiting.approve("again"), refusedWith(409, "draft_already_decided"));
  }

  const started = await retried("started");
  assert.deepEqual(pull(), [started.second]);
  report(started.first, "uncertain");
  report(started.second, "failed_before_send");
  await client.listContractorDrafts();
  assert.deepEqual(started.now(), ["approved", "started, first", "uncertain", "first"]);
  await assert.rejects(started.approve("again"), refusedWith(409, "draft_already_decided"));

  const both = await retried("both");
  pull();
  report(both.first, "uncertain");
  report(both.second, "sent");
  assert.deepEqual(both.now(), ["approved", "both, second", "sent", "second"]);
  report(both.second, "failed_before_send");
  report(both.first, "uncertain");
  assert.deepEqual(both.now(), ["approved", "both, second", "sent", "second"], "a known delivery must not turn into an unclear one");

  const rejected = await retried("rejected");
  pull();
  report(rejected.second, "failed_before_send");
  await client.rejectContractorDraft(rejected.id, { reason: "Not now" });
  report(rejected.first, "sent");
  assert.deepEqual(rejected.now(), ["approved", "rejected, first", "sent", "first"]);
  const shown = (await get("/api/drafts")).body.drafts.find((draft: { id: string }) => draft.id === rejected.id);
  assert.deepEqual([shown.state, shown.reason], ["sent", null]);
});

test("a report that could not be stored in full is not stored at all, so it can be reported again", async (t) => {
  const { hub, client, share, saveDraft } = await setup(t, {
    config: { channels: { imessage: { enabled: true, allowSends: true } } },
  });
  const { threadId } = receive(hub, "ana", { text: "Hi", ts: NOW - 5 }, { channel: "imessage" });
  share(person("sam", [threadId]));
  const { body } = await saveDraft(threadId, { text: "Hello", clientRequestId: randomUUID() });
  const id = body.draft.id as string;
  await client.approveContractorDraft(id, { threadId, text: "Hello", clientRequestId: randomUUID() });
  const [item] = hub.pullEdgeOutbox({ edgeId: "mac-edge", channels: ["imessage"] }).items;
  const report = () => hub.ackEdgeOutbox({ edgeId: "mac-edge", draftId: item!.draftId, outcome: "uncertain" });
  const now = () => [hub.store.getOutboxByDraftId(item!.draftId)!.state, hub.store.getContractorDraft(id)!.reported];

  database(hub).exec(`CREATE TRIGGER disk_full BEFORE UPDATE OF reported ON contractor_drafts
    BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  assert.throws(report, /disk full/);
  assert.deepEqual(now(), ["dispatching", null]);
  database(hub).exec("DROP TRIGGER disk_full");
  report();
  assert.deepEqual(now(), ["uncertain", "uncertain"]);
});

test("an approval that breaks off after its message was prepared leaves nothing that can be sent on its own", async (t) => {
  const { hub, client, sent, draftId, threadId, text, stored } = await withDraft(t);
  const request = () => ({ threadId, text, clientRequestId: randomUUID() });
  database(hub).exec(`CREATE TRIGGER disk_full BEFORE UPDATE OF state ON contractor_drafts
    BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  await assert.rejects(client.approveContractorDraft(draftId, request()));
  assert.deepEqual([stored().state, outboxRows(hub), sent], ["pending", ["denied"], []]);
  database(hub).exec("DROP TRIGGER disk_full");

  // The hub stops between the two steps, so nothing could clean up.
  const claim = t.mock.method(hub.store, "claimContractorDraft", () => { throw new Error("stopped"); });
  const retire = t.mock.method(hub.store, "updateOutbox", () => null);
  await assert.rejects(client.approveContractorDraft(draftId, request()));
  claim.mock.restore();
  retire.mock.restore();
  assert.deepEqual(outboxRows(hub).sort(), ["denied", "prepared"]);
  await hub.start();
  assert.deepEqual([stored().state, outboxRows(hub), sent], ["pending", ["denied", "denied"], []]);

  // A prepared message that does get sent counts as this draft's, so the draft is not sent again.
  const { draftId: messageId, textHash } = await hub.prepareMessage({ threadId, text }, draftId);
  await hub.sendMessage({ draftId: messageId, textHash, clientRequestId: randomUUID() });
  assert.deepEqual([stored().state, stored().reported, sent.length], ["approved", "sent", 1]);
  await assert.rejects(client.approveContractorDraft(draftId, request()), refusedWith(409, "draft_already_decided"));
});

test("the API cannot tie a message to a contractor's draft", async (t) => {
  const { hub, ownerUrl, threadId, draftId, stored } = await withDraft(t);
  const res = await fetch(`${ownerUrl}/api/messages/prepare`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ threadId, text: "Own words", contractorDraftId: draftId }),
  });
  assert.equal(res.status, 200);
  const { draftId: messageId, textHash } = await res.json() as { draftId: string; textHash: string };
  await hub.sendMessage({ draftId: messageId, textHash, clientRequestId: randomUUID() });
  assert.deepEqual([stored().state, stored().reported], ["pending", null]);
});

test("a draft that moved to another conversation is not sent until the owner has seen that one", async (t) => {
  const { hub, client, sent, draftId, threadId, text, stored } = await withDraft(t);
  const other = receive(hub, "ben", { text: "Hello", ts: NOW - 5 });
  const move = () => database(hub).prepare("UPDATE contractor_drafts SET thread_id = ? WHERE id = ?").run(other.threadId, draftId);
  const request = { threadId, text, clientRequestId: randomUUID(), confirmations: { raceOk: true } } as const;

  // The merge can also happen while the approval is being checked.
  const prepare = t.mock.method(hub, "prepareMessage", async (...args: Parameters<typeof hub.prepareMessage>) => {
    prepare.mock.restore();
    const prepared = await hub.prepareMessage(...args);
    move();
    return prepared;
  });
  await assert.rejects(client.approveContractorDraft(draftId, request), refusedWith(409, "draft_thread_changed"));
  assert.deepEqual([stored().state, outboxRows(hub), sent], ["pending", ["denied"], []]);
  await assert.rejects(client.approveContractorDraft(draftId, request), refusedWith(409, "draft_thread_changed"));
  assert.deepEqual([stored().state, outboxRows(hub), sent], ["pending", ["denied"], []]);

  const { draft } = await client.approveContractorDraft(draftId, { ...request, threadId: other.threadId });
  assert.deepEqual([draft.state, sent.map((req) => [req.externalThreadId, req.text])], ["approved", [["ben", text]]]);
});

test("after a restart only an approval that had not started to send waits again", async (t) => {
  const { hub, client, saveDraft, threadId, stored, draftId } = await withDraft(t);
  const interrupted = async (state: "prepared" | "denied" | "queued" | "dispatching" | "uncertain" | "sent") => {
    const { body } = await saveDraft(threadId, { text: state, clientRequestId: randomUUID() });
    const prepared = await hub.prepareMessage({ threadId, text: state, source: "contractor" }, body.draft.id);
    assert.ok(hub.store.claimContractorDraft(body.draft.id, threadId, state, prepared.draftId, NOW));
    if (state !== "prepared") hub.store.updateOutbox(prepared.draftId, { state, now: NOW });
    return { state, id: body.draft.id as string, outboxId: prepared.draftId };
  };
  const cases = [];
  for (const state of ["prepared", "denied", "queued", "dispatching", "uncertain", "sent"] as const) cases.push(await interrupted(state));
  const own = [
    await hub.prepareMessage({ threadId, text: "The owner's own message" }),
    await hub.prepareMessage({ threadId, text: "The owner's own message about it", source: "contractor" }),
  ];

  await hub.start();
  const after = cases.map(({ state, id, outboxId }) =>
    [state, hub.store.getContractorDraft(id)!.state, hub.store.getOutboxByDraftId(outboxId)!.state]);
  assert.deepEqual(after.slice(0, 2), [["prepared", "pending", "denied"], ["denied", "pending", "denied"]]);
  for (const [state, draftState] of after.slice(2)) assert.equal(draftState, "approved", state);
  for (const { draftId: ownId } of own) assert.equal(hub.store.getOutboxByDraftId(ownId)!.state, "prepared");
  assert.equal(stored().state, "pending");

  const { draft } = await client.approveContractorDraft(cases[0]!.id, {
    threadId, text: "prepared", clientRequestId: randomUUID(), confirmations: { raceOk: true },
  });
  assert.equal(draft.state, "approved", JSON.stringify([draftId, draft]));
});

test("a contractor does not see their own drafts from before visibleFrom", async (t) => {
  const { hub, clock, get, saveDraft, withdraw, threadId } = await withDraft(t);
  const request = { text: "Before the date", clientRequestId: randomUUID() };
  clock.now = FLOOR - 1;
  const older = await saveDraft(threadId, request);
  assert.equal(older.status, 201);
  clock.now = FLOOR;
  assert.equal((await saveDraft(threadId, { text: "On the date", clientRequestId: randomUUID() })).status, 201);
  const texts = (await get("/api/drafts")).body.drafts.map((draft: { text: string }) => draft.text).sort();
  assert.deepEqual(texts, ["On the date", "Thanks Ana, the plan is ready."]);
  assert.equal((await saveDraft(threadId, request)).status, 409, "a repeat must not return the older draft");
  assert.equal((await withdraw(older.body.draft.id)).status, 404);
  assert.deepEqual(hub.store.listContractorDrafts().map(({ state }) => state), ["pending", "pending", "pending"]);
});

test("rejecting tells the contractor why, and the draft can no longer be approved", async (t) => {
  const { client, get, sent, draftId, text, threadId, stored } = await withDraft(t);
  await assert.rejects(client.rejectContractorDraft(draftId, { reason: "x".repeat(1_001) }), refusedWith(400, "invalid_request"));
  const { draft } = await client.rejectContractorDraft(draftId, { reason: " Ana already knows. " });
  assert.deepEqual([draft.state, draft.reason, draft.decidedAt], ["rejected", "Ana already knows.", NOW]);
  assert.deepEqual((await get("/api/drafts")).body.drafts, [
    { id: draftId, threadId, text, files: [], state: "not_approved", changed: false, sentByMe: false, failed: false, reason: "Ana already knows.", createdAt: NOW },
  ]);
  await assert.rejects(client.approveContractorDraft(draftId, { threadId, text, clientRequestId: randomUUID() }), refusedWith(409, "draft_already_decided"));
  await assert.rejects(client.rejectContractorDraft(draftId), refusedWith(409, "draft_already_decided"));
  assert.deepEqual([stored().state, sent], ["rejected", []]);
});

test("a draft is either withdrawn or approved, whichever comes first", async (t) => {
  const { hub, client, sent, get, saveDraft, withdraw, share, draftId, threadId, text, stored } = await withDraft(t);
  share(person("kim", [threadId]));
  const save = async (words: string, headers = SAM) =>
    (await saveDraft(threadId, { text: words, clientRequestId: randomUUID() }, headers)).body.draft.id as string;
  const [other, kims] = [await save("Another one"), await save("From Kim", KIM)];
  const decided = refusedWith(409, "draft_already_decided");
  const approve = (id: string, words: string) =>
    client.approveContractorDraft(id, { threadId, text: words, clientRequestId: randomUUID(), confirmations: { raceOk: true } });

  assert.equal((await withdraw(draftId, { origin: "https://evil.example.test" })).status, 403);
  assert.equal((await withdraw(draftId, KIM)).status, 404);
  const taken = await withdraw(draftId);
  assert.deepEqual([taken.status, taken.body.draft], [200, (await get("/api/drafts")).body.drafts.find(({ id }: { id: string }) => id === draftId)]);
  assert.deepEqual([taken.body.draft.state, stored().state, stored().decidedAt], ["withdrawn", "withdrawn", NOW]);
  await assert.rejects(approve(draftId, text), decided);
  await assert.rejects(client.rejectContractorDraft(draftId), decided);
  assert.equal((await withdraw(draftId)).body.code, "draft_already_decided");
  assert.deepEqual((await client.listContractorDrafts({ state: "withdrawn" })).drafts.map(({ id }) => id), [draftId]);
  assert.deepEqual([sent, outboxRows(hub).filter((state) => state !== "denied")], [[], []]);

  assert.equal((await approve(other, "Another one")).draft.state, "approved");
  assert.deepEqual([(await withdraw(other)).status, hub.store.getContractorDraft(other)!.state, sent.length], [409, "approved", 1]);
  assert.equal(hub.store.getContractorDraft(kims)!.state, "pending");

  // The contractor withdraws while the approval is being checked.
  const late = await save("Too late");
  const prepare = t.mock.method(hub, "prepareMessage", async (...args: Parameters<typeof hub.prepareMessage>) => {
    prepare.mock.restore();
    const prepared = await hub.prepareMessage(...args);
    assert.equal((await withdraw(late)).status, 200);
    return prepared;
  });
  await assert.rejects(approve(late, "Too late"), decided);
  assert.deepEqual([hub.store.getContractorDraft(late)!.state, sent.length, outboxRows(hub).includes("prepared")], ["withdrawn", 1, false]);
});

test("a draft cannot be withdrawn once an attempt may go out, and can be after that attempt failed", async (t) => {
  const { hub, client, share, saveDraft, withdraw } = await setup(t, {
    config: { channels: { imessage: { enabled: true, allowSends: true } } },
  });
  const { threadId } = receive(hub, "ana", { text: "Hi", ts: NOW - 5 }, { channel: "imessage" });
  share(person("sam", [threadId]));
  const { body } = await saveDraft(threadId, { text: "Hello Ana", clientRequestId: randomUUID() });
  const id = body.draft.id as string;
  await client.approveContractorDraft(id, { threadId, text: "Hello Ana", clientRequestId: randomUUID() });
  assert.equal((await withdraw(id)).status, 409, "queued");
  const [item] = hub.pullEdgeOutbox({ edgeId: "mac-edge", channels: ["imessage"] }).items;
  assert.equal((await withdraw(id)).status, 409, "with the Mac");
  const report = (outcome: "failed_before_send" | "sent") =>
    hub.ackEdgeOutbox({ edgeId: "mac-edge", draftId: item!.draftId, outcome, ts: NOW });
  report("failed_before_send");
  assert.equal((await withdraw(id)).body.draft.state, "withdrawn");
  await client.listContractorDrafts();
  assert.equal(hub.store.getContractorDraft(id)!.state, "withdrawn", "a failed attempt must not make it wait again");
  await hub.start();
  assert.deepEqual([hub.store.getContractorDraft(id)!.state, hub.pullEdgeOutbox({ edgeId: "mac-edge", channels: ["imessage"] }).items], ["withdrawn", []]);
  report("sent");
  assert.equal(hub.store.getContractorDraft(id)!.state, "approved", "the owner must see that it did go out");
});

test("one person can have 100 drafts waiting, and withdrawing one makes room", async (t) => {
  const { hub, share, saveDraft, withdraw, threadId } = await withDraft(t);
  share(person("kim", [threadId]));
  const requests = Array.from({ length: 99 }, (_, i) => ({ text: `Draft ${i}`, clientRequestId: randomUUID() }));
  for (const request of requests) assert.equal((await saveDraft(threadId, request)).status, 201);
  const next = { text: "One too many", clientRequestId: randomUUID() };
  const refused = await saveDraft(threadId, next);
  assert.deepEqual([refused.status, refused.body.code], [409, "too_many_drafts"]);
  assert.match(refused.body.message, /100 drafts waiting/);
  const again = await saveDraft(threadId, requests[0]);
  assert.equal(again.status, 200, "a repeat of a saved draft still gets its answer");
  assert.equal((await saveDraft(threadId, next, KIM)).status, 201);
  assert.equal((await withdraw(again.body.draft.id)).status, 200);
  assert.equal((await saveDraft(threadId, next)).status, 201);
  assert.equal(hub.store.listContractorDrafts({ personId: "sam" }).length, 101);
});

test("a draft that waits stays on both lists, however many newer ones there are", async (t) => {
  const { hub, get, client, share, threadId, draftId } = await withDraft(t);
  const gone = receive(hub, "gone", { text: "Hello" }).threadId;
  const add = (thread: string, personId: string, createdAt: number) => hub.store.addContractorDraft({
    personId, personName: personId, threadId: thread, text: "Hi", textHash: "", files: [], sinceMessageId: null, threadHead: 0,
    clientRequestId: randomUUID(), createdAt,
  }, 100)!.draft.id;
  const decided = Array.from({ length: 402 }, (_, i) => {
    // The newest 201 are in a conversation that Sam cannot open any more.
    const id = add(i < 201 ? threadId : gone, "sam", NOW + 1 + i);
    hub.store.withdrawContractorDraft(id, "sam", NOW);
    return id;
  });
  share(person("kim", [threadId]), person("lou", [threadId]), person("max", [threadId]));
  for (const id of ["kim", "lou", "max"]) for (let i = 0; i < 70; i += 1) add(threadId, id, NOW + 1);

  const own = (await get("/api/drafts")).body.drafts.map(({ id }: { id: string }) => id);
  assert.deepEqual(own, [...decided.slice(1, 201).reverse(), draftId], "newest first, with the 200 newest that were decided");
  const waiting = (await client.listContractorDrafts({ state: "pending" })).drafts;
  assert.deepEqual([waiting.length, waiting.at(-1)?.id], [211, draftId]);
  assert.equal((await client.listContractorDrafts()).drafts.length, 200);
});

test("bad approvals change nothing, and only JSON is accepted so another site cannot approve", async (t) => {
  const { hub, client, ownerUrl, draftId, threadId, text } = await withDraft(t);
  const before = snapshot(hub);
  const good = { threadId, text, clientRequestId: randomUUID() };
  await assert.rejects(client.approveContractorDraft("cd_none", good), refusedWith(404, "draft_not_found"));
  await assert.rejects(client.rejectContractorDraft("cd_none"), refusedWith(404, "draft_not_found"));
  await assert.rejects(client.approveContractorDraft(draftId, { ...good, text: " " }), refusedWith(400, "invalid_request"));
  await assert.rejects(client.approveContractorDraft(draftId, { ...good, threadId: undefined as never }), refusedWith(400, "invalid_request"));
  await assert.rejects(client.approveContractorDraft(draftId, { ...good, clientRequestId: "1" }), refusedWith(400, "invalid_client_request_id"));
  await assert.rejects(client.listContractorDrafts({ state: "open" as never }), refusedWith(400, "invalid_request"));
  for (const action of ["approve", "reject"]) {
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) {
      const res = await fetch(`${ownerUrl}/api/contractor-drafts/${draftId}/${action}`, {
        method: "POST", headers: { "content-type": type }, body: JSON.stringify(good),
      });
      assert.equal(res.status, 415, `${action} ${type}`);
    }
  }
  assert.equal(snapshot(hub), before);
});

test("a request id that already sent something else sends nothing and leaves the draft pending", async (t) => {
  const { hub, client, sent, draftId, threadId, text, stored } = await withDraft(t);
  const clientRequestId = randomUUID();
  const own = await hub.prepareMessage({ threadId, text: "From the owner" });
  await hub.sendMessage({ draftId: own.draftId, textHash: own.textHash, clientRequestId });
  await assert.rejects(client.approveContractorDraft(draftId, { threadId, text, clientRequestId, confirmations: { raceOk: true } }),
    refusedWith(409, "client_request_id_conflict"));
  assert.deepEqual([stored().state, sent.map((req) => req.text)], ["pending", ["From the owner"]]);
  assert.ok(!outboxRows(hub).includes("prepared"));
});

test("an existing database gains the contractor tables, and the earlier version's tables stay as they were", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "comms-contractor-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hub.db");
  const schema = (db: DatabaseSync) => db.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE '%contractor_%' ORDER BY name").all();
  new SqliteStore(path).close();
  const old = new DatabaseSync(path);
  const before = schema(old);
  old.exec(`DROP TABLE contractor_sends; DROP TABLE contractor_drafts; DROP TABLE contractor_reads; DROP TABLE contractor_grants;
    DROP TABLE contractor_changes; DROP TABLE contractor_people`);
  old.close();

  const store = new SqliteStore(path);
  t.after(() => store.close());
  assert.deepEqual([store.listContractorDrafts(), store.listContractorPeople(), store.listContractorChanges(1)], [[], [], []]);
  const after = new DatabaseSync(path);
  assert.deepEqual(schema(after), before);
  after.close();
});

test("a database from before sending without approval keeps its people, and nobody in it may send", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "comms-contractor-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hub.db");
  const first = new SqliteStore(path);
  first.addContractorPerson({ id: "sam", name: "Sam Example", email: "sam@example.test" }, NOW);
  first.close();
  const old = new DatabaseSync(path);
  old.exec("ALTER TABLE contractor_people DROP COLUMN can_send");
  old.exec("ALTER TABLE contractor_people DROP COLUMN ai_can_send");
  old.close();

  for (const canSend of [false, true]) {
    const store = new SqliteStore(path);
    const sam = store.getContractorPerson("sam")!;
    assert.deepEqual([sam.name, sam.canSend, sam.aiCanSend], ["Sam Example", canSend, canSend]);
    store.updateContractorPerson(sam, { ...sam, canSend: true, aiCanSend: true }, NOW);
    store.close();
  }

  // After a rollback the earlier version turns off what it knows, and leaves the column it does not know.
  const rolledBack = new DatabaseSync(path);
  rolledBack.exec("UPDATE contractor_people SET can_send = 0");
  rolledBack.close();
  const again = new SqliteStore(path);
  const { canSend, aiCanSend } = again.getContractorPerson("sam")!;
  again.close();
  assert.deepEqual([canSend, aiCanSend], [false, false]);
});
