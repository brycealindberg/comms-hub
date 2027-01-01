import assert from "node:assert/strict";
import test from "node:test";
import { CommsHubMcpServer, MCP_TOOLS, runCli } from "@comms-hub/cli";
import {
  CommsHubClient, DECISION_ACTIONS, DECISION_OWNERS, normalizeDecisionAction, normalizeDecisionOwner,
} from "@comms-hub/contracts";
import { actionOwner, actionPriority, createHubServer, createMemoryHub } from "@comms-hub/core";
import { database, NOW, receive } from "../packages/core/test/contractorHelpers.ts";

test("the public action and owner sets are canonical and accept only known aliases", () => {
  assert.deepEqual(DECISION_ACTIONS.slice(0, 2), ["needs_owner_now", "needs_owner_today"]);
  assert.deepEqual(DECISION_OWNERS, ["owner", "agent", "team", "other", "none"]);
  for (const action of DECISION_ACTIONS) assert.equal(normalizeDecisionAction(action), action);
  for (const owner of DECISION_OWNERS) assert.equal(normalizeDecisionOwner(owner), owner);
  assert.equal(normalizeDecisionOwner("bryce"), "owner");
  assert.equal(normalizeDecisionOwner("arbitrary"), undefined);
  assert.equal(normalizeDecisionAction("needs_bryce_later"), undefined);
  assert.equal(actionOwner("needs_bryce_today"), "owner");
  assert.equal(actionPriority("needs_bryce_now"), 0);
  assert.equal(actionPriority("needs_bryce_today"), 1);
  assert.doesNotMatch(JSON.stringify(MCP_TOOLS), /bryce/i);
});

test("store normalizes decision writes, both feedback columns and legacy action filters", async t => {
  const hub = createMemoryHub({ nowFn: () => NOW });
  t.after(() => hub.stop());
  const { threadId } = receive(hub, "ticket", { text: "Can you help?" });
  const decision = hub.store.upsertThreadDecision({
    threadId, evaluatedMessageId: "m", policyVersion: "v1", tier: "deterministic", action: "needs_bryce_now",
    priority: 0, confidence: 1, owner: "bryce", reason: "urgent", signals: [], latencyMs: 1, createdAt: NOW,
  });
  assert.equal(decision.action, "needs_owner_now");
  assert.equal(decision.owner, "owner");
  const feedback = hub.store.insertDecisionFeedback({
    threadId, predictedAction: "needs_bryce_now", actualAction: "needs_bryce_today", source: "legacy",
  });
  assert.deepEqual([feedback.predictedAction, feedback.actualAction], ["needs_owner_now", "needs_owner_today"]);
  const db = database(hub);
  assert.deepEqual({ ...db.prepare("SELECT action, owner FROM thread_decisions").get() },
    { action: "needs_owner_now", owner: "owner" });
  assert.deepEqual({ ...db.prepare("SELECT predicted_action, actual_action FROM decision_feedback").get() },
    { predicted_action: "needs_owner_now", actual_action: "needs_owner_today" });
  assert.equal(hub.listThreads({ decisionAction: "needs_bryce_now" }).threads[0]?.id, threadId);
  assert.deepEqual(hub.listThreads({ decisionAction: "needs_owner_today" }).threads, []);
});

test("HTTP, SDK, CLI and MCP accept old feedback and return owner-neutral data", async t => {
  const hub = createMemoryHub({ nowFn: () => NOW });
  const { threadId } = receive(hub, "inbox", { text: "Status?" });
  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0);
  t.after(async () => { await server.close(); await hub.stop(); });
  const client = new CommsHubClient({ baseUrl });
  assert.doesNotMatch(JSON.stringify(await client.getOpenApi()), /bryce/i);
  for (const [actualAction, canonical, priority] of [
    ["needs_bryce_now", "needs_owner_now", 0], ["needs_bryce_today", "needs_owner_today", 1],
    ["needs_owner_now", "needs_owner_now", 0],
  ] as const) {
    const result = await client.submitDecisionFeedback(threadId, { actualAction });
    assert.equal(result.feedback.actualAction, canonical);
    assert.deepEqual([result.decision.action, result.decision.owner, result.decision.priority], [canonical, "owner", priority]);
    assert.equal((await client.listThreads({ decisionAction: actualAction })).threads[0]?.decision?.action, canonical);
    assert.equal((await client.listThreads({ needsYou: true })).threads[0]?.id, threadId);
    assert.deepEqual((await client.getDecisionStats()).byAction, { [canonical]: 1 });
  }
  assert.equal((await fetch(baseUrl + "/api/threads?decisionAction=bad")).status, 400);
  const code = await runCli(["feedback", threadId, "needs_bryce_today", "--json"], {
    client, env: {}, io: { stdout() {}, stderr: assert.fail },
  });
  assert.equal(code, 0);
  assert.equal(hub.store.getThreadDecision(threadId)?.action, "needs_owner_today");
  const serverMcp = new CommsHubMcpServer(client);
  const response = await serverMcp.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "comms_decision_feedback", arguments: { threadId, actualAction: "needs_bryce_now" } } });
  assert.ok(response && "result" in response);
  assert.doesNotMatch(JSON.stringify(response.result), /bryce/i);
  assert.equal(hub.store.getThreadDecision(threadId)?.action, "needs_owner_now");
});
