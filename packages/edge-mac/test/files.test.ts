import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { CommsHubClient } from "@comms-hub/contracts";
import { createHubServer, createMemoryHub } from "@comms-hub/core";
import {
  IMessageAdapter,
  type ImsgMessage,
  type ImsgRunner,
  type ImsgSendParams,
  type MessagesFileOptions,
} from "@comms-hub/adapter-imessage";
import { InMemoryEdgeStateStore, MacEdgeWorker } from "../src/index.ts";

const AT = "2026-12-19T10:00:00.000Z";
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(600, 1), Buffer.from([0xff, 0xd9])]);

function row(id: number, more: Partial<ImsgMessage> = {}): ImsgMessage {
  return { id, guid: `guid-${id}`, chat_id: 42, sender: "+15551112222", is_from_me: false, created_at: AT, text: `m${id}`, ...more };
}

async function setup(t: TestContext, rows: ImsgMessage[], opts: {
  convert?: MessagesFileOptions["convert"]; maxAttachmentBytes?: number;
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "comms-hub-files-test-"));
  const filesDir = path.join(dir, "Attachments");
  const sendFilesDir = path.join(dir, "send");
  fs.mkdirSync(filesDir);
  const stateStore = new InMemoryEdgeStateStore();
  const sends: ImsgSendParams[] = [];
  const outcomes: ("sent" | "failed_before_send")[] = [];
  let historyReads = 0;
  const runner: ImsgRunner = {
    status: async () => ({ ok: true, fullDiskAccess: true }),
    listChats: async () => [{ id: 42, identifier: "+15551112222", is_group: false, participants: ["+15551112222"] }],
    getHistory: async (_chat, query) => {
      if (query?.since) historyReads += 1;
      return rows;
    },
    send: async (params) => {
      sends.push(params);
      const outcome = outcomes.shift() ?? "sent";
      return { outcome, externalMessageId: outcome === "sent" ? `sent-${sends.length}` : null, error: outcome === "sent" ? null : "refused" };
    },
  };
  const token = randomUUID();
  const edgeToken = randomUUID();
  const hub = createMemoryHub({ config: {
    server: { insecureTestMode: false }, auth: { bearerToken: token, edgeToken },
    channels: { imessage: { enabled: true, allowSends: true, hostAffinity: "mac" } },
    ...(opts.maxAttachmentBytes && { media: { maxAttachmentBytes: opts.maxAttachmentBytes } }),
  } });
  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0, "127.0.0.1");
  t.after(async () => {
    await server.close();
    await hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let failInbound = false;
  const newWorker = () => new MacEdgeWorker({
    edgeId: "mac", hubUrl: baseUrl, edgeToken, sendFilesDir, stateStore,
    adapters: [new IMessageAdapter({ runner, allowSends: true, files: { filesDir, convert: opts.convert } })],
    fetchImpl: async (url, init) => failInbound && String(url).endsWith("/inbound")
      ? new Response("{}", { status: 503 }) : fetch(url, init),
  });
  const worker = newWorker();
  const open = (id: string, query = "") =>
    fetch(`${baseUrl}/api/attachments/${encodeURIComponent(id)}${query}`, { headers: { authorization: `Bearer ${token}` } });
  /** Opens a file the way the app does, with the worker's next round answering it. */
  const openThroughMac = async (id: string) => {
    const response = open(id);
    for (let i = 0; i < 200 && !waitingFor(id); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    await worker.runTick();
    return response;
  };
  const waitingFor = (id: string) =>
    hub.pullEdgeOutbox({ edgeId: "mac", channels: ["imessage"] }).attachmentRequests?.some((r) => r.id === id) ?? false;
  return {
    hub, worker, newWorker, sends, outcomes, filesDir, sendFilesDir, open, openThroughMac, edgeToken, baseUrl,
    client: new CommsHubClient({ baseUrl, token }),
    historyReads: () => historyReads,
    failInbound: (fail: boolean) => { failInbound = fail; },
    messages: () => hub.getThreadMessages(hub.listThreads({ channel: "imessage" }).threads[0]!.id).messages,
  };
}

function photo(filesDir: string, name: string, bytes: Uint8Array, folder = "aa"): string {
  const file = path.join(filesDir, folder, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

test("a photo in Messages opens through the Mac as a JPEG, and only the first time asks the Mac", async (t) => {
  const rows = [row(1)];
  const s = await setup(t, rows, { convert: async (_command, args) => { fs.writeFileSync(args.at(-1)!, JPEG); } });
  const file = photo(s.filesDir, "IMG_1.HEIC", Buffer.alloc(900, 7));
  rows[0] = row(1, { attachments: [{
    guid: "p1", transfer_name: "Foto\u202f\u00e9.HEIC", original_path: file, mime_type: "image/heic", total_bytes: 900,
  }] });
  await s.worker.runTick();
  const listed = s.messages()[0]!.attachments[0]!;
  assert.equal(listed.mime, "image/heic");

  const opened = await s.openThroughMac(listed.id);
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.get("content-type"), "image/jpeg");
  assert.match(opened.headers.get("content-disposition")!, /filename="Foto__\.jpg"; filename\*=UTF-8''Foto%E2%80%AF%C3%A9\.jpg$/);
  assert.deepEqual(Buffer.from(await opened.arrayBuffer()), JPEG);

  const reads = s.historyReads();
  assert.equal((await s.open(listed.id)).status, 200);
  assert.equal(s.historyReads(), reads);
});

test("a picture macOS cut short is not used: the original goes out instead", async (t) => {
  const rows = [row(1)];
  const s = await setup(t, rows, { convert: async (_command, args) => { fs.writeFileSync(args.at(-1)!, JPEG.subarray(0, 550)); } });
  const original = Buffer.alloc(900, 7);
  rows[0] = row(1, { attachments: [{
    guid: "p1", transfer_name: "a.heic", original_path: photo(s.filesDir, "a.heic", original), mime_type: "image/heic",
  }] });
  await s.worker.runTick();
  const opened = await s.openThroughMac("imessage:att:p1");
  assert.equal(opened.headers.get("content-type"), "image/heic");
  assert.deepEqual(Buffer.from(await opened.arrayBuffer()), original);
});

test("a file still being read holds up neither messages nor the other files", async (t) => {
  const rows = [row(1)];
  let finish = () => {};
  const reading = new Promise<void>((resolve) => { finish = resolve; });
  const s = await setup(t, rows, { convert: async (_command, args) => {
    await reading;
    fs.writeFileSync(args.at(-1)!, JPEG);
  } });
  rows[0] = row(1, { attachments: [
    { guid: "slow", transfer_name: "a.heic", original_path: photo(s.filesDir, "a.heic", Buffer.alloc(900)) },
    { guid: "quick", transfer_name: "b.png", original_path: photo(s.filesDir, "b.png", Buffer.alloc(10)) },
  ] });
  await s.worker.runTick();
  const slow = s.openThroughMac("imessage:att:slow");
  assert.equal((await s.openThroughMac("imessage:att:quick")).status, 200);
  rows.push(row(2, { created_at: "2026-12-19T10:05:00.000Z" }));
  await s.worker.runTick();
  assert.ok(s.messages().some((m) => m.externalId === "2"));
  finish();
  assert.equal((await slow).status, 200);
});

test("a file that cannot be opened says why", async (t) => {
  const rows = [row(1)];
  const s = await setup(t, rows, { maxAttachmentBytes: 1000 });
  const outside = path.join(path.dirname(s.filesDir), "private.txt");
  fs.writeFileSync(outside, "not a Messages file");
  fs.mkdirSync(path.join(s.filesDir, "aa"));
  fs.symlinkSync(outside, path.join(s.filesDir, "aa", "link.txt"));
  rows[0] = row(1, { attachments: [
    { guid: "cloud", transfer_name: "a.png", original_path: path.join(s.filesDir, "aa", "gone.png"), total_bytes: 5 },
    { guid: "large", transfer_name: "b.png", original_path: photo(s.filesDir, "b.png", Buffer.alloc(1001)) },
    { guid: "outside", transfer_name: "c.txt", original_path: outside },
    { guid: "link", transfer_name: "d.txt", original_path: path.join(s.filesDir, "aa", "link.txt") },
  ] });
  await s.worker.runTick();
  for (const [guid, status, code] of [
    ["cloud", 404, "attachment_not_on_device"], ["large", 413, "attachment_too_large"],
    ["outside", 502, "attachment_unreadable"], ["link", 502, "attachment_unreadable"],
  ] as const) {
    const res = await s.openThroughMac(`imessage:att:${guid}`);
    assert.equal(res.status, status, guid);
    assert.equal(((await res.json()) as { code: string }).code, code);
  }
  const reads = s.historyReads();
  assert.equal((await s.open("imessage:att:cloud")).status, 404);
  assert.equal(s.historyReads(), reads);
});

test("the Mac worker can only deliver files someone opened and read files it is sending", async (t) => {
  const s = await setup(t, [row(1, { attachments: [{ guid: "p1", transfer_name: "a.png" }] })]);
  await s.worker.runTick();
  const edge = (id: string, method: string) => fetch(`${s.baseUrl}/api/edge/attachments/${encodeURIComponent(id)}`, {
    method, headers: { authorization: `Bearer ${s.edgeToken}` }, ...(method === "POST" && { body: "x" }),
  });
  assert.equal((await edge("imessage:att:p1", "POST")).status, 404);
  const other = await s.hub.saveAttachment({ bytes: Buffer.from("x"), name: "other.png", mime: "image/png" });
  assert.equal((await edge(other.id, "GET")).status, 404);
});

test("every attached file is sent, in order, and a half-sent message is never reported as unsent", async (t) => {
  const s = await setup(t, [row(1)]);
  await s.worker.runTick();
  const threadId = s.hub.listThreads({ channel: "imessage" }).threads[0]!.id;
  const send = async (confirmations?: { readonly resendOk: true }) => {
    const files = await Promise.all(["one.png", "two.png"].map((name) =>
      s.hub.saveAttachment({ bytes: Buffer.from(name), name, mime: "image/png" })));
    const draft = await s.hub.prepareMessage({ threadId, text: "Here you go", attachmentIds: files.map((f) => f.id) });
    await s.hub.sendMessage({ draftId: draft.draftId, clientRequestId: randomUUID(), textHash: draft.textHash, confirmations });
    await s.worker.runTick();
    return s.hub.store.getOutboxByDraftId(draft.draftId)!;
  };
  assert.equal((await send()).state, "sent");
  assert.deepEqual(s.sends.map((p) => [p.text, fs.readFileSync(p.file!, "utf8")]), [["Here you go", "one.png"], ["", "two.png"]]);
  assert.equal(fs.statSync(s.sendFilesDir).mode & 0o077, 0);
  assert.deepEqual(s.messages().find((m) => m.isFromMe)!.attachments.map((a) => a.name), ["one.png", "two.png"]);

  await assert.rejects(send(), { code: "gate_denied" }, "the same files again count as the same message");
  s.outcomes.push("sent", "failed_before_send");
  const half = await send({ resendOk: true });
  assert.equal(half.state, "uncertain");
  assert.match(half.error!, /Sent 1 of 2 files/);
});

test("a message sent through the hub shows once after the Mac lists it, and quotes nothing it did not answer", async (t) => {
  const rows = [row(1)];
  const s = await setup(t, rows);
  await s.worker.runTick();
  const threadId = s.hub.listThreads({ channel: "imessage" }).threads[0]!.id;
  const draft = await s.hub.prepareMessage({ threadId, text: "On my way" });
  await s.hub.sendMessage({ draftId: draft.draftId, clientRequestId: randomUUID(), textHash: draft.textHash });
  await s.worker.runTick();
  const mine = () => s.messages().filter((m) => m.isFromMe).map((m) => [m.id, m.externalId, m.text, m.replyTo]);
  const id = mine()[0]![0];
  assert.deepEqual(mine(), [[id, "sent-1", "On my way", null]]);

  rows.push(row(2, {
    guid: "sent-1", is_from_me: true, text: "On my way", created_at: "2026-12-19T10:05:00.000Z",
    reply_to_guid: "guid-1", reply_to_text: "m1",
  }));
  await s.worker.runTick();
  assert.deepEqual(mine(), [[id, "2", "On my way", null]]);
});

test("tapbacks and replies reach the hub, also when the hub was away while they changed", async (t) => {
  const like = { type: "like", emoji: "\u{1F44D}", sender: "+15551112222", is_from_me: false, created_at: AT };
  const love = { type: "love", emoji: null, sender: null, is_from_me: true, created_at: AT };
  const rows = [row(1, { reactions: [like] }), row(2, { thread_originator_guid: "guid-1", reply_to_text: "m1" })];
  const s = await setup(t, rows);
  await s.worker.runTick();
  const shown = () => s.messages().find((m) => m.externalId === "1")!.reactions.map((r) => [r.key, r.senderId]);
  assert.deepEqual(shown(), [["\u{1F44D}", "+15551112222"]]);
  assert.deepEqual(s.messages().find((m) => m.externalId === "2")!.replyTo, { id: "1", text: "m1" });

  rows[0] = row(1, { reactions: [love] });
  s.failInbound(true);
  await s.worker.runTick();
  assert.deepEqual(shown(), [["\u{1F44D}", "+15551112222"]]);
  s.failInbound(false);
  await s.worker.runTick();
  assert.deepEqual(shown(), [["\u2764\ufe0f", "me"]]);

  rows[0] = row(1);
  await s.newWorker().runTick();
  assert.deepEqual(shown(), []);
});
