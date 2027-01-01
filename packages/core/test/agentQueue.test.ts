import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { CommsHubMcpServer, MCP_TOOLS, type McpJsonRpcServer } from "@comms-hub/cli";
import { CommsHubClient, type ThreadClaim } from "@comms-hub/contracts";
import { createHubServer, createMemoryHub, QueueService } from "../src/index.ts";
import { createHubMcpServer } from "../src/server/mcpHttp.ts";
import { database, NOW, person, receive, setup } from "./contractorHelpers.ts";

const bot = { assignee: "triage", assigneeType: "agent" } as const;
const human = { assignee: "Alex", assigneeType: "human" } as const;
const conflict = { status: 409, code: "claim_conflict" };

function fixture(t: TestContext) {
  const clock = { now: NOW };
  const hub = createMemoryHub({ nowFn: () => clock.now });
  t.after(() => hub.stop());
  const { threadId } = receive(hub, "ticket", { text: "Can you help?", ts: NOW - 1 });
  return { hub, clock, threadId, queue: hub.queue };
}

test("leases persist across services, renew in place, expire at the boundary and can be reassigned", t => {
  const { hub, clock, threadId, queue } = fixture(t);
  const peer = new QueueService(hub.store, () => clock.now);
  const first = queue.claimThread({ threadId, ...bot, note: "Investigating", issueRef: "OPS-42" });
  assert.equal(first.expiresAt, NOW + 15 * 60_000);
  assert.deepEqual(peer.listClaims(), [first]);
  assert.throws(() => peer.claimThread({ threadId, ...human }), conflict);
  assert.throws(() => peer.claimThread({ threadId, ...bot, assigneeType: "contractor" }), conflict);
  clock.now++;
  const renewed = peer.claimThread({ threadId, ...bot, ttlMs: 4 * 3_600_000 });
  assert.deepEqual(renewed, { ...first, expiresAt: clock.now + 4 * 3_600_000 });
  const other = receive(hub, "other", { text: "Another issue" }).threadId;
  const second = peer.claimThread({ threadId: other, ...human, ttlMs: 5 });
  assert.deepEqual(queue.listClaims({ assignee: human.assignee }), [second]);
  assert.deepEqual(queue.listClaims({ threadId, assignee: human.assignee }), []);
  clock.now = renewed.expiresAt - 1;
  assert.deepEqual(queue.listClaims(), [renewed]);
  clock.now++;
  assert.deepEqual(queue.listClaims(), []);
  assert.deepEqual(queue.listClaims({ activeOnly: false }), [second, renewed]);
  const next = queue.claimThread({ threadId, assignee: "review", assigneeType: "contractor" });
  assert.deepEqual([next.claimedAt, next.note, next.issueRef], [clock.now, null, null]);
  assert.deepEqual(peer.listClaims({ activeOnly: false, threadId }), [next]);
  assert.equal(peer.releaseClaim({ threadId, assignee: next.assignee }), true);
  assert.equal(queue.releaseClaim({ threadId, assignee: next.assignee }), false);
});

test("human takeover protects the new lease from a late release or renewal", t => {
  const { threadId, queue, clock } = fixture(t);
  queue.claimThread({ threadId, ...bot, note: "work in progress" });
  clock.now++;
  assert.throws(() => queue.claimThread({ threadId, ...bot, assignee: "other", force: true }), { status: 400 });
  const claim = queue.claimThread({ threadId, ...human, force: true });
  assert.equal(claim.claimedAt, clock.now);
  assert.equal(claim.note, null);
  assert.throws(() => queue.releaseClaim({ threadId, assignee: bot.assignee }), conflict);
  assert.throws(() => queue.releaseClaim({ threadId }), conflict);
  assert.throws(() => queue.claimThread({ threadId, ...bot }), conflict);
  assert.deepEqual(queue.listClaims(), [claim]);
  assert.equal(queue.releaseClaim({ threadId, force: true }), true);
  assert.deepEqual(queue.listClaims({ activeOnly: false }), []);
});

test("invalid claims never change queue state and thread deletion cascades", t => {
  const { hub, queue, threadId } = fixture(t);
  for (const ttlMs of [0, -1, 0.1, NaN, Infinity, 4 * 3_600_000 + 1]) {
    assert.throws(() => queue.claimThread({ threadId, ...bot, ttlMs }), { status: 400 });
  }
  assert.throws(() => queue.claimThread({ ...bot, threadId: "absent" }), { status: 404 });
  assert.throws(() => queue.claimThread({ ...bot, threadId, assignee: " " }), { status: 400 });
  assert.deepEqual(queue.listClaims(), []);
  queue.claimThread({ threadId, ...bot });
  database(hub).prepare("DELETE FROM threads WHERE id = ?").run(threadId);
  assert.deepEqual(queue.listClaims({ activeOnly: false }), []);
});

test("authenticated REST and SDK agree on conflict, validation, filters, takeover and release", async t => {
  const token = randomUUID();
  const hub = createMemoryHub({ config: { auth: { bearerToken: token }, server: { insecureTestMode: false } } });
  const { threadId } = receive(hub, "ticket", { text: "Hello" });
  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0);
  t.after(async () => { await server.close(); await hub.stop(); });
  const client = new CommsHubClient({ baseUrl, token });
  const anonymous = new CommsHubClient({ baseUrl });
  await assert.rejects(anonymous.listClaims(), { status: 401 });
  await assert.rejects(anonymous.claimThread(threadId, bot), { status: 401 });
  await assert.rejects(anonymous.releaseThreadClaim(threadId, { force: true }), { status: 401 });
  const spec = await client.getOpenApi();
  assert.ok(spec.paths["/api/claims"]?.get);
  assert.ok(spec.paths["/api/threads/{threadId}/claim"]?.post);
  assert.ok(spec.paths["/api/threads/{threadId}/claim"]?.delete);
  const attempts = await Promise.allSettled([client.claimThread(threadId, bot), client.claimThread(threadId, human)]);
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(attempts.find(result => result.status === "rejected")?.reason.status, 409);
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const path = baseUrl + "/api/threads/" + encodeURIComponent(threadId) + "/claim";
  for (const input of [null, [], { ...human, force: "false" }, { ...bot, note: 1 }, { ...bot, assigneeType: "team" }]) {
    assert.equal((await fetch(path, { method: "POST", headers, body: JSON.stringify(input) })).status, 400);
  }
  assert.equal((await fetch(baseUrl + "/api/claims?activeOnly=bad", { headers })).status, 400);
  const { claim } = await client.claimThread(threadId, { ...human, force: true, note: "Taking over" });
  assert.deepEqual(await client.listClaims({ threadId, assignee: human.assignee }), { claims: [claim] });
  await assert.rejects(client.releaseThreadClaim(threadId, { assignee: bot.assignee }), conflict);
  assert.deepEqual(await client.releaseThreadClaim(threadId, { assignee: human.assignee }), { released: true });
  assert.deepEqual(await client.listClaims(), { claims: [] });
});

test("hosted and SDK-backed MCP tools share claims with REST", async t => {
  const { hub, client } = await setup(t);
  const { threadId } = receive(hub, "ticket", { text: "Status?" });
  const hosted = createHubMcpServer(hub);
  const stdio = new CommsHubMcpServer(client);
  async function call(server: McpJsonRpcServer, name: string, args: object) {
    assert.ok(MCP_TOOLS.some(tool => tool.name === name));
    const reply = await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    assert.ok(reply && "result" in reply);
    const result = reply.result as { content: [{ text: string }]; isError?: boolean };
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  for (const [a, b] of [[hosted, stdio], [stdio, hosted]] as const) {
    const { claim } = await call(a, "comms_claim_thread", { threadId, ...bot, ttlMs: 500, issueRef: "OPS-42" }) as { claim: ThreadClaim };
    assert.equal(claim.issueRef, "OPS-42");
    assert.equal(claim.expiresAt, NOW + 500);
    assert.deepEqual(await call(b, "comms_list_claims", { threadId }), { claims: [claim] });
    assert.deepEqual(await call(a, "comms_release_claim", { threadId, assignee: bot.assignee }), { released: true });
    assert.deepEqual(await client.listClaims(), { claims: [] });
  }
});

test("a newer inbound makes pending contractor and prepared drafts stale even after an outbound", async t => {
  const { hub, share, get, saveDraft, client, sent } = await setup(t);
  const { threadId } = receive(hub, "ticket", { text: "Please confirm", ts: NOW - 100 });
  share(person("sam", [threadId]));
  const saved = await saveDraft(threadId, { text: "Thanks for asking.", clientRequestId: randomUUID() });
  assert.equal(saved.status, 201);
  await client.prepareMessage({ threadId, text: "Checking the details." });
  const check = async (stale: boolean) => {
    const [draft] = (await client.listContractorDrafts({ state: "pending" })).drafts;
    const [prepared] = (await client.getThreadMessages(threadId)).pendingOutbox;
    const [view] = (await get("/api/drafts")).body.drafts;
    for (const record of [draft, prepared, view]) {
      assert.equal(record.stale, stale ? true : undefined);
      if (stale) assert.match(record.staleWarning, /newer message/i);
      else assert.equal(record.staleWarning, undefined);
    }
  };
  receive(hub, "other", { text: "Different conversation", ts: NOW + 1 });
  receive(hub, "ticket", { text: "Simultaneous", ts: NOW });
  receive(hub, "ticket", { text: "Removed", ts: NOW + 1, deleted: true });
  receive(hub, "ticket", { text: "My update", ts: NOW + 2, isFromMe: true });
  await check(false);
  receive(hub, "ticket", { text: "Plans changed", ts: NOW + 3 });
  receive(hub, "ticket", { text: "My second update", ts: NOW + 4, isFromMe: true });
  await check(true);
  assert.equal(hub.queue.isDraftStale({ threadId, createdAt: NOW, state: "approved" }), false);
  assert.deepEqual(sent, []);
});

test("Gmail drafts and contractor-hidden mail do not trigger contractor warnings", t => {
  const { hub, queue } = fixture(t);
  const { threadId } = receive(hub, "mail", { text: "Hello", ts: NOW - 1 }, { channel: "gmail" });
  receive(hub, "mail", { text: "Unsent", extra: { labelIds: ["DRAFT"] }, ts: NOW + 1 }, { channel: "gmail" });
  const draft = { threadId, createdAt: NOW };
  assert.equal(queue.isDraftStale(draft), false);
  receive(hub, "mail", { text: "Hidden", extra: { labelIds: ["SPAM"] }, ts: NOW + 2 }, { channel: "gmail" });
  assert.equal(queue.isDraftStale(draft, true), false);
});
