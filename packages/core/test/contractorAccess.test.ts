import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createContractorServer, createHubServer, createMemoryHub, validateConfig } from "../src/index.ts";
import {
  AUDIENCE, FLOOR, KIM, NOW, PUBLIC_URL, SAM, TEAM, VISIBLE_FROM, as, database, fetchImpl, file, jwt, person, receive, setup, snapshot,
} from "./contractorHelpers.ts";

const MARKER = "zq-hidden-marker";
const NOT_FOUND = JSON.stringify({ code: "not_found", message: "Not found" });

type Json = Record<string, unknown>;

/** Every key in a response, as a path like `messages[].quote.text`. */
function keyPaths(value: unknown, at = ""): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap((item) => keyPaths(item, `${at}[]`)))];
  if (!value || typeof value !== "object") return [at];
  return Object.entries(value).flatMap(([name, inner]) => keyPaths(inner, at ? `${at}.${name}` : name));
}

test("a signed-in contractor reaches no owner route with any method, and nothing in the store changes", async (t) => {
  const { hub, share, raw, sameOrigin, sent, ownerUrl } = await setup(t);
  const { threadId, messageId } = receive(hub, "ana", { text: "Hello", attachments: [file("plan")] });
  share(person("sam", [threadId]));
  const { draft } = hub.store.addContractorDraft({
    personId: "sam", personName: "Sam", threadId, text: "Draft", textHash: "", files: [], sinceMessageId: messageId, threadHead: 1,
    clientRequestId: "6f0a1c1e-5d1c-4f7e-9b0a-0d7c6f1c2a01", createdAt: NOW,
  }, 1)!;
  const ids: Record<string, string> = {
    threadId, messageId, draftId: draft.id, attachmentId: "plan", contactId: "c1", webhookId: "whatsapp", deliveryId: "whd_sample", email: "a@b.test",
    personId: "sam",
  };
  const document = await (await fetch(`${ownerUrl}/api/openapi.json`)).json() as { paths: Record<string, Json> };
  // The contractor listener has its own server at /mcp.
  const documented = Object.keys(document.paths).filter((path) => path !== "/mcp");
  // These are served by http.ts but are not in the document.
  const undocumented = ["/api/actions", "/api/actions/sign", "/api/actions/batch"];
  assert.ok(documented.length > 30, "the document should list the owner's routes");

  // The first request also stores when Sam was here.
  assert.equal((await raw("POST", `/api/threads/${threadId}/read`, { ...SAM, ...sameOrigin }, JSON.stringify({ messageId }))).status, 200);
  const before = snapshot(hub);
  const own = new Set([
    "GET /api/threads", `GET /api/threads/${threadId}/messages`, `POST /api/threads/${threadId}/read`, "GET /api/search",
  ]);
  const body = JSON.stringify({
    threadId, messageId, draftId: draft.id, text: "Send this", textHash: "x", clientRequestId: ids.draftId, action: "archive", unread: false,
    name: "Eve", email: "eve@example.test", enabled: true, set: [{ threadId, visibleFrom: 0 }],
  });
  for (const template of [...documented, ...undocumented]) {
    const path = template.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(ids[name] ?? assert.fail(`no id for ${name}`)));
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      const res = await raw(method, path, { ...SAM, ...sameOrigin }, method === "GET" || method === "HEAD" ? undefined : body);
      if (own.has(`${method} ${path}`)) {
        assert.equal(res.status, 200, `${method} ${path}`);
        continue;
      }
      assert.equal(res.status, 404, `${method} ${path}`);
      if (method !== "HEAD") assert.equal(res.text, NOT_FOUND, `${method} ${path}`);
    }
  }
  assert.equal(snapshot(hub), before);
  assert.deepEqual(sent, []);
});

test("each person sees only their own threads, whichever way they ask", async (t) => {
  const { hub, share, raw, get } = await setup(t);
  const seed = (room: string) => receive(hub, room, { text: `${room} secret`, attachments: [file(`${room}-file`)] }, { title: `${room} chat` });
  const [ana, ben, cal] = [seed("ana"), seed("ben"), seed("cal")];
  share(person("sam", [ana.threadId, ben.threadId]), person("kim", [cal.threadId]));

  const titles = async (who: Record<string, string>) =>
    (await get("/api/threads", who)).body.threads.map((thread: Json) => thread.title).sort();
  assert.deepEqual(await titles(SAM), ["ana chat", "ben chat"]);
  assert.deepEqual(await titles(KIM), ["cal chat"]);

  const allowed = [[SAM, ana], [SAM, ben], [KIM, cal]] as const;
  for (const [who, { threadId, messageId }] of allowed) {
    assert.equal((await get(`/api/threads/${threadId}/messages`, who)).body.messages[0].id, messageId);
    const download = await raw("GET", `/api/attachments/${messageId}.0`, who);
    assert.equal(download.status, 200);
    assert.match(download.text, /^bytes of /);
  }

  const madeUp = "th_00000000-0000-4000-8000-000000000000";
  for (const [who, other, own] of [[SAM, cal, ana], [KIM, ana, cal], [KIM, ben, cal]] as const) {
    const id = other.threadId;
    const encoded = [...id].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("");
    for (const path of [
      `/api/threads/${id}/messages`, `/api/threads/${id}/messages/`, `/api/threads/${id}/messages?limit=5`,
      `/api/threads/${encoded}/messages`, `/api/threads/${id}%2Fmessages`, `/api//threads/${id}/messages`,
      `//api/threads/${id}/messages`, `/api/threads/./${id}/messages`, `/api/threads/${own.threadId}/../${id}/messages`,
      `/api/threads/${own.threadId}/messages/../../${id}/messages`, `/api/threads/${own.threadId}%2F..%2F${id}/messages`,
      `/api/attachments/${other.messageId}.0`, `/api/attachments/${other.messageId}%2E0`, `/api/attachments/./${other.messageId}.0`,
      `/api/attachments/${other.messageId}.0/`, `/api/threads/${madeUp}/messages`, "/api/attachments/msg_none.0",
    ]) {
      const res = await raw("GET", path, who);
      assert.deepEqual([res.status, res.text], [404, NOT_FOUND], path);
    }
    // A cursor from another thread gives the same answer as one that does not exist.
    const [foreign, unknown] = await Promise.all([other.messageId, "msg_none"].map((before) =>
      get(`/api/threads/${own.threadId}/messages?before=${before}`, who)));
    assert.deepEqual(foreign!.body, { messages: [], more: null, visibleFrom: FLOOR, revision: "" });
    assert.deepEqual(unknown!.body, foreign!.body);
  }
});

test("a file is served only through a message that holds it, and only as a safe type", async (t) => {
  const { hub, share, raw, get } = await setup(t);
  const { threadId, messageId } = receive(hub, "ana", { text: "", attachments: [
    file("photo", { name: "photo.png", mime: "image/png" }), file("page", { name: "page.html", mime: "text/html" }),
    file("drawing", { name: "drawing.svg", mime: "image/svg+xml" }), file("moved"),
  ] });
  const elsewhere = receive(hub, "ben", { text: "Other" });
  share(person("sam", [threadId]));
  database(hub).prepare("UPDATE attachments SET message_id = ? WHERE id = 'moved'").run(elsewhere.messageId);

  const { attachments } = (await get(`/api/threads/${threadId}/messages`)).body.messages[0];
  assert.deepEqual(attachments.map((a: Json) => a.isImage), [true, false, false, false]);
  const types = [];
  for (const { id } of attachments.slice(0, 3)) {
    const res = await raw("GET", `/api/attachments/${id}`, SAM);
    assert.match(String(res.headers["content-disposition"]), /^attachment;/);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    types.push(res.headers["content-type"]);
  }
  assert.deepEqual(types, ["image/png", "application/octet-stream", "application/octet-stream"]);
  assert.equal((await raw("GET", `/api/attachments/${messageId}.3`, SAM)).status, 404);
  assert.equal((await raw("GET", `/api/attachments/${messageId}.4`, SAM)).status, 404);

  // A file can take long to load, and access can end meanwhile.
  const read = hub.readAttachment.bind(hub);
  const [sam, moved] = [hub.store.getContractorPerson("sam")!, { ...hub.store.getContractorPerson("sam")!, email: "new@example.test" }];
  for (const [end, expected] of [
    [() => share(person("sam", [])), 404],
    [() => { share(person("sam", [threadId])); hub.store.updateContractorPerson(sam, moved, NOW); }, 401],
  ] as const) {
    share(person("sam", [threadId]));
    t.mock.method(hub, "readAttachment", async (id: string) => {
      const loaded = await read(id);
      end();
      return loaded;
    });
    assert.equal((await raw("GET", `/api/attachments/${messageId}.0`, SAM)).status, expected);
  }
});

test("an allowed thread that was merged into one that is not listed is refused, and the other way around it opens", async (t) => {
  const { hub, client, share, raw, get, saveDraft, pageDir } = await setup(t, {
    onSend: () => ({ outcome: "sent", externalMessageId: "first", externalThreadId: "hidden-room", recipientIds: ["1@lid"], ts: NOW }),
  });
  const existing = receive(hub, "hidden-room", { text: "Older chat", ts: NOW - 1, sender: "1@lid", senderId: "1@lid" }, { title: "1@lid", handles: ["1@lid"] });
  const opened = await hub.prepareNewChat({ channel: "whatsapp", address: "+15550100001", text: "Hi Ana" });
  const from = opened.threadId;
  share(person("sam", [from]), person("kim", [existing.threadId]));
  assert.equal((await saveDraft(from, { text: "My draft", clientRequestId: crypto.randomUUID() })).status, 201);

  await hub.sendMessage({
    draftId: opened.draftId, textHash: opened.textHash, clientRequestId: crypto.randomUUID(),
    confirmations: { newChatTo: opened.address },
  });
  assert.equal(hub.store.getThread(from)?.id, existing.threadId, "the threads should have merged");

  for (const id of [from, existing.threadId]) {
    assert.equal((await raw("GET", `/api/threads/${id}/messages`, SAM)).text, NOT_FOUND);
    assert.equal((await saveDraft(id, { text: "Again", clientRequestId: crypto.randomUUID() })).status, 404);
  }
  assert.deepEqual((await get("/api/threads")).body, { threads: [], channels: [] });
  assert.deepEqual((await get("/api/drafts")).body, { drafts: [] });
  assert.deepEqual(hub.store.listContractorDrafts().map((draft) => [draft.text, draft.threadId]), [["My draft", existing.threadId]]);

  const warn = t.mock.method(console, "warn", () => {});
  createContractorServer(hub, { fetchImpl, pageDir });
  assert.deepEqual(warn.mock.calls.map(({ arguments: [text] }) => String(text).split(", because ")[1]), [`it was merged into ${existing.threadId}`]);

  const { threads } = await client.listContractors();
  assert.deepEqual(new Map(threads.map(({ id, blocked }) => [id, blocked])), new Map([[from, "missing"], [existing.threadId, null]]));
  assert.deepEqual((await get("/api/threads", KIM)).body.threads.map((thread: Json) => thread.id), [existing.threadId]);
  for (const id of [from, existing.threadId]) {
    const { messages } = (await get(`/api/threads/${id}/messages`, KIM)).body;
    assert.deepEqual(messages.map((message: Json) => message.text), ["Older chat", "Hi Ana"]);
  }
  share(person("kim", [from, existing.threadId]));
  assert.deepEqual((await get("/api/threads", KIM)).body.threads.map((thread: Json) => thread.id), [existing.threadId]);
});

test("a message at or before visibleFrom does not exist, and one a millisecond after it does", async (t) => {
  const { hub, share, raw, get, saveDraft } = await setup(t);
  // Dated exactly at visibleFrom, as a message sent just before it is when its date was rounded up.
  const old = receive(hub, "ana", { text: MARKER, ts: FLOOR, externalId: "old", attachments: [file("old-file", { name: MARKER })] });
  const { threadId } = old;
  share(person("sam", [threadId]));

  const empty = (await get("/api/threads")).body.threads[0];
  assert.deepEqual([empty.title, empty.lastMessagePreview, empty.lastMessageAt], ["Talk with ana", null, null]);
  assert.deepEqual((await get(`/api/threads/${threadId}/messages`)).body, { messages: [], more: null, visibleFrom: FLOOR, revision: "" });
  await saveDraft(threadId, { text: "First", clientRequestId: crypto.randomUUID() });
  assert.equal(hub.store.listContractorDrafts()[0]!.sinceMessageId, null);

  const first = receive(hub, "ana", {
    text: "At the line", ts: FLOOR + 1, replyTo: { id: "old", text: MARKER }, externalId: "first", attachments: [file("new-file")],
  });
  receive(hub, "ana", { text: "After it", ts: FLOOR + 2, replyTo: { id: "first", text: "At the line" } });
  const page = await get(`/api/threads/${threadId}/messages`);
  assert.deepEqual(page.body.messages.map((message: Json) => [message.text, message.quote]), [
    ["At the line", { id: null, sender: null, text: null }],
    ["After it", { id: first.messageId, sender: "Ana Lopez", text: "At the line" }],
  ]);
  assert.equal(page.body.more, null);
  assert.equal((await get(`/api/threads/${threadId}/messages?limit=1`)).body.more, page.body.messages[1].id);
  for (const before of [first.messageId, old.messageId]) {
    assert.deepEqual((await get(`/api/threads/${threadId}/messages?before=${before}`)).body, { messages: [], more: null, visibleFrom: FLOOR, revision: "" });
  }
  assert.equal((await raw("GET", `/api/attachments/${old.messageId}.0`, SAM)).text, NOT_FOUND);
  assert.equal((await raw("GET", `/api/attachments/${first.messageId}.0`, SAM)).status, 200);

  hub.store.markMessageDeletedById(old.messageId);
  assert.equal((await get(`/api/threads/${threadId}/messages`)).body.revision, "", "deleting an older message must not show");

  // A deleted newest message must not bring an older one back as the preview.
  database(hub).prepare("UPDATE messages SET ts = ? WHERE thread_id = ? AND ts > ?").run(FLOOR - 1, threadId, FLOOR + 1);
  hub.store.markMessageDeletedById(first.messageId);
  const list = await get("/api/threads");
  assert.deepEqual([list.body.threads[0].lastMessagePreview, list.body.threads[0].lastMessageAt], ["Deleted message", FLOOR + 1]);
  assert.ok(![page.text, list.text].join().includes(MARKER));
});

test("a message the hub sent counts only if it was also prepared after visibleFrom", async (t) => {
  // Reports can give the time they were written as the date. Stored messages from earlier versions have such dates too.
  const reportedAt = FLOOR + 5_000;
  const send = { enabled: true, allowSends: true };
  let externalMessageId: string | null = null;
  const { hub, clock, share, raw, get } = await setup(t, {
    config: { channels: { whatsapp: send, gmail: send, imessage: send } },
    onSend: () => ({ outcome: "sent", externalMessageId, ts: reportedAt }),
  });
  for (const channel of ["whatsapp", "imessage"]) {
    const { threadId } = receive(hub, "ana", { text: "Older", ts: FLOOR - 1 }, { channel });
    share(person("sam", [threadId]));
    const sendMine = async (text: string, preparedAt: number, sentId: string | null) => {
      clock.now = preparedAt;
      externalMessageId = sentId;
      const { draftId, textHash } = await hub.prepareMessage({ threadId, text });
      await hub.sendMessage({ draftId, textHash, clientRequestId: crypto.randomUUID(), confirmations: { raceOk: true } });
      if (channel === "imessage") {
        hub.pullEdgeOutbox({ edgeId: "mac-edge" });
        hub.ackEdgeOutbox({ edgeId: "mac-edge", draftId, outcome: "sent", externalMessageId, ts: reportedAt });
      }
      const row = database(hub).prepare("SELECT id, ts FROM messages WHERE thread_id = ? AND text = ?").get(threadId, text)!;
      assert.equal(row.ts, reportedAt);
      return String(row.id);
    };
    // The Mac lists a sent message under a row number, with its exact date, before or after its report arrives.
    const syncFromMac = (text: string, sentId: string, row: string) => hub.ingestInboundEvent({
      kind: "message.upserted", channel, accountId: "default",
      thread: { externalId: "ana", accountId: "default", title: "Ana", isGroup: false, participantHandles: [] },
      message: {
        externalId: row, channel, sender: "Me", senderId: "me", isFromMe: true, ts: reportedAt, text, edits: [], deleted: false,
        reactions: [], attachments: [], truncated: false, extra: { dated: true },
      },
      sentExternalId: sentId,
    });
    if (channel === "imessage") {
      syncFromMac(`${MARKER} listed first`, "listed-first", "7001");
      await sendMine(`${MARKER} listed first`, FLOOR, "listed-first");
      await sendMine(`${MARKER} listed later`, FLOOR, "listed-later");
      syncFromMac(`${MARKER} listed later`, "listed-later", "7002");
      await sendMine(`${MARKER} reported by row`, FLOOR, "7005");
      syncFromMac(`${MARKER} reported by row`, "listed-by-row", "7005");
      syncFromMac("From the phone", "phone", "7003");
    }
    const old = await sendMine(`${MARKER} with an id`, FLOOR, "old");
    await sendMine(`${MARKER} without an id`, FLOOR, null);
    database(hub).prepare("UPDATE messages SET attachments_json = ? WHERE id = ?").run(JSON.stringify([file("old-file")]), old);
    const others = channel === "imessage" ? ["From the phone"] : [];
    assert.equal((await get("/api/threads")).body.threads[0].lastMessagePreview, others[0] ?? null);
    assert.equal((await raw("GET", `/api/attachments/${old}.0`, SAM)).text, NOT_FOUND);

    await sendMine("Prepared after it", FLOOR + 1, "new");
    if (channel === "imessage") syncFromMac("Prepared after it", "new", "7004");
    receive(hub, "ana", { text: "Answer", replyTo: { id: "old", text: MARKER } }, { channel });
    const page = await get(`/api/threads/${threadId}/messages`);
    assert.deepEqual(page.body.messages.map((message: Json) => message.text).sort(), ["Answer", ...others, "Prepared after it"]);
    assert.deepEqual(page.body.messages.at(-1).quote, { id: null, sender: null, text: null });
    assert.deepEqual((await get(`/api/threads/${threadId}/messages?before=${old}`)).body, { messages: [], more: null, visibleFrom: FLOOR, revision: "" });
    const found = async (q: string) => (await get(`/api/search?channel=${channel}&q=${q}`)).body.hits.map((hit: Json) => hit.snippet);
    assert.deepEqual([await found("prepared"), await found(MARKER)], [["Prepared after it"], []]);
  }
});

test("responses hold exactly the allowed fields and none of the owner's private data", async (t) => {
  const { hub, share, get, saveDraft } = await setup(t, {
    config: { ownerNames: ["Olive"], clients: [{ id: "acme", name: "Acme", repoPath: MARKER, rules: [{ externalThreadId: `${MARKER}-room` }] }] },
  });
  const over = { title: "Ana Lopez", handles: [`${MARKER}@example.test`], accountId: `${MARKER}-account` };
  const hiddenFields = {
    senderId: `${MARKER}-sender`, subject: MARKER, more: MARKER, truncated: true, edits: [{ ts: FLOOR, text: MARKER }],
    extra: { snippet: MARKER, to: [MARKER], nested: { note: MARKER } },
  };
  const hiddenFile = file(`${MARKER}-id`, { name: "plan.pdf", externalId: MARKER, url: MARKER, transcript: "Spoken words" });
  const room = `${MARKER}-room`;
  receive(hub, room, { ...hiddenFields, text: MARKER, ts: FLOOR - 1, externalId: `${MARKER}-old` }, over);
  const { threadId, messageId } = receive(hub, room, {
    ...hiddenFields, text: "Hello there", ts: NOW - 3, externalId: `${MARKER}-1`, replyTo: { id: `${MARKER}-old`, text: MARKER },
    attachments: [hiddenFile],
    reactions: [
      { key: "+1", emoji: "👍", sender: MARKER, senderId: MARKER, externalId: MARKER, ts: 1 },
      { key: "+1", emoji: "👍", sender: "Me", senderId: MARKER, externalId: `${MARKER}-2`, ts: 2 },
    ],
  }, over);
  const deleted = receive(hub, room, { ...hiddenFields, text: MARKER, ts: NOW - 2, attachments: [file(`${MARKER}-gone`, { name: MARKER })] }, over);
  hub.store.markMessageDeletedById(deleted.messageId);
  // The sender and the mention are only known by number, so neither may show.
  receive(hub, room, { ...hiddenFields, sender: "+15550100077", text: "Ask @15550100078", ts: NOW - 1 }, over);
  receive(hub, room, { ...hiddenFields, isFromMe: true, sender: MARKER, text: "Our answer", ts: NOW }, over);
  const db = database(hub);
  db.prepare(`UPDATE threads SET labels_json = ?, contact_role = 'client', contact_role_title = ?, unread_count = 77,
    needs_reply = 1, last_message_preview = ?, last_message_sender = ? WHERE id = ?`)
    .run(JSON.stringify([MARKER]), MARKER, MARKER, MARKER, threadId);
  db.prepare("UPDATE thread_decisions SET reason = ?, signals_json = ?, suggested_reply_intent = ? WHERE thread_id = ?")
    .run(MARKER, JSON.stringify([MARKER]), MARKER, threadId);
  assert.equal(hub.store.getThread(threadId)?.decision?.reason, MARKER, "the thread should hold a triage decision");
  await hub.prepareMessage({ threadId, text: `${MARKER} unsent owner draft` });
  assert.equal(hub.getThreadMessages(threadId).pendingOutbox.length, 1);
  hub.store.addContractorDraft({
    personId: "kim", personName: MARKER, threadId, text: MARKER, textHash: MARKER, files: [], sinceMessageId: null, threadHead: 0,
    clientRequestId: MARKER, createdAt: NOW,
  }, 1);
  share(person("sam", [threadId]));

  const saved = await saveDraft(threadId, { text: "My reply", fileIds: [`${messageId}.0`], clientRequestId: crypto.randomUUID() });
  const [me, threads, messages, drafts] = [
    await get("/api/me"), await get("/api/threads"), await get(`/api/threads/${threadId}/messages`), await get("/api/drafts"),
  ];
  for (const { body } of [me, threads, messages, drafts, saved]) {
    assert.ok(!JSON.stringify(body).includes(MARKER), JSON.stringify(body));
    assert.ok(!/1555010007/.test(JSON.stringify(body)), JSON.stringify(body));
  }
  assert.deepEqual(me.body, {
    id: "sam", name: "Sam Example", ownerName: "Olive", canSend: false, aiCanSend: false, mcpUrl: `${PUBLIC_URL}/mcp`,
    pageVersion: me.body.pageVersion,
  });
  const { decision } = threads.body.threads[0];
  assert.deepEqual(Object.keys(decision), ["action", "priority"]);
  assert.deepEqual(threads.body, {
    threads: [{
      id: threadId, title: "Ana Lopez", channel: "whatsapp", clientId: "acme", clientName: "Acme", isGroup: false,
      lastMessageAt: NOW, lastMessagePreview: "Our answer", lastMessageSender: "Olive", lastMessageFromOwner: true,
      needsReply: false, decision, unreadCount: 0, waitingDraftCount: 1, replyTo: null, filesRefused: null,
    }],
    channels: [{ channel: "whatsapp", status: "connected" }],
  });
  const formattedKeys = ["channel", "layout", "blocks", "quoted", "emojiOnly", "previewText", "plainText"];
  const plain = messages.body.messages.map(({ formatted, ...message }: Json) => {
    if (formatted) assert.deepEqual(Object.keys(formatted), formattedKeys);
    return message;
  });
  assert.deepEqual(new Set(keyPaths({ ...messages.body, messages: plain })), new Set([
    ...["id", "threadId", "sender", "fromOwner", "sentAt", "text", "deleted", "edited", "quote", "quote.id", "quote.sender", "quote.text",
      "attachments[].id", "attachments[].name", "attachments[].isImage", "attachments[].canOpen", "attachments[].size", "attachments[].transcript",
      "reactions[].emoji", "reactions[].count"].map((name) => `messages[].${name}`), "more", "visibleFrom", "revision",
  ]));
  const draftKeys = ["id", "threadId", "text", "files[].id", "files[].name", "files[].size", "state", "changed", "sentByMe", "failed", "reason", "createdAt"];
  assert.deepEqual(keyPaths(drafts.body), draftKeys.map((name) => `drafts[].${name}`));
  assert.deepEqual(keyPaths(saved.body), draftKeys.map((name) => `draft.${name}`));

  assert.deepEqual(messages.body.messages.map((message: Json) => [message.sender, message.text, message.deleted]), [
    ["Ana Lopez", "Hello there", false], ["Ana Lopez", "", true], ["Contact", "Ask @someone", false], ["Olive", "Our answer", false],
  ]);
  assert.deepEqual(messages.body.messages[0].reactions, [{ emoji: "👍", count: 2 }]);
  assert.equal(messages.body.messages[0].attachments[0].id, `${messageId}.0`);
  assert.deepEqual(saved.body.draft.files, [{ id: `${messageId}.0`, name: "plan.pdf", size: 5 }]);
});

test("a chat that only has a number or an id for a title shows none", async (t) => {
  const { hub, share, get } = await setup(t);
  const direct = receive(hub, "one", { text: "Hi", sender: "+15550100077" }, { title: "+15550100077", handles: ["+15550100077"] });
  const group = receive(hub, "two", { text: "Hi", ts: NOW - 1 }, { title: "Ana Lopez, +15550100078", isGroup: true });
  const slack = ["C0123ABCDE", "C0123ABCDE (thread)", "GABCDEFGH (thread)"].map((title, index) =>
    receive(hub, `slack-${index}`, { text: "Hi", ts: NOW - 2 }, { channel: "slack", title, isGroup: true }));
  const imessage = receive(hub, "iMessage;-;chat77", { text: "Hi", ts: NOW - 3 }, { channel: "imessage", title: "Chat iMessage;-;chat77" });
  const named = receive(hub, "slack-named", { text: "Hi", ts: NOW - 4 }, { channel: "slack", title: "general (thread)", isGroup: true });
  share(person("sam", [direct, group, ...slack, imessage, named].map(({ threadId }) => threadId)));
  const { threads } = (await get("/api/threads")).body;
  assert.deepEqual(threads.map((thread: Json) => thread.title), [...Array(6).fill("Unnamed conversation"), "general (thread)"]);
});

test("a name in capitals, or one that a channel repeats as its id, is still shown", async (t) => {
  const { hub, share, get } = await setup(t);
  const group = receive(hub, "one", { text: "Hi @GROUPNAME" }, { title: "COMMUNITY", isGroup: true });
  const upwork = receive(hub, "two", { text: "Hi", sender: "Ana Lopez", senderId: "Ana Lopez", ts: NOW - 1 }, { channel: "upwork" });
  const likeSlackId = receive(hub, "three", { text: "Hi", sender: "UNIVERSITY", ts: NOW - 2 }, { title: "DEVELOPMENT", isGroup: true });
  share(person("sam", [group.threadId, upwork.threadId, likeSlackId.threadId]));
  const titles = (await get("/api/threads")).body.threads.map((thread: Json) => thread.title);
  assert.deepEqual(titles, ["COMMUNITY", "Talk with two", "DEVELOPMENT"]);
  const shown = async (threadId: string) => (await get(`/api/threads/${threadId}/messages`)).body.messages[0];
  assert.equal((await shown(group.threadId)).text, "Hi @GROUPNAME");
  assert.equal((await shown(upwork.threadId)).sender, "Ana Lopez");
  assert.equal((await shown(likeSlackId.threadId)).sender, "UNIVERSITY");
});

test("an iMessage stays hidden until its date is known, also one stored by an earlier version", async (t) => {
  const { hub, share, raw, get } = await setup(t);
  // Without a date the Mac worker gives the time of the import. Earlier versions did not say so.
  const imported = (ts: number, extra?: Json) =>
    receive(hub, "ana", { text: MARKER, externalId: "old", ts, extra, attachments: [file("old-file")] }, { channel: "imessage" });
  const { threadId, messageId } = imported(NOW);
  imported(NOW + 1, { service: "iMessage" });
  receive(hub, "ana", { text: "Answer", replyTo: { id: "old", text: MARKER } }, { channel: "imessage" });
  share(person("sam", [threadId]));
  const page = await get(`/api/threads/${threadId}/messages`);
  assert.deepEqual(page.body.messages.map((message: Json) => [message.text, message.quote]),
    [["Answer", { id: null, sender: null, text: null }]]);
  assert.equal((await raw("GET", `/api/attachments/${messageId}.0`, SAM)).text, NOT_FOUND);

  imported(FLOOR + 1, { dated: true });
  assert.equal((await get(`/api/threads/${threadId}/messages`)).body.messages.length, 2);
});

test("a WhatsApp reply does not show the hidden message it answers, and other quoted text stays", async (t) => {
  const { hub, share, get } = await setup(t);
  const quote = `> <@ana:example.test> ${MARKER}`;
  const reply = (text: string, name = "plan.pdf") =>
    receive(hub, "ana", { text, replyTo: { id: "old" }, attachments: [file(crypto.randomUUID(), { name })] }).threadId;
  const threadId = reply(`${quote}\r\n> more\r\n\r\nYes`);
  reply(`${quote}\nYes`);
  for (const mark of ["\u200e", "\u200f"]) reply(`${mark}${quote}\n\nYes`);
  reply(quote, quote);
  reply("", `${quote}\r\n\r\nplan.pdf`);
  reply("> typed by Ana\n\nYes");
  receive(hub, "ana", { text: "Ana wrote:\nhello" });
  share(person("sam", [threadId]));
  const page = await get(`/api/threads/${threadId}/messages`);
  assert.ok(!page.text.includes(MARKER), page.text);
  const shown = page.body.messages.map((message: Json) => [message.text, (message.attachments as Json[]).map((a) => a.name)].flat());
  assert.deepEqual(shown.sort(), [
    ["", null], ["", null], ["> typed by Ana\n\nYes", "plan.pdf"], ["Ana wrote:\nhello"],
    ["Yes", "plan.pdf"], ["Yes", "plan.pdf"], ["Yes", "plan.pdf"], ["Yes", "plan.pdf"],
  ]);
});

test("email with a start date and other channels stay hidden even when their threads are listed, and the hub says so at the start", async (t) => {
  const { hub, share, raw, get, saveDraft, pageDir } = await setup(t);
  const chat = receive(hub, "ana", { text: "Hello" });
  const hidden = ["gmail", "instagram", "linkedin", "calls", "linear"].map((channel) =>
    ({ channel, ...receive(hub, `${channel}-room`, { text: MARKER, attachments: [file(`${channel}-file`)] }, { channel, title: MARKER }) }));
  const missing = "th_00000000-0000-4000-8000-000000000000";
  share(person("sam", [chat.threadId, missing, ...hidden.map(({ threadId }) => threadId)]));

  const list = await get("/api/threads");
  assert.deepEqual(list.body.threads.map((thread: Json) => thread.id), [chat.threadId]);
  for (const { channel, threadId, messageId } of hidden) {
    assert.equal((await raw("GET", `/api/threads/${threadId}/messages`, SAM)).text, NOT_FOUND, channel);
    assert.equal((await raw("GET", `/api/attachments/${messageId}.0`, SAM)).text, NOT_FOUND, channel);
    assert.equal((await saveDraft(threadId, { text: "Hi", clientRequestId: crypto.randomUUID() })).status, 404, channel);
  }
  assert.deepEqual(hub.store.listContractorDrafts(), []);

  const warn = t.mock.method(console, "warn", () => {});
  createContractorServer(hub, { fetchImpl, pageDir });
  const warnings = warn.mock.calls.map(({ arguments: [text] }) => String(text));
  assert.equal(warnings.length, hidden.length + 1);
  assert.ok(warnings.some((text) => text.includes(`${missing}, because it is not in this hub`)));
  for (const { channel, threadId } of hidden) {
    const reason = channel === "gmail" ? "email is shared only as a whole" : `${channel} is not supported`;
    assert.ok(warnings.some((text) => text.includes(`${threadId}, because ${reason}`)), channel);
  }
  assert.ok(!warnings.join().includes(MARKER));
});

test("one very long line does not hold up the hub", async (t) => {
  const { hub, share, get } = await setup(t);
  const long = ["#C", "<#C", "@U1", "<@U012ABCDE|", "https://", "slack.com/", "slack.", "slack.com/)", "slack.com:1"]
    .map((part) => `${part.repeat(200_000 / part.length)}x`);
  const { threadId } = receive(hub, "room", { text: "Hello" }, { channel: "slack" });
  share(person("sam", [threadId]));
  for (const line of long) {
    database(hub).prepare("UPDATE messages SET text = ? WHERE thread_id = ?").run(line, threadId);
    const started = performance.now();
    assert.equal((await get(`/api/threads/${threadId}/messages`)).status, 200);
    const took = performance.now() - started;
    assert.ok(took < 5_000, `${line.slice(0, 8)} took ${Math.round(took)} ms`);
  }
});

test("Slack messages never show an account, channel or file id", async (t) => {
  const { hub, share, get } = await setup(t);
  const read = async (text: string) => {
    const { threadId } = receive(hub, text, { text }, { channel: "slack" });
    share(person("sam", [threadId]));
    return (await get(`/api/threads/${threadId}/messages`)).body.messages[0].text as string;
  };
  const mentions = await read(
    "Ask <@U012ABCDE> in <#C0123ABCD> or <#C0123ABCD|>, not `<@U012ABCDE>` or `<#C0123ABCD|>`. <!subteam^S0123ABCD> too, also `<!subteam^S0123ABCD|@team>`. Order #1234567 is fine.");
  assert.doesNotMatch(mentions, /[UCS]012/);
  assert.match(mentions, /^Ask @someone in #channel or #channel, not .*@someone.* or .*#channel.*\. @someone too, .* Order #1234567 is fine\.$/);

  const ids = "acme.slack.com/archives/C0123ABCD/p1700000000000100?thread_ts=1700000000.000100&cid=C0123ABCD";
  const file = "https://files.slack.com/files-pri/T0123ABCD-F0123ABCD/plan.pdf";
  assert.equal(await read(`See <https://${ids}>, <https://${ids}|this one> and \`https://${ids}\`.`),
    "See https://acme.slack.com, this one (https://acme.slack.com) and https://acme.slack.com.");
  assert.equal(await read(`<${file}|the plan> and https://example.test/archives/plan`),
    "the plan (https://files.slack.com) and https://example.test/archives/plan");
  assert.equal(await read(`Typed: ${ids}. Next line`), "Typed: https://acme.slack.com. Next line");
  for (const host of ["acme.slack.com:443", "acme.slack.com."]) {
    assert.doesNotMatch(await read(`Typed: https://${ids.replace("acme.slack.com", host)} here`), /C0123ABCD|p17/, host);
    assert.doesNotMatch(await read(`Typed: https://${host}%2Farchives%2FC0123ABCD here`), /C0123ABCD/, host);
  }
  assert.equal(await read("<@UABCDEFGH> in <#CABCDEFGH|CABCDEFGH>, <https://example.test/a|CABCDEFGH>, `<@UABCDEFGH|UABCDEFGH>`"),
    "@someone in #channel, https://example.test/a, @someone");
});

test("a mention of someone known only by an email or a number shows neither", async (t) => {
  const { hub, share, get } = await setup(t);
  const [email, phone, name] = ["ana@example.test", "+1 555 010 0077", "Ben Ortiz"];
  let threadId = "";
  for (const [index, sender] of [email, phone, name].entries()) {
    ({ threadId } = receive(hub, "room", { text: "Hi", sender, senderId: `U012ABCD${index}`, ts: NOW - 9 + index }, { channel: "slack" }));
  }
  const all = "<@U012ABCD0>, <@U012ABCD1>, <@UABCDEFGH>, <@UABCDEFGH|ana@example.test> or <@U012ABCD2>";
  const extra = { mentionNames: { UABCDEFGH: email } };
  receive(hub, "room", { text: `Ask ${all}`, sender: name, extra, ts: NOW - 2 }, { channel: "slack" });
  receive(hub, "room", { text: `\`\`\`\n${all}\n\`\`\``, sender: name, extra, ts: NOW - 1 }, { channel: "slack" });
  share(person("sam", [threadId]));
  const { messages } = (await get(`/api/threads/${threadId}/messages`)).body;
  assert.deepEqual(messages.map((message: Json) => message.sender), ["Contact", "Contact", name, name, name]);
  const plain = "@someone, @someone, @someone, @someone or @Ben Ortiz";
  assert.deepEqual(messages.slice(-2).map((message: Json) => message.text), [`Ask ${plain}`, plain]);

  const chat = receive(hub, "ana", {
    text: "`@15550100077` and @15550100078 or @15550100079, not ana@15550100.test",
    extra: { mentionNames: { "15550100078": phone, "15550100079": name } },
  });
  share(person("kim", [chat.threadId]));
  assert.equal((await get(`/api/threads/${chat.threadId}/messages`, KIM)).body.messages[0].text,
    "@someone and @someone or @Ben Ortiz, not ana@15550100.test");
});

test("a file named after a chat address or an id shows and downloads under a general name", async (t) => {
  const { hub, share, raw, get } = await setup(t);
  const { threadId } = receive(hub, "ana", { text: "", attachments: [
    file("one", { name: null, externalId: "15550100077@s.whatsapp.net:3EB0", mime: "image/jpeg" }),
    file("two", { name: "15550100077@lid:3EB0" }), file("three", { name: "remote-three" }),
    file("four", { name: "+15550100077" }), file("five", { name: "Plan 2026.pdf" }),
    file("six", { name: "/Users/olive/Library/Messages/Plan.pdf" }), file("seven", { name: "F0123ABCDE" }),
    file("eight", { name: "CHANGELOG" }),
  ] });
  share(person("sam", [threadId]));
  // The channel names a file without a name after the chat, as the WhatsApp adapter does.
  const load = hub.readAttachment.bind(hub);
  t.mock.method(hub, "readAttachment", async (id: string) => {
    const loaded = await load(id);
    return loaded && { ...loaded, name: loaded.name === "file" ? "15550100077@s.whatsapp.net:3EB0" : loaded.name };
  });
  const { attachments } = (await get(`/api/threads/${threadId}/messages`)).body.messages[0];
  assert.deepEqual(attachments.map((a: Json) => a.name), [null, null, null, null, "Plan 2026.pdf", "Plan.pdf", null, "CHANGELOG"]);
  const names = [];
  for (const { id } of attachments) {
    const header = String((await raw("GET", `/api/attachments/${id}`, SAM)).headers["content-disposition"]);
    names.push(/filename="([^"]*)"/.exec(header)?.[1]);
    assert.doesNotMatch(header, /5550100077|remote-|olive|F0123/);
  }
  assert.deepEqual(names, ["image.jpeg", "file", "file", "file", "Plan 2026.pdf", "Plan.pdf", "file", "CHANGELOG"]);
});

test("paging walks back through the visible messages and never returns more than 100", async (t) => {
  const { hub, share, get } = await setup(t);
  let threadId = "";
  for (let i = 0; i < 130; i += 1) ({ threadId } = receive(hub, "ana", { text: `m${i}`, ts: FLOOR + 1 + Math.floor(i / 2) }));
  share(person("sam", [threadId]));
  const newest = (await get(`/api/threads/${threadId}/messages?limit=5000`)).body;
  assert.deepEqual([newest.messages.length, newest.more], [100, newest.messages[0].id]);
  const older = (await get(`/api/threads/${threadId}/messages?limit=100&before=${newest.more}`)).body;
  assert.deepEqual([older.messages.length, older.more], [30, null]);
  assert.equal(new Set([...older.messages, ...newest.messages].map((message: Json) => message.id)).size, 130);
});

test("only a valid Cloudflare Access login of a listed person is accepted", async (t) => {
  const edgeToken = "edge-token-for-test";
  const bearerToken = "hub-token-for-test";
  const { hub, share, raw } = await setup(t, {
    config: { auth: { edgeToken, bearerToken, tailscaleAllowedLogins: ["olive@example.test"] } },
  });
  assert.equal(hub.config.server.insecureTestMode, true);
  const { threadId } = receive(hub, "ana", { text: "Hello" });
  share(person("sam", [threadId]));
  const now = Math.floor(Date.now() / 1000);
  const login = (...args: Parameters<typeof jwt>) => ({ "cf-access-jwt-assertion": jwt(...args) });
  const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;

  const refused: Record<string, Record<string, string>> = {
    "no login": {},
    "not a token": { "cf-access-jwt-assertion": "abc" },
    expired: login({ exp: now - 1 }),
    "no expiry": login({ exp: undefined }),
    "not valid yet": login({ nbf: now + 300 }),
    "wrong audience": login({ aud: ["owner-audience"] }),
    "wrong issuer": login({ iss: "https://other.example.test" }),
    "wrong key": login({}, { privateKey: otherKey }),
    "alg none": login({}, { alg: "none", signWith: () => Buffer.alloc(0) }),
    HS256: login({}, { alg: "HS256", signWith: (data) => createHmac("sha256", "guess").update(data).digest() }),
    "no email": login({ email: undefined, common_name: "service" }),
    "empty email": login({ email: "" }),
    "email that is not text": login({ email: ["sam@example.test"] }),
    "unknown email": as("eve@example.test"),
    "owner's email": as("olive@example.test"),
    "hub token": { authorization: `Bearer ${bearerToken}` },
    "edge token": { authorization: `Bearer ${edgeToken}`, "x-comms-edge-token": edgeToken },
    "Tailscale login": { "tailscale-user-login": "olive@example.test" },
    "Tailscale login with the contractor's email": { "tailscale-user-login": "sam@example.test" },
    "login in a cookie": { cookie: `CF_Authorization=${jwt()}` },
    "login as a bearer token": { authorization: `Bearer ${jwt()}` },
  };
  for (const [name, headers] of Object.entries(refused)) {
    for (const path of ["/", "/assets/app-1a2b.js", "/mcp", "/api/me", "/api/threads", `/api/threads/${threadId}/messages`, "/api/nothing"]) {
      const res = await raw("GET", path, headers);
      assert.equal(res.status, 401, `${name}: ${path}`);
      assert.equal(JSON.parse(res.text).code, "unauthorized");
    }
  }
  assert.equal((await raw("GET", "/api/me", as(" SAM@Example.test "))).status, 200);
});

test("the owner's listener refuses a contractor's login, and the contractor listener refuses the owner's", async (t) => {
  const { hub, share, raw, ownerUrl } = await setup(t, {
    config: { auth: { cloudflareAccess: { enabled: true, teamDomain: TEAM, audience: "owner-audience" } } },
  });
  const { threadId } = receive(hub, "ana", { text: "Hello" });
  share(person("sam", [threadId]));
  const ownerLogin = jwt({ aud: ["owner-audience"], email: "olive@example.test" });
  const status = async (token: string, path: string, method = "GET") =>
    (await fetch(`${ownerUrl}${path}`, { method, headers: { "cf-access-jwt-assertion": token } })).status;
  for (const path of ["/api/threads", `/api/threads/${threadId}/messages`, "/api/contractor-drafts", "/api/openapi.json"]) {
    assert.equal(await status(jwt(), path), 401, path);
    assert.equal(await status(ownerLogin, path), 200, path);
  }
  assert.equal(await status(jwt(), "/api/messages/prepare", "POST"), 401);
  const contractorStatus = async (token: string) => (await raw("GET", "/api/me", { "cf-access-jwt-assertion": token })).status;
  assert.equal(await contractorStatus(ownerLogin), 401);

  for (const email of ["sam@example.test", "olive@example.test"]) {
    const both = jwt({ aud: [AUDIENCE, "owner-audience"], email });
    assert.deepEqual([await status(both, "/api/threads"), await contractorStatus(both)], [401, 401], `both audiences: ${email}`);
  }
  const contractorForOwner = jwt({ aud: ["owner-audience"], email: " Sam@Example.test " });
  assert.equal(await status(contractorForOwner, "/api/threads"), 401, "a listed contractor with a login for the owner's audience");
  Object.assign(hub.config.contractorAccess, { enabled: false, cloudflareAccess: { teamDomain: "", audience: "" } });
  assert.equal(await status(contractorForOwner, "/api/threads"), 401, "turning the feature off must not let them in here");
  assert.equal(await status(ownerLogin, "/api/threads"), 200);
});

test("security headers are on every answer, and an unexpected error says nothing", async (t) => {
  const { hub, share, raw } = await setup(t);
  const { threadId } = receive(hub, "ana", { text: "Hello", attachments: [file("plan")] });
  share(person("sam", [threadId]));
  const logged: unknown[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => logged.push(args));
  const failing = t.mock.method(hub.store, "listVisibleMessages", () => {
    throw new Error(`${MARKER} at /srv/private/hub.db`);
  });
  const failed = await raw("GET", `/api/threads/${threadId}/messages`, SAM);
  assert.deepEqual([failed.status, JSON.parse(failed.text)], [500, { code: "internal_error", message: "Something went wrong" }]);
  assert.equal(logged.length, 1);
  failing.mock.restore();

  const read = t.mock.method(hub, "readAttachment", async () => {
    throw new Error(MARKER);
  });
  const [{ messages }] = [JSON.parse((await raw("GET", `/api/threads/${threadId}/messages`, SAM)).text)];
  const unavailable = await raw("GET", `/api/attachments/${messages[0].attachments[0].id}`, SAM);
  assert.equal(unavailable.status, 503);
  assert.ok(!unavailable.text.includes(MARKER));
  read.mock.restore();

  const answers = [
    failed, unavailable, await raw("GET", "/"), await raw("GET", "/", SAM), await raw("GET", "/assets/app-1a2b.js", SAM),
    await raw("GET", "/assets/app-1a2b.css", SAM), await raw("GET", "/api/threads", SAM), await raw("GET", "/nothing", SAM),
    await raw("GET", `/api/attachments/${messages[0].attachments[0].id}`, SAM),
  ];
  assert.deepEqual(answers.map(({ status }) => status), [500, 503, 401, 200, 200, 200, 200, 404, 200]);
  for (const [index, { headers }] of answers.entries()) {
    const policy = String(headers["content-security-policy"]);
    assert.match(policy, /default-src 'none'/);
    assert.match(policy, /frame-ancestors 'none'/);
    assert.doesNotMatch(policy, /unsafe|\*/);
    assert.equal(headers["x-content-type-options"], "nosniff");
    assert.equal(headers["referrer-policy"], "no-referrer");
    assert.equal(headers["cache-control"], [4, 5].includes(index) ? "private, max-age=31536000, immutable" : "no-store");
    assert.equal(headers["access-control-allow-origin"], undefined);
  }
});

test("the hub refuses to start with contractor access that is not safe", () => {
  const thread = { id: "th_1", visibleFrom: VISIBLE_FROM };
  const sam = { id: "sam", name: "Sam", email: "sam@example.test", threads: [thread] };
  const base = { enabled: true, cloudflareAccess: { teamDomain: TEAM, audience: AUDIENCE }, people: [sam] };
  const load = (contractorAccess: object, rest: object = {}) => validateConfig({ ...rest, contractorAccess }, {});

  const ok = load(base).contractorAccess;
  assert.deepEqual([ok.enabled, ok.host, ok.port, ok.people], [true, "127.0.0.1", 4742, [sam]]);
  assert.deepEqual(load({ ...base, people: [{ ...sam, threads: [] }] }).contractorAccess.people[0]!.threads, []);

  const { people: _, ...withoutPeople } = base;
  const later = load({ ...withoutPeople, publicUrl: "https://contractors.example.test/" }).contractorAccess;
  assert.deepEqual([later.people, later.publicUrl, ok.publicUrl], [[], "https://contractors.example.test", null]);

  const withPerson = (over: object) => ({ ...base, people: [{ ...sam, ...over }] });
  const withThread = (over: object) => withPerson({ threads: [{ ...thread, ...over }] });
  const refused: [string, RegExp, object, object?][] = [
    ["no team domain", /teamDomain and an audience/, { ...base, cloudflareAccess: { audience: AUDIENCE } }],
    ["no audience", /teamDomain and an audience/, { ...base, cloudflareAccess: { teamDomain: TEAM, audience: " " } }],
    ["no login settings", /teamDomain and an audience/, { ...base, cloudflareAccess: undefined }],
    ["the owner's audience", /must differ from auth/, base,
      { auth: { cloudflareAccess: { enabled: true, teamDomain: TEAM, audience: AUDIENCE } } }],
    ["the owner's audience, not in use yet", /must differ from auth/, base, { auth: { cloudflareAccess: { audience: ` ${AUDIENCE} ` } } }],
    ["no email", /email must be set/, withPerson({ email: " " })],
    ["an email twice", /email must be set and unique/, { ...base, people: [sam, { ...sam, id: "kim", email: "SAM@example.test" }] }],
    ["an owner's email", /tailscaleAllowedLogins/, base, { auth: { tailscaleAllowedLogins: ["Sam@Example.test"] } }],
    ["no person id", /people\[0\]\.id/, withPerson({ id: "" })],
    ["a person id twice", /people\[1\]\.id/, { ...base, people: [sam, { ...sam, email: "kim@example.test" }] }],
    ["no person name", /people\[0\]\.name/, withPerson({ name: undefined })],
    ["people that are not a list", /people must be an array/, { ...base, people: { sam } }],
    ["threads that are not a list", /threads must be an array/, withPerson({ threads: "th_1" })],
    ["no thread id", /threads\[0\]\.id must be set/, withThread({ id: "" })],
    ["a thread twice", /threads\[1\]\.id must be set and unique/, withPerson({ threads: [thread, thread] })],
    ["a wildcard", /wildcard/, withThread({ id: "*" })],
    ["a partial wildcard", /wildcard/, withThread({ id: "th_*" })],
    ["no visibleFrom", /visibleFrom must be/, withThread({ visibleFrom: undefined })],
    ["a date only", /visibleFrom must be/, withThread({ visibleFrom: "2026-01-31" })],
    ["a time without a zone", /visibleFrom must be/, withThread({ visibleFrom: "2026-01-31T00:00:00" })],
    ["a day that does not exist", /visibleFrom must be/, withThread({ visibleFrom: "2026-02-30T00:00:00Z" })],
    ["a number", /visibleFrom must be/, withThread({ visibleFrom: 0 })],
    ["a public address without TLS", /publicUrl must be/, { ...base, publicUrl: "http://contractors.example.test" }],
    ["a public address with a path", /publicUrl must be/, { ...base, publicUrl: "https://contractors.example.test/app" }],
    ["the owner's port", /port must differ/, { ...base, port: 4740 }],
    ["the owner's own port", /port must differ/, base, { server: { port: 4742 } }],
    ["a port that does not exist", /port must be/, { ...base, port: 70_000 }],
    ["an owner's API that is open to anyone", /insecureTestMode/, base, { server: { insecureTestMode: true } }],
  ];
  for (const [name, message, contractorAccess, rest] of refused) assert.throws(() => load(contractorAccess, rest), message, name);

  assert.equal(load({ ...base, port: 0 }, { server: { port: 0 } }).contractorAccess.port, 0);
  for (const enabled of [undefined, false, "true", 1]) {
    const off = load({ ...base, enabled }).contractorAccess;
    assert.deepEqual([off.enabled, off.people], [false, []]);
  }
});

test("with the feature off there is no contractor listener, and the owner's list says so", async (t) => {
  const hub = createMemoryHub();
  t.after(() => hub.stop());
  assert.equal(hub.config.contractorAccess.enabled, false);
  assert.throws(() => createContractorServer(hub, { fetchImpl }), /not enabled/);
  const owner = createHubServer(hub);
  const { baseUrl } = await owner.listen(0, "127.0.0.1");
  t.after(() => owner.close());
  assert.deepEqual(await (await fetch(`${baseUrl}/api/contractor-drafts`)).json(), { enabled: false, drafts: [] });
});

test("a draft from before the feature was turned off can be read but not approved or rejected", async (t) => {
  const { hub, client, share, saveDraft, sent } = await setup(t);
  const { threadId } = receive(hub, "ana", { text: "Hello" });
  share(person("sam", [threadId]));
  const { id } = (await saveDraft(threadId, { text: "Hi Ana", clientRequestId: crypto.randomUUID() })).body.draft;
  Object.assign(hub.config.contractorAccess, { enabled: false });
  const before = snapshot(hub);
  const off = { status: 409, code: "contractor_access_off" };
  await assert.rejects(client.approveContractorDraft(id, { threadId, text: "Hi Ana", clientRequestId: crypto.randomUUID() }), off);
  await assert.rejects(client.rejectContractorDraft(id), off);
  assert.equal((await client.listContractorDrafts()).drafts.length, 1);
  assert.deepEqual([snapshot(hub), sent], [before, []]);
});

for (const entry of ["../src/main.ts", "../../../src/main.ts"]) {
  test(`${entry} opens the second listener only when the feature is on`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "comms-contractor-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const start = async (enabled: boolean): Promise<string[]> => {
      const config = join(dir, `${enabled}.json`);
      writeFileSync(config, JSON.stringify({
        server: { port: 0 },
        contractorAccess: { enabled, port: 0, cloudflareAccess: { teamDomain: TEAM, audience: AUDIENCE }, people: [] },
      }));
      const child = spawn(process.execPath, [fileURLToPath(new URL(entry, import.meta.url)), config], {
        stdio: ["ignore", "pipe", "inherit"], env: { PATH: process.env.PATH },
      });
      t.after(() => child.kill("SIGKILL"));
      let output = "";
      const exited = once(child, "exit");
      const last = enabled ? /contractor access listening on (\S+)/ : /comms-hub listening on (\S+)/;
      for await (const chunk of child.stdout) {
        output += String(chunk);
        const url = last.exec(output)?.[1];
        // An answer means startup has finished, so the signal handlers are in place.
        if (url && !output.includes("shutting down")) {
          assert.equal((await fetch(`${url}/api/threads`)).status, 401);
          child.kill("SIGTERM");
        }
      }
      assert.deepEqual(await exited, [0, null], output);
      return output.split("\n").filter((line) => line.includes("listening"));
    };
    assert.equal((await start(false)).length, 1);
    const [owner, contractor] = await start(true);
    assert.match(owner!, /^comms-hub listening on /);
    assert.match(contractor!, /^comms-hub contractor access listening on http:\/\/127\.0\.0\.1:\d+$/);
  });
}
