import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { GmailAdapter } from "@comms-hub/adapter-gmail";
import {
  GOOGLE_SCOPE_PRESETS,
  GoogleCredentialStore,
  GoogleOAuthManager,
  PENDING_AUTH_TTL_MS,
  renderGoogleAuthPage,
  resolveGoogleScopes,
} from "../src/auth/googleOAuth.ts";
import { createHubServer, createMemoryHub, HubError, type CommsHubConfigInput } from "../src/index.ts";

const EMAIL = "alex@example.com";
const SECRETS = ["test-client-secret", "refresh-1", "access-1", "access-2"];
const REDIRECT = "http://127.0.0.1:4740/api/auth/google/callback";
const CLIENT = { clientId: "test-client-id", clientSecret: "test-client-secret" };

interface FakeGoogleOptions {
  readonly email?: string;
  readonly scope?: string;
  readonly omitRefreshToken?: boolean;
  readonly profileStatus?: number;
  readonly refreshStatus?: number;
}

function fakeGoogle(opts: FakeGoogleOptions = {}) {
  const calls: { url: string; auth: string | null; params: URLSearchParams }[] = [];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const params = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
    calls.push({ url, params, auth: new Headers(init?.headers).get("authorization") });
    if (url === "https://oauth2.googleapis.com/token") {
      if (params.get("grant_type") === "refresh_token") {
        return opts.refreshStatus
          ? json(opts.refreshStatus, { error: "invalid_grant", error_description: "refresh-1 is bad" })
          : json(200, { access_token: "access-2", expires_in: 3600 });
      }
      return json(200, {
        access_token: "access-1",
        ...(opts.omitRefreshToken ? {} : { refresh_token: "refresh-1" }),
        scope: opts.scope ?? "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar",
      });
    }
    if (url.endsWith("/users/me/profile")) {
      return json(opts.profileStatus ?? 200, { emailAddress: opts.email ?? "Alex@Example.com", historyId: "1" });
    }
    if (url.includes("/users/me/threads?")) return json(200, { threads: [] });
    if (url.includes("/users/me/history?")) return json(200, { historyId: "1" });
    throw new Error(`Unexpected request in test: ${url}`);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function tempCredsFile(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "comms-google-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "nested", "google-credentials.json");
}

function assertNoSecrets(text: string): void {
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `leaked ${secret}`);
}

const hasCode = (code: string) => (err: unknown) => err instanceof HubError && err.code === code;

test("scope presets resolve to their documented scopes", () => {
  const byId = Object.fromEntries(GOOGLE_SCOPE_PRESETS.map((p) => [p.id, p]));
  assert.equal(resolveGoogleScopes().preset, "gmail-calendar");
  assert.ok(!byId["gmail-only"]!.scopes.some((s) => s.endsWith("/calendar")));
  assert.ok(byId["gmail-calendar"]!.scopes.includes("https://www.googleapis.com/auth/calendar"));
  assert.match(byId["workspace-full"]!.note ?? "", /RAPT/);
  for (const name of ["drive", "documents", "spreadsheets", "presentations"]) {
    assert.ok(byId["workspace-full"]!.scopes.includes(`https://www.googleapis.com/auth/${name}.readonly`));
  }

  assert.deepEqual(resolveGoogleScopes(undefined, ["gmail.modify", "tasks"]), {
    preset: "custom",
    scopes: ["https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/tasks"],
  });
  assert.throws(() => resolveGoogleScopes("custom", ["calendar"]), hasCode("invalid_scopes"));
  assert.throws(() => resolveGoogleScopes("gmail-only", ["gmail.modify"]), hasCode("invalid_scopes"));
  assert.throws(() => resolveGoogleScopes("nope"), hasCode("invalid_preset"));
});

test("startAuth builds an offline PKCE consent URL whose verifier is sent on exchange", async () => {
  const google = fakeGoogle();
  const manager = new GoogleOAuthManager({
    store: new GoogleCredentialStore(null), defaultClient: CLIENT, fetchImpl: google.fetchImpl,
  });
  const started = manager.startAuth({ redirectUri: REDIRECT, emailHint: EMAIL });
  const query = new URL(started.authUrl).searchParams;
  assert.equal(query.get("client_id"), CLIENT.clientId);
  assert.equal(query.get("access_type"), "offline");
  assert.equal(query.get("prompt"), "consent");
  assert.equal(query.get("include_granted_scopes"), "true");
  assert.equal(query.get("login_hint"), EMAIL);
  assert.equal(query.get("code_challenge_method"), "S256");
  assert.equal(query.get("state"), started.state);
  assertNoSecrets(JSON.stringify(started));

  await manager.completeCallback({ code: "code-1", state: started.state });
  const exchange = google.calls[0]!.params;
  assert.equal(exchange.get("redirect_uri"), REDIRECT);
  assert.equal(
    createHash("sha256").update(exchange.get("code_verifier")!).digest("base64url"),
    query.get("code_challenge"),
  );
});

test("a caller's client id is never paired with the default client's secret", async () => {
  const google = fakeGoogle();
  const manager = new GoogleOAuthManager({
    store: new GoogleCredentialStore(null), defaultClient: CLIENT, fetchImpl: google.fetchImpl,
  });
  const { state } = manager.startAuth({ redirectUri: REDIRECT, clientId: "other-client" });
  await manager.completeCallback({ code: "c", state });
  assert.equal(google.calls[0]!.params.get("client_id"), "other-client");
  assert.equal(google.calls[0]!.params.get("client_secret"), null);
});

test("startAuth refuses a missing client and a plain-http public redirect", () => {
  const store = new GoogleCredentialStore(null);
  assert.throws(
    () => new GoogleOAuthManager({ store }).startAuth({ redirectUri: REDIRECT }),
    hasCode("google_client_missing"),
  );
  assert.throws(
    () => new GoogleOAuthManager({ store, defaultClient: CLIENT }).startAuth({ redirectUri: "http://hub.example.com/cb" }),
    hasCode("invalid_redirect_uri"),
  );
});

test("unknown, replayed and expired states are rejected without calling Google", async () => {
  let now = 1_000_000;
  const google = fakeGoogle();
  const manager = new GoogleOAuthManager({
    store: new GoogleCredentialStore(null), defaultClient: CLIENT, fetchImpl: google.fetchImpl, now: () => now,
  });
  await assert.rejects(manager.completeCallback({ code: "c", state: "made-up" }), hasCode("invalid_state"));
  await assert.rejects(manager.completeCallback({ code: "c" }), hasCode("invalid_state"));

  const expired = manager.startAuth({ redirectUri: REDIRECT });
  now += PENDING_AUTH_TTL_MS;
  await assert.rejects(manager.completeCallback({ code: "c", state: expired.state }), hasCode("invalid_state"));

  const denied = manager.startAuth({ redirectUri: REDIRECT });
  await assert.rejects(
    manager.completeCallback({ error: "access_denied", state: denied.state }), hasCode("google_auth_denied"),
  );
  await assert.rejects(manager.completeCallback({ code: "c", state: denied.state }), hasCode("invalid_state"));
  assert.equal(google.calls.length, 0);

  const used = manager.startAuth({ redirectUri: REDIRECT });
  await manager.completeCallback({ code: "c", state: used.state });
  const callsAfterSuccess = google.calls.length;
  await assert.rejects(manager.completeCallback({ code: "c", state: used.state }), hasCode("invalid_state"));
  assert.equal(google.calls.length, callsAfterSuccess);
});

test("nothing is saved unless scopes, refresh token, profile and refresh all check out", async () => {
  const cases: readonly [FakeGoogleOptions, string][] = [
    [{ scope: "https://www.googleapis.com/auth/calendar" }, "gmail_scope_missing"],
    [{ omitRefreshToken: true }, "google_refresh_token_missing"],
    [{ profileStatus: 403 }, "gmail_profile_failed"],
    [{ refreshStatus: 400 }, "google_token_failed"],
  ];
  for (const [options, code] of cases) {
    const store = new GoogleCredentialStore(null);
    const manager = new GoogleOAuthManager({
      store, defaultClient: CLIENT, fetchImpl: fakeGoogle(options).fetchImpl,
    });
    const { state } = manager.startAuth({ redirectUri: REDIRECT });
    await assert.rejects(manager.completeCallback({ code: "c", state }), (err: unknown) => {
      assertNoSecrets(String(err));
      return hasCode(code)(err);
    });
    assert.deepEqual(store.list(), []);
  }
});

test("credentials are saved with mode 0600 and a damaged file is never overwritten", async (t) => {
  const file = tempCredsFile(t);
  const google = fakeGoogle();
  const manager = new GoogleOAuthManager({
    store: new GoogleCredentialStore(file), defaultClient: CLIENT, fetchImpl: google.fetchImpl,
  });
  const connect = async () => {
    const { state } = manager.startAuth({ redirectUri: REDIRECT });
    return manager.completeCallback({ code: "c", state });
  };
  const account = await connect();
  assert.equal(account.email, EMAIL);
  assert.equal(account.hotReloaded, false);
  assertNoSecrets(JSON.stringify(account));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(new GoogleCredentialStore(file).list()[0]!.refreshToken, "refresh-1");

  await connect();
  assert.equal(new GoogleCredentialStore(file).list().length, 1);

  writeFileSync(file, "{ broken");
  await assert.rejects(connect(), hasCode("google_credentials_unreadable"));
  assert.equal(readFileSync(file, "utf8"), "{ broken");
  assert.match(manager.listStatus().credentialsError ?? "", /cannot be read/);
});

test("the result page escapes text in both HTML and script", () => {
  const { html, headers } = renderGoogleAuthPage({ ok: false, message: "</script><img src=x>" });
  assert.ok(!html.includes("<img"));
  assert.equal(html.match(/<\/script>/g)?.length, 1);
  assert.match(headers["content-security-policy"]!, /default-src 'none'/);
});

test("GmailAdapter swaps and removes accounts at runtime", async () => {
  const used: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/token")) {
      const refresh = new URLSearchParams(String(init?.body)).get("refresh_token")!;
      return new Response(JSON.stringify({ access_token: `for-${refresh}`, expires_in: 3600 }));
    }
    used.push(new Headers(init?.headers).get("authorization")!);
    return new Response(JSON.stringify({ emailAddress: EMAIL }));
  }) as typeof fetch;
  const adapter = new GmailAdapter({
    accounts: [{ accountId: "work", email: EMAIL, clientId: "cid", refreshToken: "old", query: "in:inbox" }],
    fetchImpl,
  });
  await adapter.health();
  assert.deepEqual(
    adapter.upsertAccount({ email: "ALEX@example.com", clientId: "cid", refreshToken: "new" }),
    { accountId: "work", email: EMAIL },
  );
  await adapter.health();
  assert.deepEqual(used, ["Bearer for-old", "Bearer for-new"]);

  adapter.upsertAccount({ email: "sam@example.com", clientId: "cid", refreshToken: "sam" });
  assert.throws(() => adapter.upsertAccount({ accountId: "work", email: "sam@example.com" }), /another mailbox/);
  assert.equal(adapter.getAccountStatus("sam@example.com")?.status, "connected");
  assert.equal(adapter.removeAccount("sam@example.com"), true);
  assert.equal(adapter.removeAccount("sam@example.com"), false);
  assert.equal(adapter.removeAccount("work"), true);
  assert.equal((await adapter.health()).status, "unconfigured");
});

async function startHub(t: TestContext, opts: {
  readonly credsFile: string;
  readonly gmail?: boolean;
  readonly google?: ReturnType<typeof fakeGoogle>;
  readonly channels?: CommsHubConfigInput["channels"];
}) {
  const google = opts.google ?? fakeGoogle();
  const hub = createMemoryHub({
    config: {
      auth: { bearerToken: "hub-token" },
      channels: {
        ...(opts.gmail === false
          ? {}
          : { gmail: { enabled: true, accounts: [{ accountId: "work", email: EMAIL }] } }),
        ...opts.channels,
      },
    },
  });
  const adapter = new GmailAdapter({
    accounts: [{ accountId: "work", email: EMAIL }], fetchImpl: google.fetchImpl, probeOnHealth: false,
  });
  if (opts.gmail !== false) hub.registerAdapter(adapter);
  const server = createHubServer(hub, {
    fetchImpl: google.fetchImpl,
    googleAuth: {
      env: {
        COMMS_HUB_GOOGLE_CREDS_FILE: opts.credsFile,
        COMMS_HUB_GOOGLE_CLIENT_ID: CLIENT.clientId,
        COMMS_HUB_GOOGLE_CLIENT_SECRET: CLIENT.clientSecret,
      },
    },
  });
  const { baseUrl } = await server.listen(0, "127.0.0.1");
  t.after(async () => {
    await server.close();
    await hub.stop();
  });
  const api = (path: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}${path}`, { ...init, headers: { authorization: "Bearer hub-token" } });
  return { google, hub, adapter, baseUrl, api };
}

test("HTTP flow connects, hot reloads, survives a restart and disconnects without leaking secrets", async (t) => {
  const credsFile = tempCredsFile(t);
  const first = await startHub(t, { credsFile });
  const { api, baseUrl, adapter, google } = first;

  const startRes = await api("/api/auth/google/start", { method: "POST", body: JSON.stringify({ preset: "gmail-only" }) });
  const startText = await startRes.text();
  assert.equal(startRes.status, 200);
  assertNoSecrets(startText);
  const started = JSON.parse(startText) as { state: string; redirectUri: string; preset: string };
  assert.equal(started.redirectUri, `${baseUrl}/api/auth/google/callback`);
  assert.equal(started.preset, "gmail-only");

  // Google's redirect carries no hub token.
  const callback = `${baseUrl}/api/auth/google/callback?code=c&state=${started.state}`;
  const done = await fetch(callback);
  const html = await done.text();
  assert.equal(done.status, 200);
  assert.match(done.headers.get("content-type")!, /text\/html/);
  assert.ok(html.includes(`window.opener?.postMessage({"type":"comms-hub:google-auth","ok":true,"email":"${EMAIL}"}, "*")`));
  assertNoSecrets(html);
  const replay = await fetch(callback);
  assert.equal(replay.status, 400);
  assert.ok((await replay.text()).includes('"ok":false'));

  // The config's accountId is kept, and the live adapter now syncs with the new refresh token.
  await first.hub.syncChannel("gmail");
  assert.ok(google.calls.some((c) => c.url.includes("/users/me/threads?") && c.auth === "Bearer access-2"));
  assert.equal(adapter.getAccountStatus("work")?.status, "connected");

  const statusText = await (await api("/api/auth/google/status")).text();
  assertNoSecrets(statusText);
  const status = JSON.parse(statusText) as { configuredClient: boolean; accounts: Record<string, unknown>[] };
  assert.equal(status.configuredClient, true);
  assert.equal(status.accounts.length, 1);
  assert.equal(status.accounts[0]!.accountId, "work");
  assert.equal(status.accounts[0]!.source, "managed");

  const restarted = await startHub(t, { credsFile });
  await restarted.hub.syncChannel("gmail");
  assert.ok(restarted.google.calls.some((c) => c.params.get("refresh_token") === "refresh-1"));

  const removed = await api(`/api/auth/google/accounts/${encodeURIComponent(EMAIL)}`, { method: "DELETE" });
  assert.deepEqual(await removed.json(), {
    ok: true, accountId: "work", email: EMAIL, hotRemoved: true, remainsInConfig: true,
  });
  assert.deepEqual(new GoogleCredentialStore(credsFile).list(), []);
  assert.equal(adapter.getAccountStatus("work"), null);
  const again = await api(`/api/auth/google/accounts/${encodeURIComponent(EMAIL)}`, { method: "DELETE" });
  assert.equal(again.status, 409);
});

test("auth routes need a hub token, validate input and tolerate a damaged credentials file", async (t) => {
  const credsFile = tempCredsFile(t);
  new GoogleCredentialStore(credsFile).remove("nobody@example.com");
  writeFileSync(credsFile, "nope");
  t.mock.method(console, "error", () => undefined);
  const { api, baseUrl } = await startHub(t, { credsFile });
  for (const [method, path] of [
    ["GET", "/api/auth/google/status"],
    ["POST", "/api/auth/google/start"],
    ["DELETE", "/api/auth/google/accounts/a"],
    ["GET", "/api/channels/catalog"],
  ] as const) {
    assert.equal((await fetch(`${baseUrl}${path}`, { method })).status, 401, `${method} ${path}`);
  }
  assert.equal((await fetch(`${baseUrl}/api/auth/google/callback?code=c&state=x`)).status, 400);
  const badRedirect = await api("/api/auth/google/start", {
    method: "POST", body: JSON.stringify({ redirectUri: "https://evil.example.com/steal" }),
  });
  assert.equal(((await badRedirect.json()) as { code: string }).code, "invalid_redirect_uri");
  assert.equal((await api("/api/auth/google/start", { method: "POST", body: '{"scopes":"x"}' })).status, 400);
  const status = (await (await api("/api/auth/google/status")).json()) as { credentialsError: string };
  assert.match(status.credentialsError, /cannot be read/);
});

test("channel catalog lists every channel and connector with its state", async (t) => {
  const { api, hub } = await startHub(t, {
    credsFile: tempCredsFile(t),
    gmail: false,
    channels: { telegram: { enabled: true, mode: "matrix" }, crm: { enabled: true, mode: "webhook" } },
  });
  hub.store.upsertChannelHealth({
    channel: "crm", hostAffinity: "cloud", status: "connected", allowSends: false, allowGroupSends: false,
    lastSyncAt: null, lastError: null, queueDepth: 0,
    capabilities: new GmailAdapter({ accounts: [] }).manifest.capabilities,
  });
  const { channels } = (await (await api("/api/channels/catalog")).json()) as {
    channels: { id: string; enabled: boolean; connected: boolean; setupKind: string; setup: string; channels: string[] }[];
  };
  assert.deepEqual(channels.map((c) => c.id), [
    "gmail", "whatsapp", "slack", "imessage", "upwork", "calls", "instantly", "telegram", "gchat", "chatwoot",
    "matrix", "http-bridge", "webhook", "plugin",
  ]);
  assert.ok(channels.every((c) => c.setup.length > 0));
  const byId = Object.fromEntries(channels.map((c) => [c.id, c]));
  assert.equal(byId.gmail!.setupKind, "oauth-google");
  assert.equal(byId.gmail!.enabled, false);
  assert.equal(byId.calls!.enabled, false);
  assert.equal(byId.telegram!.enabled, true);
  assert.deepEqual(byId.matrix!.channels, ["instagram", "telegram"]);
  assert.equal(byId.matrix!.enabled, true);
  assert.equal(byId.matrix!.connected, false);
  assert.equal(byId.webhook!.connected, true);
});
