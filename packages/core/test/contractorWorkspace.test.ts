import assert from "node:assert/strict";
import { request } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { createContractorServer } from "../src/index.ts";
import {
  FLOOR, KIM, NOW, PUBLIC_URL, SAM, builtPage, database, fetchImpl, file, person, receive, setup, snapshot,
} from "./contractorHelpers.ts";

const MARKER = "zq-hidden-marker";
const NOT_FOUND = { code: "not_found", message: "Not found" };

type Json = Record<string, unknown>;

test("nothing of one person can be reached by the other, through any route or MCP tool", async (t) => {
  const { hub, share, raw, saveDraft, rpc, callTool, sameOrigin, sent } = await setup(t);
  const seed = async (room: string, who: Record<string, string>, id: string) => {
    const { threadId, messageId } = receive(hub, room, { text: `${room} words`, attachments: [file(`${room}-file`)] });
    share(person(id, [threadId]));
    const draftId = String((await saveDraft(threadId, { text: `${room} reply`, clientRequestId: crypto.randomUUID() }, who)).body.draft.id);
    const uploaded = await callTool("comms_upload_file", { threadId, name: `${room}.txt`, contentBase64: "eA==" }, who);
    return { room, who, threadId, messageId, draftId, fileId: String(uploaded.value.file.id) };
  };
  const [ana, cal] = [await seed("ana", SAM, "sam"), await seed("cal", KIM, "kim")];
  type Side = typeof ana;

  // Withdrawing comes last, because it changes the draft.
  const requests = ({ threadId, messageId, draftId }: Side): readonly (readonly [route: string, body?: object])[] => [
    [`GET /api/threads/${threadId}/messages`], [`GET /api/attachments/${messageId}.0`],
    [`POST /api/threads/${threadId}/read`, { messageId }],
    [`POST /api/threads/${threadId}/files`, {}],
    [`POST /api/threads/${threadId}/drafts`, { text: "Mine", clientRequestId: crypto.randomUUID() }], [`DELETE /api/drafts/${draftId}`],
  ];
  const tools = ({ threadId, draftId }: Side): Readonly<Record<string, Json>> => ({
    comms_read_thread: { threadId },
    comms_save_draft: { threadId, text: "Mine", clientRequestId: crypto.randomUUID() },
    comms_list_files: { threadId },
    comms_upload_file: { threadId, name: "mine.txt", contentBase64: "eA==" },
    comms_withdraw_draft: { draftId },
  });
  const lists = ({ room }: Side) => ({
    routes: ["/api/me", "/api/threads", "/api/drafts", `/api/search?q=${room}`, "/api/search?q=words"],
    tools: { comms_list_threads: {}, comms_list_drafts: {}, comms_search: { query: "words" } } as Readonly<Record<string, Json>>,
  });
  const offered = (await rpc("tools/list")).body.result.tools.map((tool: Json) => tool.name);
  assert.deepEqual(new Set(offered), new Set([...Object.keys(tools(ana)), ...Object.keys(lists(ana).tools)]), "each tool needs a row here");

  const send = ([route, body]: readonly [string, object?], who: Side["who"]) => {
    const [method, path] = route.split(" ") as [string, string];
    return raw(method, path, { ...who, ...sameOrigin, "x-file-name": "mine.json" }, body && JSON.stringify(body));
  };
  for (const [me, other] of [[ana, cal], [cal, ana]] as const) {
    await send(["GET /api/me"], me.who);
    const before = snapshot(hub);
    const madeUp = { ...other, threadId: "th_none", messageId: "msg_none", draftId: "cd_none", fileId: "att_none" };
    for (const target of [other, madeUp]) {
      for (const request of requests(target)) {
        const res = await send(request, me.who);
        assert.deepEqual([res.status, JSON.parse(res.text)], [404, NOT_FOUND], request[0]);
      }
      for (const [name, args] of Object.entries(tools(target))) {
        assert.deepEqual(await callTool(name, args, me.who), { isError: true, value: NOT_FOUND }, name);
      }
      for (const fileId of [target.fileId, `${target.messageId}.0`]) {
        const { value } = await callTool("comms_save_draft", { ...tools(me).comms_save_draft, fileIds: [fileId] }, me.who);
        assert.equal(value.code, "file_not_found", fileId);
      }
    }
    assert.equal(snapshot(hub), before);

    const own = lists(other);
    const texts = await Promise.all([
      ...own.routes.map(async (path) => {
        const { status, text } = await send([`GET ${path}`], me.who);
        assert.equal(status, 200, path);
        return text;
      }),
      ...Object.entries(own.tools).map(async ([name, args]) => {
        const { isError, value } = await callTool(name, args, me.who);
        assert.equal(isError, false, name);
        return JSON.stringify(value);
      }),
    ]);
    // All but their name and the search for the other room's word show their own conversation.
    assert.equal(texts.filter((text) => text.includes(me.threadId)).length, texts.length - 2);
    for (const hidden of [other.room, other.threadId, other.messageId, other.draftId, other.fileId]) assert.ok(!texts.join().includes(hidden), hidden);
  }
  // The same calls work with their own ids, so the answers above come from the access check.
  for (const me of [ana, cal]) {
    for (const [name, args] of Object.entries(tools(me))) assert.equal((await callTool(name, args, me.who)).isError, false, name);
    const { draft } = (await callTool("comms_save_draft", tools(me).comms_save_draft, me.who)).value;
    for (const request of requests({ ...me, draftId: draft.id })) assert.ok((await send(request, me.who)).status < 300, request[0]);
  }
  assert.deepEqual(sent, []);
});

test("search finds only what the person can read, and never confirms something that is hidden", async (t) => {
  const { hub, share, get, callTool } = await setup(t);
  const chat = (text: string, over: object = {}, room = "ana") => receive(hub, room, { text, ...over }).threadId;
  const ana = chat("Call @15550100077 about the invoice", { ts: NOW - 5, senderId: "15550100088@s.whatsapp.net", subject: MARKER });
  chat("invoice from before", { ts: FLOOR, externalId: "old" });
  chat("> <@ana:example.test> invoice quoted\n\nYes", { replyTo: { id: "old" }, ts: NOW - 4 });
  chat("Voice note", { ts: NOW - 3, attachments: [file("note", { name: "invoice.ogg", transcript: "The café opens at nine" })] });
  hub.store.markMessageDeletedById(receive(hub, "ana", { text: "invoice deleted", ts: NOW - 2 }).messageId);
  const slack = receive(hub, "team", {
    text: "Ask <@U012ABCDE> in <#C0123ABCD>, see <https://acme.slack.com/archives/C0123ABCD/p1700000000000100|this> invoice", ts: NOW - 1,
  }, { channel: "slack" }).threadId;
  const undated = receive(hub, "mac", { text: "invoice without a date", extra: {} }, { channel: "imessage" }).threadId;
  const mail = receive(hub, "mail", { text: "invoice by mail" }, { channel: "gmail" }).threadId;
  chat("invoice of someone else", {}, "ben");
  share(person("sam", [ana, slack, undated, mail]), person("kim", [slack]));

  const search = async (q: string, more = "", who = SAM) =>
    (await get(`/api/search?q=${encodeURIComponent(q)}${more}`, who)).body.hits.map((hit: Json) => [hit.threadId, hit.snippet]);
  const [fromAna, fromSlack] = [[ana, "Call @someone about the invoice"], [slack, "Ask @someone in #channel, see this (https://acme.slack.com) invoice"]];
  assert.deepEqual(await search("invoice"), [fromSlack, fromAna], "newest first, without the hidden ones");
  assert.deepEqual((await callTool("comms_search", { query: "invoice" })).value, (await get("/api/search?q=invoice")).body);
  assert.deepEqual(await search("INVOICE call"), [fromAna]);
  assert.deepEqual(await search("invoice", "&channel=slack"), [fromSlack]);
  assert.deepEqual(await search("invoice", "&limit=1"), [fromSlack]);
  assert.deepEqual(await search("invoice", "", KIM), [fromSlack]);
  assert.deepEqual(await search("cafe nine"), [[ana, "The café opens at nine"]]);

  for (const q of [
    "15550100077", "@15550100077", "invoice 15550100077", "1555010007*", "15550100088", MARKER, "quoted", "deleted", "before", "date", "mail",
    "someone else", "U012ABCDE", "C0123ABCD", "archives", "p1700000000000100", "slack.com/archives", "opens call", "", " ", "\"", "*", "zebra OR invoice",
    "NEAR(call invoice)", "text:invoice", "-invoice zebra",
  ]) assert.deepEqual(await search(q), [], q);
  for (const channel of ["gmail", "imessage", "nothing"]) assert.deepEqual(await search("invoice", `&channel=${channel}`), [], channel);
  assert.equal((await get(`/api/search?q=${"x".repeat(201)}`)).status, 400);
});

test("a search result names the message it came from and cuts a long one around the match", async (t) => {
  const { hub, share, get } = await setup(t);
  const { threadId, messageId } = receive(hub, "ana", { text: `${"before ".repeat(60)}needle ${"after ".repeat(60)}`, ts: NOW - 1 }, { title: "Ana Lopez" });
  share(person("sam", [threadId]));
  const [{ snippet, ...hit }] = (await get("/api/search?q=needle")).body.hits;
  assert.deepEqual(hit, { threadId, threadTitle: "Ana Lopez", channel: "whatsapp", messageId, sender: "Ana Lopez", sentAt: NOW - 1 });
  assert.match(snippet, /^….*before needle after/);
  assert.ok(snippet.length <= 200, String(snippet.length));
});

test("the formatted text keeps web links and layout, and holds no id anywhere", async (t) => {
  const { hub, share, get } = await setup(t);
  const read = async (channel: string, text: string, over: object = {}) => {
    const { threadId } = receive(hub, text, { text, ...over }, { channel });
    share(person("sam", [threadId]));
    const [message] = (await get(`/api/threads/${threadId}/messages`)).body.messages;
    assert.doesNotMatch(JSON.stringify(message.formatted), /[UCSTF]012|5550100|archives|mailto|tel:|"slack:/, text);
    assert.equal(message.formatted.quoted, null);
    return message.formatted;
  };
  const kinds = (node: unknown): string[] => Array.isArray(node) ? node.flatMap(kinds)
    : node && typeof node === "object" ? Object.entries(node).flatMap(([key, value]) => (key === "kind" ? [String(value)] : kinds(value))) : [];

  const known = await read("slack", "*Hi* <@U012ABCDE>, read <https://example.test/plan|the plan>", { extra: { mentionNames: { U012ABCDE: "Ben Ortiz" } } });
  assert.deepEqual(known.blocks, [{ kind: "paragraph", children: [
    { kind: "bold", children: [{ kind: "text", text: "Hi" }] }, { kind: "text", text: " " },
    { kind: "mention", raw: "@Ben Ortiz", label: "@Ben Ortiz", mentionKind: "user" }, { kind: "text", text: ", read " },
    { kind: "link", href: "https://example.test/plan", label: "the plan", displayHost: "example.test" },
  ] }]);
  assert.equal(known.plainText, "Hi @Ben Ortiz, read the plan");

  const hidden = await read("slack", [
    "Ask <@U012ABCDE> in <#C0123ABCD>", "> quoted <@U012ABCDE>, <https://acme.slack.com/archives/C0123ABCD/p17|it>", "- <https://acme.slack.com/archives/C0123ABCD/p17|one>", "- <slack://user?id=U012ABCDE|two>",
    "<mailto:ana@example.test|Ana> or <tel:+15550100077|call>", "`<@U012ABCDE>`", "```\n<@U012ABCDE> https://acme.slack.com/archives/C0123ABCD\n```",
  ].join("\n"));
  assert.ok(!kinds(hidden.blocks).includes("link") && !kinds(hidden.blocks).includes("mention"), JSON.stringify(hidden.blocks));
  assert.ok(hidden.plainText.includes("Ask @someone in #channel") && hidden.plainText.includes("https://acme.slack.com"), hidden.plainText);

  for (const channel of ["whatsapp", "imessage", "upwork"]) {
    const { blocks, plainText } = await read(channel, "See https://example.test/a and https://acme.slack.com/archives/C0123ABCD", { extra: { dated: true } });
    assert.deepEqual(kinds(blocks).filter((kind) => kind === "link"), ["link"], channel);
    assert.match(plainText, /https:\/\/acme\.slack\.com$/, channel);
  }
  assert.match((await read("whatsapp", "Ask @15550100077")).plainText, /^Ask @someone$/);

  // Formatting can cut an id in two, so that neither part looks like one.
  for (const [channel, text, shown] of [["whatsapp", "Ask @*15550100077*", "Ask @someone"], ["slack", "In #*C0123ABCD*", "In #channel"]] as const) {
    const { threadId } = receive(hub, text, { text }, { channel });
    share(person("sam", [threadId]));
    const [message] = (await get(`/api/threads/${threadId}/messages`)).body.messages;
    assert.deepEqual([message.text, message.formatted], [shown, null]);
  }
});

test("needs a reply, the triage and the unread count come only from messages the person can see", async (t) => {
  const { hub, clock, share, get, raw, sameOrigin, saveDraft } = await setup(t);
  const { threadId: ana, messageId: hiddenId } = receive(hub, "ana", { text: "Hidden", ts: FLOOR });
  const { threadId: ben } = receive(hub, "ben", { text: "Before it was shared", ts: NOW - 1 });
  share(person("sam", [ana, ben]), person("kim", [ana, ben]));
  const db = database(hub);
  const shown = async (threadId: string, who = SAM) => {
    const thread = (await get("/api/threads", who)).body.threads.find(({ id }: Json) => id === threadId);
    return { needsReply: thread.needsReply, decision: thread.decision, unread: thread.unreadCount };
  };
  const triage = (evaluated: string, needsReply = 1) => {
    db.prepare("UPDATE threads SET needs_reply = ? WHERE id = ?").run(needsReply, ana);
    db.prepare("UPDATE thread_decisions SET evaluated_message_id = ?, action = 'reply_now', priority = 3, reason = ? WHERE thread_id = ?")
      .run(evaluated, MARKER, ana);
  };
  triage(hiddenId);
  assert.deepEqual(await shown(ana), { needsReply: false, decision: null, unread: 0 });
  assert.equal((await shown(ben)).unread, 0, "messages from before it was shared are not news");

  const first = receive(hub, "ana", { text: "One", ts: NOW + 1 });
  const second = receive(hub, "ana", { text: "Two", ts: NOW + 2 });
  const third = receive(hub, "ben", { text: "Three", ts: NOW + 3 });
  triage(first.messageId);
  assert.deepEqual(await shown(ana), { needsReply: true, decision: { action: "reply_now", priority: 3 }, unread: 2 });
  assert.ok(!(await get("/api/threads")).text.includes(MARKER));
  triage(first.messageId, 0);
  assert.equal((await shown(ana)).needsReply, false);
  triage(hiddenId);
  assert.equal((await shown(ana)).decision, null);

  const read = async (messageId: unknown, who = SAM, headers: Record<string, string> = sameOrigin) =>
    (await raw("POST", `/api/threads/${ana}/read`, { ...who, ...headers }, JSON.stringify({ messageId }))).status;
  assert.equal(await read(second.messageId, SAM, { "content-type": "application/json" }), 403);
  for (const id of [hiddenId, third.messageId, "msg_none", undefined, 5, [first.messageId]]) assert.equal(await read(id), 404);
  assert.equal((await shown(ana)).unread, 2);
  assert.equal(await read(first.messageId), 200);
  assert.equal((await shown(ana)).unread, 1, "a message that came in meanwhile stays unread");
  assert.equal(await read(second.messageId), 200);
  assert.equal(await read(first.messageId), 200);
  assert.deepEqual([(await shown(ana)).unread, (await shown(ben)).unread, (await shown(ana, KIM)).unread], [0, 1, 2]);
  assert.equal(hub.store.getThread(ana)?.unreadCount !== 0, true, "the owner's own count stays");

  receive(hub, "ana", { text: "Our answer", ts: NOW + 4, isFromMe: true });
  triage(first.messageId);
  assert.deepEqual([(await shown(ana)).needsReply, (await shown(ana)).unread], [false, 0], "the owner wrote last");
  const thanks = receive(hub, "ana", { text: "Thanks", ts: NOW + 5 });
  assert.equal((await shown(ana)).unread, 1);
  for (const who of [SAM, KIM]) assert.equal(await read(thanks.messageId, who), 200);
  assert.equal((await shown(ana)).unread, 0);

  receive(hub, "ana", { text: "One more", ts: NOW + 7 });
  clock.now = NOW + 10;
  share(person("sam", [ben]));
  share(person("sam", [ana, ben]));
  assert.deepEqual([(await shown(ana)).unread, (await shown(ana, KIM)).unread], [0, 1], "shared again, so counted from now");
  await saveDraft(ben, { text: "Hi", clientRequestId: crypto.randomUUID() });
  const waiting = (await get("/api/threads")).body.threads.map(({ id, waitingDraftCount }: Json) => [id, waitingDraftCount]);
  assert.deepEqual(waiting, [[ana, 0], [ben, 1]]);

  receive(hub, "ana", { text: "Before the new date", ts: NOW + 20 });
  assert.equal((await shown(ana)).unread, 1);
  share(person("sam", [ana, ben], new Date(NOW + 20).toISOString()));
  assert.equal((await shown(ana)).unread, 0);
});

test("the listener serves the built page from its own list, whatever the path looks like", async (t) => {
  const { hub, get } = await setup(t);
  const { store } = hub;
  store.addContractorPerson({ id: "sam", name: "Sam", email: "sam@example.test" }, NOW);
  const serve = async (pageDir: string) => {
    const server = createContractorServer(hub, { fetchImpl, pageDir });
    const { baseUrl } = await server.listen();
    t.after(() => server.close());
    return (path: string, method = "GET") => new Promise<{ status: number; type: unknown; cache: unknown; text: string }>((resolve, reject) => {
      const { hostname, port } = new URL(baseUrl);
      request({ hostname, port, path, method, headers: SAM, agent: false }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk) => { text += chunk; })
          .on("end", () => resolve({ status: res.statusCode!, type: res.headers["content-type"], cache: res.headers["cache-control"], text }));
      }).on("error", reject).end();
    });
  };
  const dir = builtPage(t, {
    "site/contractor.html": "the page", "site/index.html": "another page", "site/icon.svg": "<svg/>", "site/manifest.webmanifest": "{}",
    "site/assets/app-1a2b.js": "js", "site/assets/font-3c4d.woff2": "font", "site/assets/app-1a2b.js.map": MARKER, "site/.env": MARKER,
    "secret.html": MARKER, "secret.js": MARKER,
  });
  const page = await serve(join(dir, "site"));
  const immutable = "private, max-age=31536000, immutable";
  for (const [path, type, cache, text] of [
    ["/", "text/html; charset=utf-8", "no-store", "the page"], ["/?thread=1", "text/html; charset=utf-8", "no-store", "the page"],
    ["/icon.svg", "image/svg+xml", "no-store", "<svg/>"], ["/manifest.webmanifest", "application/manifest+json", "no-store", "{}"],
    ["/assets/app-1a2b.js", "text/javascript; charset=utf-8", immutable, "js"], ["/assets/font-3c4d.woff2", "font/woff2", immutable, "font"],
  ]) assert.deepEqual(await page(path!), { status: 200, type, cache, text }, path);
  for (const path of [
    "/../secret.html", "/assets/../../secret.js", "/assets/../icon.svg", "/%2e%2e/secret.html", "/..%2fsecret.html", "/assets/..%2f..%2fsecret.js",
    "/assets%2fapp-1a2b.js", "/%69con.svg", "//icon.svg", "/./icon.svg", "/assets/", "/assets", "/assets/app-1a2b.js/", "/assets/app-1a2b.js.map",
    "/.env", "/assets\\app-1a2b.js", "/icon.svg%00", join(dir, "secret.html"), `/${join(dir, "secret.html")}`,
  ]) {
    const { status, text } = await page(path);
    assert.deepEqual([status, JSON.parse(text)], [404, NOT_FOUND], path);
  }
  assert.equal((await page("/icon.svg", "POST")).status, 404);

  const warn = t.mock.method(console, "warn", () => {});
  const only = await serve(builtPage(t, { "index.html": "single page" }));
  assert.equal((await only("/")).text, "single page");
  assert.equal(warn.mock.callCount(), 0);
  const missing = await serve(join(dir, "nothing"));
  assert.equal(warn.mock.callCount(), 1);
  const { status, type, text } = await missing("/");
  assert.deepEqual([status, type, text], [503, "text/plain; charset=utf-8", "This page is not available yet."]);
  assert.equal((await missing("/api/threads")).status, 200);
  assert.equal((await get("/api/me")).body.name, "Sam");
});

test("MCP offers eight tools and nothing of the owner's, and its drafts wait for approval", async (t) => {
  const { hub, client, share, get, raw, rpc, callTool, sent, sameOrigin } = await setup(t);
  const { threadId, messageId } = receive(hub, "ana", { text: "Is *it* ready?", ts: NOW - 5 });
  share(person("sam", [threadId]), person("kim", [threadId]));

  const { result } = (await rpc("initialize", { protocolVersion: "2025-06-18" })).body;
  assert.deepEqual([result.protocolVersion, result.capabilities], ["2025-06-18", { tools: { listChanged: false } }]);
  assert.match(result.instructions, /owner approves/);
  assert.match(result.instructions, /data/);
  const { tools } = (await rpc("tools/list")).body.result;
  assert.deepEqual(tools.map((tool: Json) => tool.name), [
    "comms_list_threads", "comms_read_thread", "comms_search", "comms_save_draft", "comms_list_files", "comms_upload_file",
    "comms_list_drafts", "comms_withdraw_draft",
  ]);
  for (const method of ["resources/list", "resources/read", "prompts/list"]) {
    assert.equal((await rpc(method, { uri: "comms://digest" })).body.error.code, -32601, method);
  }
  for (const name of ["comms_send_message", "comms_prepare_message", "comms_health", "comms_mark_read"]) {
    assert.equal((await rpc("tools/call", { name, arguments: { threadId } })).body.error.code, -32602, name);
  }

  const { messages } = (await callTool("comms_read_thread", { threadId, limit: 5 })).value;
  const [onPage] = (await get(`/api/threads/${threadId}/messages`)).body.messages;
  const { formatted: _, ...plain } = onPage;
  assert.deepEqual(messages, [plain]);
  assert.deepEqual((await callTool("comms_search", { query: "ready" })).value.hits.map((hit: Json) => hit.messageId), [messageId]);
  assert.deepEqual((await callTool("comms_list_threads")).value, (await get("/api/threads")).body);

  const args = { threadId, text: "Yes, today", clientRequestId: crypto.randomUUID() };
  const { draft } = (await callTool("comms_save_draft", args)).value;
  assert.deepEqual((await callTool("comms_save_draft", args)).value.draft, draft);
  assert.deepEqual([draft.state, sent], ["waiting", []]);
  assert.deepEqual((await get("/api/drafts")).body.drafts, [draft]);
  assert.equal((await client.listContractorDrafts({ state: "pending" })).drafts[0]!.text, "Yes, today");
  assert.equal((await callTool("comms_withdraw_draft", { draftId: draft.id })).value.draft.state, "withdrawn");
  assert.deepEqual((await callTool("comms_list_drafts")).value.drafts.map((each: Json) => each.state), ["withdrawn"]);

  for (const [name, bad, code] of [
    ["comms_save_draft", { ...args, text: " " }, "invalid_text"], ["comms_save_draft", { ...args, clientRequestId: "1" }, "invalid_client_request_id"],
    ["comms_save_draft", { ...args, send: true }, "invalid_arguments"], ["comms_read_thread", {}, "not_found"],
    ["comms_read_thread", { threadId: [threadId] }, "not_found"], ["comms_withdraw_draft", { draftId: draft.id }, "draft_already_decided"],
  ] as const) {
    const { isError, value } = await callTool(name, bad);
    assert.deepEqual([isError, value.code], [true, code], `${name} ${JSON.stringify(bad)}`);
  }
  t.mock.method(console, "error", () => {});
  const failing = t.mock.method(hub.store, "listVisibleMessages", () => { throw new Error(MARKER); });
  assert.deepEqual(await callTool("comms_read_thread", { threadId }), { isError: true, value: { code: "internal_error", message: "Something went wrong" } });
  failing.mock.restore();

  for (const origin of ["https://evil.example.test", "null"]) {
    assert.equal((await rpc("tools/list", {}, { origin })).status, 403, origin);
  }
  for (const site of ["cross-site", "same-site"]) {
    assert.equal((await rpc("tools/list", {}, { "sec-fetch-site": site })).status, 403, site);
  }
  assert.equal((await rpc("tools/list", {}, sameOrigin)).status, 200);
  const stream = await raw("GET", "/mcp", SAM);
  assert.deepEqual([stream.status, stream.headers.allow], [405, "POST"]);
  assert.equal((await rpc("tools/list", {}, { "content-type": "text/plain" })).status, 415);

  assert.equal((await get("/api/me")).body.mcpUrl, `${PUBLIC_URL}/mcp`);
  await client.updateContractor("sam", { mcpEnabled: false });
  const off = await rpc("tools/list");
  assert.deepEqual([off.status, off.body.code], [403, "mcp_off"]);
  assert.deepEqual([(await get("/api/me")).body.mcpUrl, (await get("/api/threads")).status], [null, 200]);
  assert.equal((await rpc("tools/list", {}, KIM)).status, 200);
});
