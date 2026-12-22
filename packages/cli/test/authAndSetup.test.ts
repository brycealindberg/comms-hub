import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { MCP_CONFIG_CLIENTS, runCli, type RunCliOptions } from "../src/cli.ts";

const SECRETS = ["test-client-secret", "refresh-1", "access-1", "access-2", "hub-token"];

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

const fakeGoogle = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url === "https://oauth2.googleapis.com/token") {
    const grant = new URLSearchParams(String(init?.body)).get("grant_type");
    return grant === "refresh_token"
      ? json(200, { access_token: "access-2" })
      : json(200, {
          access_token: "access-1",
          refresh_token: "refresh-1",
          scope: "https://www.googleapis.com/auth/gmail.modify",
        });
  }
  if (url.endsWith("/users/me/profile")) return json(200, { emailAddress: "alex@example.com" });
  throw new Error(`Unexpected request in test: ${url}`);
}) as typeof fetch;

async function run(argv: readonly string[], opts: RunCliOptions = {}) {
  let out = "";
  let err = "";
  const code = await runCli(argv, {
    env: {},
    ...opts,
    io: { stdout: (t) => { out += t; }, stderr: (t) => { err += t; } },
  });
  return { code, out, err };
}

function assertNoSecrets(text: string): void {
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `leaked ${secret}`);
}

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "comms-cli-google-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const credsFile = join(dir, "google-credentials.json");
  return {
    dir,
    credsFile,
    env: {
      COMMS_HUB_GOOGLE_CREDS_FILE: credsFile,
      COMMS_HUB_GOOGLE_CLIENT_ID: "test-client-id",
      COMMS_HUB_GOOGLE_CLIENT_SECRET: "test-client-secret",
    },
  };
}

/** Plays the browser: follows the consent link's redirect back to the loopback server. */
function approve(params: Readonly<Record<string, string>>, before?: (redirect: URL) => Promise<void>) {
  const visits: Promise<number>[] = [];
  const openUrl = (authUrl: string): void => {
    const consent = new URL(authUrl).searchParams;
    const redirect = new URL(consent.get("redirect_uri")!);
    visits.push((async () => {
      await before?.(redirect);
      const target = new URL(redirect);
      target.search = new URLSearchParams({ state: consent.get("state")!, ...params }).toString();
      const res = await fetch(target);
      await res.text();
      return res.status;
    })());
  };
  return { openUrl, visits };
}

test("auth google completes the loopback flow and prints no secrets", async (t) => {
  const { dir, credsFile, env } = setup(t);
  const envFile = join(dir, "hub.env");
  writeFileSync(envFile, "KEEP=1\nCOMMS_HUB_GOOGLE_CLIENT_ID=old\n", { mode: 0o644 });
  const browser = approve({ code: "c" }, async (redirect) => {
    assert.equal(redirect.hostname, "127.0.0.1");
    // A stray local request must not end the sign-in.
    const stray = await fetch(`${redirect.href}?code=x&state=wrong`);
    assert.equal(stray.status, 400);
    await stray.text();
  });
  const res = await run(["auth", "google", "--preset", "gmail-only", "--env-file", envFile], {
    env, fetchImpl: fakeGoogle, openUrl: browser.openUrl,
  });
  assert.equal(res.code, 0, res.err);
  assert.deepEqual(await Promise.all(browser.visits), [200]);
  assert.match(res.out, /https:\/\/accounts\.google\.com\//);
  assert.match(res.out, /Connected alex@example\.com/);
  assert.match(res.out, /auth\/gmail\.modify/);
  assertNoSecrets(res.out + res.err);

  assert.equal(statSync(credsFile).mode & 0o777, 0o600);
  assert.match(readFileSync(credsFile, "utf8"), /refresh-1/);
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
  assert.equal(
    readFileSync(envFile, "utf8"),
    "KEEP=1\nCOMMS_HUB_GOOGLE_CLIENT_ID=test-client-id\nCOMMS_HUB_GOOGLE_CLIENT_SECRET=test-client-secret\n" +
      "COMMS_HUB_GOOGLE_REFRESH_TOKEN_ALEX_EXAMPLE_COM=refresh-1\n",
  );
});

test("auth google --json keeps stdout to the result, and --no-open only prints the link", async (t) => {
  const { env } = setup(t);
  const browser = approve({ code: "c" });
  let err = "";
  let out = "";
  const code = await runCli(["auth", "google", "--json", "--no-open"], {
    env,
    fetchImpl: fakeGoogle,
    openUrl: () => assert.fail("must not open a browser"),
    io: {
      stdout: (text) => { out += text; },
      stderr: (text) => {
        err += text;
        const link = /https:\/\/accounts\.google\.com\/\S+/.exec(text);
        if (link) browser.openUrl(link[0]);
      },
    },
  });
  assert.equal(code, 0, err);
  await Promise.all(browser.visits);
  assert.equal((JSON.parse(out) as { email: string }).email, "alex@example.com");
  assertNoSecrets(out + err);
});

test("auth google reports a refusal, a cancel and bad usage", async (t) => {
  const { env } = setup(t);
  const denied = approve({ error: "access_denied" });
  const refused = await run(["auth", "google"], { env, fetchImpl: fakeGoogle, openUrl: denied.openUrl });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /not granted/);
  await Promise.all(denied.visits);

  const controller = new AbortController();
  const cancelled = await run(["auth", "google"], {
    env, fetchImpl: fakeGoogle, signal: controller.signal, openUrl: () => controller.abort(),
  });
  assert.equal(cancelled.code, 1);
  assert.match(cancelled.err, /cancelled/);

  assert.equal((await run(["auth", "github"], { env })).code, 2);
  assert.equal((await run(["auth", "google", "--hub", "--port", "1"], { env })).code, 2);
  assert.equal((await run(["auth", "google", "--client-secret", "s"], { env })).code, 2);
  const noClient = await run(["auth", "google", "--no-open"], {
    env: { COMMS_HUB_GOOGLE_CREDS_FILE: env.COMMS_HUB_GOOGLE_CREDS_FILE }, fetchImpl: fakeGoogle,
  });
  assert.equal(noClient.code, 1);
  assert.match(noClient.err, /No Google OAuth client/);
});

test("auth google --hub waits for the hub to report the new account", async () => {
  let polls = 0;
  let startBody: unknown;
  const account = {
    accountId: "work", email: "alex@example.com", status: "connected", lastError: null,
    scopes: ["scope-a"], preset: "gmail-only", source: "managed",
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer hub-token");
    const path = new URL(String(input)).pathname;
    if (path === "/api/auth/google/start") {
      startBody = JSON.parse(String(init?.body));
      return json(200, { authUrl: "https://accounts.google.com/x" });
    }
    assert.equal(path, "/api/auth/google/status");
    polls += 1;
    return json(200, { accounts: [{ ...account, updatedAt: polls < 3 ? 1 : 2 }] });
  }) as typeof fetch;
  const res = await run(["auth", "google", "--hub", "--no-open", "--preset", "gmail-only"], {
    env: { COMMS_HUB_TOKEN: "hub-token" }, fetchImpl, authPollIntervalMs: 1,
  });
  assert.equal(res.code, 0, res.err);
  assert.equal(polls, 3);
  assert.deepEqual(startBody, { preset: "gmail-only" });
  assert.match(res.out, /Connected alex@example\.com/);
});

test("channels prints the catalog as text or JSON", async () => {
  const body = {
    channels: [
      { id: "gmail", displayName: "Gmail", category: "email", enabled: true, connected: true, setupKind: "oauth-google", setup: "Gmail steps", channels: ["gmail"] },
      { id: "slack", displayName: "Slack", category: "chat", enabled: false, connected: false, setupKind: "bridge", setup: "Slack steps", channels: ["slack"] },
    ],
  };
  const fetchImpl = (async (input: string | URL | Request) => {
    assert.equal(String(input), "http://hub.test/api/channels/catalog");
    return json(200, body);
  }) as typeof fetch;
  const text = await run(["channels", "--url", "http://hub.test"], { fetchImpl });
  assert.equal(text.code, 0);
  assert.match(text.out, /gmail\s+Gmail\s+connected\s+oauth-google/);
  assert.match(text.out, /Slack steps/);
  assert.doesNotMatch(text.out, /Gmail steps/);
  const asJson = await run(["channels", "--json", "--url", "http://hub.test"], { fetchImpl });
  assert.deepEqual(JSON.parse(asJson.out), body);

  const denied = await run(["channels"], {
    fetchImpl: (async () => json(401, { code: "unauthorized", message: "Authentication required" })) as typeof fetch,
  });
  assert.equal(denied.code, 1);
  assert.match(denied.err, /401 unauthorized/);
});

test("mcp-config prints pasteable config for each client without the token value", async () => {
  const env = { COMMS_HUB_URL: "https://hub.example.com/", COMMS_HUB_TOKEN: "hub-token" };
  for (const client of MCP_CONFIG_CLIENTS) {
    const res = await run(["mcp-config", "--client", client], { env });
    assert.equal(res.code, 0);
    assertNoSecrets(res.out + res.err);
    assert.match(res.out, /https:\/\/hub\.example\.com/);
    if (client === "codex") {
      assert.match(res.out, /^\[mcp_servers\.comms-hub\]\ncommand = "/);
      assert.match(res.out, /env_vars = \["COMMS_HUB_TOKEN"\]/);
      continue;
    }
    const server = (JSON.parse(res.out) as { mcpServers: Record<string, { url?: string; args?: string[] }> })
      .mcpServers["comms-hub"]!;
    if (client === "http") assert.equal(server.url, "https://hub.example.com/api/mcp");
    else {
      assert.equal(server.args?.at(-1), "mcp");
      assert.ok(statSync(server.args![0]!).isFile());
    }
  }
  assert.equal((await run(["mcp-config", "--client", "nope"], { env })).code, 2);
});
