import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { CommsHubClient } from "@comms-hub/contracts";
import { createMemoryHub, createHubServer } from "@comms-hub/core";
import { WebhookDispatcher } from "../packages/core/src/webhooks/dispatcher.ts";
import { retryAfterMs } from "@comms-hub/adapter-sdk";

const url = "https://hooks.example/events";
const now = 1_798_000_000_000;
const options = { url, events: ["message.received"] as const, enabled: true, payloadMode: "full" as const };

function receive(hub: ReturnType<typeof createMemoryHub>, id = "m1") {
  hub.ingestInboundEvent({
    kind: "message.upserted", channel: "slack", accountId: "work",
    thread: { externalId: "room", accountId: "work", title: "Test", isGroup: false, participantHandles: ["peer"] },
    message: {
      channel: "slack", externalId: id, sender: "Peer", senderId: "peer", text: "#linear Blocked", ts: now,
      isFromMe: false, deleted: false, truncated: false, attachments: [], reactions: [], edits: [],
    },
  });
}

test("429 defers a signed delivery for Retry-After, keeping the body and signature intact", async t => {
  assert.equal(retryAfterMs(new Date(now + 5000).toUTCString(), now), 5000);
  assert.equal(retryAfterMs("invalid", now), undefined);
  const calls: { at: number; body: string; signature: string | null }[] = [];
  const hub = createMemoryHub({ nowFn: () => now, webhooks: { retryBaseMs: 1, fetchImpl: async (_, init) => {
    calls.push({ at: performance.now(), body: String(init?.body), signature: new Headers(init?.headers).get("x-comms-hub-signature-256") });
    return new Response(null, calls.length === 1 ? { status: 429, headers: { "Retry-After": "1" } } : { status: 204 });
  } } });
  t.after(() => hub.stop());
  const { webhook } = hub.webhooks.create(options);
  receive(hub);
  const deadline = AbortSignal.timeout(5000);
  while (!hub.webhooks.deliveries(webhook.id).deliveries.length) {
    deadline.throwIfAborted();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(calls.length, 2);
  assert.ok(calls[1]!.at - calls[0]!.at >= 990);
  assert.equal(calls[0]!.body, calls[1]!.body);
  assert.equal(calls[0]!.signature, calls[1]!.signature);
  const [delivery] = hub.webhooks.deliveries(webhook.id).deliveries;
  assert.equal(delivery?.attempts, 2);
  assert.equal(delivery?.ok, true);
});

test("authenticated client requeues only its failed payload once, with durable endpoint health", async t => {
  let clock = now;
  const token = randomUUID();
  const bodies: string[] = [];
  const hub = createMemoryHub({
    config: { auth: { bearerToken: token }, server: { insecureTestMode: false } }, nowFn: () => clock,
    webhooks: { fetchImpl: async (_, init) => {
      bodies.push(String(init?.body));
      return new Response(null, { status: bodies.length === 1 ? 400 : 204 });
    } },
  });
  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0);
  t.after(async () => { await server.close(); await hub.stop(); });
  const client = new CommsHubClient({ baseUrl, token });
  const { webhook: { id } } = hub.webhooks.create(options);
  receive(hub);
  await tick();
  const [failure] = (await client.listWebhookDeliveries(id)).deliveries;
  assert.ok(failure?.replayable);
  assert.equal(JSON.stringify(failure).includes("Blocked"), false);
  assert.deepEqual((await client.listWebhooks()).webhooks[0]?.health, {
    lastSuccessAt: null, lastFailureAt: now, consecutiveFailures: 1, deadLetterCount: 1,
  });
  const peer = hub.webhooks.create({ ...options, url: "https://peer.example/events" });
  await assert.rejects(new CommsHubClient({ baseUrl }).replayWebhookDelivery(id, failure.id), { status: 401 });
  await assert.rejects(client.replayWebhookDelivery(peer.webhook.id, failure.id), { status: 404 });
  hub.webhooks.update(id, { enabled: false });
  await assert.rejects(client.replayWebhookDelivery(id, failure.id), { status: 409 });
  hub.webhooks.update(id, { enabled: true });
  clock += 1000;
  assert.deepEqual(await client.replayWebhookDelivery(id, failure.id), { ok: true, deliveryId: failure.id });
  await assert.rejects(client.replayWebhookDelivery(id, failure.id), { status: 409 });
  assert.deepEqual(bodies, [bodies[0], bodies[0]]);
  assert.equal((await client.listWebhookDeliveries(id)).deliveries[0]?.ok, true);
  assert.deepEqual((await client.listWebhooks()).webhooks[0]?.health, {
    lastSuccessAt: clock, lastFailureAt: now, consecutiveFailures: 0, deadLetterCount: 0,
  });
});

test("dead letters survive dispatcher restart, reject simultaneous replay and never cross a routing change", async t => {
  const fetchImpl = async () => new Response(null, { status: 400 });
  const hub = createMemoryHub({ webhooks: { fetchImpl } });
  const { webhook: { id } } = hub.webhooks.create(options);
  receive(hub);
  await tick();
  const [delivery] = hub.webhooks.deliveries(id).deliveries;
  assert.ok(delivery);
  await hub.webhooks.close();
  const restarted = new WebhookDispatcher({ store: hub.store, broker: hub.broker, fetchImpl });
  t.after(async () => { await restarted.close(); await hub.stop(); });
  restarted.replayDelivery(id, delivery.id);
  assert.throws(() => restarted.replayDelivery(id, delivery.id), { status: 409 });
  await tick();
  assert.equal(restarted.list().webhooks[0]?.health?.consecutiveFailures, 2);
  assert.equal(restarted.list().webhooks[0]?.health?.deadLetterCount, 1);
  restarted.update(id, { payloadMode: "metadata" });
  assert.throws(() => restarted.replayDelivery(id, delivery.id), { status: 409 });
  assert.equal(restarted.list().webhooks[0]?.health?.deadLetterCount, 0);
});

const template = (file: string) => new URL("../docs/automations/" + file, import.meta.url);
const event = {
  id: "whd_sample", timestamp: now, type: "message.received",
  data: { message: { id: "m", channel: "slack", text: "#linear Blocked" }, thread: { id: "room" } },
};

test("Node and imported n8n receivers verify exact raw bytes before classifying a draft", async () => {
  const { verifySignature } = await import(template("receiver.mjs").href);
  const secret = randomUUID();
  const raw = Buffer.from(JSON.stringify(event, null, 2));
  const signature = "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
  assert.ok(verifySignature(raw, signature, secret));
  assert.equal(verifySignature(raw, "sha256=00", secret), false);
  assert.equal(verifySignature(raw, signature, ""), false);
  assert.equal(verifySignature(JSON.stringify(event), signature, secret), false);
  const workflow = JSON.parse(readFileSync(template("n8n-triage-workflow.json"), "utf8"));
  assert.equal(workflow.active, false);
  assert.equal(workflow.nodes[0].parameters.options.rawBody, true);
  for (let i = 1; i < workflow.nodes.length; i++) {
    assert.equal(workflow.connections[workflow.nodes[i - 1].name].main[0][0].node, workflow.nodes[i].name);
  }
  const run = (index: number, body: Buffer, json: unknown) => {
    const fn = new Function("require", "$input", "$env",
      "return (async () => {" + workflow.nodes[index].parameters.jsCode + "})();");
    return fn.call({ helpers: { getBinaryDataBuffer: async () => body } }, createRequire(import.meta.url),
      { first: () => ({ json }) }, { COMMS_WEBHOOK_SECRET: secret });
  };
  const headers = { "x-comms-hub-signature-256": signature };
  await assert.rejects(run(1, Buffer.from("{}"), { headers }), /Invalid signature/);
  const [verified] = await run(1, raw, { headers });
  const [draft] = await run(2, raw, verified.json);
  assert.equal(draft.json.priority, "urgent");
  assert.equal(draft.json.requiresReview, true);
  assert.equal(draft.json.receiptId, event.id);
});

test("Linear requires an inbound tag and CRM maps metadata and full receipts without forwarding message text", async () => {
  const { openIssue } = await import(template("linear-issue-sync.mjs").href);
  const { logActivity } = await import(template("crm-activity-logger.mjs").href);
  const requests: Request[] = [];
  const send: typeof fetch = async (input, init) => {
    requests.push(new Request(input, init));
    return Response.json({ data: { issueCreate: { success: true } } });
  };
  const env = { LINEAR_TEAM_ID: "team", LINEAR_API_KEY: randomUUID(), LINEAR_GRAPHQL_URL: url,
    CRM_TOKEN: randomUUID(), CRM_WEBHOOK_URL: url };
  await openIssue({ ...event, type: "message.sent" }, env, send);
  await openIssue({ ...event, data: { message: { text: "skip" } } }, env, send);
  assert.equal(requests.length, 0);
  await openIssue(event, env, send);
  await logActivity(event, env, send);
  await logActivity({ ...event, type: "message.sent", data: { channel: "slack", threadId: "room", messageId: "m" } }, env, send);
  assert.equal(requests.length, 3);
  assert.ok(requests.every(r => r.headers.get("idempotency-key") === event.id));
  const issue = await requests[0]!.json() as { variables: { input: { title: string } } };
  assert.equal(issue.variables.input.title, "Blocked");
  for (const [i, direction] of ["inbound", "outbound"].entries()) {
    assert.deepEqual(await requests[i + 1]!.json(), {
      direction, receiptId: event.id, occurredAt: now, channel: "slack", threadId: "room", messageId: "m",
    });
  }
});
