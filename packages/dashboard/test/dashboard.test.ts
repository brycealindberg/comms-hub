import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDashboardServer, extractConnectOrigins } from "../src/server.ts";

interface FakeHubRecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly lastEventId: string | undefined;
  readonly body: string;
}

interface FakeHubHandle {
  readonly baseUrl: string;
  readonly requests: FakeHubRecordedRequest[];
  readonly sseClientClosed: Promise<void>;
  pushSseEvent(seq: number, kind: string, payload: Record<string, unknown>): void;
  close(): Promise<void>;
}

async function startFakeHub(expectedToken: string): Promise<FakeHubHandle> {
  const requests: FakeHubRecordedRequest[] = [];
  const sseClients = new Set<ServerResponse>();
  let resolveSseClosed!: () => void;
  const sseClientClosed = new Promise<void>((r) => {
    resolveSseClosed = r;
  });

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const authorization = req.headers.authorization;
      const lastEventId =
        typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"] : undefined;
      const url = req.url ?? "/";
      requests.push({
        method: req.method ?? "GET",
        url,
        authorization,
        lastEventId,
        body,
      });

      if (authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ code: "unauthorized", message: "Bearer token required" }));
        return;
      }

      const parsed = new URL(url, "http://127.0.0.1");
      if (parsed.pathname === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        });
        res.flushHeaders();
        sseClients.add(res);
        res.write(
          `id: 1\nevent: hello\ndata: ${JSON.stringify({ seq: 1, ts: 1700000000000, kind: "hello", version: "0.1.0" })}\n\n`,
        );
        const cleanup = () => {
          sseClients.delete(res);
          resolveSseClosed();
        };
        req.on("aborted", cleanup);
        res.on("close", cleanup);
        return;
      }

      if (parsed.pathname === "/api/health") {
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${expectedToken}`,
          "set-cookie": "session=secret; HttpOnly",
        });
        res.end(
          JSON.stringify({
            ok: true,
            version: "0.1.0",
            now: 1700000000000,
            dbMode: "sqlite",
            macEdgeConnected: true,
            macEdgeLastSeenAt: 1700000000000,
            channels: [],
          }),
        );
        return;
      }

      if (parsed.pathname === "/api/threads") {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            threads: [],
            nextCursor: null,
            clients: [],
            totalUnread: 0,
            totalNeedsReply: 0,
            echoQuery: parsed.search,
          }),
        );
        return;
      }

      if (parsed.pathname === "/api/messages/prepare") {
        const input = JSON.parse(body || "{}") as { threadId?: string; text?: string };
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            draftId: "draft-123",
            threadId: input.threadId ?? "t1",
            channel: "whatsapp",
            textHash: "a".repeat(64),
            expiresAt: Date.now() + 300_000,
            verdict: {
              mode: "enforce",
              allow: false,
              wouldAllow: false,
              hardBlocked: false,
              requiredConfirmations: ["moneyOk"],
              findings: [
                {
                  stage: "money_lock",
                  severity: "confirm_required",
                  code: "money_lock",
                  message: "Commercial terms detected ($500); confirm with moneyOk",
                  confirmation: "moneyOk",
                },
              ],
            },
          }),
        );
        return;
      }

      if (parsed.pathname === "/api/messages/send") {
        const input = JSON.parse(body || "{}") as {
          draftId?: string;
          clientRequestId?: string;
          textHash?: string;
        };
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            deduplicated: false,
            outbox: {
              draftId: input.draftId ?? "draft-123",
              clientRequestId: input.clientRequestId ?? null,
              threadId: "t1",
              channel: "imessage",
              targetHost: "mac-edge",
              state: "queued",
              text: "Invoice is $500",
              textHash: input.textHash ?? "a".repeat(64),
              externalMessageId: null,
              error: null,
              createdAt: 1700000000000,
              updatedAt: 1700000000000,
            },
          }),
        );
        return;
      }

      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ code: "not_found", message: `Unknown route ${parsed.pathname}` }));
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    sseClientClosed,
    pushSseEvent(seq, kind, payload) {
      const frame = `id: ${seq}\nevent: ${kind}\ndata: ${JSON.stringify({ seq, ts: Date.now(), kind, ...payload })}\n\n`;
      for (const client of sseClients) {
        if (!client.writableEnded) {
          client.write(frame);
        }
      }
    },
    async close() {
      for (const client of sseClients) {
        if (!client.writableEnded) client.end();
      }
      sseClients.clear();
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    },
  };
}

function rawHttpGet(
  port: number,
  rawPath: string,
  headers?: Record<string, string>,
): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: rawPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolveReq({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          });
        });
      },
    );
    req.on("error", rejectReq);
    req.end();
  });
}

test("serves static HTML, JS, and CSS with security headers and zero token leakage", async () => {
  const secretToken = "hub-super-secret-token-987654";
  const dashboard = createDashboardServer({
    hubUrl: "http://127.0.0.1:4740",
    hubToken: secretToken,
  });
  const info = await dashboard.listen(0, "127.0.0.1");

  try {
    const htmlRes = await fetch(`${info.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type") ?? "", /^text\/html/);
    assert.equal(htmlRes.headers.get("x-frame-options"), "DENY");
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    const csp = htmlRes.headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /style-src 'self' 'unsafe-inline'/);
    assert.match(csp, /font-src 'self' data:/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    const htmlText = await htmlRes.text();
    assert.match(htmlText, /comms-hub/);
    assert.match(htmlText, /src="\/app\.js"/);
    assert.equal(htmlText.includes(secretToken), false);

    const jsRes = await fetch(`${info.baseUrl}/app.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /^text\/javascript/);
    const jsText = await jsRes.text();
    assert.match(jsText, /EventSource/);
    assert.match(jsText, /\/messages\/prepare/);
    assert.match(jsText, /\/messages\/send/);
    assert.equal(jsText.includes(secretToken), false);

    const cssRes = await fetch(`${info.baseUrl}/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type") ?? "", /^text\/css/);
    const cssText = await cssRes.text();
    assert.match(cssText, /data-theme="dark"/);
    assert.equal(cssText.includes(secretToken), false);

    const headRes = await fetch(`${info.baseUrl}/styles.css`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), "");

    const missingRes = await fetch(`${info.baseUrl}/does-not-exist.js`);
    assert.equal(missingRes.status, 404);

    const badMethod = await fetch(`${info.baseUrl}/index.html`, { method: "POST" });
    assert.equal(badMethod.status, 405);
  } finally {
    await dashboard.close();
  }
});

test("proxies /api/* REST calls, injects server-side Bearer token, strips spoofed auth, and blocks edge routes", async () => {
  const secretToken = "hub-server-side-bearer-token-xyz";
  const hub = await startFakeHub(secretToken);
  const dashboard = createDashboardServer({
    hubUrl: hub.baseUrl,
    hubToken: secretToken,
  });
  const info = await dashboard.listen(0, "127.0.0.1");

  try {
    const healthRes = await fetch(`${info.baseUrl}/api/health`, {
      headers: { authorization: "Bearer browser-spoofed-token" },
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("authorization"), null);
    assert.equal(healthRes.headers.get("set-cookie"), null);
    const healthJson = (await healthRes.json()) as { ok: boolean; macEdgeConnected: boolean };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.macEdgeConnected, true);
    assert.equal(JSON.stringify(healthJson).includes(secretToken), false);

    const threadsRes = await fetch(`${info.baseUrl}/api/threads?channel=whatsapp&limit=25`);
    assert.equal(threadsRes.status, 200);
    const threadsJson = (await threadsRes.json()) as { echoQuery: string };
    assert.equal(threadsJson.echoQuery, "?channel=whatsapp&limit=25");

    const prepareRes = await fetch(`${info.baseUrl}/api/messages/prepare`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: "t1", text: "Invoice is $500" }),
    });
    assert.equal(prepareRes.status, 200);
    const prepared = (await prepareRes.json()) as {
      draftId: string;
      textHash: string;
      verdict: { requiredConfirmations: string[] };
    };
    assert.equal(prepared.draftId, "draft-123");
    assert.deepEqual(prepared.verdict.requiredConfirmations, ["moneyOk"]);

    const sendRes = await fetch(`${info.baseUrl}/api/messages/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        draftId: prepared.draftId,
        clientRequestId: "11111111-1111-4111-8111-111111111111",
        textHash: prepared.textHash,
        confirmations: { moneyOk: true },
      }),
    });
    assert.equal(sendRes.status, 200);
    const sent = (await sendRes.json()) as { outbox: { state: string; targetHost: string } };
    assert.equal(sent.outbox.state, "queued");
    assert.equal(sent.outbox.targetHost, "mac-edge");

    assert.equal(hub.requests.length, 4);
    for (const recorded of hub.requests) {
      assert.equal(recorded.authorization, `Bearer ${secretToken}`);
    }

    const edgeRes = await fetch(`${info.baseUrl}/api/edge/pull`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(edgeRes.status, 403);
    assert.equal(hub.requests.length, 4);
  } finally {
    await dashboard.close();
    await hub.close();
  }
});

test("passes a 25 MB file to the hub, and refuses a body that is too large for one", async () => {
  const hub = await startFakeHub("token");
  const dashboard = createDashboardServer({ hubUrl: hub.baseUrl, hubToken: "token" });
  const { baseUrl } = await dashboard.listen(0, "127.0.0.1");
  const post = (size: number) => fetch(`${baseUrl}/api/attachments`, {
    method: "POST", headers: { "content-type": "application/json" }, body: Buffer.alloc(size, "A"),
  });
  try {
    const encoded = Math.ceil(25 * 1024 * 1024 / 3) * 4;
    await post(encoded + 200);
    assert.deepEqual(hub.requests.map(({ url, body }) => [url, body.length]), [["/api/attachments", encoded + 200]]);
    assert.equal((await post(41 * 1024 * 1024)).status, 413);
    assert.equal(hub.requests.length, 1);
  } finally {
    await dashboard.close();
    await hub.close();
  }
});

test("proxies /api/events SSE stream in real time with cursor forwarding and clean disconnect", async () => {
  const secretToken = "hub-sse-secret-token";
  const hub = await startFakeHub(secretToken);
  const dashboard = createDashboardServer({
    hubUrl: hub.baseUrl,
    hubToken: secretToken,
  });
  const info = await dashboard.listen(0, "127.0.0.1");

  try {
    const controller = new AbortController();
    const res = await fetch(`${info.baseUrl}/api/events?since=4`, {
      headers: {
        accept: "text/event-stream",
        "last-event-id": "4",
      },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream/);
    assert.ok(res.body);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();

    const first = await reader.read();
    assert.equal(first.done, false);
    const firstChunk = decoder.decode(first.value, { stream: true });
    assert.match(firstChunk, /event: hello/);

    hub.pushSseEvent(5, "outbox.updated", {
      outbox: { draftId: "draft-123", state: "sent", threadId: "t1" },
    });

    const second = await reader.read();
    assert.equal(second.done, false);
    const secondChunk = decoder.decode(second.value, { stream: true });
    assert.match(secondChunk, /event: outbox\.updated/);
    assert.match(secondChunk, /draft-123/);
    assert.equal(secondChunk.includes(secretToken), false);

    assert.equal(hub.requests.length, 1);
    assert.equal(hub.requests[0]?.url, "/api/events?since=4");
    assert.equal(hub.requests[0]?.lastEventId, "4");
    assert.equal(hub.requests[0]?.authorization, `Bearer ${secretToken}`);

    controller.abort();
    await reader.cancel().catch(() => undefined);
    await hub.sseClientClosed;
  } finally {
    await dashboard.close();
    await hub.close();
  }
});

test("blocks path traversal attempts including encoded dots, backslashes, null bytes, and escaping symlinks", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "comms-dash-sec-"));
  const publicDir = join(tempRoot, "public");
  const secretFile = join(tempRoot, "secret.txt");
  await writeFile(secretFile, "TOP-SECRET-OUTSIDE-PUBLIC", "utf8");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(publicDir, { recursive: true });
  await writeFile(join(publicDir, "index.html"), "<h1>ok</h1>", "utf8");
  await symlink(secretFile, join(publicDir, "escape-link.txt"));

  const dashboard = createDashboardServer({ publicDir });
  const info = await dashboard.listen(0, "127.0.0.1");

  try {
    const attacks = [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/..%2fsecret.txt",
      "/%2e%2e%2fsecret.txt",
      "/..\\secret.txt",
      "/index.html%00.txt",
      "/%E0%A4%A",
      "/escape-link.txt",
    ];

    for (const attackPath of attacks) {
      const res = await rawHttpGet(info.port, attackPath);
      assert.ok(
        res.status === 400 || res.status === 403 || res.status === 404,
        `Expected 400/403/404 for ${attackPath}, got ${res.status}`,
      );
      assert.equal(res.body.includes("TOP-SECRET-OUTSIDE-PUBLIC"), false);
    }

    const okRes = await rawHttpGet(info.port, "/");
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body, "<h1>ok</h1>");
  } finally {
    await dashboard.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("handles proxy-disabled mode (503) and unreachable upstream (502) without leaking tokens", async () => {
  const staticOnly = createDashboardServer({ hubUrl: null });
  const staticInfo = await staticOnly.listen(0, "127.0.0.1");

  try {
    const htmlRes = await fetch(`${staticInfo.baseUrl}/`);
    assert.equal(htmlRes.status, 200);

    const apiRes = await fetch(`${staticInfo.baseUrl}/api/threads`);
    assert.equal(apiRes.status, 503);
    const body = (await apiRes.json()) as { code: string };
    assert.equal(body.code, "proxy_disabled");
  } finally {
    await staticOnly.close();
  }

  const closedHub = await startFakeHub("unused");
  const unreachableUrl = closedHub.baseUrl;
  await closedHub.close();

  const secretToken = "never-leak-on-502";
  const dashboard = createDashboardServer({
    hubUrl: unreachableUrl,
    hubToken: secretToken,
  });
  const info = await dashboard.listen(0, "127.0.0.1");

  try {
    const res = await fetch(`${info.baseUrl}/api/health`);
    assert.equal(res.status, 502);
    const text = await res.text();
    assert.match(text, /hub_unreachable/);
    assert.equal(text.includes(secretToken), false);
  } finally {
    await dashboard.close();
  }
});

test("supports spaFallback for extensionless routes while preserving 404/403 security boundaries", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "comms-dash-spa-"));
  const publicDir = join(tempRoot, "dist");
  const secretFile = join(tempRoot, "secret");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(publicDir, "assets"), { recursive: true });
  await writeFile(secretFile, "SECRET-OUTSIDE-DIST", "utf8");
  await writeFile(join(publicDir, "index.html"), "<!doctype html><div id='root'>SPA</div>", "utf8");
  await writeFile(join(publicDir, "assets", "bundle.js"), "console.log('ok');", "utf8");
  await symlink(secretFile, join(publicDir, "escape-link"));

  const hub = await startFakeHub("spa-token");
  const spaDashboard = createDashboardServer({
    publicDir,
    spaFallback: true,
    hubUrl: hub.baseUrl,
    hubToken: "spa-token",
  });
  const defaultDashboard = createDashboardServer({
    publicDir,
    hubUrl: hub.baseUrl,
    hubToken: "spa-token",
  });
  const spaInfo = await spaDashboard.listen(0, "127.0.0.1");
  const defaultInfo = await defaultDashboard.listen(0, "127.0.0.1");

  try {
    for (const route of ["/channels", "/threads/t1", "/digest?view=unread"]) {
      const res = await fetch(`${spaInfo.baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected 200 for SPA route ${route}`);
      assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
      assert.equal(res.headers.get("cache-control"), "no-cache");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.match(res.headers.get("content-security-policy") ?? "", /script-src 'self'/);
      assert.equal(await res.text(), "<!doctype html><div id='root'>SPA</div>");
    }

    const headSpa = await fetch(`${spaInfo.baseUrl}/channels`, { method: "HEAD" });
    assert.equal(headSpa.status, 200);
    assert.equal(headSpa.headers.get("cache-control"), "no-cache");
    assert.equal(await headSpa.text(), "");

    const realAsset = await fetch(`${spaInfo.baseUrl}/assets/bundle.js`);
    assert.equal(realAsset.status, 200);
    assert.equal(await realAsset.text(), "console.log('ok');");

    const missingJs = await fetch(`${spaInfo.baseUrl}/assets/nope.js`);
    assert.equal(missingJs.status, 404);

    const missingCss = await fetch(`${spaInfo.baseUrl}/missing.css`);
    assert.equal(missingCss.status, 404);

    const traversal = await rawHttpGet(spaInfo.port, "/../secret");
    assert.equal(traversal.status, 403);
    assert.equal(traversal.body.includes("SECRET-OUTSIDE-DIST"), false);

    const escapingSymlink = await rawHttpGet(spaInfo.port, "/escape-link");
    assert.equal(escapingSymlink.status, 403);
    assert.equal(escapingSymlink.body.includes("SECRET-OUTSIDE-DIST"), false);

    const edgePostRes = await fetch(`${spaInfo.baseUrl}/api/edge/pull`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(edgePostRes.status, 403);

    const edgeGetRes = await fetch(`${spaInfo.baseUrl}/api/edge/pull`);
    assert.equal(edgeGetRes.status, 403);

    const defaultChannels = await fetch(`${defaultInfo.baseUrl}/channels`);
    assert.equal(defaultChannels.status, 404);

    const defaultThread = await fetch(`${defaultInfo.baseUrl}/threads/t1`);
    assert.equal(defaultThread.status, 404);
  } finally {
    await spaDashboard.close();
    await defaultDashboard.close();
    await hub.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("blocks cross-origin browser proxy requests while allowing same-origin and Google OAuth callbacks", async () => {
  const hub = await startFakeHub("csrf-token");
  const dashboard = createDashboardServer({
    hubUrl: hub.baseUrl,
    hubToken: "csrf-token",
  });
  const info = await dashboard.listen(0, "127.0.0.1");
  try {
    const crossOriginRes = await fetch(`${info.baseUrl}/api/threads`, {
      headers: { origin: "https://evil.example" },
    });
    assert.equal(crossOriginRes.status, 403);
    const crossOriginBody = (await crossOriginRes.json()) as { code?: string };
    assert.equal(crossOriginBody.code, "cross_origin_forbidden");

    const crossSiteRes = await fetch(`${info.baseUrl}/api/messages/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({ draftId: "draft-123" }),
    });
    assert.equal(crossSiteRes.status, 403);
    assert.equal(hub.requests.length, 0);

    const sameOriginRes = await fetch(`${info.baseUrl}/api/threads`, {
      headers: {
        origin: info.baseUrl,
        "sec-fetch-site": "same-origin",
      },
    });
    assert.equal(sameOriginRes.status, 200);
    assert.equal(hub.requests.length, 1);

    const oauthCallbackRes = await fetch(
      `${info.baseUrl}/api/auth/google/callback?state=s1&code=c1`,
      {
        headers: {
          "sec-fetch-site": "cross-site",
          "sec-fetch-mode": "navigate",
        },
      },
    );
    assert.equal(oauthCallbackRes.status, 404);
    assert.equal(hub.requests.length, 2);
  } finally {
    await dashboard.close();
    await hub.close();
  }
});

test("CSP connect-src allows configured or hub-discovered LiveKit origins and ignores invalid URLs", async () => {
  assert.deepEqual(extractConnectOrigins("wss://core-ops.tail.ts.net:8444/rtc"), [
    "wss://core-ops.tail.ts.net:8444",
    "https://core-ops.tail.ts.net:8444",
  ]);
  assert.deepEqual(extractConnectOrigins("ws://127.0.0.1:7880"), [
    "ws://127.0.0.1:7880",
    "http://127.0.0.1:7880",
  ]);
  assert.deepEqual(extractConnectOrigins("wss://user:pass@bad.example:8444"), []);
  assert.deepEqual(extractConnectOrigins("javascript:alert(1)"), []);

  const explicitDashboard = createDashboardServer({
    livekitPublicUrl: "wss://livekit.example.test:8444",
  });
  const explicitInfo = await explicitDashboard.listen(0, "127.0.0.1");
  try {
    const htmlRes = await fetch(`${explicitInfo.baseUrl}/`);
    const csp = htmlRes.headers.get("content-security-policy") ?? "";
    assert.match(csp, /connect-src 'self' wss:\/\/livekit\.example\.test:8444 https:\/\/livekit\.example\.test:8444;/);
  } finally {
    await explicitDashboard.close();
  }

  let setupCalls = 0;
  const setupServer = createServer((req, res) => {
    if (req.url === "/api/calls/setup-status" && req.headers.authorization === "Bearer live-token") {
      setupCalls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ livekitPublicUrl: "wss://calls.example.test:8444" }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolveListen) => setupServer.listen(0, "127.0.0.1", () => resolveListen()));
  const setupAddr = setupServer.address() as AddressInfo;
  const autoDashboard = createDashboardServer({
    hubUrl: `http://127.0.0.1:${setupAddr.port}`,
    hubToken: "live-token",
  });
  const autoInfo = await autoDashboard.listen(0, "127.0.0.1");
  try {
    const first = await fetch(`${autoInfo.baseUrl}/`);
    const second = await fetch(`${autoInfo.baseUrl}/`);
    const csp = first.headers.get("content-security-policy") ?? "";
    assert.match(csp, /connect-src 'self' wss:\/\/calls\.example\.test:8444 https:\/\/calls\.example\.test:8444;/);
    assert.equal(second.headers.get("content-security-policy"), csp);
    assert.equal(setupCalls, 1);
  } finally {
    await autoDashboard.close();
    await new Promise<void>((resolveClose) => setupServer.close(() => resolveClose()));
  }
});
