import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { SqliteStore } from "../src/index.ts";
import { KIM, NOW, SAM, database, file, person, receive, setup, snapshot } from "./contractorHelpers.ts";

type Json = Record<string, unknown>;
type Sent = Awaited<ReturnType<typeof setup>>["sent"][number];
const WHOLE = new Date(0).toISOString();
const base64 = (text: string) => Buffer.from(text).toString("base64");
/** The files as the channel got them. */
const delivered = ({ attachments }: Sent) =>
  (attachments ?? []).map((sent) => [sent.name, sent.localPath ? readFileSync(sent.localPath, "utf8") : Buffer.from(sent.bytesBase64!, "base64").toString()]);

/** Sam shares one conversation with Kim, and may send. */
async function withFiles(t: TestContext, options: Parameters<typeof setup>[1] = {}) {
  const context = await setup(t, options);
  const { hub, client, share, raw, saveDraft, sameOrigin } = context;
  const { threadId, messageId } = receive(hub, "ana", { text: "Can you send the plan?", ts: NOW - 10, attachments: [file("brief")] });
  share(person("sam", [threadId], WHOLE), person("kim", [threadId], WHOLE));
  await client.updateContractor("sam", { canSend: true });
  const upload = async (name: string, content = `content of ${name}`, headers: Record<string, string> = {}, thread = threadId) => {
    const res = await raw("POST", `/api/threads/${thread}/files`, {
      ...SAM, ...sameOrigin, "content-type": "application/pdf", "x-file-name": encodeURIComponent(name), ...headers,
    }, content);
    return { status: res.status, body: JSON.parse(res.text) };
  };
  const uploaded = async (name: string, content?: string): Promise<string> => {
    const { status, body } = await upload(name, content);
    assert.equal(status, 201, JSON.stringify(body));
    return body.file.id;
  };
  const save = (body: object, headers?: Record<string, string>, thread = threadId) =>
    saveDraft(thread, { text: "Here it is", clientRequestId: randomUUID(), ...body }, headers);
  const send = async (id: string, confirmed: readonly string[] = []) => {
    const res = await raw("POST", `/api/drafts/${id}/send`, { ...SAM, ...sameOrigin }, JSON.stringify({ threadId, confirmed }));
    return { status: res.status, body: JSON.parse(res.text) };
  };
  return { ...context, threadId, messageId, upload, uploaded, save, send };
}

test("files a contractor adds go out with the reply, in order and with their names, also without words", async (t) => {
  const { hub, client, callTool, sent, threadId, messageId, uploaded, save, send } = await withFiles(t);
  const [plan, notes] = [await uploaded("Café plan – v2.pdf", "plan"), await uploaded("notes.pdf", "notes")];
  assert.deepEqual((await callTool("comms_list_files", { threadId })).value, {
    files: [{ id: plan, name: "Café plan – v2.pdf", size: 4 }, { id: notes, name: "notes.pdf", size: 5 }],
  });
  assert.equal(sent.length, 0, "an upload sends nothing");

  const first = await save({ fileIds: [notes, plan, `${messageId}.0`] });
  assert.deepEqual(first.body.draft.files.map(({ name }: Json) => name), ["notes.pdf", "Café plan – v2.pdf", "brief.pdf"]);
  assert.deepEqual((await callTool("comms_list_files", { threadId })).value, { files: [] }, "a waiting reply holds them now");
  assert.equal((await send(first.body.draft.id)).body.draft.state, "sent");
  assert.deepEqual(delivered(sent[0]!), [["notes.pdf", "notes"], ["Café plan – v2.pdf", "plan"], ["brief.pdf", "bytes of brief.pdf"]]);
  assert.equal(hub.store.getMessageById(messageId)!.attachments.length, 1, "the client's own message keeps its file");

  const wordless = await save({ text: "", fileIds: [await uploaded("last.pdf", "last")] });
  assert.equal((await send(wordless.body.draft.id)).body.draft.state, "sent");
  assert.deepEqual([sent[1]!.text, delivered(sent[1]!)], ["", [["last.pdf", "last"]]]);
  assert.equal((await save({ text: " " })).body.code, "invalid_text");

  const { drafts } = await client.listContractorDrafts({ state: "approved" });
  const { id } = drafts.find(({ text }) => text === "")!.files[0]!;
  assert.equal(await (await fetch(client.attachmentUrl(id))).text(), "last", "the owner can open the file");
});

test("a reply that waits for the owner goes out with its files, and one that is taken back gives them free", async (t) => {
  const { client, withdraw, callTool, sent, threadId, uploaded, save } = await withFiles(t);
  await client.updateContractor("sam", { canSend: false });
  const [one, two] = [await uploaded("one.pdf", "one"), await uploaded("two.pdf", "two")];
  const [{ body: approved }, { body: taken }] = [await save({ text: "", fileIds: [one] }), await save({ fileIds: [two] })];
  assert.deepEqual((await client.listContractorDrafts({ state: "pending" })).drafts.flatMap(({ files }) => files.map(({ name }) => name)).sort(),
    ["one.pdf", "two.pdf"]);
  await withdraw(taken.draft.id);
  assert.deepEqual((await callTool("comms_list_files", { threadId })).value.files.map(({ id }: Json) => id), [two]);

  const approve = (draftId: string, text: string) => client.approveContractorDraft(draftId, { threadId, text, clientRequestId: randomUUID() });
  assert.equal((await approve(approved.draft.id, "")).draft.state, "approved");
  assert.deepEqual(delivered(sent[0]!), [["one.pdf", "one"]]);
  const { body: plain } = await save({ text: "Only words" });
  await assert.rejects(approve(plain.draft.id, " "), { code: "invalid_request" });
});

test("a file reaches only its own client: not another client, conversation or person, whatever id is named", async (t) => {
  const context = await withFiles(t, { config: { clients: [
    { id: "acme", name: "Acme", rules: [{ externalThreadId: "ana" }, { externalThreadId: "acme-two" }] },
    { id: "blue", name: "Blue", rules: [{ externalThreadId: "blue" }] },
  ] } });
  const { hub, share, sent, threadId, messageId, uploaded, save } = context;
  const chat = (room: string, ts = NOW - 10) =>
    receive(hub, room, { text: `${room} words`, ts, externalId: `${room}-${ts}`, attachments: [file(`${room}-${ts}`)] });
  const [second, blue, loose, looser] = [chat("acme-two"), chat("blue"), chat("loose"), chat("looser")];
  const hidden = chat("ben");
  share(person("sam", [threadId, second.threadId, blue.threadId, loose.threadId, looser.threadId], WHOLE));
  const upload = await uploaded("plan.pdf");
  const answer = async (fileId: unknown, thread: string, headers = SAM) => {
    const { status, body } = await save({ fileIds: [fileId] }, headers, thread);
    return status === 201 ? "saved" : body.code;
  };

  assert.equal(await answer(`${messageId}.0`, second.threadId), "saved", "the same client");
  assert.equal(await answer(`${loose.messageId}.0`, loose.threadId), "saved", "the same conversation");
  const attachmentId = hub.store.getMessageById(messageId)!.attachments[0]!.id;
  for (const [fileId, thread, headers] of [
    [`${messageId}.0`, blue.threadId], [`${blue.messageId}.0`, threadId], [`${loose.messageId}.0`, looser.threadId],
    [`${loose.messageId}.0`, threadId], [`${hidden.messageId}.0`, threadId], [upload, second.threadId], [upload, blue.threadId],
    [upload, threadId, KIM], [attachmentId, threadId], [`${messageId}.1`, threadId], [`${messageId}.-1`, threadId], ["", threadId], [null, threadId],
    [{ id: upload }, threadId],
  ] as const) assert.equal(await answer(fileId, thread, headers), "file_not_found", `${String(fileId)} in ${thread}`);

  share(person("sam", [threadId]));
  const old = receive(hub, "ana", { text: "Old", ts: 1, externalId: "old", attachments: [file("old")] });
  assert.equal(await answer(`${old.messageId}.0`, threadId), "file_not_found", "from before their start date");
  hub.store.markMessageDeletedById(messageId);
  assert.equal(await answer(`${messageId}.0`, threadId), "file_not_found", "deleted since");
  for (const fileIds of ["x", {}, Array(21).fill("x").map((_, i) => `x${i}`), [upload, upload]]) {
    assert.equal((await save({ fileIds })).body.code, "invalid_files", JSON.stringify(fileIds));
  }
  assert.deepEqual(sent, []);
});

test("an upload needs the page itself, a name, a channel that takes files and room, and otherwise leaves nothing", async (t) => {
  const { hub, get, share, upload, uploaded, save, clock, threadId } = await withFiles(t, { config: {
    media: { maxAttachmentBytes: 1_048_576 },
    channels: { whatsapp: { enabled: true, allowSends: true }, upwork: { enabled: true, allowSends: true, mode: "edge" } },
  } });
  const { threadId: upwork } = receive(hub, "job", { text: "Hello", ts: NOW - 10 }, { channel: "upwork" });
  share(person("sam", [threadId, upwork], WHOLE));
  await get("/api/me");
  const before = snapshot(hub);
  const evil = { origin: "https://evil.example.test" };
  for (const [name, content, headers, thread, status, code] of [
    ["a.pdf", "x", evil, threadId, 403, "cross_origin"],
    ["a.pdf", "x", { "sec-fetch-site": "cross-site" }, threadId, 403, "cross_origin"],
    [" ", "x", {}, threadId, 400, "invalid_file_name"], ["a.pdf", "x", { "x-file-name": "%E0%A4" }, threadId, 400, "invalid_file_name"],
    ["big.pdf", "x".repeat(1_048_577), {}, threadId, 413, "too_large"], ["a.pdf", "", {}, threadId, 400, "file_refused"],
    ["a.pdf", "x", {}, upwork, 409, "files_refused"],
  ] as const) {
    const res = await upload(name, content, headers, thread);
    assert.deepEqual([res.status, res.body.code], [status, code], JSON.stringify([name, res.body]));
  }
  assert.equal(snapshot(hub), before);
  assert.match((await upload("big.pdf", "x".repeat(1_048_577))).body.message, /"big\.pdf" is too large\. One message can carry 1 MB/);
  const refused = Object.fromEntries((await get("/api/threads")).body.threads.map((thread: Json) => [thread.id, thread.filesRefused]));
  assert.equal(refused[threadId], null);
  assert.match(refused[upwork], /own website/);

  const halves = [await uploaded("one.pdf", "x".repeat(600_000)), await uploaded("two.pdf", "y".repeat(600_000))];
  const together = await save({ fileIds: halves });
  assert.deepEqual([together.status, together.body.code], [409, "files_refused"]);
  assert.match(together.body.message, /^These files are 1(\.\d)? MB together\. One message can carry 1 MB$/);

  database(hub).prepare("UPDATE attachments SET size = ? WHERE id = ?").run(500 * 1024 * 1024, halves[0]!);
  assert.deepEqual([(await upload("more.pdf")).body.code, (await upload("more.pdf")).status], ["upload_limit", 429]);
  clock.now += 86_400_001;
  assert.equal((await upload("more.pdf")).status, 201);
});

test("a file that only the channel's website has is listed, but cannot be opened or attached", async (t) => {
  const { hub, get, save, share, threadId, messageId } = await withFiles(t);
  const { threadId: job, messageId: posted } = receive(hub, "job", { text: "", ts: NOW - 10, attachments: [file("offer", { externalId: null })] });
  share(person("sam", [threadId, job], WHOLE));
  const listed = async (thread: string) => (await get(`/api/threads/${thread}/messages`)).body.messages[0].attachments;
  assert.deepEqual((await listed(threadId)).map(({ name, canOpen }: Json) => [name, canOpen]), [["brief.pdf", true]]);
  assert.deepEqual((await listed(job)).map(({ name, canOpen }: Json) => [name, canOpen]), [["offer.pdf", false]]);
  assert.deepEqual([messageId, posted].map((id) => hub.store.getMessageById(id)!.attachments[0]!.url), ["/api/attachments/brief", null]);
  const refused = await save({ fileIds: [`${posted}.0`] }, undefined, job);
  assert.deepEqual([refused.status, refused.body.code], [409, "files_refused"]);
  assert.match(refused.body.message, /only on WhatsApp\. Download it there/);
});

test("a repeat of a saved reply returns it, and the same request id with other files does not", async (t) => {
  const { uploaded, save } = await withFiles(t);
  const [one, two] = [await uploaded("one.pdf"), await uploaded("two.pdf")];
  const request = { fileIds: [one], clientRequestId: randomUUID() };
  const [first, again] = [await save(request), await save(request)];
  assert.deepEqual([first.status, again.status, again.body.draft], [201, 200, first.body.draft]);
  for (const fileIds of [[two], [one, two], [], undefined]) {
    assert.equal((await save({ ...request, fileIds })).body.code, "client_request_id_conflict", JSON.stringify(fileIds));
  }
});

test("an AI tool uploads what it wrote, uses what the person added, and sends both", async (t) => {
  const { hub, client, rpc, callTool, sent, threadId, messageId, uploaded } = await withFiles(t);
  await client.updateContractor("sam", { aiCanSend: true });
  const added = await uploaded("plan.pdf", "plan");
  const make = (args: object) => callTool("comms_upload_file", { threadId, name: "summary.csv", contentBase64: base64("a,b\n1,2"), ...args });
  const made = (await make({ mimeType: "text/csv" })).value.file;
  assert.deepEqual([made.name, made.size], ["summary.csv", 7]);
  for (const bad of [{ contentBase64: "not base64!" }, { contentBase64: "" }, { contentBase64: undefined }, { name: " " }, { name: 5 }, { mimeType: 5 }]) {
    assert.equal((await make(bad)).value.code, "invalid_arguments", JSON.stringify(bad));
  }

  const { draft } = (await callTool("comms_save_draft", { threadId, text: "Both files", fileIds: [added, made.id], clientRequestId: randomUUID() })).value;
  assert.deepEqual([draft.state, sent], ["waiting", []]);
  const done = await callTool("comms_send_draft", { draftId: draft.id, threadId, lastMessageId: messageId });
  assert.equal(done.value.draft.state, "sent", done.value.note);
  assert.deepEqual(delivered(sent[0]!), [["plan.pdf", "plan"], ["summary.csv", "a,b\n1,2"]]);

  const params = { name: "comms_upload_file", arguments: { threadId, name: "large.bin", contentBase64: "A".repeat(8 * 1024 * 1024) } };
  const files = () => database(hub).prepare("SELECT COUNT(*) AS n FROM contractor_files").get()!.n;
  const before = files();
  const large = await rpc("tools/call", params);
  assert.deepEqual([large.status, large.body.code, files()], [413, "too_large", before]);
});

test("a file name that holds the person's own name asks first, and a file that is gone says what to do", async (t) => {
  const { hub, save, send, sent, uploaded } = await withFiles(t);
  const named = (await save({ fileIds: [await uploaded("Plan by Sam.pdf")] })).body.draft.id;
  assert.deepEqual([(await send(named)).body.confirm, sent], [["ownName"], []]);
  assert.equal((await send(named, ["ownName"])).body.draft.state, "sent");

  const id = await uploaded("lost.pdf");
  const lost = (await save({ text: "And this one", fileIds: [id] })).body.draft.id;
  database(hub).prepare("DELETE FROM attachments WHERE id = ?").run(id);
  const res = await send(lost);
  assert.deepEqual([res.status, res.body.code, sent.length], [409, "attachment_not_found", 1]);
  assert.match(res.body.message, /Take the reply back and attach the file again/);
});

test("an upload that is still on its way when the owner takes the conversation back is not kept", async (t) => {
  const { hub, share, baseUrl, sameOrigin, threadId } = await withFiles(t);
  const { hostname, port } = new URL(baseUrl);
  const body = "x".repeat(1_000);
  const status = await new Promise<number>((resolve, reject) => {
    const req = httpRequest({
      hostname, port, method: "POST", path: `/api/threads/${threadId}/files`, agent: false,
      headers: { ...SAM, ...sameOrigin, "content-type": "application/pdf", "x-file-name": "a.pdf", "content-length": body.length },
    }, (res) => { res.resume().on("end", () => resolve(res.statusCode!)); });
    req.on("error", reject).flushHeaders();
    const find = t.mock.method(hub.store, "findContractorByEmail", (email: string) => {
      find.mock.restore();
      setImmediate(() => {
        share(person("sam", []));
        req.end(body);
      });
      return hub.store.findContractorByEmail(email);
    });
  });
  assert.equal(status, 404);
  assert.equal(database(hub).prepare("SELECT COUNT(*) AS n FROM contractor_files").get()!.n, 0);
});

/** Two conversations of one client, one with a file, and one conversation of another client. */
async function withClients(t: TestContext) {
  const context = await withFiles(t, { config: { clients: [
    { id: "acme", name: "Acme", rules: [{ externalThreadId: "ana" }, { externalThreadId: "acme-two" }] },
    { id: "blue", name: "Blue", rules: [{ externalThreadId: "blue" }] },
  ] } });
  const { hub, share, client, raw, sameOrigin, threadId, messageId, save } = context;
  const { threadId: second } = receive(hub, "acme-two", { text: "Hello", ts: NOW - 10 });
  const everything = person("sam", [threadId, second], WHOLE);
  share(everything);
  await client.updateContractor("sam", { aiCanSend: true });
  const draft = async (): Promise<string> =>
    (await save({ text: `Reply ${randomUUID()}`, fileIds: [`${messageId}.0`] }, SAM, second)).body.draft.id;
  const send = async (id: string) => {
    const res = await raw("POST", `/api/drafts/${id}/send`, { ...SAM, ...sameOrigin }, JSON.stringify({ threadId: second, confirmed: ["raceOk"] }));
    return { status: res.status, body: JSON.parse(res.text) };
  };
  const setClient = (thread: string, clientId: string) =>
    database(hub).prepare("UPDATE threads SET client_id = ? WHERE id = ?").run(clientId, thread);
  return { ...context, second, everything, draft, send, setClient };
}

test("a file that no longer belongs in a waiting reply stops it, for the contractor and for the owner", async (t) => {
  const { hub, client, share, sent, threadId, messageId, second, everything, draft, send, setClient } = await withClients(t);
  const approve = async (id: string) => {
    const { text } = hub.store.getContractorDraft(id)!;
    return client.approveContractorDraft(id, { threadId: second, text, clientRequestId: randomUUID(), confirmations: { raceOk: true } });
  };
  const [taken, moved, source, deleted] = [await draft(), await draft(), await draft(), await draft()];
  const refused = async (id: string) => {
    const { status, body } = await send(id);
    assert.deepEqual([status, body.code], [409, "draft_files_changed"]);
    assert.match(body.message, /not shared with you any more\. Take the reply back/);
  };
  share(person("sam", [second], WHOLE));
  await refused(taken);
  share(everything);
  for (const [id, thread] of [[moved, second], [source, threadId]] as const) {
    setClient(thread, "blue");
    await refused(id);
    await assert.rejects(approve(id), { status: 409, code: "draft_files_changed", message: /"brief\.pdf" was deleted or belongs to another client/ });
    setClient(thread, "acme");
  }
  hub.store.markMessageDeletedById(messageId);
  await refused(deleted);
  await assert.rejects(approve(deleted), { code: "draft_files_changed" });
  assert.deepEqual([sent.length, hub.store.listContractorDrafts({ state: "pending" }).length], [0, 4]);
  assert.equal(database(hub).prepare("SELECT COUNT(*) AS n FROM outbox WHERE state = 'prepared'").get()!.n, 0, "none can still go out on its own");
});

test("a file that a sync moved to a message of its own still goes out", async (t) => {
  const { hub, sent, threadId, save, send } = await withFiles(t);
  const both = { text: "Two files", ts: NOW - 5, externalId: "both", attachments: [file("one"), file("two")] };
  const { messageId } = receive(hub, "ana", both);
  const { id } = (await save({ fileIds: [`${messageId}.1`] })).body.draft;
  receive(hub, "ana", { ...both, attachments: [file("one")] });
  receive(hub, "ana", { ...both, text: "", externalId: "split", attachments: [file("two")] });
  assert.equal(hub.store.getMessageById(messageId)!.attachments.length, 1);
  assert.equal((await send(id, ["raceOk"])).body.draft?.state, "sent");
  assert.deepEqual([delivered(sent[0]!), hub.getThreadMessages(threadId).messages.length], [[["two.pdf", "bytes of two.pdf"]], 4]);
});

test("a contractor who loses their access while the files load sends nothing", async (t) => {
  const { hub, client, share, sent, callTool, second, everything, draft, send } = await withClients(t);
  const during = (change: () => unknown) => {
    const read = t.mock.method(hub, "readAttachment", async (id: string) => {
      read.mock.restore();
      const file = await hub.readAttachment(id);
      await change();
      return file;
    });
  };
  const waiting = await draft();
  for (const [change, undo, code] of [
    [() => client.updateContractor("sam", { canSend: false }), () => client.updateContractor("sam", { canSend: true, aiCanSend: true }), "sending_off"],
    [() => client.updateContractor("sam", { enabled: false }), () => client.updateContractor("sam", { enabled: true }), "sending_off"],
    [() => share(person("sam", [])), () => share(everything), "not_found"],
  ] as const) {
    during(change);
    assert.equal((await send(waiting)).body.code, code);
    await undo();
  }
  const lastMessageId = hub.getThreadMessages(second).messages.at(-1)!.id;
  const tool = () => callTool("comms_send_draft", { draftId: waiting, threadId: second, lastMessageId });
  for (const [off, on] of [[{ aiCanSend: false }, { aiCanSend: true }], [{ mcpEnabled: false }, { mcpEnabled: true, aiCanSend: true }]]) {
    during(() => client.updateContractor("sam", off!));
    assert.equal((await tool()).value.code, "sending_off", JSON.stringify(off));
    await client.updateContractor("sam", on!);
  }
  assert.equal(sent.length, 0);
  assert.equal((await tool()).value.draft.state, "sent");
});

test("uploads at the same time cannot pass the daily limit, and one person can have only a few", async (t) => {
  const { hub, baseUrl, sameOrigin, threadId, upload, uploaded } = await withFiles(t);
  const first = await uploaded("first.pdf");
  const setSize = (size: number) => database(hub).prepare("UPDATE attachments SET size = ? WHERE id = ?").run(size, first);
  setSize(500 * 1024 * 1024 - 1_500);
  let finishWriting = () => {};
  const written = new Promise<void>((resolve) => { finishWriting = resolve; });
  const started = new Promise<void>((resolve) => {
    const save = t.mock.method(hub, "saveAttachment", async (input: Parameters<typeof hub.saveAttachment>[0]) => {
      save.mock.restore();
      resolve();
      await written;
      return hub.saveAttachment(input);
    });
  });
  const slowWrite = upload("a.pdf", "a".repeat(1_000));
  await started;
  const meanwhile = await upload("b.pdf", "b".repeat(1_000));
  finishWriting();
  assert.deepEqual([meanwhile.body.code, (await slowWrite).status], ["upload_limit", 201]);
  setSize(1);

  const { hostname, port } = new URL(baseUrl);
  const slow = Array.from({ length: 4 }, () => {
    const req = httpRequest({
      hostname, port, method: "POST", path: `/api/threads/${threadId}/files`, agent: false,
      headers: { ...SAM, ...sameOrigin, "content-type": "application/pdf", "x-file-name": "slow.pdf", "content-length": 10 },
    });
    req.on("error", () => {}).flushHeaders();
    return req;
  });
  const until = async (status: number) => {
    for (let i = 0; i < 200; i++) {
      const answer = await upload("next.pdf");
      if (answer.status === status) return answer.body;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`No answer with ${status}`);
  };
  const refused = await until(429).finally(() => slow.forEach((req) => req.destroy()));
  assert.equal(refused.code, "too_many_uploads");
  await until(201);
});

test("a database from before files keeps its waiting replies, which have none", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "comms-contractor-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hub.db");
  const first = new SqliteStore(path);
  first.addContractorPerson({ id: "sam", name: "Sam Example", email: "sam@example.test" }, NOW);
  const { id: threadId } = first.openNewChat({ channel: "whatsapp", accountId: "default", address: "1", externalId: "1", now: NOW })!;
  const add = (store: SqliteStore, text: string, files: Parameters<SqliteStore["addContractorDraft"]>[0]["files"]) => store.addContractorDraft({
    personId: "sam", personName: "Sam Example", threadId, text, textHash: text, files, sinceMessageId: null, threadHead: 0,
    clientRequestId: randomUUID(), createdAt: NOW,
  }, 100);
  add(first, "Old", []);
  first.close();
  const old = new DatabaseSync(path);
  old.exec("ALTER TABLE contractor_drafts DROP COLUMN files_json; DROP TABLE contractor_files");
  old.close();

  const store = new SqliteStore(path);
  t.after(() => store.close());
  const plan = { id: "att_1", attachmentId: "att_1", name: "plan.pdf", size: 4 };
  add(store, "New", [plan]);
  assert.deepEqual(new Map(store.listContractorDrafts().map(({ text, files }) => [text, files])), new Map([["Old", []], ["New", [plan]]]));
  assert.deepEqual(store.listContractorFiles("sam", threadId, { unused: true }), []);
});
