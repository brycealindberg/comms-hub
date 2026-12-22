import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HttpBridgeAdapter, MatrixAdapter, createHealthSnapshot } from "@comms-hub/adapter-sdk";
import { MSGSCHEMA_VERSION, type AdapterManifest, type InboundEvent } from "@comms-hub/contracts";
import { createDefaultConfig, createHubServer, createMemoryHub, HubError, validateConfig } from "@comms-hub/core";
import {
  AdapterRegistry,
  buildConfiguredCloudAdapters,
  loadConfiguredCloudAdapters,
  loadHubWithAdaptersAsync,
} from "../src/bootstrap.ts";

function inbound(channel: string, threadId: string, messageId: string, text = "Any news on the release?"): InboundEvent {
  return {
    kind: "message.upserted",
    channel,
    accountId: "default",
    thread: { externalId: threadId, accountId: "default", title: "Release room", isGroup: false, participantHandles: ["user-1"] },
    message: {
      channel, externalId: messageId, sender: "Robin", senderId: "user-1", isFromMe: false,
      ts: Date.now() - 1_000, text, edits: [], deleted: false, reactions: [], attachments: [], truncated: false,
    },
  };
}

const is = (status: number) => (err: unknown) => err instanceof HubError && err.status === status;

test("mode matrix builds a MatrixAdapter for a custom channel and leaves built-ins alone", () => {
  const config = createDefaultConfig({
    channels: {
      telegram: {
        enabled: true, mode: "matrix", homeserverUrl: "https://matrix.example", accessTokenEnv: "TG_MATRIX_TOKEN",
        managementRoom: "!mgmt:example", displayName: "Telegram", protocolId: "telegram", botPattern: "^@telegrambot:",
        displayMeta: { accentHex: "#229ED9", icon: "telegram" },
      },
      disabled: { enabled: false, mode: "matrix" },
    },
  });
  const adapters = buildConfiguredCloudAdapters(config, { TG_MATRIX_TOKEN: randomUUID() });
  assert.equal(adapters.length, 1);
  const [adapter] = adapters;
  assert.ok(adapter instanceof MatrixAdapter);
  assert.equal(adapter.manifest.id, "telegram");
  assert.equal(adapter.manifest.displayName, "Telegram");
  assert.equal(adapter.manifest.transport, "matrix-bridge");
  assert.deepEqual(adapter.manifest.displayMeta, { accentHex: "#229ED9", icon: "telegram" });
  assert.deepEqual(buildConfiguredCloudAdapters(createDefaultConfig({}), {}), []);
});

async function startFakeBridge(apiKey: string) {
  const sent = new Map<string, string>();
  const requests: string[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push(`${req.method} ${url.pathname}`);
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers["x-api-key"] !== apiKey) return reply(401, { error: "bad key" });
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    if (url.pathname === "/health") return reply(200, { status: "connected" });
    if (url.pathname === "/events") {
      const { channel: _channel, ...event } = inbound("discord", "chan-9", "msg-1");
      return reply(200, { events: [event], cursor: "after-msg-1" });
    }
    if (url.pathname === "/threads/chan-9/messages") {
      return reply(200, {
        schema: MSGSCHEMA_VERSION, thread: { externalId: "chan-9", title: "Release room", isGroup: false },
        messages: [], count: 0, complete: true, truncated: false, more: null,
      });
    }
    if (url.pathname === "/send" && req.method === "POST") {
      if (!sent.has(body.clientRequestId)) sent.set(body.clientRequestId, `dc-${sent.size + 1}`);
      return reply(200, { outcome: "sent", externalMessageId: sent.get(body.clientRequestId), ts: Date.now() });
    }
    return reply(404, { error: "not found" });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`, requests, sent,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

test("mode http-bridge connects a custom channel end to end through the hub", async t => {
  const bridgeKey = randomUUID();
  const bridge = await startFakeBridge(bridgeKey);
  t.after(() => bridge.close());
  const channels = {
    discord: {
      enabled: true, allowSends: true, mode: "http-bridge", baseUrl: bridge.baseUrl, apiKeyEnv: "DISCORD_BRIDGE_KEY",
      displayName: "Discord", displayMeta: { accentHex: "#5865F2", shortLabel: "DC" },
    },
  };
  const env = { DISCORD_BRIDGE_KEY: bridgeKey };
  const adapters = buildConfiguredCloudAdapters(createDefaultConfig({ channels }), env);
  assert.equal(adapters.length, 1);
  assert.ok(adapters[0] instanceof HttpBridgeAdapter);

  const hub = createMemoryHub({ config: { channels } });
  t.after(() => hub.stop());
  hub.registerAdapter(adapters[0]!);
  assert.equal(await hub.syncChannel("discord"), 1);
  const thread = hub.listThreads({ channel: "discord" }).threads[0]!;
  assert.equal(thread.externalId, "chan-9");

  const prepared = await hub.prepareMessage({ threadId: thread.id, text: "Shipping it this afternoon" });
  assert.equal(prepared.verdict.allow, true);
  const sent = await hub.sendMessage({
    draftId: prepared.draftId, clientRequestId: randomUUID(), textHash: prepared.textHash,
  });
  assert.equal(sent.outbox.state, "sent");
  assert.equal(sent.outbox.targetHost, "cloud");
  assert.equal(sent.outbox.externalMessageId, "dc-1");
  assert.ok(bridge.requests.includes("POST /send"));

  const health = (await hub.health()).channels.find(c => c.channel === "discord")!;
  assert.equal(health.status, "connected");
  assert.equal(health.displayName, "Discord");
  assert.equal(health.transport, "http-bridge");
  assert.deepEqual(health.displayMeta, { accentHex: "#5865F2", shortLabel: "DC" });
});

test("mode webhook is push-only: no polling, events arrive on POST /api/webhooks/:channel", async t => {
  const webhookSecret = randomUUID();
  const channels = { alerts: { enabled: true, mode: "webhook", displayName: "Alerts" } };
  const hub = createMemoryHub({ config: { auth: { webhookSecret }, channels } });
  const [adapter] = buildConfiguredCloudAdapters(hub.config, {});
  assert.ok(adapter instanceof HttpBridgeAdapter);
  let polls = 0;
  const original = adapter.syncSince.bind(adapter);
  adapter.syncSince = cursor => { polls += 1; return original(cursor); };
  hub.registerAdapter(adapter);
  const registered = (await hub.health()).channels.find(c => c.channel === "alerts")!;
  assert.equal(registered.status, "connected");
  assert.equal(registered.lastError, null);

  await hub.start();
  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0, "127.0.0.1");
  t.after(async () => { await server.close(); await hub.stop(); });
  assert.equal(polls, 0);

  const { channel: _channel, ...event } = inbound("alerts", "incident-7", "alert-1", "Disk usage at 91 percent");
  const post = (body: unknown, secret: string = webhookSecret) => fetch(`${baseUrl}/api/webhooks/alerts`, {
    method: "POST", headers: { "content-type": "application/json", "x-webhook-secret": secret }, body: JSON.stringify(body),
  });
  assert.equal((await post({ events: [event] }, "wrong")).status, 401);
  const ok = await post({ events: [event] });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, ingested: 1 });
  assert.notEqual((await post([{ ...event, channel: "slack" }])).status, 200);

  const threads = hub.listThreads({ channel: "alerts" }).threads;
  assert.equal(threads.length, 1);
  assert.equal(threads[0]!.externalId, "incident-7");
  const health = (await hub.health()).channels.find(c => c.channel === "alerts")!;
  assert.equal(health.status, "connected");
  assert.ok(health.lastSyncAt);
  assert.equal(health.transport, "webhook");
  assert.equal(health.displayName, "Alerts");
  assert.equal(polls, 0);
});

const pluginSource = `
export function createAdapter({ channel, options }) {
  const capabilities = {
    reply: true, react: false, edit: false, delete: false, markRead: false, attachments: false,
    voiceNotes: false, subject: false, threads: true, realtime: false, groupSend: false,
  };
  const manifest = {
    id: options.reportId ?? channel, displayName: options.displayName ?? "CRM", hostAffinity: "cloud",
    version: "1.0.0", capabilities, transport: "plugin",
  };
  return {
    manifest,
    async health() {
      return { channel: manifest.id, hostAffinity: "cloud", status: "connected", allowSends: false,
        allowGroupSends: false, lastSyncAt: null, lastError: null, queueDepth: 0, capabilities };
    },
    async *syncSince() {},
    async fetchThreadHistory() { throw new Error("unused"); },
    async send() { return { outcome: "failed_before_send", error: "read only" }; },
  };
}
`;

test("mode plugin imports a module and validates the adapter it returns", async t => {
  const dir = mkdtempSync(join(tmpdir(), "comms-hub-plugin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "crm-plugin.mjs"), pluginSource);
  writeFileSync(join(dir, "default-plugin.mjs"), pluginSource.replace("export function createAdapter", "export default function"));
  writeFileSync(join(dir, "empty-plugin.mjs"), "export const nothing = 1;\n");

  const config = createDefaultConfig({
    channels: {
      crm: { enabled: true, mode: "plugin", module: "./crm-plugin.mjs", displayName: "Team CRM" },
      tickets: { enabled: true, mode: "plugin", module: join(dir, "default-plugin.mjs") },
    },
  });
  assert.deepEqual(buildConfiguredCloudAdapters(config, {}), [], "plugins load only through the async loader");
  const adapters = await loadConfiguredCloudAdapters(config, {}, { configDir: dir });
  assert.deepEqual(adapters.map(a => [a.manifest.id, a.manifest.displayName]), [["crm", "Team CRM"], ["tickets", "CRM"]]);

  const mismatched = createDefaultConfig({
    channels: { crm: { enabled: true, mode: "plugin", module: "./crm-plugin.mjs", reportId: "other" } },
  });
  await assert.rejects(loadConfiguredCloudAdapters(mismatched, {}, { configDir: dir }), /manifest\.id is "other"/);
  const empty = createDefaultConfig({ channels: { crm: { enabled: true, mode: "plugin", module: "./empty-plugin.mjs" } } });
  await assert.rejects(loadConfiguredCloudAdapters(empty, {}, { configDir: dir }), /createAdapter/);
  const missing = createDefaultConfig({ channels: { crm: { enabled: true, mode: "plugin" } } });
  await assert.rejects(loadConfiguredCloudAdapters(missing, {}, { configDir: dir }), /module is required/);

  const configPath = join(dir, "comms.config.json");
  writeFileSync(configPath, JSON.stringify({
    channels: { crm: { enabled: true, mode: "plugin", module: "./crm-plugin.mjs" } },
  }));
  const loaded = await loadHubWithAdaptersAsync(configPath, {});
  assert.deepEqual(loaded.adapters.map(a => a.manifest.id), ["crm"]);
});

test("AdapterRegistry factories build custom modes synchronously", () => {
  const registry = new AdapterRegistry().register("acme-api", ({ channel, options }) =>
    new HttpBridgeAdapter(channel, { baseUrl: String(options.endpoint), transport: "official-api", displayName: "Acme" }));
  const config = createDefaultConfig({
    channels: { acme: { enabled: true, mode: "acme-api", endpoint: "http://127.0.0.1:9" } },
  });
  assert.deepEqual(buildConfiguredCloudAdapters(config, {}), []);
  const [adapter] = buildConfiguredCloudAdapters(config, {}, registry);
  assert.equal(adapter?.manifest.id, "acme");
  assert.equal(adapter?.manifest.transport, "official-api");
  const wrongId = new AdapterRegistry().register("acme-api", () => new HttpBridgeAdapter("other"));
  assert.throws(() => buildConfiguredCloudAdapters(config, {}, wrongId), /manifest\.id/);
});

test("mode edge routes a custom channel to its own edge worker, isolated from mac-edge and upwork-edge", async t => {
  const hub = createMemoryHub({
    config: {
      channels: {
        crm: { enabled: true, allowSends: true, mode: "edge", edgeId: "custom-crm", displayName: "CRM" },
        upwork: { enabled: true, allowSends: true, mode: "edge" },
        imessage: { enabled: true, allowSends: true, hostAffinity: "mac" },
      },
    },
  });
  t.after(() => hub.stop());
  const manifest: AdapterManifest = {
    id: "crm", displayName: "CRM", hostAffinity: "cloud", version: "1",
    capabilities: {
      reply: true, react: false, edit: false, delete: false, markRead: false, attachments: false,
      voiceNotes: false, subject: false, threads: true, realtime: false, groupSend: false,
    },
  };
  const crmHealth = createHealthSnapshot(manifest, { status: "connected", allowSends: true });

  for (const edgeId of ["mac-edge", "upwork", "another-edge"]) {
    assert.throws(() => hub.ingestEdgeBatch({ edgeId, channels: [], events: [inbound("crm", "deal-1", "n1")] }), is(403));
  }
  assert.throws(() => hub.ingestEdgeBatch({
    edgeId: "custom-crm", channels: [], events: [inbound("imessage", "chat-1", "i1")],
  }), is(403));

  assert.deepEqual(hub.ingestEdgeBatch({
    edgeId: "custom-crm", channels: [crmHealth], events: [inbound("crm", "deal-1", "n1")],
  }), { ingested: 1 });
  let health = await hub.health();
  assert.equal(health.macEdgeLastSeenAt, null);
  const crm = health.channels.find(c => c.channel === "crm")!;
  assert.equal(crm.hostAffinity, "cloud");
  assert.equal(crm.transport, "edge");
  assert.equal(crm.displayName, "CRM");

  const thread = hub.listThreads({ channel: "crm" }).threads[0]!;
  const prepared = await hub.prepareMessage({ threadId: thread.id, text: "Booked for Thursday" });
  const queued = await hub.sendMessage({ draftId: prepared.draftId, clientRequestId: randomUUID(), textHash: prepared.textHash });
  assert.equal(queued.outbox.targetHost, "edge:custom-crm");
  assert.equal(queued.outbox.state, "queued");

  assert.throws(() => hub.pullEdgeOutbox({ edgeId: "mac-edge", channels: ["crm"] }), is(403));
  assert.throws(() => hub.pullEdgeOutbox({ edgeId: "upwork", channels: ["crm"] }), is(403));
  assert.throws(() => hub.pullEdgeOutbox({ edgeId: "custom-crm", channels: ["imessage"] }), is(403));
  assert.throws(() => hub.pullEdgeOutbox({ edgeId: "custom-crm", channels: ["upwork"] }), is(403));

  const pulled = hub.pullEdgeOutbox({ edgeId: "custom-crm" });
  assert.deepEqual(pulled.items.map(i => [i.draftId, i.channel]), [[queued.outbox.draftId, "crm"]]);
  assert.equal(hub.pullEdgeOutbox({ edgeId: "custom-crm", channels: ["crm"] }).items.length, 0);

  for (const edgeId of ["mac-edge", "upwork", "another-edge"]) {
    assert.throws(() => hub.ackEdgeOutbox({ edgeId, draftId: queued.outbox.draftId, outcome: "sent" }), is(409));
  }
  const acked = hub.ackEdgeOutbox({
    edgeId: "custom-crm", draftId: queued.outbox.draftId, outcome: "sent", externalMessageId: "crm-msg-1",
  });
  assert.equal(acked.outbox.state, "sent");
  health = await hub.health();
  assert.equal(health.macEdgeLastSeenAt, null);
  assert.equal(health.macEdgeConnected, false);

  const second = await hub.prepareMessage({ threadId: thread.id, text: "Moved to Friday" });
  await hub.sendMessage({ draftId: second.draftId, clientRequestId: randomUUID(), textHash: second.textHash });
  assert.equal(hub.pullEdgeOutbox({ edgeId: "upwork" }).items.length, 0);
  assert.equal(hub.pullEdgeOutbox({ edgeId: "mac-edge" }).items.length, 0);
  assert.equal(hub.pullEdgeOutbox({ edgeId: "custom-crm" }).items.length, 1);

  hub.ingestEdgeBatch({ edgeId: "mac-edge", channels: [], events: [inbound("imessage", "chat-1", "i1")] });
  const macThread = hub.listThreads({ channel: "imessage" }).threads[0]!;
  const macPrepared = await hub.prepareMessage({ threadId: macThread.id, text: "On my way" });
  const macQueued = await hub.sendMessage({
    draftId: macPrepared.draftId, clientRequestId: randomUUID(), textHash: macPrepared.textHash,
  });
  assert.equal(macQueued.outbox.targetHost, "mac-edge");
  assert.equal(hub.pullEdgeOutbox({ edgeId: "custom-crm" }).items.length, 0);
  assert.throws(() => hub.ackEdgeOutbox({ edgeId: "custom-crm", draftId: macQueued.outbox.draftId, outcome: "sent" }), is(409));
  assert.equal(hub.pullEdgeOutbox({ edgeId: "mac-edge" }).items.length, 1);
});

test("edge ids must not collide with built-in edge workers", () => {
  for (const edgeId of ["mac-edge", "upwork", "mac-edge:studio", "bad id"]) {
    assert.throws(() => validateConfig({ channels: { crm: { enabled: true, mode: "edge", edgeId } } }, {}), /edgeId/);
  }
  assert.doesNotThrow(() => validateConfig({ channels: { crm: { enabled: true, mode: "edge" } } }, {}));
  assert.throws(() => validateConfig({ channels: { crm: { enabled: true, transport: "carrier-pigeon" } } }, {}), /transport/);
});
