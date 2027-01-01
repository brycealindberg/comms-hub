import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runCli } from "../src/cli.ts";
import { CommsHubMcpServer } from "../src/mcp.ts";
import { CommsHubClient } from "@comms-hub/contracts";

function temp(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "hub-kit-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function fixture(reply: (path: string) => Response = () => Response.json({ ok: true })) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const client = new CommsHubClient({
    baseUrl: "https://hub.invalid", token: "fake",
    async fetchImpl(input, init) {
      const url = new URL(String(input));
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fake");
      calls.push({ method: init!.method!, path: url.pathname + url.search, body: init?.body && JSON.parse(String(init.body)) });
      return reply(url.pathname);
    },
  });
  const run = async (argv: string[], env: Record<string, string> = {}) => {
    let out = "", err = "";
    const code = await runCli(argv, { client, env, io: { stdout: s => out += s, stderr: s => err += s } });
    return { code, out, err };
  };
  return { calls, run, client };
}

test("digest, recent, find and receipts use cached API routes and preserve zero cursors", async () => {
  const { calls, run } = fixture();
  for (const [command, path] of [
    ["digest --hours 6 --channels gmail,slack --include-groups --include-answered --limit 4",
      "/api/digest?hours=6&channels=gmail%2Cslack&includeGroups=true&includeAnswered=true&limit=4"],
    ["recent --channel gmail --limit 5", "/api/threads?channel=gmail&limit=5"],
    ["find some word --channel slack --limit 3", "/api/search?q=some+word&channel=slack&limit=3"],
    ["receipts", "/api/receipts"], ["receipts --since 0 --limit 1", "/api/receipts?after=0&limit=1"],
    ["receipts --since 25", "/api/receipts?after=25"],
  ] as const) {
    const { code, out } = await run(["--json", ...command.split(" ")]);
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(out), { ok: true });
    assert.equal(calls.at(-1)?.path, path);
  }
  for (const command of ["receipts --since -1", "find", "recent --limit 0", "digest --hours x"]) {
    assert.equal((await run(command.split(" "))).code, 2);
  }
  assert.equal(calls.length, 6);
});

test("human digest and receipt views show stale data and pagination", async () => {
  const { run } = fixture(path => Response.json(path === "/api/digest" ? {
    channels: { gmail: { stale: true } }, windowHours: 24, groupCount: 0, groups: [], alerts: [],
    items: [{ ts: 1, channel: "gmail", label: "Acme", category: "direct", sender: "Sam", text: "Hi", hubThreadId: "t1" }],
  } : { receipts: [], hasMore: true, cursor: 15 }));
  assert.match((await run(["digest"])).out, /Stale channels: gmail[\s\S]*Acme.*t1\s+Hi/);
  assert.match((await run(["receipts"])).out, /--since 15 \(more available\)/);
});

test("message changes and feedback validate inputs and propagate policy refusal", async () => {
  const { run, calls } = fixture();
  for (const argv of [["react", "a/b", "👍", "--remove"], ["edit", "m", "--text", "Hello!"], ["delete", "m"],
    ["feedback", "t", "fyi_keep", "--note", "ok"]]) {
    assert.equal((await run(argv)).code, 0);
  }
  assert.deepEqual(calls, [
    { method: "POST", path: "/api/messages/a%2Fb/reactions", body: { emoji: "👍", remove: true } },
    { method: "PATCH", path: "/api/messages/m", body: { text: "Hello!" } },
    { method: "DELETE", path: "/api/messages/m", body: undefined },
    { method: "POST", path: "/api/threads/t/decision/feedback", body: { actualAction: "fyi_keep", note: "ok", source: "cli" } },
  ]);
  for (const args of [["react", "m"], ["delete", "m", "other"], ["edit", "m", " "], ["feedback", "t", "send"]]) {
    assert.equal((await run(args)).code, 2);
  }
  assert.equal(calls.length, 4);
  const denied = fixture(() => Response.json({ code: "policy_blocked", message: "Denied" }, { status: 422 }));
  const result = await denied.run(["edit", "m", "text", "--json"]);
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.err).code, "policy_blocked");
  assert.equal(denied.calls.length, 1);
});

test("upload verifies the thread, stages exact bytes, and allows a separate attachment-only prepare", async t => {
  const path = join(temp(t), "example.txt");
  writeFileSync(path, "Hello");
  const { calls, run } = fixture(() => Response.json({ attachment: { id: "file" } }));
  assert.equal((await run(["upload", "t", path, "--mime", "text/plain", "--json"])).code, 0);
  assert.equal((await run(["prepare", "t", "--attachments", "file", "--json"])).code, 0);
  assert.deepEqual(calls.map(c => c.path), ["/api/threads/t/messages?limit=1", "/api/attachments", "/api/messages/prepare"]);
  assert.deepEqual(calls[1]?.body, { name: "example.txt", mime: "text/plain", bytesBase64: "SGVsbG8=" });
  assert.deepEqual(calls[2]?.body, { threadId: "t", text: "", attachmentIds: ["file"], source: "cli" });
  const missing = fixture(() => Response.json({ code: "thread_not_found" }, { status: 404 }));
  assert.equal((await missing.run(["upload", "missing", path])).code, 1);
  assert.equal(missing.calls.length, 1);
});

test("init writes private starter files once. Doctor checks channel env and writers without printing tokens", async t => {
  const dir = temp(t);
  const { run, calls } = fixture(() => Response.json({ ok: true, channels: [] }));
  const args = ["init", "--dir", dir, "--owner", "Sam", "--non-interactive", "--json"];
  const { out } = await run(args);
  const { configPath, envPath } = JSON.parse(out);
  for (const file of [configPath, envPath]) assert.equal(statSync(file).mode & 0o777, 0o600);
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  assert.deepEqual(config.ownerNames, ["Sam"]);
  for (const ch of Object.values(config.channels) as Record<string, boolean>[]) {
    assert.equal(ch.enabled, false);
    assert.equal(ch.allowSends, false);
    assert.equal(ch.allowGroupSends, false);
  }
  const env = readFileSync(envPath, "utf8");
  const tokens = env.trim().split("\n").map(line => line.split("=")[1]!);
  assert.equal(new Set(tokens).size, 4);
  for (const token of tokens) {
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.ok(!out.includes(token));
  }
  assert.equal((await run(args)).code, 1);
  assert.equal(readFileSync(envPath, "utf8"), env);
  assert.equal(calls.length, 0);
  Object.assign(config.channels.slack, { enabled: true, allowSends: true });
  writeFileSync(configPath, JSON.stringify(config));
  const result = await run(["doctor", "--json"], { COMMS_HUB_CONFIG: configPath, COMMS_HUB_TOKEN: tokens[0]! });
  assert.equal(result.code, 0);
  assert.match(result.out, /SLACK_BRIDGE_API_KEY/);
  assert.match(result.out, /single-writer/);
  assert.ok(!result.out.includes(tokens[0]!));
  writeFileSync(configPath, "{broken");
  assert.equal((await run(["doctor", "--json"], { COMMS_HUB_CONFIG: configPath })).code, 1);
  const offline = fixture(() => { throw new Error("offline"); });
  const failed = await offline.run(["doctor"]);
  assert.equal(failed.code, 1);
  assert.match(failed.err, /COMMS_HUB_URL/);
});

test("stdio MCP rejects a disallowed batch before signing and fails closed on mismatched descriptors", async () => {
  const { client, calls } = fixture(() => Response.json({ descriptors: [{ descriptor: "bad", action: "send" }] }));
  const server = new CommsHubMcpServer(client);
  for (const action of ["send", "unmute_sender", "mark_handled"]) {
    const item = { action, receiptId: "r", threadId: "t" };
    const response = await server.handleRequest({ id: 1, jsonrpc: "2.0", method: "tools/call", params: {
      name: "comms_batch_triage", arguments: { cardId: "c", items: [item] },
    } });
    assert.ok(response && "result" in response && (response.result as { isError: boolean }).isError);
  }
  assert.deepEqual(calls.map(c => c.path), ["/api/actions/sign"]);
});
