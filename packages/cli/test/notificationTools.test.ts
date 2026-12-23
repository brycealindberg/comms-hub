import assert from "node:assert/strict";
import test from "node:test";
import { CommsHubClient } from "@comms-hub/contracts";
import { CommsHubMcpServer, type McpToolCallResult } from "../src/mcp.ts";

function recordingMcp(supportsFilters = true) {
  const calls: { method: string; url: URL; body: unknown }[] = [];
  const server = new CommsHubMcpServer(new CommsHubClient({
    baseUrl: "https://hub.example",
    async fetchImpl(input, init) {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push({ method, url, body: init?.body && JSON.parse(String(init.body)) });
      if (url.pathname === "/api/webhooks" && method === "GET") {
        return Response.json(supportsFilters ? { webhooks: [], supportsFilters: true } : { webhooks: [] });
      }
      return Response.json({ ok: true });
    },
  }));
  async function tool(name: string, args: unknown) {
    const response = await server.handleRawLine(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    }));
    assert.ok(response && "result" in response);
    return response.result as McpToolCallResult;
  }
  return { calls, tool };
}

const scoped = {
  url: "https://hooks.example/agent",
  events: ["message.received"],
  payloadMode: "metadata",
  filters: { channels: ["slack", "gmail"], isGroup: false, keywords: ["urgent"] },
};

test("MCP forwards scoped subscriptions and reads a single destination's delivery history", async () => {
  const { calls, tool } = recordingMcp();
  assert.ok(!(await tool("comms_create_webhook", scoped)).isError);
  const post = calls.find(c => c.method === "POST");
  assert.equal(post?.url.pathname, "/api/webhooks");
  assert.deepEqual(post.body, scoped);
  assert.ok(!(await tool("comms_list_webhooks", { webhookId: "wh/a", limit: 3 })).isError);
  const log = calls.at(-1)!;
  assert.equal(log.method, "GET");
  assert.equal(log.url.pathname, "/api/webhooks/wh%2Fa/deliveries");
  assert.equal(log.url.searchParams.get("limit"), "3");
});

test("MCP refuses a scoped subscription on legacy hubs and never drops misspelled options", async () => {
  const legacy = recordingMcp(false);
  for (const options of [{ filters: scoped.filters }, { payloadMode: "metadata" }]) {
    assert.ok((await legacy.tool("comms_create_webhook", { url: scoped.url, ...options })).isError);
  }
  assert.equal(legacy.calls.filter(c => c.method === "POST").length, 0);
  const { calls, tool } = recordingMcp();
  for (const options of [{ filter: scoped.filters }, { payloadMode: "meta" }, { filters: null }]) {
    assert.ok((await tool("comms_create_webhook", { url: scoped.url, ...options })).isError);
  }
  assert.equal(calls.filter(c => c.method === "POST").length, 0);
});

test("MCP distinguishes a receipt checkpoint from replay starting at zero and rejects mixed digest options", async () => {
  const { calls, tool } = recordingMcp();
  assert.ok(!(await tool("comms_digest", { mode: "receipts" })).isError);
  assert.equal(calls[0]!.url.pathname, "/api/receipts");
  assert.equal(calls[0]!.url.search, "");
  assert.ok(!(await tool("comms_digest", { mode: "receipts", after: 0, channel: "gmail", limit: 50 })).isError);
  assert.equal(calls[1]!.url.pathname, "/api/receipts");
  assert.deepEqual(Object.fromEntries(calls[1]!.url.searchParams), { after: "0", channel: "gmail", limit: "50" });
  for (const args of [
    { mode: "receipts", channels: "slack" }, { mode: "receipts", after: -1 }, { mode: "receipts", after: 0.1 },
    { mode: "receipts", limit: 201 }, { mode: "receipts", channel: "" }, { after: 0 }, { mode: "receipt" },
  ]) assert.ok((await tool("comms_digest", args)).isError);
  assert.equal(calls.length, 2);
});
