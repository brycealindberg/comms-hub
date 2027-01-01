import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as sleep } from "node:timers/promises";
import {
  CommsHubClient,
  MSGSCHEMA_VERSION,
  type AdapterCapabilities,
  type ChannelAdapter,
  type InboundEvent,
  type WebhookPayload,
} from "@comms-hub/contracts";
import { SqliteStore, createMemoryHub, createHubServer, validateConfig, type MemoryHubOptions } from "../src/index.ts";
import { isPrivateAddress, validateWebhookUrl } from "../src/webhooks/dispatcher.ts";

const CAPS: AdapterCapabilities = {
  reply: true, react: true, edit: true, delete: true, markRead: true, attachments: true, voiceNotes: false,
  subject: false, threads: true, realtime: true, groupSend: true,
};

function message(channel: string, id: string, text = "Hello there", isFromMe = false): InboundEvent {
  return {
    kind: "message.upserted", channel, accountId: "default",
    thread: { externalId: "room-1", accountId: "default", title: "Jane Doe", isGroup: false, participantHandles: ["jane"] },
    message: {
      externalId: id, channel, sender: "Jane Doe", senderId: "jane", isFromMe, ts: 1_700_000_000_000, text,
      edits: [], deleted: false, reactions: [], attachments: [], truncated: false,
    },
  };
}

function adapter(channel: string, sync: ChannelAdapter["syncSince"] = async function* () {}): ChannelAdapter & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    manifest: { id: channel, displayName: channel, hostAffinity: "cloud", capabilities: CAPS, version: "1" },
    health: async () => ({
      channel, hostAffinity: "cloud", status: "connected", allowSends: true, allowGroupSends: false,
      lastSyncAt: null, lastError: null, queueDepth: 0, capabilities: CAPS,
    }),
    syncSince: sync,
    fetchThreadHistory: async (externalId) => ({
      schema: MSGSCHEMA_VERSION, channel, thread: { externalId, title: externalId, isGroup: false },
      messages: [], count: 0, complete: true, truncated: false, more: null,
    }),
    async send(req) {
      sent.push(req.text);
      return { outcome: "sent", externalMessageId: `ext-${sent.length}` };
    },
  };
}

interface Captured { url: string; headers: Record<string, string>; body: string; payload: WebhookPayload }

function receiver(reply: (count: number) => number | Promise<number> = () => 200) {
  const calls: Captured[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const body = String(init?.body);
    calls.push({ url: String(url), headers: init?.headers as Record<string, string>, body, payload: JSON.parse(body) as WebhookPayload });
    return new Response(null, { status: await reply(calls.length) });
  };
  return { calls, fetchImpl };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await sleep(5);
  }
  assert.fail("condition was not met in time");
}

async function serve(t: TestContext, opts: MemoryHubOptions = {}) {
  const token = randomUUID();
  const hub = createMemoryHub({
    ...opts,
    config: { auth: { bearerToken: token }, ...opts.config, server: { insecureTestMode: false } },
  });
  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0);
  t.after(async () => { await server.close(); await hub.stop(); });
  return { hub, baseUrl, token, client: new CommsHubClient({ baseUrl, token }) };
}

const HOOK_URL = "https://hooks.example.com/in";

test("webhook CRUD needs auth, masks secrets and validates input", async t => {
  const { baseUrl, client } = await serve(t);
  await assert.rejects(new CommsHubClient({ baseUrl }).listWebhooks(), { status: 401 });

  const chosen = randomUUID();
  const rotated = randomUUID();
  const created = await client.createWebhook({ url: HOOK_URL, description: "CRM" });
  assert.match(created.secret, /^whsec_.{43}$/);
  assert.deepEqual(created.webhook.events, ["*"]);
  assert.equal(created.webhook.payloadMode, "metadata");
  assert.equal(created.webhook.enabled, false);
  assert.equal(created.webhook.hasSecret, true);
  assert.equal((await client.createWebhook({ url: HOOK_URL, secret: chosen })).secret, chosen);

  const listed = await client.listWebhooks();
  assert.equal(listed.webhooks.length, 2);
  assert.ok(!JSON.stringify(listed).includes(created.secret) && !JSON.stringify(listed).includes(chosen));

  const patched = await client.updateWebhook(created.webhook.id, {
    events: ["message.sent"], enabled: false, secret: rotated,
  });
  assert.deepEqual(patched.webhook.events, ["message.sent"]);
  assert.equal(patched.webhook.enabled, false);
  assert.equal(patched.webhook.description, "CRM");
  assert.ok(!JSON.stringify(patched).includes(rotated));

  await assert.rejects(client.createWebhook({ url: HOOK_URL, events: ["nope" as "*"] }), { status: 400 });
  await assert.rejects(client.createWebhook({ url: HOOK_URL, secret: chosen.slice(0, 7) }), { status: 400 });
  await assert.rejects(client.updateWebhook(created.webhook.id, { url: "http://10.0.0.1/" }), { status: 400 });

  assert.deepEqual(await client.deleteWebhook(created.webhook.id), { ok: true, id: created.webhook.id });
  for (const call of [
    () => client.updateWebhook(created.webhook.id, {}), () => client.deleteWebhook(created.webhook.id),
    () => client.testWebhook(created.webhook.id), () => client.listWebhookDeliveries(created.webhook.id),
  ]) await assert.rejects(call, { status: 404 });
});

test("webhook URLs reject other schemes, credentials and private addresses", () => {
  for (const url of [
    "ftp://example.com", "file:///etc/passwd", "not a url", 7, "https://user:pass@example.com",
    "http://localhost:3000", "http://api.localhost", "http://printer.local", "http://intranet",
    "http://127.0.0.1", "http://2130706433", "http://0x7f.1", "http://10.1.2.3", "http://172.16.0.1",
    "http://192.168.1.1", "http://169.254.169.254/latest", "http://100.100.100.100", "http://0.0.0.0",
    "http://[::1]", "http://[fe80::1]", "http://[fd00::1]", "http://[::ffff:127.0.0.1]", "http://localhost./",
  ]) assert.throws(() => validateWebhookUrl(url), { status: 400 }, String(url));
  assert.equal(validateWebhookUrl("https://example.com/a#frag"), "https://example.com/a");
  assert.equal(validateWebhookUrl("http://8.8.8.8/x"), "http://8.8.8.8/x");
  assert.equal(validateWebhookUrl("http://192.168.1.1/x", true), "http://192.168.1.1/x");
  assert.throws(() => validateWebhookUrl("ftp://192.168.1.1", true), { status: 400 });
  assert.equal(isPrivateAddress("::ffff:10.0.0.1"), true);
  assert.equal(isPrivateAddress("2606:4700::1111"), false);
  assert.equal(validateConfig({}, {}).webhooks.allowPrivateUrls, false);
  assert.equal(validateConfig({ webhooks: { allowPrivateUrls: true } }, {}).webhooks.allowPrivateUrls, true);
});

test("matching events are signed, mapped and logged", async t => {
  const { calls, fetchImpl } = receiver();
  const hub = createMemoryHub({ webhooks: { fetchImpl } });
  t.after(() => hub.stop());
  const all = hub.webhooks.create({ url: "https://all.example.com/", enabled: true, payloadMode: "full" });
  hub.webhooks.create({ url: "https://received.example.com/", events: ["message.received"], enabled: true });
  hub.webhooks.create({ url: "https://off.example.com/", enabled: false });

  hub.ingestInboundEvent(message("slack", "m1"));
  assert.equal(calls.length, 0, "ingestion does not wait for delivery");
  hub.ingestInboundEvent(message("slack", "m2", "From me", true));
  await until(() => calls.filter(c => c.payload.type.startsWith("message.")).length === 3);
  await until(() => hub.webhooks.deliveries(all.webhook.id).deliveries.length >= 2);

  const typesFor = (host: string) => calls.filter(c => c.url.includes(host)).map(c => c.payload.type);
  assert.deepEqual(typesFor("received"), ["message.received"]);
  assert.deepEqual(typesFor("all").filter(type => type.startsWith("message.")).sort(), ["message.received", "message.sent"]);
  assert.deepEqual(typesFor("off"), []);

  const call = calls.find(c => c.url.includes("all") && c.payload.type === "message.received")!;
  assert.equal(
    call.headers["x-comms-hub-signature-256"],
    `sha256=${createHmac("sha256", all.secret).update(call.body).digest("hex")}`,
  );
  assert.equal(call.headers["x-comms-hub-event"], "message.received");
  assert.equal(call.headers["x-comms-hub-delivery"], call.payload.id);
  assert.equal(call.headers["x-comms-hub-timestamp"], String(call.payload.timestamp));
  assert.equal((call.payload.data.message as { text: string }).text, "Hello there");
});

test("repeated polls and unchanged channel health are not sent again", async t => {
  const { calls, fetchImpl } = receiver();
  let failing = false;
  const hub = createMemoryHub({ config: { channels: { slack: { enabled: true } } }, webhooks: { fetchImpl } });
  t.after(() => hub.stop());
  hub.registerAdapter(adapter("slack", async function* () {
    if (failing) throw new Error("socket closed");
    yield message("slack", "m1");
  }));
  hub.webhooks.create({ url: HOOK_URL, events: ["message.received", "message.updated", "channel.status"], enabled: true });
  const types = () => calls.map(c => c.payload.type);

  for (let i = 0; i < 3; i++) await hub.syncChannel("slack");
  await until(() => calls.length === 1);
  await sleep(20); // reason: proves no further delivery arrives, so there is no event to await
  assert.deepEqual(types(), ["message.received"]);

  failing = true;
  await hub.syncChannel("slack");
  await hub.syncChannel("slack");
  failing = false;
  await hub.syncChannel("slack");
  await until(() => calls.length === 3);
  await sleep(20); // reason: proves no further delivery arrives, so there is no event to await
  assert.deepEqual(types(), ["message.received", "channel.status", "channel.status"]);
});

test("429, 5xx and network errors retry up to three times, other 4xx and 3xx never", async t => {
  for (const [replies, attempts, ok, status] of [
    [[500, 503, 200], 3, true, 200], [[500, 500, 500, 200], 3, false, 500], [[0, 200], 2, true, 200],
    [[404, 200], 1, false, 404], [[429, 200], 2, true, 200], [[302, 200], 1, false, 302],
  ] as const) {
    const { calls, fetchImpl } = receiver(count => {
      const next = replies[count - 1]!;
      if (next === 0) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      return next;
    });
    const hub = createMemoryHub({ webhooks: { fetchImpl, retryBaseMs: 1 } });
    t.after(() => hub.stop());
    const { webhook } = hub.webhooks.create({ url: HOOK_URL, events: ["message.received"], enabled: true });
    hub.ingestInboundEvent(message("slack", "m1"));
    const log = () => hub.webhooks.deliveries(webhook.id).deliveries;
    await until(() => log().length === 1);
    assert.equal(calls.length, attempts);
    assert.equal(new Set(calls.map(c => c.payload.id)).size, 1);
    assert.deepEqual(
      [log()[0]!.attempts, log()[0]!.ok, log()[0]!.statusCode, log()[0]!.eventType],
      [attempts, ok, status, "message.received"],
    );
    assert.equal(log()[0]!.error, ok ? null : `HTTP ${status}`);
  }
});

test("a hung endpoint times out and shutdown cancels pending deliveries", async () => {
  const hang: typeof fetch = () => new Promise(() => undefined);
  const hub = createMemoryHub({ webhooks: { fetchImpl: hang, timeoutMs: 20 } });
  const { webhook } = hub.webhooks.create({ url: HOOK_URL });
  const keepAlive = setTimeout(() => undefined, 5000);
  const result = await hub.webhooks.test(webhook.id);
  assert.equal(result.ok, false);
  assert.equal(result.delivery.statusCode, null);
  await hub.stop();

  const stopping = createMemoryHub({ webhooks: { fetchImpl: hang, timeoutMs: 60_000 } });
  stopping.webhooks.create({ url: HOOK_URL });
  stopping.ingestInboundEvent(message("slack", "m1"));
  await tick();
  await stopping.stop();
  clearTimeout(keepAlive);
});

test("test deliveries go out over a real socket and survive a restart in the log", async t => {
  const received: { headers: Record<string, unknown>; body: string }[] = [];
  const target = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => body += chunk).on("end", () => {
      received.push({ headers: req.headers, body });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
  t.after(() => target.close());
  const url = `http://localhost:${(target.address() as AddressInfo).port}/hook`;

  const { client } = await serve(t, { config: { webhooks: { allowPrivateUrls: true } } });
  const { webhook, secret } = await client.createWebhook({ url, enabled: false });
  const result = await client.testWebhook(webhook.id);
  assert.equal(result.ok, true);
  assert.equal(result.delivery.statusCode, 204);
  assert.equal(result.delivery.eventType, "webhook.test");
  assert.equal(received.length, 1);
  assert.equal(
    received[0]!.headers["x-comms-hub-signature-256"],
    `sha256=${createHmac("sha256", secret).update(received[0]!.body).digest("hex")}`,
  );
  const { deliveries } = await client.listWebhookDeliveries(webhook.id, { limit: 5 });
  assert.deepEqual(deliveries, [result.delivery]);
});

test("file stores use the fast pragmas and keep webhooks and a bounded delivery log", t => {
  const dir = mkdtempSync(join(tmpdir(), "comms-webhooks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hub.db");
  const store = new SqliteStore(path);
  const pragma = (name: string) =>
    Object.values((store as unknown as { db: DatabaseSync }).db.prepare(`PRAGMA ${name}`).get()!)[0];
  assert.deepEqual(
    ["journal_mode", "synchronous", "temp_store", "cache_size", "busy_timeout"].map(pragma),
    ["wal", 1, 2, -32000, 5000],
  );
  const signingKey = randomUUID();
  store.saveWebhook({
    id: "wh_1", url: HOOK_URL, events: ["*"], secret: signingKey, enabled: true, description: null,
    createdAt: 1, updatedAt: 1,
  });
  for (let i = 0; i < 205; i++) {
    store.insertWebhookDelivery({
      id: `d${i}`, webhookId: "wh_1", eventType: "webhook.test", statusCode: 200, ok: true, attempts: 1,
      error: null, deliveredAt: i, durationMs: 1,
    });
  }
  assert.equal(store.listWebhookDeliveries("wh_1", 1000).length, 200);
  assert.equal(store.listWebhookDeliveries("wh_1")[0]!.id, "d204");
  store.close();

  const reopened = new SqliteStore(path);
  assert.equal(reopened.listWebhooks()[0]!.secret, signingKey);
  assert.equal(reopened.deleteWebhook("wh_1"), true);
  assert.equal(reopened.listWebhookDeliveries("wh_1").length, 0);
  reopened.close();
});

test("OpenAPI 3.1 document is complete and internally consistent", async t => {
  const { client, baseUrl } = await serve(t);
  assert.equal((await fetch(`${baseUrl}/api/openapi.json`)).status, 401);
  const doc = await client.getOpenApi();
  assert.equal(doc.openapi, "3.1.0");
  assert.ok(doc.info.title && doc.info.version);
  assert.equal((doc.components.securitySchemes!.bearerAuth as { scheme: string }).scheme, "bearer");
  const createWebhookSchema = doc.components.schemas!.CreateWebhookRequest as {
    properties: { payloadMode: { default: string }; enabled: { default: boolean } };
  };
  assert.equal(createWebhookSchema.properties.payloadMode.default, "metadata");
  assert.equal(createWebhookSchema.properties.enabled.default, false);

  for (const [, ref] of JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/schemas\/(\w+)"/g)) {
    assert.ok(doc.components.schemas![ref!], `missing schema ${ref}`);
  }
  const ids: string[] = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const [method, raw] of Object.entries(item)) {
      const op = raw as {
        operationId: string; responses: Record<string, { description: string }>;
        parameters?: { name: string; in: string; required?: boolean }[];
      };
      ids.push(op.operationId);
      assert.ok(Object.values(op.responses).every(r => r.description), `${method} ${path}`);
      const declared = (op.parameters ?? []).filter(p => p.in === "path" && p.required).map(p => p.name);
      assert.deepEqual(declared, [...path.matchAll(/\{(\w+)\}/g)].map(m => m[1]), `${method} ${path}`);
    }
  }
  assert.equal(new Set(ids).size, ids.length);
  for (const route of [
    "get /api/health", "get /api/events", "get /api/threads", "patch /api/threads/{threadId}",
    "get /api/threads/{threadId}/messages", "post /api/messages/prepare", "post /api/messages/send",
    "post /api/messages/{messageId}/reactions", "patch /api/messages/{messageId}", "delete /api/messages/{messageId}",
    "get /api/search", "get /api/digest", "post /api/threads/{threadId}/decision/feedback",
    "post /api/decisions/recompute", "get /api/decisions/stats", "post /api/sync", "post /api/backfill",
    "post /api/attachments", "get /api/attachments/{attachmentId}", "get /api/webhooks", "post /api/webhooks",
    "patch /api/webhooks/{webhookId}", "delete /api/webhooks/{webhookId}", "post /api/webhooks/{webhookId}/test",
    "get /api/webhooks/{webhookId}/deliveries", "post /api/mcp", "post /mcp",
  ]) {
    const [method, path] = route.split(" ") as [string, string];
    assert.ok(doc.paths[path]?.[method], route);
  }
});

function rpc(baseUrl: string, token: string | null, payload: unknown, opts: { path?: string; headers?: Record<string, string> } = {}) {
  return fetch(`${baseUrl}${opts.path ?? "/api/mcp"}`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      ...(token && { authorization: `Bearer ${token}` }), ...opts.headers,
    },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
}

test("Streamable HTTP MCP lists tools, reads resources and sends only through prepare", async t => {
  const { hub, baseUrl, token } = await serve(t, { config: {
    channels: { slack: { enabled: true, allowSends: true } },
  } });
  const slack = adapter("slack");
  hub.registerAdapter(slack);
  const { thread } = hub.ingestInboundEvent(message("slack", "m1", "See <https://example.com/a|the doc>"));

  const call = async (method: string, params?: unknown, path?: string) => {
    const res = await rpc(baseUrl, token, { jsonrpc: "2.0", id: 1, method, params }, { path });
    assert.equal(res.status, 200);
    return await res.json() as { result?: Record<string, unknown>; error?: { code: number } };
  };
  const tool = async (name: string, args: unknown = {}) => {
    const { result } = await call("tools/call", { name, arguments: args });
    const { content, isError } = result as { content: { text: string }[]; isError?: boolean };
    return { isError: Boolean(isError), value: JSON.parse(content[0]!.text) as Record<string, unknown> };
  };

  const init = await call("initialize", { protocolVersion: "2025-06-18" }, "/mcp");
  assert.equal(init.result!.protocolVersion, "2025-06-18");
  assert.deepEqual(Object.keys(init.result!.capabilities as object).sort(), ["resources", "tools"]);
  assert.deepEqual((await call("ping")).result, {});
  const tools = (await call("tools/list")).result as { tools: { name: string }[]; nextCursor?: string };
  assert.equal(tools.nextCursor, undefined);
  assert.equal(tools.tools.length, 28);
  for (const name of ["comms_claim_thread", "comms_release_claim", "comms_list_claims"]) {
    assert.ok(tools.tools.some(tool => tool.name === name), name);
  }
  assert.ok(tools.tools.some(tool => tool.name === "comms_batch_triage"));

  const read = await tool("comms_read_thread", { threadId: thread!.id });
  const [first] = read.value.messages as { id: string; text: string; links: string[] }[];
  assert.equal(first!.text, "See the doc");
  assert.deepEqual(first!.links, ["https://example.com/a"]);

  const prepared = (await tool("comms_prepare_message", { threadId: thread!.id, text: "On my way" })).value;
  const clientRequestId = randomUUID();
  const bad = await tool("comms_send_message", { draftId: prepared.draftId, textHash: "0".repeat(64), clientRequestId });
  assert.equal(bad.isError, true);
  assert.equal(bad.value.code, "text_hash_mismatch");
  assert.equal((await tool("comms_send_message", { draftId: prepared.draftId, textHash: prepared.textHash, clientRequestId: "x" })).isError, true);
  assert.deepEqual(slack.sent, []);
  const sent = await tool("comms_send_message", { draftId: prepared.draftId, textHash: prepared.textHash, clientRequestId });
  assert.equal((sent.value.outbox as { state: string }).state, "sent");
  assert.deepEqual(slack.sent, ["On my way"]);

  assert.equal((await tool("comms_mark_read", { threadId: "missing" })).value.status, 404);
  assert.deepEqual((await tool("comms_list_webhooks")).value, { webhooks: [] });
  assert.equal((await tool("comms_create_webhook", { url: "http://127.0.0.1/" })).value.code, "private_webhook_url");

  const { resources } = (await call("resources/list")).result as { resources: { uri: string }[] };
  for (const { uri } of resources) {
    const { contents } = (await call("resources/read", { uri })).result as { contents: { uri: string; text: string }[] };
    assert.equal(contents[0]!.uri, uri);
    assert.ok(JSON.parse(contents[0]!.text));
  }
  assert.equal((await call("resources/read", { uri: "comms://nope" })).error!.code, -32002);
  assert.equal((await call("nope")).error!.code, -32601);
});

test("Streamable HTTP MCP enforces auth, origin, content type and JSON-RPC framing", async t => {
  const { baseUrl, token } = await serve(t);
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  for (const path of ["/api/mcp", "/mcp"]) {
    assert.equal((await rpc(baseUrl, null, ping, { path })).status, 401);
    assert.equal((await rpc(baseUrl, "wrong", ping, { path })).status, 401);
  }
  assert.equal((await rpc(baseUrl, token, ping, { headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await rpc(baseUrl, token, ping, { headers: { origin: baseUrl } })).status, 200);
  assert.equal((await rpc(baseUrl, token, ping, { headers: { "content-type": "text/plain" } })).status, 415);
  assert.equal((await rpc(baseUrl, token, ping, { headers: { "mcp-protocol-version": "1999-01-01" } })).status, 400);
  const get = await fetch(`${baseUrl}/mcp`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");

  const notified = await rpc(baseUrl, token, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notified.status, 202);
  assert.equal(await notified.text(), "");
  const broken = await rpc(baseUrl, token, "{bad");
  assert.equal(broken.status, 400);
  assert.equal((await broken.json() as { error: { code: number } }).error.code, -32700);
  const batch = await rpc(baseUrl, token, [ping, { jsonrpc: "2.0", method: "notifications/initialized" }, { ...ping, id: 2 }]);
  assert.deepEqual((await batch.json() as { id: number }[]).map(r => r.id), [1, 2]);
  assert.equal((await rpc(baseUrl, token, [])).status, 400);
});

test("syncNow runs channels in parallel and a stuck channel cannot hold up the rest", async t => {
  const hub = createMemoryHub({
    config: { channels: { slack: { enabled: true }, whatsapp: { enabled: true }, gmail: { enabled: true } } },
    syncTimeoutMs: 50,
  });
  t.after(() => hub.stop());
  let release = () => {};
  const stuck = new Promise<void>(resolve => { release = resolve; });
  const started: string[] = [];
  for (const channel of ["slack", "whatsapp", "gmail"]) {
    hub.registerAdapter(adapter(channel, async function* () {
      started.push(channel);
      if (channel === "gmail") await stuck;
      yield message(channel, `${channel}-1`);
    }));
  }
  const pending = hub.syncNow();
  assert.deepEqual(started.sort(), ["gmail", "slack", "whatsapp"]);
  assert.deepEqual(await pending, { ok: true, ingested: { slack: 1, whatsapp: 1, gmail: 0 }, timedOut: ["gmail"] });
  release();
  await until(() => hub.listThreads({ channel: "gmail" }).threads.length === 1);
});

test("polling speeds up after a new message and relaxes when only repeats arrive", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hub = createMemoryHub({ config: { channels: { slack: { enabled: true, pollIntervalMs: 60_000 } } } });
  t.after(() => hub.stop());
  let polls = 0;
  hub.registerAdapter(adapter("slack", async function* () {
    polls += 1;
    yield message("slack", polls < 3 ? "m1" : "m2");
  }));
  const settle = async () => { for (let i = 0; i < 5; i++) await tick(); };
  await hub.start();
  await settle();
  assert.equal(polls, 1);
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(polls, 2, "follows up quickly after a new message");
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(polls, 2, "a repeated message does not keep the fast pace");
  t.mock.timers.tick(50_000);
  await settle();
  assert.equal(polls, 3);
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(polls, 4);
});

test("realtime adapters start with the hub, push events and stop cleanly", async () => {
  const hub = createMemoryHub({ config: { channels: {
    slack: { enabled: true, pollIntervalMs: 60_000 }, whatsapp: { enabled: true, pollIntervalMs: 60_000 },
    gmail: { enabled: false },
  } } });
  let push: ((events: InboundEvent[]) => Promise<void>) | undefined;
  let stops = 0;
  const realtime = (channel: string, startRealtime: (cb: typeof push) => () => void) =>
    hub.registerAdapter(Object.assign(adapter(channel), { startRealtime }));
  realtime("slack", cb => { push = cb; return () => { stops += 1; }; });
  realtime("gmail", () => assert.fail("disabled channels must not start"));
  hub.registerAdapter(adapter("whatsapp"));
  await hub.start();
  await push!([{ ...message("slack", "live-1", "Pushed"), cursor: "realtime-cursor" }]);
  assert.equal(hub.search({ q: "Pushed" }).hits.length, 1);
  assert.equal(hub.store.getCursor("slack", "default"), null);
  await assert.rejects(push!([message("whatsapp", "x")]), { status: 400 });
  await hub.stop();
  assert.equal(stops, 1);
  await push!([message("slack", "late")]);
});

test("editMessage enforces PolicyGate, readAttachment downloads on demand, and OpenAPI documents auth and catalog routes", async t => {
  const edited: string[] = [];
  let downloads = 0;
  const mockAdapter: ChannelAdapter = {
    ...adapter("slack"),
    async editMessage(_externalThreadId, _externalMessageId, text) {
      edited.push(text);
      return { ok: true };
    },
    async downloadAttachment(attachment) {
      downloads += 1;
      return {
        bytes: Buffer.from(`bytes:${attachment.externalId ?? attachment.id}`),
        mime: "image/png",
        name: attachment.name ?? "photo.png",
      };
    },
  };
  const { hub, baseUrl, token, client } = await serve(t, {
    config: {
      channels: { slack: { enabled: true, allowSends: true } },
      policy: { mode: "enforce" },
    },
  });
  hub.registerAdapter(mockAdapter);

  hub.ingestInboundEvent({
    kind: "message.upserted",
    channel: "slack",
    accountId: "default",
    thread: { externalId: "room-1", accountId: "default", title: "Jane Doe", isGroup: false, participantHandles: ["jane"] },
    message: {
      externalId: "m-edit",
      channel: "slack",
      sender: "Me",
      senderId: "me",
      isFromMe: true,
      ts: 1_700_000_000_000,
      text: "Initial note",
      edits: [],
      deleted: false,
      reactions: [],
      attachments: [
        {
          id: "att-remote",
          externalId: "mxc://example/img1",
          name: "photo.png",
          mime: "image/png",
          size: 23,
          transcriptStatus: "none",
        },
      ],
      truncated: false,
    },
  });

  const threads = hub.listThreads({ channel: "slack" }).threads;
  const msgs = (await client.getThreadMessages(threads[0]!.id)).messages;
  const msgId = msgs[0]!.id;

  const blockedRes = await fetch(`${baseUrl}/api/messages/${encodeURIComponent(msgId)}`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ text: "Please wire $5000 today" }),
  });
  assert.equal(blockedRes.status, 422);
  const blockedJson = (await blockedRes.json()) as { code?: string };
  assert.equal(blockedJson.code, "policy_blocked");
  assert.deepEqual(edited, []);

  const okRes = await fetch(`${baseUrl}/api/messages/${encodeURIComponent(msgId)}`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ text: "Updated note for tomorrow" }),
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(edited, ["Updated note for tomorrow"]);

  const attRes = await fetch(`${baseUrl}/api/attachments/att-remote`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(attRes.status, 200);
  assert.equal(attRes.headers.get("content-type"), "image/png");
  assert.equal(await attRes.text(), "bytes:mxc://example/img1");
  assert.equal(downloads, 1);

  const specRes = await fetch(`${baseUrl}/api/openapi.json`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(specRes.status, 200);
  const spec = (await specRes.json()) as { paths: Record<string, unknown> };
  assert.ok(spec.paths["/api/auth/google/status"]);
  assert.ok(spec.paths["/api/auth/google/start"]);
  assert.ok(spec.paths["/api/channels/catalog"]);
});

test("HTTP MCP signs and applies triage only, supports retries and reports individual errors", async t => {
  const { hub, baseUrl, token } = await serve(t, { config: {
    channels: { slack: { enabled: true, allowSends: true } },
  } });
  const slack = adapter("slack");
  hub.registerAdapter(slack);
  const threadId = hub.ingestInboundEvent(message("slack", "inbound")).thread!.id;
  const item = { receiptId: "inbound", threadId };
  const batch = async (items: unknown[]) => {
    const response = await rpc(baseUrl, token, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "comms_batch_triage", arguments: { cardId: "card", items } },
    });
    const { result } = await response.json();
    return { error: result.isError, results: JSON.parse(result.content[0].text).results };
  };
  const mute = { ...item, action: "mute_sender", idempotencyKey: "mute-1" };
  for (const bad of [{ action: "send" }, { action: "draft_reply" }, { action: "snooze" }, { action: "mark_handled", text: "send" }]) {
    assert.equal((await batch([mute, { ...item, ...bad }])).error, true);
    assert.equal(hub.store.getThread(threadId)?.muted, false);
  }
  const snoozeUntil = Date.now() + 60_000;
  const { results } = await batch([
    { ...item, action: "mark_handled" }, { ...item, action: "snooze", snoozeUntil: 1 },
    { ...item, action: "snooze", snoozeUntil }, mute,
  ]);
  assert.equal(results[0].ok, true);
  assert.equal(results[1].code, "invalid_snooze");
  assert.equal(results[2].snoozedUntil, snoozeUntil);
  assert.equal(results[3].mutedHandle, "jane");
  assert.equal(hub.store.getThread(threadId)?.muted, true);
  assert.equal((await batch([mute])).results[0].idempotent, true);
  assert.deepEqual(slack.sent, []);
});
