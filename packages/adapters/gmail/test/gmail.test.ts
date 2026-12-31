import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { MAX_MESSAGE_FILE_BYTES, validateEnvelope, type InboundEvent } from "@comms-hub/contracts";
import { runAdapterConformanceSuite } from "@comms-hub/adapter-sdk";
import {
  DEFAULT_GMAIL_TRIAGE_QUERY,
  GmailAdapter,
  GmailAuthError,
  assembleReplyAllRecipients,
  buildRfc2822Message,
  decodePubSubPush,
  decodeBase64Url,
  decodeGmailPayload,
  encodeBase64Url,
  stripHtmlToText,
  textToGmailHtml,
  type GmailMessagePart,
} from "../src/index.ts";
import { buildUploadBody, stripInvisibleSpacers } from "../src/mime.ts";

interface FakeGmailMessage {
  readonly id: string;
  readonly threadId: string;
  readonly labelIds?: readonly string[];
  readonly snippet?: string;
  readonly historyId?: string;
  readonly internalDate: string;
  readonly payload: GmailMessagePart;
}

interface FakeLabelChange {
  readonly message: { readonly id: string; readonly threadId: string };
  readonly labelIds: readonly string[];
}

interface FakeGmailAccountStore {
  readonly email: string;
  readonly refreshToken: string;
  readonly validAccessTokens: Set<string>;
  historyId: string;
  threads: Map<string, { readonly id: string; readonly historyId: string; messages: FakeGmailMessage[] }>;
  attachments: Map<string, string>;
  /** Like Gmail, the store answers 404 for changes since an earlier history than this one. */
  oldestHistoryId?: string;
  historyLog: {
    readonly id: string;
    readonly messagesAdded?: readonly { readonly message: { readonly id: string; readonly threadId: string } }[];
    readonly messagesDeleted?: readonly { readonly message: { readonly id: string; readonly threadId: string } }[];
    readonly labelsAdded?: readonly FakeLabelChange[];
    readonly labelsRemoved?: readonly FakeLabelChange[];
  }[];
  forceHttpStatus?: number;
  forceOAuthStatus?: number;
  labels?: { id: string; name: string; type?: string }[];
}

interface CapturedRequest {
  readonly email: string;
  readonly method: string;
  readonly path: string;
  readonly search: URLSearchParams;
  readonly body: unknown;
}

interface CapturedDraft {
  readonly email: string;
  readonly id: string;
  readonly decodedRfc2822: string;
  readonly threadId?: string;
}

interface CapturedSend {
  readonly email: string;
  readonly raw: string;
  readonly decodedRfc2822: string;
  readonly threadId?: string;
}

/** Reads an upload the way Google does, and gives it the shape of the ordinary request. */
function readUpload(url: URL, path: string, init: RequestInit | undefined): unknown {
  assert.equal(url.searchParams.get("uploadType"), "multipart");
  const boundary = /^multipart\/related; boundary="([^"]+)"$/.exec(new Headers(init?.headers).get("Content-Type") ?? "")![1]!;
  const body = Buffer.from(init?.body as Uint8Array).toString("utf8");
  const [before, metadata, message, after] = body.split(`--${boundary}`);
  assert.deepEqual([before, after], ["", "--\r\n"]);
  const jsonHead = "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n";
  const mailHead = "\r\nContent-Type: message/rfc822\r\n\r\n";
  assert.ok(metadata!.startsWith(jsonHead) && message!.startsWith(mailHead));
  const parsed = JSON.parse(metadata!.slice(jsonHead.length)) as { message?: object };
  const raw = encodeBase64Url(message!.slice(mailHead.length, -2));
  return path.endsWith("/drafts") ? { message: { ...parsed.message, raw } } : { ...parsed, raw };
}

function createFakeGmailHarness(stores: readonly FakeGmailAccountStore[]) {
  const byRefreshToken = new Map<string, FakeGmailAccountStore>();
  const byAccessToken = new Map<string, FakeGmailAccountStore>();
  const sentPayloads: CapturedSend[] = [];
  const requests: CapturedRequest[] = [];
  const drafts: CapturedDraft[] = [];
  let tokenCounter = 0;
  let sentCounter = 0;
  let draftCounter = 0;
  let labelCounter = 0;

  for (const store of stores) {
    byRefreshToken.set(store.refreshToken, store);
    for (const tok of store.validAccessTokens) {
      byAccessToken.set(tok, store);
    }
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.origin === "https://oauth2.fake" && url.pathname === "/token" && method === "POST") {
      const form = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
      const refresh = form.get("refresh_token") ?? "";
      const store = byRefreshToken.get(refresh);
      if (!store) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      if (store.forceOAuthStatus) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: store.forceOAuthStatus,
        });
      }
      tokenCounter++;
      const accessToken = `ya29.fake_${store.email}_${tokenCounter}`;
      store.validAccessTokens.add(accessToken);
      byAccessToken.set(accessToken, store);
      return new Response(
        JSON.stringify({ access_token: accessToken, expires_in: 3600, token_type: "Bearer" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    const authHeader = new Headers(init?.headers).get("Authorization") ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    const store = byAccessToken.get(bearer);
    if (!store) {
      return new Response(JSON.stringify({ error: { code: 401, message: "Invalid Credentials" } }), {
        status: 401,
      });
    }
    if (store.forceHttpStatus) {
      return new Response(
        JSON.stringify({ error: { code: store.forceHttpStatus, message: "Forced error" } }),
        { status: store.forceHttpStatus },
      );
    }

    // Google takes a large email at another address, as the raw message next to its metadata.
    const isUpload = url.pathname.startsWith("/upload/");
    const path = url.pathname.replace(/^(\/upload)?\/gmail\/v1/, "");
    const parsedBody: unknown = isUpload ? readUpload(url, path, init) : typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ email: store.email, method, path, search: url.searchParams, body: parsedBody });

    if (path === "/users/me/labels" && method === "GET") {
      return new Response(JSON.stringify({ labels: store.labels ?? [] }), { status: 200 });
    }

    if (path === "/users/me/labels" && method === "POST") {
      labelCounter++;
      const created = { id: `Label_new_${labelCounter}`, name: (parsedBody as { name: string }).name, type: "user" };
      store.labels = [...(store.labels ?? []), created];
      return new Response(JSON.stringify(created), { status: 200 });
    }

    const trashMatch = path.match(/^\/users\/me\/threads\/([^/]+)\/trash$/);
    if (trashMatch && method === "POST") {
      const threadId = decodeURIComponent(trashMatch[1]!);
      if (!store.threads.has(threadId)) {
        return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
      }
      return new Response(JSON.stringify({ id: threadId }), { status: 200 });
    }

    if (path === "/users/me/drafts" && method === "POST") {
      const message = (parsedBody as { message?: { raw?: string; threadId?: string } }).message ?? {};
      draftCounter++;
      const id = `draft_${draftCounter}`;
      drafts.push({
        email: store.email,
        id,
        decodedRfc2822: message.raw ? decodeBase64Url(message.raw).toString("utf8") : "",
        threadId: message.threadId,
      });
      return new Response(
        JSON.stringify({ id, message: { id: `msg_draft_${draftCounter}`, threadId: message.threadId ?? `thr_draft_${draftCounter}` } }),
        { status: 200 },
      );
    }

    if (path === "/users/me/profile" && method === "GET") {
      return new Response(
        JSON.stringify({ emailAddress: store.email, historyId: store.historyId }),
        { status: 200 },
      );
    }

    if (path === "/users/me/threads" && method === "GET") {
      const threads = [...store.threads.values()].map((t) => ({
        id: t.id,
        historyId: t.historyId,
      }));
      return new Response(JSON.stringify({ threads }), { status: 200 });
    }

    const threadMatch = path.match(/^\/users\/me\/threads\/([^/]+)$/);
    if (threadMatch && method === "GET") {
      const threadId = decodeURIComponent(threadMatch[1]!);
      const thread = store.threads.get(threadId);
      if (!thread) {
        return new Response(JSON.stringify({ error: { code: 404, message: "Not Found" } }), {
          status: 404,
        });
      }
      return new Response(JSON.stringify(thread), { status: 200 });
    }

    const modifyMatch = path.match(/^\/users\/me\/threads\/([^/]+)\/modify$/);
    if (modifyMatch && method === "POST") {
      const threadId = decodeURIComponent(modifyMatch[1]!);
      const thread = store.threads.get(threadId);
      if (!thread) {
        return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
      }
      return new Response(JSON.stringify({ id: threadId }), { status: 200 });
    }

    if (path === "/users/me/history" && method === "GET") {
      const start = BigInt(url.searchParams.get("startHistoryId") ?? "0");
      if (start < BigInt(store.oldestHistoryId ?? "0")) return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
      const matching = store.historyLog.filter((h) => BigInt(h.id) > start);
      return new Response(
        JSON.stringify({ history: matching, historyId: store.historyId }),
        { status: 200 },
      );
    }

    const attMatch = path.match(/^\/users\/me\/messages\/([^/]+)\/attachments\/([^/]+)$/);
    if (attMatch && method === "GET") {
      const key = `${decodeURIComponent(attMatch[1]!)}:${decodeURIComponent(attMatch[2]!)}`;
      const data = store.attachments.get(key);
      if (!data) {
        return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
      }
      return new Response(JSON.stringify({ data, size: decodeBase64Url(data).length }), {
        status: 200,
      });
    }

    const messageMatch = path.match(/^\/users\/me\/messages\/([^/]+)$/);
    if (messageMatch && method === "GET") {
      const message = [...store.threads.values()].flatMap((t) => t.messages).find((m) => m.id === messageMatch[1]);
      return new Response(JSON.stringify(message ?? {}), { status: message ? 200 : 404 });
    }

    if (path === "/users/me/messages/send" && method === "POST") {
      const body = (parsedBody ?? {}) as { raw?: string; threadId?: string };
      sentCounter++;
      const id = `msg_sent_${sentCounter}`;
      sentPayloads.push({
        email: store.email,
        raw: body.raw ?? "",
        decodedRfc2822: body.raw ? decodeBase64Url(body.raw).toString("utf8") : "",
        threadId: body.threadId,
      });
      return new Response(
        JSON.stringify({ id, threadId: body.threadId ?? `thr_new_${sentCounter}` }),
        { status: 200 },
      );
    }

    return new Response(JSON.stringify({ error: { code: 404, message: `Unhandled ${path}` } }), {
      status: 404,
    });
  };

  return { fetchImpl, sentPayloads, requests, drafts };
}

function makeAdapter(
  stores: readonly FakeGmailAccountStore[],
  overrides: { query?: string; allowSends?: boolean; allowGroupSends?: boolean } = {},
) {
  const harness = createFakeGmailHarness(stores);
  const adapter = new GmailAdapter({
    accounts: stores.map((st) => ({
      email: st.email,
      clientId: "cid",
      refreshToken: st.refreshToken,
      ...(overrides.query !== undefined ? { query: overrides.query } : {}),
    })),
    allowSends: overrides.allowSends ?? true,
    allowGroupSends: overrides.allowGroupSends ?? true,
    apiBaseUrl: "https://gmail.fake/gmail/v1",
    tokenEndpoint: "https://oauth2.fake/token",
    fetchImpl: harness.fetchImpl,
  });
  return { adapter, harness };
}

function addGroupMessage(store: FakeGmailAccountStore, threadId: string): void {
  store.threads.get(threadId)!.messages.push({
    id: `msg_${threadId}_2`,
    threadId,
    labelIds: ["INBOX"],
    historyId: "101",
    internalDate: "1730000100000",
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: "Alice Client <alice@client.example>" },
        { name: "To", value: `Alex <${store.email.toUpperCase()}>, Bob <bob@client.example>` },
        { name: "Cc", value: "carol@client.example, Dave <dave@client.example>, alice@client.example" },
        { name: "Subject", value: "Re: Launch timeline" },
        { name: "Message-ID", value: `<${threadId}-2@client.example>` },
        { name: "References", value: `<${threadId}-1@client.example>` },
      ],
      body: { data: encodeBase64Url("Looping in the team.") },
    },
  });
}

function pubSubBody(emailAddress: string, historyId: string | number): unknown {
  return {
    message: {
      data: Buffer.from(JSON.stringify({ emailAddress, historyId })).toString("base64"),
      messageId: "pubsub-1",
    },
    subscription: "projects/demo/subscriptions/gmail-push",
  };
}

async function drainSync(adapter: GmailAdapter): Promise<void> {
  const iterator = adapter.syncSince(null)[Symbol.asyncIterator]();
  while (!(await iterator.next()).done);
}

function hitSendEndpoint(requests: readonly CapturedRequest[]): boolean {
  return requests.some((r) => r.path === "/users/me/messages/send");
}

function makeSampleStore(email: string, refreshToken: string, threadId: string): FakeGmailAccountStore {
  const msg1: FakeGmailMessage = {
    id: `msg_${threadId}_1`,
    threadId,
    labelIds: ["INBOX", "UNREAD"],
    historyId: "100",
    internalDate: "1730000000000",
    snippet: "Can we confirm Friday?",
    payload: {
      mimeType: "multipart/mixed",
      headers: [
        { name: "From", value: "Alice Client <alice@client.example>" },
        { name: "To", value: email },
        { name: "Subject", value: "Launch timeline" },
        { name: "Message-ID", value: `<${threadId}-1@client.example>` },
      ],
      parts: [
        {
          partId: "0",
          mimeType: "multipart/alternative",
          parts: [
            {
              partId: "0.0",
              mimeType: "text/plain",
              body: { data: encodeBase64Url("Hi Alex,\nCan we confirm Friday?") },
            },
            {
              partId: "0.1",
              mimeType: "text/html",
              body: { data: encodeBase64Url("<div>Hi Alex,<br>Can we confirm Friday?</div>") },
            },
          ],
        },
        {
          partId: "1",
          mimeType: "application/pdf",
          filename: "brief.pdf",
          body: { attachmentId: "att_pdf_1", size: 12 },
        },
      ],
    },
  };

  const threads = new Map([
    [threadId, { id: threadId, historyId: "100", messages: [msg1] }],
  ]);
  const attachments = new Map([
    [`msg_${threadId}_1:att_pdf_1`, encodeBase64Url("PDF-BYTES-OK")],
  ]);

  return {
    email,
    refreshToken,
    validAccessTokens: new Set(),
    historyId: "100",
    threads,
    attachments,
    historyLog: [],
  };
}

runAdapterConformanceSuite("gmail", () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_conformance_1");
  const harness = createFakeGmailHarness([store]);
  const adapter = new GmailAdapter({
    accounts: [
      {
        email: store.email,
        clientId: "cid_test",
        clientSecret: "csec_test",
        refreshToken: store.refreshToken,
      },
    ],
    allowSends: true,
    apiBaseUrl: "https://gmail.fake/gmail/v1",
    tokenEndpoint: "https://oauth2.fake/token",
    fetchImpl: harness.fetchImpl,
  });

  return {
    adapter,
    sampleThreadExternalId: "thr_conformance_1",
    sampleSendRequest: {
      clientRequestId: "00000000-0000-4000-8000-000000000001",
      accountId: store.email,
      externalThreadId: "thr_conformance_1",
      text: "Friday works great. See you then.",
      isGroup: false,
    },
  };
});

test("gmail multi-account sync yields isolated account events and supports incremental cursor", async () => {
  const primary = makeSampleStore("alex@primary.dev", "rt_primary", "thr_p1");
  const secondary = makeSampleStore("ops@secondary.dev", "rt_secondary", "thr_s1");
  const harness = createFakeGmailHarness([primary, secondary]);

  const adapter = new GmailAdapter({
    accounts: [
      { email: primary.email, clientId: "cid", refreshToken: primary.refreshToken },
      { email: secondary.email, clientId: "cid", refreshToken: secondary.refreshToken },
    ],
    allowSends: true,
    apiBaseUrl: "https://gmail.fake/gmail/v1",
    tokenEndpoint: "https://oauth2.fake/token",
    fetchImpl: harness.fetchImpl,
  });

  const initialEvents: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(null)) {
    initialEvents.push(ev);
  }
  assert.deepEqual(initialEvents.map((e) => [e.accountId, e.kind]), [
    ["alex@primary.dev", "history.lost"], ["alex@primary.dev", "history.lost"], ["alex@primary.dev", "message.upserted"],
    ["ops@secondary.dev", "history.lost"], ["ops@secondary.dev", "history.lost"], ["ops@secondary.dev", "message.upserted"],
  ]);

  const cursor = initialEvents[initialEvents.length - 1]!.cursor ?? null;
  assert.ok(cursor, "expected serialized multi-account cursor");

  const newMsg: FakeGmailMessage = {
    id: "msg_thr_s1_2",
    threadId: "thr_s1",
    labelIds: ["INBOX", "UNREAD"],
    historyId: "105",
    internalDate: "1730000060000",
    payload: {
      mimeType: "text/html",
      headers: [
        { name: "From", value: "Bob <bob@vendor.io>" },
        { name: "To", value: "ops@secondary.dev" },
        { name: "Subject", value: "Re: Launch timeline" },
      ],
      body: {
        data: encodeBase64Url("<div><p>HTML-only follow up &amp; notes.</p><style>p{color:red}</style></div>"),
      },
    },
  };
  secondary.threads.get("thr_s1")!.messages.push(newMsg);
  secondary.historyId = "105";
  secondary.historyLog.push({
    id: "105",
    messagesAdded: [{ message: { id: newMsg.id, threadId: "thr_s1" } }],
  });

  const incremental: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(cursor)) {
    incremental.push(ev);
  }
  assert.ok(incremental.some((e) => e.kind === "message.upserted" && e.message.externalId === "msg_thr_s1_2"));
  const htmlFallbackEv = incremental.find(
    (e) => e.kind === "message.upserted" && e.message.externalId === "msg_thr_s1_2",
  );
  assert.ok(htmlFallbackEv && htmlFallbackEv.kind === "message.upserted");
  assert.equal(htmlFallbackEv.message.text, "HTML-only follow up & notes.");

  const env = await adapter.fetchThreadHistory("thr_s1", { accountId: "ops@secondary.dev", limit: 1 });
  assert.deepEqual(validateEnvelope(env), []);
  assert.equal(env.count, 1);
  assert.equal(env.truncated, true);
  assert.equal(env.more, "msg_thr_s1_2");

  const att = await adapter.downloadAttachment(
    {
      id: "msg_thr_p1_1:1",
      externalId: "msg_thr_p1_1:att_pdf_1",
      name: "brief.pdf",
      mime: "application/pdf",
    },
    "alex@primary.dev",
  );
  assert.equal(Buffer.from(att.bytes).toString("utf8"), "PDF-BYTES-OK");

  secondary.threads.get("thr_s1")!.messages.push({
    ...newMsg,
    id: "msg_inline",
    payload: {
      mimeType: "multipart/related",
      headers: newMsg.payload.headers,
      parts: [
        { partId: "0", mimeType: "text/html", body: { data: encodeBase64Url('<p>Logo</p><img src="cid:logo">') } },
        { partId: "1", mimeType: "image/png", body: { data: encodeBase64Url("INLINE-PNG"), size: 10 } },
      ],
    },
  });
  const withInline = await adapter.fetchThreadHistory("thr_s1", { accountId: "ops@secondary.dev" });
  const inline = withInline.messages.find((m) => m.externalId === "msg_inline")!.attachments[0]!;
  const inlineFile = await adapter.downloadAttachment(inline, "ops@secondary.dev");
  assert.equal(inlineFile.mime, "image/png");
  assert.equal(Buffer.from(inlineFile.bytes).toString("utf8"), "INLINE-PNG");
});

test("gmail surfaces HTTP 401 and OAuth failures in syncSince and health (never silent empty inbox)", async () => {
  const store = makeSampleStore("expired@primary.dev", "rt_expired", "thr_exp");
  store.forceHttpStatus = 401;
  const harness = createFakeGmailHarness([store]);

  const adapter = new GmailAdapter({
    accounts: [{ email: store.email, clientId: "cid", refreshToken: store.refreshToken }],
    apiBaseUrl: "https://gmail.fake/gmail/v1",
    tokenEndpoint: "https://oauth2.fake/token",
    fetchImpl: harness.fetchImpl,
  });

  await assert.rejects(async () => {
    for await (const ev of adapter.syncSince(null)) {
      assert.equal(ev.kind, "history.lost");
    }
  }, GmailAuthError);

  const health = await adapter.health();
  assert.equal(health.status, "degraded");
  assert.ok(health.lastError && health.lastError.includes("401"));

  store.forceHttpStatus = undefined;
  store.forceOAuthStatus = 403;
  const adapter2 = new GmailAdapter({
    accounts: [{ email: store.email, clientId: "cid", refreshToken: store.refreshToken }],
    apiBaseUrl: "https://gmail.fake/gmail/v1",
    tokenEndpoint: "https://oauth2.fake/token",
    fetchImpl: harness.fetchImpl,
  });

  await assert.rejects(async () => {
    for await (const ev of adapter2.syncSince(null)) {
      assert.equal(ev.kind, "history.lost");
    }
  }, GmailAuthError);

  const health2 = await adapter2.health();
  assert.equal(health2.status, "degraded");
  assert.ok(health2.lastError && health2.lastError.includes("403"));
});

test("gmail MIME encoder builds reply headers, HTML alternative, and decodes payloads cleanly", () => {
  const html = textToGmailHtml("Check https://example.com/docs.\n\nEmail bob@example.com for details.");
  assert.ok(html.startsWith('<div dir="ltr">'));
  assert.ok(html.includes('<a href="https://example.com/docs">https://example.com/docs</a>.'));
  assert.ok(html.includes('<a href="mailto:bob@example.com">bob@example.com</a>'));
  assert.ok(html.includes("<div><br></div>"));

  const raw = buildRfc2822Message({
    from: "alex@primary.dev",
    to: ["alice@client.example"],
    cc: ["pm@client.example"],
    subject: "Re: Launch — Q4",
    inReplyTo: "<msg-1@client.example>",
    references: ["<msg-0@client.example>"],
    text: "Sounds good!\nLet's ship it.",
    boundary: "test_bound",
  });

  assert.ok(raw.includes("To: alice@client.example\r\n"));
  assert.ok(raw.includes("Cc: pm@client.example\r\n"));
  assert.ok(raw.includes("Subject: =?UTF-8?B?"));
  assert.ok(raw.includes("In-Reply-To: <msg-1@client.example>\r\n"));
  assert.ok(raw.includes("References: <msg-0@client.example> <msg-1@client.example>\r\n"));
  assert.ok(raw.includes('Content-Type: multipart/alternative; boundary="test_bound_alt"'));
  assert.ok(raw.includes('Content-Type: text/plain; charset="UTF-8"'));
  assert.ok(raw.includes('Content-Type: text/html; charset="UTF-8"'));

  const decoded = decodeGmailPayload(
    {
      mimeType: "multipart/mixed",
      parts: [
        {
          partId: "0",
          mimeType: "text/html",
          body: { data: encodeBase64Url("<div>Line 1<br>Line 2 &quot;ok&quot;</div>") },
        },
        {
          partId: "1",
          mimeType: "image/png",
          filename: "shot.png",
          body: { attachmentId: "att_9", size: 2048 },
        },
      ],
    },
    "m_decode_1",
  );
  assert.equal(decoded.text, 'Line 1\nLine 2 "ok"');
  assert.equal(decoded.attachments.length, 1);
  assert.equal(decoded.attachments[0]!.externalId, "m_decode_1:att_9");
  assert.equal(decoded.attachments[0]!.name, "shot.png");
});

test("gmail send enforces kill-switch, group-send guard, and populates reply threading headers", async () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_reply");
  const harness = createFakeGmailHarness([store]);

  const locked = new GmailAdapter({
    accounts: [{ email: store.email, clientId: "cid", refreshToken: store.refreshToken }],
    allowSends: false,
    apiBaseUrl: "https://gmail.fake/gmail/v1",
    tokenEndpoint: "https://oauth2.fake/token",
    fetchImpl: harness.fetchImpl,
  });

  const denied = await locked.send({
    clientRequestId: "00000000-0000-4000-8000-000000000010",
    accountId: store.email,
    externalThreadId: "thr_reply",
    text: "Should be blocked",
    isGroup: false,
  });
  assert.equal(denied.outcome, "failed_before_send");
  assert.match(denied.error ?? "", /allowSends=false/);
  assert.equal(harness.sentPayloads.length, 0);

  const unlocked = new GmailAdapter({
    accounts: [{ email: store.email, clientId: "cid", refreshToken: store.refreshToken }],
    allowSends: true,
    allowGroupSends: false,
    apiBaseUrl: "https://gmail.fake/gmail/v1",
    tokenEndpoint: "https://oauth2.fake/token",
    fetchImpl: harness.fetchImpl,
  });

  const groupDenied = await unlocked.send({
    clientRequestId: "00000000-0000-4000-8000-000000000011",
    accountId: store.email,
    externalThreadId: "thr_reply",
    text: "Group blocked",
    isGroup: true,
  });
  assert.equal(groupDenied.outcome, "failed_before_send");
  assert.match(groupDenied.error ?? "", /allowGroupSends=false/);

  const sent = await unlocked.send({
    clientRequestId: "00000000-0000-4000-8000-000000000012",
    accountId: store.email,
    externalThreadId: "thr_reply",
    cc: ["team@client.example"],
    text: "Confirmed for Friday!",
    isGroup: false,
  });
  assert.equal(sent.outcome, "sent");
  assert.equal(harness.sentPayloads.length, 1);
  const captured = harness.sentPayloads[0]!;
  assert.equal(captured.threadId, "thr_reply");
  assert.ok(captured.decodedRfc2822.includes("To: alice@client.example\r\n"));
  assert.ok(captured.decodedRfc2822.includes("Cc: team@client.example\r\n"));
  assert.ok(captured.decodedRfc2822.includes("Subject: Re: Launch timeline\r\n"));
  assert.ok(captured.decodedRfc2822.includes("In-Reply-To: <thr_reply-1@client.example>\r\n"));
});

test("gmail answers the named email, and sends nothing when that email is gone", async () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_named");
  addGroupMessage(store, "thr_named");
  const { adapter, harness } = makeAdapter([store]);
  const reply = (clientRequestId: string, replyToExternalId: string) => adapter.send({
    clientRequestId, accountId: store.email, externalThreadId: "thr_named", text: "Friday works.", isGroup: false, replyToExternalId,
  });

  const gone = await reply("00000000-0000-4000-8000-000000000013", "msg_deleted");
  assert.equal(gone.outcome, "failed_before_send");
  assert.equal(harness.sentPayloads.length, 0);

  const sent = await reply("00000000-0000-4000-8000-000000000014", "msg_thr_named_1");
  assert.equal(sent.outcome, "sent");
  assert.ok(harness.sentPayloads[0]!.decodedRfc2822.includes("In-Reply-To: <thr_named-1@client.example>\r\n"));
});

test("gmail manifest declares the full v1.1 capability set", () => {
  const { adapter } = makeAdapter([makeSampleStore("alex@primary.dev", "rt_primary", "thr_caps")]);
  const caps = adapter.manifest.capabilities;
  for (const flag of ["replyAll", "forwardToDraft", "archive", "trash", "labels", "nativeDrafts", "pushWatch"] as const) {
    assert.equal(caps[flag], true, `expected ${flag} capability`);
  }
});

test("gmail initial sync uses the triage preset by default and honours account.query overrides", async () => {
  assert.equal(
    DEFAULT_GMAIL_TRIAGE_QUERY,
    "in:inbox -category:promotions -category:social -from:notifications@github.com -from:noreply@github.com",
  );
  const listQuery = async (query?: string): Promise<string | null> => {
    const { adapter, harness } = makeAdapter(
      [makeSampleStore("alex@primary.dev", "rt_primary", "thr_q")],
      query === undefined ? {} : { query },
    );
    await drainSync(adapter);
    const list = harness.requests.find((r) => r.path === "/users/me/threads" && r.method === "GET");
    assert.ok(list, "expected a threads.list call");
    return list.search.get("q");
  };

  assert.equal(await listQuery(), DEFAULT_GMAIL_TRIAGE_QUERY);
  assert.equal(await listQuery("label:clients is:unread"), "label:clients is:unread");
  assert.equal(await listQuery(""), null, "explicit empty query disables filtering");
});

test("gmail reply-all recipient assembly strips self and excluded addresses", () => {
  const fromOther = assembleReplyAllRecipients({
    selfEmail: "Alex@Primary.dev",
    from: "Alice <alice@client.example>",
    to: "alex@primary.dev, Bob <bob@client.example>",
    cc: "carol@client.example, ALEX@PRIMARY.DEV, Dave <DAVE@client.example>",
    extraCc: ["pm@client.example", "bob@client.example"],
    exclude: ["dave@client.example"],
  });
  assert.deepEqual(fromOther, { to: ["alice@client.example"], cc: ["bob@client.example", "carol@client.example", "pm@client.example"] });

  const withReplyTo = assembleReplyAllRecipients({
    selfEmail: "alex@primary.dev",
    from: "Alice <alice@client.example>",
    replyTo: "List <list@client.example>",
    to: "alex@primary.dev",
    cc: "carol@client.example",
  });
  assert.deepEqual(withReplyTo, { to: ["list@client.example"], cc: ["carol@client.example"] });

  const fromSelf = assembleReplyAllRecipients({
    selfEmail: "alex@primary.dev",
    from: "Alex <alex@primary.dev>",
    to: "alice@client.example, bob@client.example",
    cc: "carol@client.example",
  });
  assert.deepEqual(fromSelf, { to: ["alice@client.example", "bob@client.example"], cc: ["carol@client.example"] });

  const primaryExcluded = assembleReplyAllRecipients({
    selfEmail: "alex@primary.dev",
    from: "alice@client.example",
    to: "alex@primary.dev, bob@client.example",
    cc: "carol@client.example",
    exclude: ["ALICE@client.example"],
  });
  assert.deepEqual(primaryExcluded, { to: ["bob@client.example"], cc: ["carol@client.example"] });
});

test("gmail send reply_all threads the reply and sends To/Cc without self or exclusions", async () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_all");
  addGroupMessage(store, "thr_all");
  const { adapter, harness } = makeAdapter([store]);

  const result = await adapter.send({
    clientRequestId: "00000000-0000-4000-8000-000000000020",
    accountId: store.email,
    externalThreadId: "thr_all",
    text: "Thanks all, Friday it is.",
    replyMode: "reply_all",
    excludeRecipients: ["Dave@client.example"],
    cc: ["pm@client.example"],
    isGroup: true,
  });
  assert.equal(result.outcome, "sent");
  assert.equal(harness.sentPayloads.length, 1);
  const raw = harness.sentPayloads[0]!.decodedRfc2822;
  assert.equal(harness.sentPayloads[0]!.threadId, "thr_all");
  assert.ok(raw.includes("To: alice@client.example\r\n"), raw);
  assert.ok(raw.includes("Cc: bob@client.example, carol@client.example, pm@client.example\r\n"), raw);
  assert.ok(!/dave@client\.example/i.test(raw.split("\r\n\r\n")[0]!));
  assert.ok(raw.includes("In-Reply-To: <thr_all-2@client.example>\r\n"));
  assert.ok(raw.includes("References: <thr_all-1@client.example> <thr_all-2@client.example>\r\n"));
  assert.ok(raw.includes("Subject: Re: Launch timeline\r\n"));

  const misuse = await adapter.send({
    clientRequestId: "00000000-0000-4000-8000-000000000021",
    accountId: store.email,
    externalThreadId: "thr_all",
    text: "exclusions without reply_all",
    excludeRecipients: ["bob@client.example"],
    isGroup: false,
  });
  assert.equal(misuse.outcome, "failed_before_send");
  assert.equal(harness.sentPayloads.length, 1);
});

test("gmail send forward_draft stages a draft and never calls messages.send", async () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_fwd");
  const { adapter, harness } = makeAdapter([store]);
  const req = {
    clientRequestId: "00000000-0000-4000-8000-000000000030",
    accountId: store.email,
    externalThreadId: "thr_fwd",
    text: "FYI, see the brief below.",
    replyMode: "forward_draft" as const,
    isGroup: false,
  };

  const result = await adapter.send(req);
  assert.equal(result.outcome, "sent");
  assert.equal(result.externalMessageId, "draft_1");
  assert.equal(harness.drafts.length, 1);
  assert.equal(harness.sentPayloads.length, 0);
  assert.equal(hitSendEndpoint(harness.requests), false);

  const draft = harness.drafts[0]!;
  assert.equal(draft.threadId, "thr_fwd");
  assert.ok(draft.decodedRfc2822.includes("Subject: Fwd: Launch timeline\r\n"));
  const draftHeaders = draft.decodedRfc2822.split("\r\n\r\n")[0]!;
  assert.ok(!/^To:/m.test(draftHeaders), "forward draft leaves To for the human to fill in");
  assert.ok(draft.decodedRfc2822.includes("In-Reply-To: <thr_fwd-1@client.example>\r\n"));
  assert.ok(draft.decodedRfc2822.includes("---------- Forwarded message ---------"));
  assert.ok(draft.decodedRfc2822.includes("From: Alice Client <alice@client.example>"));
  assert.ok(draft.decodedRfc2822.includes("Can we confirm Friday?"));
  assert.ok(draft.decodedRfc2822.includes('filename="brief.pdf"'));
  assert.ok(draft.decodedRfc2822.includes(Buffer.from("PDF-BYTES-OK").toString("base64")));

  const replay = await adapter.send(req);
  assert.deepEqual(replay, result);
  assert.equal(harness.drafts.length, 1, "idempotent replay must not stage a second draft");
});

test("gmail sends several files in one email, without words too, and keeps their names in every mail app", async () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_files");
  const { adapter, harness } = makeAdapter([store]);
  const names = ["plan.pdf", 'Café "plan" – v2.pdf', "计划.pdf"];
  const req = (more: object) => ({
    clientRequestId: randomUUID(), accountId: store.email, externalThreadId: "thr_files", text: "Here are the plans", isGroup: false,
    attachments: names.map((name, i) => ({ id: `a${i}`, name, mime: "application/pdf", bytesBase64: Buffer.from(`file ${i}`).toString("base64") })),
    ...more,
  });
  assert.equal((await adapter.send(req({}))).outcome, "sent");
  const { decodedRfc2822: raw, threadId } = harness.sentPayloads[0]!;
  assert.equal(threadId, "thr_files");
  for (const [i, name] of [
    'filename="plan.pdf"', "filename=\"Caf_ 'plan' _ v2.pdf\"; filename*=UTF-8''Caf%C3%A9%20%27plan%27%20%E2%80%93%20v2.pdf",
    "filename=\"_.pdf\"; filename*=UTF-8''%E8%AE%A1%E5%88%92.pdf",
  ].entries()) {
    assert.ok(raw.includes(`Content-Disposition: attachment; ${name}\r\n`), name);
    assert.ok(raw.includes(Buffer.from(`file ${i}`).toString("base64")));
  }
  assert.ok(raw.includes("Here are the plans"));

  assert.equal((await adapter.send(req({ text: "" }))).outcome, "sent");
  assert.ok(harness.sentPayloads[1]!.decodedRfc2822.includes('filename="plan.pdf"'));
  const words = await adapter.send(req({ text: "Only words", attachments: [] }));
  assert.equal(words.outcome, "sent");
  assert.deepEqual(harness.requests.filter(({ path }) => path === "/users/me/messages/send").map(({ search }) => search.get("uploadType")),
    ["multipart", "multipart", null]);
});

test("gmail: 25 MB of files stays below the 35 MB that Google takes", () => {
  const bytesBase64 = Buffer.alloc(MAX_MESSAGE_FILE_BYTES).toString("base64");
  const raw = buildRfc2822Message({
    from: "alex@primary.dev", to: ["alice@client.example"], subject: "Plans", text: "word ".repeat(2_000),
    attachments: [{ name: "plans.zip", mime: "application/zip", bytesBase64 }],
  });
  assert.ok(buildUploadBody({ threadId: "t" }, raw).bytes.byteLength < 36_700_160);
});

test("gmail thread actions archive, trash, mark unread, and manage labels", async () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_act");
  store.labels = [
    { id: "INBOX", name: "INBOX", type: "system" },
    { id: "Label_9", name: "Clients", type: "user" },
  ];
  const { adapter, harness } = makeAdapter([store]);
  const base = { accountId: store.email, externalThreadId: "thr_act" };
  const modifyBodies = () =>
    harness.requests.filter((r) => r.path === "/users/me/threads/thr_act/modify").map((r) => r.body);

  const archived = await adapter.performThreadAction({ ...base, action: "archive" });
  assert.equal(archived.ok, true);
  assert.equal(archived.action, "archive");
  assert.equal(archived.threadId, "thr_act");
  assert.deepEqual(modifyBodies().at(-1), { removeLabelIds: ["INBOX"] });

  const trashed = await adapter.performThreadAction({ ...base, action: "trash" });
  assert.equal(trashed.ok, true);
  assert.ok(harness.requests.some((r) => r.method === "POST" && r.path === "/users/me/threads/thr_act/trash"));

  const unread = await adapter.performThreadAction({ ...base, action: "mark_unread" });
  assert.equal(unread.ok, true);
  assert.deepEqual(modifyBodies().at(-1), { addLabelIds: ["UNREAD"] });

  const existing = await adapter.performThreadAction({ ...base, action: "add_label", label: "clients" });
  assert.equal(existing.ok, true);
  assert.deepEqual(modifyBodies().at(-1), { addLabelIds: ["Label_9"] });
  assert.equal(harness.requests.filter((r) => r.path === "/users/me/labels" && r.method === "POST").length, 0);

  const created = await adapter.performThreadAction({ ...base, action: "add_label", label: "Follow Up" });
  assert.equal(created.ok, true);
  assert.equal(created.applied?.created, true);
  const createCall = harness.requests.find((r) => r.path === "/users/me/labels" && r.method === "POST");
  assert.deepEqual((createCall?.body as { name: string }).name, "Follow Up");
  assert.deepEqual(modifyBodies().at(-1), { addLabelIds: ["Label_new_1"] });

  const removed = await adapter.performThreadAction({ ...base, action: "remove_label", label: "Clients" });
  assert.equal(removed.ok, true);
  assert.deepEqual(modifyBodies().at(-1), { removeLabelIds: ["Label_9"] });

  const modifyCount = modifyBodies().length;
  const missing = await adapter.performThreadAction({ ...base, action: "remove_label", label: "Nope" });
  assert.equal(missing.ok, false);
  assert.equal(modifyBodies().length, modifyCount, "missing label must not modify the thread");
  assert.equal(harness.requests.filter((r) => r.path === "/users/me/labels" && r.method === "POST").length, 1);

  await assert.rejects(adapter.performThreadAction({ ...base, action: "add_label", label: "  " }), /label/);
  assert.equal(hitSendEndpoint(harness.requests), false);
});

test("gmail save_native_draft and forward_draft actions create drafts without sending", async () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_draft");
  const { adapter, harness } = makeAdapter([store], { allowSends: false });
  const base = { accountId: store.email, externalThreadId: "thr_draft" };

  const saved = await adapter.performThreadAction({ ...base, action: "save_native_draft", text: "Draft reply for later." });
  assert.deepEqual(
    { ok: saved.ok, action: saved.action, threadId: saved.threadId, externalDraftId: saved.externalDraftId },
    { ok: true, action: "save_native_draft", threadId: "thr_draft", externalDraftId: "draft_1" },
  );
  const savedRaw = harness.drafts[0]!.decodedRfc2822;
  assert.equal(harness.drafts[0]!.threadId, "thr_draft");
  assert.ok(savedRaw.includes("To: alice@client.example\r\n"));
  assert.ok(savedRaw.includes("Subject: Re: Launch timeline\r\n"));
  assert.ok(savedRaw.includes("In-Reply-To: <thr_draft-1@client.example>\r\n"));

  await assert.rejects(adapter.performThreadAction({ ...base, action: "save_native_draft", text: " " }), /text/);

  const forwarded = await adapter.performThreadAction({
    ...base,
    action: "forward_draft",
    to: ["legal@partner.io"],
    text: "Please review.",
  });
  assert.deepEqual(
    { ok: forwarded.ok, action: forwarded.action, threadId: forwarded.threadId, externalDraftId: forwarded.externalDraftId },
    { ok: true, action: "forward_draft", threadId: "thr_draft", externalDraftId: "draft_2" },
  );
  const fwdRaw = harness.drafts[1]!.decodedRfc2822;
  assert.ok(fwdRaw.includes("To: legal@partner.io\r\n"));
  assert.ok(fwdRaw.includes("Subject: Fwd: Launch timeline\r\n"));
  assert.ok(fwdRaw.includes("Please review."));
  assert.ok(fwdRaw.includes('filename="brief.pdf"'));

  assert.equal(harness.sentPayloads.length, 0);
  assert.equal(hitSendEndpoint(harness.requests), false);
});

test("gmail thread actions resolve account-scoped thread ids across accounts", async () => {
  const primary = makeSampleStore("alex@primary.dev", "rt_primary", "thr_p1");
  const secondary = makeSampleStore("ops@secondary.dev", "rt_secondary", "thr_s1");
  const { adapter, harness } = makeAdapter([primary, secondary]);

  const result = await adapter.performThreadAction({
    accountId: "ops@secondary.dev",
    externalThreadId: "gmail:ops@secondary.dev:thr_s1",
    action: "archive",
  });
  assert.equal(result.threadId, "thr_s1");
  const call = harness.requests.find((r) => r.path.endsWith("/modify"));
  assert.equal(call?.email, "ops@secondary.dev");
  assert.equal(call?.path, "/users/me/threads/thr_s1/modify");

  const scopedOnly = await adapter.performThreadAction({
    accountId: "",
    externalThreadId: "alex@primary.dev:thr_p1",
    action: "mark_unread",
  });
  assert.equal(scopedOnly.threadId, "thr_p1");
  assert.equal(harness.requests.filter((r) => r.path.endsWith("/modify")).at(-1)?.email, "alex@primary.dev");

  await assert.rejects(
    adapter.performThreadAction({ accountId: "alex@primary.dev", externalThreadId: "ops@secondary.dev:thr_s1", action: "trash" }),
    /belongs to account/,
  );
});

test("gmail Pub/Sub push webhook decodes, matches the account, and syncs incrementally", async () => {
  assert.deepEqual(decodePubSubPush(pubSubBody("ops@secondary.dev", 105)), {
    emailAddress: "ops@secondary.dev",
    historyId: "105",
    messageId: "pubsub-1",
  });
  assert.equal(decodePubSubPush({ message: { data: "!!!not-base64-json" } }), null);
  assert.equal(decodePubSubPush("not json"), null);
  assert.equal(decodePubSubPush(null), null);

  const primary = makeSampleStore("alex@primary.dev", "rt_primary", "thr_p1");
  const secondary = makeSampleStore("ops@secondary.dev", "rt_secondary", "thr_s1");
  const { adapter, harness } = makeAdapter([primary, secondary]);

  await drainSync(adapter);

  secondary.threads.get("thr_s1")!.messages.push({
    id: "msg_thr_s1_push",
    threadId: "thr_s1",
    labelIds: ["INBOX", "UNREAD"],
    historyId: "105",
    internalDate: "1730000200000",
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: "Bob <bob@vendor.io>" },
        { name: "To", value: "ops@secondary.dev" },
        { name: "Subject", value: "Re: Launch timeline" },
      ],
      body: { data: encodeBase64Url("Pushed update") },
    },
  });
  secondary.historyId = "105";
  secondary.historyLog.push({ id: "105", messagesAdded: [{ message: { id: "msg_thr_s1_push", threadId: "thr_s1" } }] });

  const events = await adapter.handleWebhook({
    channel: "gmail",
    headers: {},
    body: pubSubBody("OPS@Secondary.DEV", "105"),
  });
  const pushed = events.find((e) => e.kind === "message.upserted" && e.message.externalId === "msg_thr_s1_push");
  assert.ok(pushed && pushed.kind === "message.upserted");
  assert.equal(pushed.accountId, "ops@secondary.dev");
  assert.equal(pushed.message.text, "Pushed update");
  assert.ok(events.every((e) => e.channel === "gmail" && e.accountId === "ops@secondary.dev"));
  const historyCall = harness.requests.find((r) => r.path === "/users/me/history");
  assert.equal(historyCall?.search.get("startHistoryId"), "100");
  assert.equal(historyCall?.email, "ops@secondary.dev");
  const cursor = JSON.parse(pushed.cursor ?? "{}") as { accounts: Record<string, string> };
  assert.deepEqual(cursor.accounts, { "alex@primary.dev": "100", "ops@secondary.dev": "105" });

  const historyCalls = harness.requests.filter((r) => r.path === "/users/me/history").length;
  const replay = await adapter.handleWebhook({ channel: "gmail", headers: {}, body: pubSubBody("ops@secondary.dev", "105") });
  assert.deepEqual(replay, []);
  assert.equal(harness.requests.filter((r) => r.path === "/users/me/history").length, historyCalls);

  assert.deepEqual(
    await adapter.handleWebhook({ channel: "gmail", headers: {}, body: pubSubBody("stranger@elsewhere.io", "999") }),
    [],
  );
  assert.deepEqual(await adapter.handleWebhook({ channel: "gmail", headers: {}, body: { message: {} } }), []);
});

test("gmail Pub/Sub push without a stored cursor falls back to an initial sync for that account only", async () => {
  const primary = makeSampleStore("alex@primary.dev", "rt_primary", "thr_p1");
  const secondary = makeSampleStore("ops@secondary.dev", "rt_secondary", "thr_s1");
  const { adapter, harness } = makeAdapter([primary, secondary]);

  const events = await adapter.handleWebhook({
    channel: "gmail",
    headers: {},
    body: JSON.stringify(pubSubBody("alex@primary.dev", "100")),
  });
  assert.deepEqual(events.map(({ kind, accountId }) => [kind, accountId]),
    [["history.lost", "alex@primary.dev"], ["history.lost", "alex@primary.dev"], ["message.upserted", "alex@primary.dev"]]);
  assert.ok(harness.requests.every((r) => r.email === "alex@primary.dev"));
});

test("gmail incremental sync skips 404 deleted threads and still advances syncCursor", async () => {
  const primary = makeSampleStore("alex@primary.dev", "rt_primary", "thr_p1");
  const secondary = makeSampleStore("ops@secondary.dev", "rt_secondary", "thr_s1");
  const { adapter, harness } = makeAdapter([primary, secondary]);

  const seeded: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(null)) {
    seeded.push(ev);
  }
  assert.ok(seeded.length > 0);
  const initialCursor = adapter.syncCursor ?? null;
  assert.ok(initialCursor);

  primary.historyId = "110";
  primary.historyLog.push({
    id: "110",
    messagesAdded: [{ message: { id: "msg_deleted_1", threadId: "thr_deleted_only" } }],
  });

  const onlyDeletedEvents: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(initialCursor)) {
    onlyDeletedEvents.push(ev);
  }
  assert.equal(onlyDeletedEvents.length, 0);
  const afterDeletedCursor = adapter.syncCursor ?? null;
  assert.ok(afterDeletedCursor);
  const parsedAfterDeleted = JSON.parse(afterDeletedCursor) as { accounts: Record<string, string> };
  assert.deepEqual(parsedAfterDeleted.accounts, {
    "alex@primary.dev": "110",
    "ops@secondary.dev": "100",
  });
  const healthAfterDeleted = await adapter.health();
  assert.equal(healthAfterDeleted.status, "connected");
  assert.equal(healthAfterDeleted.lastError, null);

  const liveMsg: FakeGmailMessage = {
    id: "msg_thr_p1_2",
    threadId: "thr_p1",
    labelIds: ["INBOX", "UNREAD"],
    historyId: "120",
    internalDate: "1730000120000",
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: "Alice <alice@client.example>" },
        { name: "To", value: "alex@primary.dev" },
        { name: "Subject", value: "Re: Project update" },
      ],
      body: { data: encodeBase64Url("Still here after deleted thread.") },
    },
  };
  primary.threads.get("thr_p1")!.messages.push(liveMsg);
  primary.historyId = "120";
  primary.historyLog.push({
    id: "120",
    messagesAdded: [
      { message: { id: "msg_deleted_2", threadId: "thr_deleted_mixed" } },
      { message: { id: liveMsg.id, threadId: "thr_p1" } },
    ],
  });

  const mixedEvents: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(afterDeletedCursor)) {
    mixedEvents.push(ev);
  }
  assert.ok(
    mixedEvents.some((e) => e.kind === "message.upserted" && e.message.externalId === "msg_thr_p1_2"),
  );
  const parsedAfterMixed = JSON.parse(adapter.syncCursor ?? "{}") as {
    accounts: Record<string, string>;
  };
  assert.equal(parsedAfterMixed.accounts["alex@primary.dev"], "120");
  const primaryHistoryCalls = harness.requests.filter(
    (r) => r.email === "alex@primary.dev" && r.path === "/users/me/history",
  );
  assert.equal(primaryHistoryCalls[primaryHistoryCalls.length - 1]?.search.get("startHistoryId"), "110");
  assert.equal(
    harness.requests.filter((r) => r.path === "/users/me/threads/thr_deleted_only").length,
    1,
  );
});

test("gmail initial sync skips a thread that disappears with 404 between list and fetch", async () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_keep");
  store.threads.set("thr_vanished", {
    id: "thr_vanished",
    historyId: "101",
    messages: [],
  });
  const harness = createFakeGmailHarness([store]);
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/users/me/threads/thr_vanished")) {
      return new Response(JSON.stringify({ error: { code: 404, message: "Not Found" } }), {
        status: 404,
      });
    }
    return harness.fetchImpl(input, init);
  };
  const adapter = new GmailAdapter({
    accounts: [{ email: store.email, clientId: "cid", refreshToken: store.refreshToken }],
    apiBaseUrl: "https://gmail.fake/gmail/v1",
    tokenEndpoint: "https://oauth2.fake/token",
    fetchImpl,
  });

  const events: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(null)) {
    events.push(ev);
  }
  assert.deepEqual(events.map((ev) => ev.kind === "message.upserted" ? ev.thread.externalId : ev.kind), ["history.lost", "history.lost", "thr_keep"]);
  const parsed = JSON.parse(adapter.syncCursor ?? "{}") as { accounts: Record<string, string> };
  assert.equal(parsed.accounts["alex@primary.dev"], "100");
});

test("gmail incremental sync still throws and retains cursor on non-404 thread fetch errors", async () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_p1");
  const harness = createFakeGmailHarness([store]);
  let failWith500 = false;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (failWith500 && url.includes("/users/me/threads/thr_p1")) {
      return new Response(JSON.stringify({ error: { code: 500, message: "Backend Error" } }), {
        status: 500,
      });
    }
    return harness.fetchImpl(input, init);
  };
  const adapter = new GmailAdapter({
    accounts: [{ email: store.email, clientId: "cid", refreshToken: store.refreshToken }],
    apiBaseUrl: "https://gmail.fake/gmail/v1",
    tokenEndpoint: "https://oauth2.fake/token",
    fetchImpl,
  });

  const seeded: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(null)) {
    seeded.push(ev);
  }
  assert.ok(seeded.length > 0);
  const initialCursor = adapter.syncCursor ?? null;
  assert.ok(initialCursor);

  store.historyId = "115";
  store.historyLog.push({
    id: "115",
    messagesAdded: [{ message: { id: "msg_transient", threadId: "thr_p1" } }],
  });
  failWith500 = true;

  await assert.rejects(async () => {
    const failedEvents: InboundEvent[] = [];
    for await (const ev of adapter.syncSince(initialCursor)) {
      failedEvents.push(ev);
    }
    return failedEvents;
  }, /HTTP 500/);

  const parsed = JSON.parse(adapter.syncCursor ?? "{}") as { accounts: Record<string, string> };
  assert.equal(parsed.accounts["alex@primary.dev"], "100");
});

test("gmail HTML-to-text drops head, style, script, comments and keeps document structure", () => {
  const html = [
    "<!DOCTYPE html><html><head><title>Promo</title><style>.x{color:red}</style></head><body>",
    "<!-- tracking comment <a href=\"https://example.com/hidden\">x</a> -->",
    '<div style="display:none;max-height:0;overflow:hidden">Hidden preview text&nbsp;&zwnj;&nbsp;&#847;</div>',
    "<h1>Weekly Update</h1>",
    "<p>Hello there,</p>",
    '<p>Read the <a href="https://example.com/post?a=1&amp;b=2">full post</a> today.</p>',
    "<ul><li>First item</li><li>Second item</li></ul>",
    "<hr>",
    "<p>Footer &copy; 2026</p>",
    "<script>alert(1)</script>",
    "</body></html>",
  ].join("\n");
  assert.equal(
    stripHtmlToText(html),
    [
      "Weekly Update",
      "",
      "Hello there,",
      "",
      "Read the [full post](https://example.com/post?a=1&b=2) today.",
      "",
      "- First item",
      "- Second item",
      "",
      "---",
      "",
      "Footer © 2026",
    ].join("\n"),
  );
});

test("gmail HTML-to-text removes every hidden preheader style but keeps visible content", () => {
  const html = [
    '<div style="visibility:hidden">v-hidden</div>',
    "<span style='opacity:0'>o-zero</span>",
    '<div style="max-height:0px; overflow:hidden;">mh-zero</div>',
    '<div style="mso-hide:all">mso</div>',
    '<div style="DISPLAY: NONE !important"><div>nested</div><span>child</span></div>',
    '<img src="https://example.com/pixel.gif" style="display:none">',
    '<div style="max-height:0">visible-no-overflow</div>',
    '<div style="display:none;display:block">overridden-visible</div>',
    '<div style="opacity:0.5">half-opacity</div>',
    '<div data-style="display:none">data-attr-visible</div>',
    "<p>Body copy</p>",
  ].join("");
  assert.equal(
    stripHtmlToText(html),
    "visible-no-overflow\noverridden-visible\nhalf-opacity\ndata-attr-visible\n\nBody copy",
  );
  assert.equal(stripHtmlToText('<div style="display:none">unclosed hidden'), "unclosed hidden");
});

test("gmail HTML-to-text renders safe links as markdown and never emits empty brackets", () => {
  const html =
    '<p><a href="https://example.com/a">Open</a> | ' +
    '<a href="mailto:team@example.com">team@example.com</a> | ' +
    '<a href="mailto:team@example.com?subject=Hi">Write to us</a> | ' +
    '<a href="https://example.com/b">https://example.com/b</a> | ' +
    '<a href="https://example.com/logo"><img src="https://example.com/logo.png" alt="Example Logo"></a>' +
    '<a href="https://example.com/empty">  </a> | ' +
    '<a href="javascript:alert(1)">Bad link</a> | ' +
    '<a href="/relative">Relative</a> | ' +
    "<a>No href</a> | " +
    '<a href="https://example.com/q?x=(1)">Paren [x]</a> | ' +
    '<a href="https://example.com/c" class="btn"><span>Shop</span> <b>now</b></a></p>';
  assert.equal(
    stripHtmlToText(html),
    "[Open](https://example.com/a) | team@example.com | " +
      "[Write to us](mailto:team@example.com?subject=Hi) | https://example.com/b | | " +
      "Bad link | Relative | No href | [Paren \\[x\\]](https://example.com/q?x=%281%29) | " +
      "[Shop now](https://example.com/c)",
  );
  assert.ok(!stripHtmlToText(html).includes("[]("));
});

test("gmail HTML-to-text dedupes adjacent identical links that differ only by trailing punctuation", () => {
  const html =
    '<p><a href="https://example.com/view">View online</a> <a href="https://example.com/view">View online.</a></p>' +
    '<div><a href="https://example.com/shop">Shop now</a></div><div><a href="https://example.com/shop">Shop now</a>!</div>' +
    '<p><a href="https://example.com/x">Same</a> <a href="https://example.com/y">Same</a></p>' +
    '<p><a href="https://example.com/z">Again</a> and <a href="https://example.com/z">Again</a></p>';
  assert.equal(
    stripHtmlToText(html),
    [
      "[View online](https://example.com/view)",
      "",
      "[Shop now](https://example.com/shop)!",
      "",
      "[Same](https://example.com/x) [Same](https://example.com/y)",
      "",
      "[Again](https://example.com/z) and [Again](https://example.com/z)",
    ].join("\n"),
  );
});

test("gmail HTML-to-text prefixes blockquotes and separates headings", () => {
  const html =
    "<div>Sounds good.</div><div><br></div><div>On Mon, Sample Sender wrote:</div>" +
    '<blockquote class="gmail_quote"><div>Original line one</div><div>Original line two</div>' +
    "<blockquote><div>Deeper</div></blockquote></blockquote><div>After quote</div>";
  assert.equal(
    stripHtmlToText(html),
    [
      "Sounds good.",
      "",
      "On Mon, Sample Sender wrote:",
      "> Original line one",
      "> Original line two",
      "> > Deeper",
      "",
      "After quote",
    ].join("\n"),
  );
  assert.equal(
    stripHtmlToText("<h2>Title</h2>Body text<h3>Sub</h3><div>x</div><h4>Minor</h4>y"),
    "Title\n\nBody text\n\nSub\n\nx\nMinor\ny",
  );
  assert.equal(stripHtmlToText("<pre>line a\nline b</pre>after"), "line a\nline b\nafter");
});

test("gmail HTML-to-text decodes common email entities and survives bad code points", () => {
  assert.equal(
    stripHtmlToText(
      "<p>&lsquo;a&rsquo; &ldquo;b&rdquo; &copy; &reg; &trade; &bull; &middot; &laquo;c&raquo; " +
        "2&times;3 20&deg; &#X41;&#x42; &#99999999; &unknown; &lt;b&gt;</p>",
    ),
    "\u2018a\u2019 \u201cb\u201d © ® ™ • · «c» 2×3 20° AB &#99999999; &unknown; <b>",
  );
  assert.equal(stripHtmlToText("a&shy;b&zwnj;c&zwj;d"), "abcd");
  assert.equal(stripHtmlToText("a\uE0000\uE001b &#xE000;c"), "a0b c");
});

test("gmail HTML-to-text strips invisible spacers but keeps emoji ZWJ sequences and script joiners", () => {
  const coder = "\u{1F469}\u200d\u{1F4BB}";
  const family = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}";
  const fire = "\u2764\ufe0f\u200d\u{1F525}";
  const persian = "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645";
  const html =
    "<p>Your code is ready&nbsp;&zwnj;&nbsp;&#847;&nbsp;&zwnj;&nbsp;&#847;</p>" +
    "<p>Line\u200b two\ufeff</p>" +
    `<p>Hi ${coder} and ${family} plus ${fire} and \u{1F44B}\u{1F3FD}&zwj;x</p>` +
    `<p>Word: ${persian}</p>`;
  assert.equal(
    stripHtmlToText(html),
    `Your code is ready\n\nLine two\n\nHi ${coder} and ${family} plus ${fire} and \u{1F44B}\u{1F3FD}x\n\nWord: ${persian}`,
  );
});

test("gmail plain-text bodies drop preheader spacer runs without touching normal text", () => {
  const plain =
    "Your weekly summary\u034f \u00ad \u034f \u00ad \u034f \u00ad\n" +
    "\u034f \u00ad \u034f\n\n" +
    "Hello,\r\nYour report is ready.\u200b\nexam\u00adple word\u200b\u00a0next\n" +
    "Team \u{1F469}\u200d\u{1F4BB}";
  const decoded = decodeGmailPayload(
    {
      mimeType: "multipart/alternative",
      parts: [
        { partId: "0", mimeType: "text/plain", body: { data: encodeBase64Url(plain) } },
        { partId: "1", mimeType: "text/html", body: { data: encodeBase64Url("<p>ignored</p>") } },
      ],
    },
    "m_spacers",
  );
  assert.equal(
    decoded.text,
    "Your weekly summary\n\nHello,\nYour report is ready.\nexample word next\nTeam \u{1F469}\u200d\u{1F4BB}",
  );
  const untouched = "  indented\n\n\n\nkept   spacing";
  assert.equal(stripInvisibleSpacers(untouched), untouched);
});

function decodeAlternative(plain: string, html: string): string {
  return decodeGmailPayload(
    {
      mimeType: "multipart/alternative",
      parts: [
        { partId: "0", mimeType: "text/plain", body: { data: encodeBase64Url(plain) } },
        { partId: "1", mimeType: "text/html", body: { data: encodeBase64Url(html) } },
      ],
    },
    "m_alt",
  ).text;
}

const LONG_TRACKING_URL = `https://click.example.com/ls/click?upn=${"aB3".repeat(60)}`;

test("gmail decode prefers cleaned HTML when the plain part is tracking-URL noise", () => {
  const html = `<h1>Spring sale</h1><p>Save on every plan this week.</p><p><a href="${LONG_TRACKING_URL}">Shop now</a></p>`;
  const clean = `Spring sale\n\nSave on every plan this week.\n\n[Shop now](${LONG_TRACKING_URL})`;
  for (const plain of [
    `Spring sale\n\nSave on every plan this week.\n\nShop now [${LONG_TRACKING_URL}]`,
    "[image: Logo]\n==========\nSpring sale\n==========\nSave on every plan this week.\nShop now",
    "[cid:logo.png@01DA]\n-----------\nSpring sale\nSave on every plan this week.\nShop now",
    `Spring sale\nSave on every plan this week.\n${"Shop now <https://example.com/s>\n".repeat(4)}`,
  ]) {
    assert.equal(decodeAlternative(plain, html), clean, plain.slice(0, 40));
  }
});

test("gmail decode keeps human plain text and never drops words for a thin HTML part", () => {
  const human = "Hi Bob,\n\nThe doc is at https://example.com/doc.\n\n-----\nAlice";
  assert.equal(decodeAlternative(human, "<p>Hi Bob, the doc is <a href='https://example.com/doc'>here</a></p>"), human);
  const noisy = `The full report text lives only in this part [${LONG_TRACKING_URL}]`;
  assert.equal(decodeAlternative(noisy, "<p>ignored</p>"), noisy);
});

test("gmail HTML-to-text drops Outlook conditionals, tracking pixels and empty anchors", () => {
  const html =
    "<!--[if mso]><!-- inner --><p>Outlook only</p><![endif]-->" +
    "<!--[if !mso]><!--><p>Visible</p><!--<![endif]-->" +
    "<xml><o:PixelsPerInch>96</o:PixelsPerInch></xml>" +
    '<img src="https://t.example.com/o.gif" width="1" height="1" alt="pixel"><img src="https://t.example.com/p" width="0">' +
    '<a href="https://example.com/x"><img src="https://example.com/x.png" height="1"></a><a href="https://example.com/y">&nbsp;</a>' +
    "<div><br></div><div><br></div><div><br></div><p>End</p>";
  assert.equal(stripHtmlToText(html), "Visible\n\nEnd");
});

test("gmail opens a new conversation for an address and returns the id Gmail gave it", async () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_old");
  const { adapter, harness: { sentPayloads } } = makeAdapter([store]);
  const sent = await adapter.send({
    clientRequestId: "00000000-0000-4000-8000-000000000050", accountId: store.email,
    externalThreadId: "new@person.example", subject: "Hello", text: "First message", isGroup: false,
  });
  assert.deepEqual([sent.outcome, sent.externalThreadId], ["sent", "thr_new_1"]);
  assert.deepEqual(sent.recipientIds, ["new@person.example"]);
  assert.equal(sentPayloads[0]?.threadId, undefined);
  assert.match(sentPayloads[0]?.decodedRfc2822 ?? "", /^To: new@person\.example\r?$/m);
  const reply = await adapter.send({
    clientRequestId: "00000000-0000-4000-8000-000000000051", accountId: store.email,
    externalThreadId: "thr_old", text: "A reply", isGroup: false,
  });
  assert.equal(reply.externalThreadId, undefined);
});

test("gmail reports when an email becomes or stops being a draft, trash or spam, before the emails it read again", async () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_labels");
  const { adapter, harness } = makeAdapter([store]);
  await drainSync(adapter);
  const message = { id: "msg_thr_labels_1", threadId: "thr_labels" };
  const other = { id: "msg_elsewhere", threadId: "thr_elsewhere" };
  store.historyLog.push(
    { id: "101", labelsAdded: [{ message, labelIds: ["TRASH", "Label_7"] }, { message: other, labelIds: ["STARRED"] }] },
    { id: "102", labelsRemoved: [{ message, labelIds: ["TRASH"] }, { message: other, labelIds: ["UNREAD"] }] },
    { id: "103", labelsAdded: [{ message: other, labelIds: ["SPAM"] }] },
    { id: "104", messagesAdded: [{ message }] },
  );
  store.historyId = "104";
  harness.requests.length = 0;
  const events: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(JSON.stringify({ v: 1, accounts: { [store.email]: "100" } }))) events.push(ev);

  const changes = events.flatMap((ev) => ev.kind === "message.labels"
    ? [[ev.externalThreadId, ev.externalMessageId, ev.added ?? [], ev.removed ?? []]] : []);
  assert.deepEqual(changes, [
    ["thr_labels", message.id, ["TRASH"], []], ["thr_labels", message.id, [], ["TRASH"]], ["thr_elsewhere", other.id, ["SPAM"], []],
  ]);
  // The email as it is now has the last word.
  assert.equal(events.at(-1)?.kind, "message.upserted");
  assert.deepEqual(harness.requests.find(({ path }) => path === "/users/me/history")!.search.getAll("historyTypes"),
    ["messageAdded", "messageDeleted", "labelAdded", "labelRemoved"]);
  assert.ok(!harness.requests.some(({ path }) => path.includes("thr_elsewhere")), "a changed label must not import the conversation");
});

test("gmail says that changes were missed when the history is too old, at once and again when it knows where to go on", async () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_gap");
  const { adapter, harness } = makeAdapter([store]);
  store.oldestHistoryId = "90";
  store.historyId = "200";
  const kinds: string[] = [];
  const paths: string[] = [];
  for await (const ev of adapter.syncSince(JSON.stringify({ v: 1, accounts: { [store.email]: "50" } }))) {
    kinds.push(`${ev.kind} ${ev.accountId}`);
    paths.push(harness.requests.at(-1)!.path);
  }
  assert.deepEqual(kinds, [`history.lost ${store.email}`, `history.lost ${store.email}`, `message.upserted ${store.email}`]);
  assert.deepEqual(paths.slice(0, 2), ["/users/me/history", "/users/me/profile"]);
  assert.equal(JSON.parse(adapter.syncCursor!).accounts[store.email], "200");

  const later: InboundEvent[] = [];
  for await (const ev of adapter.syncSince(adapter.syncCursor!)) later.push(ev);
  assert.deepEqual(later, [], "a history that is complete reports no gap");
});

/** Gmail that no longer has the changes since 50, and does not answer the requests that `isDown` names. */
function makeGapAdapter(isDown: (path: string) => boolean) {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_one");
  store.threads.set("thr_two", { ...makeSampleStore(store.email, "rt_primary", "thr_two").threads.get("thr_two")! });
  store.oldestHistoryId = "90";
  store.historyId = "200";
  const harness = createFakeGmailHarness([store]);
  const adapter = new GmailAdapter({
    accounts: [{ email: store.email, clientId: "cid", refreshToken: store.refreshToken }],
    apiBaseUrl: "https://gmail.fake/gmail/v1",
    tokenEndpoint: "https://oauth2.fake/token",
    fetchImpl: async (input, init) => isDown(new URL(input instanceof Request ? input.url : input).pathname)
      ? new Response("{}", { status: 503 }) : harness.fetchImpl(input, init),
  });
  return { store, adapter, harness, cursor: JSON.stringify({ v: 1, accounts: { [store.email]: "50" } }) };
}

test("gmail says that changes were missed also when it cannot find out where to go on", async () => {
  const { adapter, cursor } = makeGapAdapter((path) => path.endsWith("/profile"));
  const kinds: string[] = [];
  await assert.rejects(async () => {
    for await (const ev of adapter.syncSince(cursor)) kinds.push(ev.kind);
  });
  assert.deepEqual(kinds, ["history.lost"]);
});

test("a gmail push that fails halfway loses nothing, and the next one starts from the same place", async () => {
  let isDown = true;
  const { store, adapter, harness, cursor } = makeGapAdapter((path) => isDown && path.endsWith("/profile"));
  // The hub gives the adapter its cursor with a sync.
  await assert.rejects(async () => {
    for await (const ev of adapter.syncSince(cursor)) assert.equal(ev.kind, "history.lost");
  });
  isDown = false;
  const fail = store.threads.get("thr_two")!;
  Object.defineProperty(fail, "messages", { configurable: true, get: () => { throw new Error("Gmail stopped halfway"); } });
  const push = () => adapter.handleWebhook({ channel: "gmail", headers: {}, body: pubSubBody(store.email, "200") });
  await assert.rejects(push());
  Object.defineProperty(fail, "messages", { value: [] });
  harness.requests.length = 0;
  const events = await push();
  assert.equal(harness.requests.find(({ path }) => path === "/users/me/history")?.search.get("startHistoryId"), "50");
  assert.deepEqual(events.map(({ kind }) => kind), ["history.lost", "history.lost", "message.upserted"]);
  assert.deepEqual(await push(), [], "a push that worked moves on");
});

test("gmail stores who a plain reply to each email goes to, with the name and the exact address", async () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_who");
  const add = (id: string, headers: { name: string; value: string }[]) => store.threads.get("thr_who")!.messages.push({
    id, threadId: "thr_who", internalDate: "1730000100000",
    payload: { mimeType: "text/plain", headers, body: { data: encodeBase64Url("Hi") } },
  });
  const from = { name: "From", value: "Alice Client <alice@client.example>" };
  add("elsewhere", [from, { name: "Reply-To", value: "\"Support, Tickets\" <Tickets@client.example>" }]);
  add("two", [from, { name: "Reply-To", value: "alice@client.example, Bob <bob@client.example>" }]);
  add("back-to-me", [from, { name: "Reply-To", value: "Alex <ALEX@primary.dev>" }, { name: "To", value: "Bob <bob@client.example>" }]);
  add("bare", [from, { name: "Reply-To", value: "help@client.example" }]);
  const { adapter } = makeAdapter([store]);
  const { messages } = await adapter.fetchThreadHistory("thr_who", { accountId: store.email });
  assert.deepEqual(Object.fromEntries(messages.map(({ externalId, extra }) => [externalId, extra?.replyTo])), {
    msg_thr_who_1: [{ name: "Alice Client", email: "alice@client.example" }],
    elsewhere: [{ name: "Support, Tickets", email: "tickets@client.example" }],
    two: [{ name: "Alice Client", email: "alice@client.example" }, { name: "Bob", email: "bob@client.example" }],
    "back-to-me": [],
    bare: [{ name: null, email: "help@client.example" }],
  });
});

test("gmail sends a reply with an expected recipient to that one address, or not at all", async () => {
  const store = makeSampleStore("alex@primary.dev", "rt_primary", "thr_expect");
  addGroupMessage(store, "thr_expect");
  store.threads.get("thr_expect")!.messages.push({
    id: "two", threadId: "thr_expect", internalDate: "1730000200000",
    payload: {
      mimeType: "text/plain", body: { data: encodeBase64Url("Hi") },
      headers: [{ name: "From", value: "alice@client.example" }, { name: "Reply-To", value: "alice@client.example, bob@client.example" }],
    },
  });
  const { adapter, harness } = makeAdapter([store]);
  let n = 100;
  const reply = (over: object) => adapter.send({
    clientRequestId: `00000000-0000-4000-8000-000000000${n += 1}`, accountId: store.email, externalThreadId: "thr_expect",
    text: "Friday works.", isGroup: false, replyMode: "reply", replyToExternalId: "msg_thr_expect_2",
    expectedRecipient: "alice@client.example", ...over,
  });
  for (const [why, over] of Object.entries({
    "someone else": { expectedRecipient: "bob@client.example" },
    "an empty address": { expectedRecipient: "" },
    "two recipients": { replyToExternalId: "two" },
    "reply all": { replyMode: "reply_all" },
    "forward": { replyMode: "forward_draft" },
    "a copy": { cc: ["carol@client.example"] },
    "no named email": { replyToExternalId: null },
    "a new conversation": { externalThreadId: "alice@client.example" },
  })) {
    const refused = await reply(over);
    assert.equal(refused.outcome, "failed_before_send", why);
    assert.match(refused.error ?? "", /alice@client\.example|expected recipient/i, why);
  }
  const answered = store.threads.get("thr_expect")!.messages.find(({ id }) => id === "msg_thr_expect_2")!;
  for (const label of ["DRAFT", "TRASH", "SPAM"]) {
    Object.assign(answered, { labelIds: ["INBOX", label] });
    const refused = await reply({});
    assert.deepEqual([refused.outcome, /draft or in the trash or spam/.test(refused.error ?? "")], ["failed_before_send", true], label);
  }
  Object.assign(answered, { labelIds: ["INBOX"] });
  assert.deepEqual([harness.sentPayloads.length, harness.drafts.length], [0, 0]);

  assert.equal((await reply({ expectedRecipient: "Alice@client.example" })).outcome, "sent");
  const mail = harness.sentPayloads[0]!.decodedRfc2822;
  assert.match(mail, /^To: alice@client\.example\r?$/m);
  assert.doesNotMatch(mail, /^(?:cc|bcc):/im);
});
