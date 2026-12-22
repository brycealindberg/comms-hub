import assert from "node:assert/strict";
import test from "node:test";
import { CommsHubClient } from "@comms-hub/contracts";
import { runCli } from "../src/cli.ts";
import { CommsHubMcpServer } from "../src/mcp.ts";

test("CLI exposes profiles, rewrite, action and two-phase voice arguments", async () => {
  const calls: { url: string; body: unknown }[] = [];
  const client = new CommsHubClient({
    baseUrl: "https://example.test",
    async fetchImpl(url, init) {
      calls.push({ url: String(url), body: init?.body && JSON.parse(String(init.body)) });
      return Response.json({ ok: true });
    },
  });
  const io = { stdout() {}, stderr: assert.fail };
  for (const args of [
    ["profiles"], ["rewrite", "t", "--text", "Hello", "--profile", "clean-email"],
    ["action", "t", "add_label", "--label", "Updates"],
    ["prepare", "t", "--text", "Hello", "--voice", "--voice-preset", "default", "--expressive", "--profile", "concise-chat"],
    ["send", "d", "--hash", "hash", "--audio-sha256", "audio", "--thread-head-seq", "1"],
  ]) assert.equal(await runCli([...args, "--json"], { client, io, env: {} }), 0);
  assert.match(calls[0]!.url, /\/profiles$/);
  assert.deepEqual(calls[1]?.body, { threadId: "t", text: "Hello", profileId: "clean-email" });
  assert.deepEqual(calls[2]?.body, { action: "add_label", label: "Updates" });
  assert.deepEqual(calls[3]?.body, {
    threadId: "t", text: "Hello", kind: "voice", voicePreset: "default", expressive: true, profileId: "concise-chat", source: "cli",
  });
  assert.equal((calls[4]?.body as { audioSha256: string }).audioSha256, "audio");
  assert.equal((calls[4]?.body as { threadHeadSeq: number }).threadHeadSeq, 1);
});

test("MCP discovery and calls expose all extension tools", async () => {
  const paths: string[] = [];
  const server = new CommsHubMcpServer(new CommsHubClient({
    baseUrl: "https://example.test", fetchImpl: async url => {
      paths.push(new URL(String(url)).pathname);
      return Response.json({ ok: true });
    },
  }));
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const response = await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { cursor } });
    assert.ok(response && "result" in response);
    const page = response.result as { tools: { name: string }[]; nextCursor?: string };
    names.push(...page.tools.map(t => t.name));
    cursor = page.nextCursor;
  } while (cursor);
  for (const [name, args] of [
    ["comms_list_profiles", {}], ["comms_rewrite_message", { threadId: "t", text: "Hello" }],
    ["comms_perform_thread_action", { threadId: "t", action: "archive" }],
  ] as const) {
    assert.ok(names.includes(name));
    await server.handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });
  }
  assert.deepEqual(paths, ["/api/profiles", "/api/messages/rewrite", "/api/threads/t/actions"]);
});

function recordingServer(respond: (path: string) => unknown = () => ({ ok: true })) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const server = new CommsHubMcpServer(new CommsHubClient({
    baseUrl: "https://example.test",
    async fetchImpl(url, init) {
      const { pathname, search } = new URL(String(url));
      calls.push({ method: init?.method ?? "GET", path: pathname + search, body: init?.body && JSON.parse(String(init.body)) });
      return Response.json(respond(pathname));
    },
  }));
  const request = async (method: string, params?: unknown) => {
    const response = await server.handleRequest({ jsonrpc: "2.0", id: 1, method, params });
    assert.ok(response);
    return response;
  };
  const tool = async (name: string, args: unknown) => {
    const response = await request("tools/call", { name, arguments: args });
    assert.ok("result" in response, name);
    const { content, isError } = response.result as { content: { text: string }[]; isError?: boolean };
    return { isError: Boolean(isError), value: JSON.parse(content[0]!.text) as Record<string, unknown> };
  };
  return { calls, request, tool };
}

test("MCP parity tools call the matching hub endpoints", async () => {
  const { calls, request, tool } = recordingServer();
  const listed = await request("tools/list", { cursor: "extensions" });
  assert.ok("result" in listed);
  const names = (listed.result as { tools: { name: string }[] }).tools.map(t => t.name);
  const feedback = { threadId: "t", actualAction: "fyi_keep", note: "fine" };
  for (const [name, args, method, path, body] of [
    ["comms_digest", { hours: 24, channels: "slack,gmail" }, "GET", "/api/digest?hours=24&channels=slack%2Cgmail", undefined],
    ["comms_sync_now", { channel: "slack" }, "POST", "/api/sync", { channel: "slack" }],
    ["comms_react_message", { messageId: "m/1", emoji: "👍" }, "POST", "/api/messages/m%2F1/reactions", { emoji: "👍" }],
    ["comms_edit_message", { messageId: "m", text: "New" }, "PATCH", "/api/messages/m", { text: "New" }],
    ["comms_delete_message", { messageId: "m" }, "DELETE", "/api/messages/m", undefined],
    ["comms_decision_feedback", feedback, "POST", "/api/threads/t/decision/feedback", { actualAction: "fyi_keep", note: "fine", source: "mcp" }],
    ["comms_recompute_decisions", { limit: 5, runModel: false }, "POST", "/api/decisions/recompute", { limit: 5, runModel: false }],
    ["comms_decision_stats", {}, "GET", "/api/decisions/stats", undefined],
    ["comms_list_webhooks", {}, "GET", "/api/webhooks", undefined],
    ["comms_create_webhook", { url: "https://a.example", events: ["message.sent"] }, "POST", "/api/webhooks", { url: "https://a.example", events: ["message.sent"] }],
    ["comms_delete_webhook", { webhookId: "w" }, "DELETE", "/api/webhooks/w", undefined],
    ["comms_test_webhook", { webhookId: "w" }, "POST", "/api/webhooks/w/test", {}],
  ] as const) {
    assert.ok(names.includes(name), name);
    assert.equal((await tool(name, args)).isError, false, name);
    assert.deepEqual(calls.at(-1), { method, path, body }, name);
  }
  const before = calls.length;
  assert.equal((await tool("comms_decision_feedback", { threadId: "t", actualAction: "nope" })).isError, true);
  assert.equal((await tool("comms_delete_message", {})).isError, true);
  assert.equal(calls.length, before);
});

test("MCP resources list and read hub state", async () => {
  const { calls, request } = recordingServer();
  const listed = await request("resources/list");
  assert.ok("result" in listed);
  const { resources } = listed.result as { resources: { uri: string }[] };
  assert.deepEqual(resources.map(r => r.uri), ["comms://health", "comms://digest", "comms://threads", "comms://openapi.json"]);
  for (const { uri } of resources) {
    const read = await request("resources/read", { uri });
    assert.ok("result" in read);
    const [content] = (read.result as { contents: { uri: string; mimeType: string; text: string }[] }).contents;
    assert.equal(content!.uri, uri);
    assert.equal(content!.mimeType, "application/json");
    assert.deepEqual(JSON.parse(content!.text), { ok: true });
  }
  assert.deepEqual(calls.map(c => c.path), ["/api/health", "/api/digest", "/api/threads?limit=50", "/api/openapi.json"]);
  const missing = await request("resources/read", { uri: "comms://secrets" });
  assert.ok("error" in missing && missing.error.code === -32002);
});

test("comms_read_thread returns clean text by default and raw records on request", async () => {
  const raw = {
    id: "m1", externalId: "x1", threadId: "t", channel: "gmail", sender: "Alice", isFromMe: false, ts: 0,
    text: "Sounds good.\n\nOn Mon, Jan 5, 2026 at 9:00 AM Bob <bob@example.com> wrote:\n> Old quoted text",
    subject: "Plan", edits: [], deleted: false, reactions: [], attachments: [], truncated: false,
  };
  const { tool } = recordingServer(() => ({
    thread: { id: "t" }, messages: [raw], pendingOutbox: [], complete: true, truncated: false, more: null,
  }));
  const clean = (await tool("comms_read_thread", { threadId: "t" })).value;
  assert.deepEqual(clean.messages, [{
    id: "m1", sender: "Alice", isFromMe: false, time: "1970-01-01T00:00:00.000Z", subject: "Plan",
    text: "Sounds good.", quotedHistoryOmitted: true,
  }]);
  assert.equal(clean.complete, true);
  assert.deepEqual((await tool("comms_read_thread", { threadId: "t", includeRaw: true })).value.messages, [raw]);
});
