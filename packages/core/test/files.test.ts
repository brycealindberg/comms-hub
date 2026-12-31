import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AdapterSendRequest } from "@comms-hub/contracts";
import { MediaStore } from "../src/index.ts";
import { NOW, database, file, receive, setup } from "./contractorHelpers.ts";

const contents = ({ attachments }: AdapterSendRequest) =>
  (attachments ?? []).map(({ name, bytesBase64 }) => [name, Buffer.from(bytesBase64 ?? "", "base64").toString()]);

async function withChat(t: TestContext, options: Parameters<typeof setup>[1] = {}) {
  const context = await setup(t, options);
  const { hub, client, ownerUrl } = context;
  const { threadId, messageId } = receive(hub, "ana", { text: "Can you send the plan?", ts: NOW - 10, attachments: [file("brief")] });
  const upload = async (name: string, content = `content of ${name}`, mime = "application/pdf") =>
    (await client.uploadAttachment({ name, mime, bytesBase64: Buffer.from(content).toString("base64") })).attachment.id;
  const prepare = (attachmentIds: readonly string[], text = "Here it is", thread = threadId) =>
    client.prepareMessage({ threadId: thread, text, attachmentIds });
  const send = async (attachmentIds: readonly string[], text?: string) => {
    const { draftId, textHash } = await prepare(attachmentIds, text);
    return (await client.sendMessage({ draftId, textHash, clientRequestId: randomUUID(), confirmations: { raceOk: true } })).outbox;
  };
  const rpc = async (method: string, params: object) => {
    const res = await fetch(`${ownerUrl}/mcp`, {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return (await res.json()).result;
  };
  const callTool = async (name: string, args: object) => {
    const { content: [content], isError } = await rpc("tools/call", { name, arguments: args });
    return { content, isError: isError === true, value: content.type === "text" && /^[[{]/.test(content.text) ? JSON.parse(content.text) : null };
  };
  return { ...context, threadId, messageId, upload, prepare, send, rpc, callTool };
}

test("a message goes out with its files in order, also without words, and the hub shows them", async (t) => {
  const { hub, clock, sent, threadId, upload, send, prepare } = await withChat(t);
  await send([await upload("one.pdf", "1"), await upload("two.pdf", "2")]);
  clock.now += 1_000;
  await send([await upload("three.pdf", "3")], "");
  assert.deepEqual(sent.map((req) => [req.text, contents(req)]),
    [["Here it is", [["one.pdf", "1"], ["two.pdf", "2"]]], ["", [["three.pdf", "3"]]]]);
  const shown = hub.getThreadMessages(threadId).messages.filter(({ isFromMe }) => isFromMe);
  assert.deepEqual(shown.map(({ attachments }) => attachments.map(({ name }) => name)), [["one.pdf", "two.pdf"], ["three.pdf"]]);
  assert.equal((await prepare([], " ")).verdict.hardBlocked, true, "without files there must be words");
});

test("a file from an earlier message is sent as a copy, and the message keeps its own", async (t) => {
  const { hub, client, sent, threadId, messageId, send } = await withChat(t);
  const { threadId: other } = receive(hub, "ben", { text: "Hello", ts: NOW - 5 });
  const original = hub.store.getMessageById(messageId)!.attachments[0]!;
  assert.equal(original.url, `/api/attachments/${original.id}`, "a channel that gives no address still has a file to open");
  assert.equal(await (await fetch(client.attachmentUrl(original.id))).text(), "bytes of brief.pdf");
  const { draftId, textHash } = await client.prepareMessage({ threadId: other, text: "See this", attachmentIds: [original.id] });
  await client.sendMessage({ draftId, textHash, clientRequestId: randomUUID() });
  await send([original.id]);
  assert.deepEqual(sent.map(contents), [[["brief.pdf", "bytes of brief.pdf"]], [["brief.pdf", "bytes of brief.pdf"]]]);
  assert.deepEqual(hub.store.getMessageById(messageId)!.attachments, [original]);
  assert.equal(hub.getThreadMessages(threadId).messages.at(-1)!.attachments.length, 1);
});

test("the same file uploaded again counts as the same message, and another file does not", async (t) => {
  const { upload, send, prepare } = await withChat(t);
  await send([await upload("plan.pdf", "plan")]);
  const confirmations = async (name: string, content: string) =>
    (await prepare([await upload(name, content)])).verdict.requiredConfirmations;
  assert.ok((await confirmations("plan (1).pdf", "plan")).includes("resendOk"));
  assert.ok(!(await confirmations("plan.pdf", "plan v2")).includes("resendOk"));
});

test("files that a channel cannot take are refused before there is a draft", async (t) => {
  const { hub, upload, prepare, sent } = await withChat(t, { config: {
    media: { maxAttachmentBytes: 1_048_576 },
    channels: { whatsapp: { enabled: true, allowSends: true }, upwork: { enabled: true, allowSends: true, mode: "edge" } },
  } });
  const { threadId: job } = receive(hub, "job", { text: "Hello", ts: NOW }, { channel: "upwork" });
  const small = await upload("small.pdf");
  await assert.rejects(prepare([small], "Here it is", job), { status: 400, code: "files_refused", message: "Upwork takes files only on its own website" });
  const halves = [await upload("one.pdf", "1".repeat(600_000)), await upload("two.pdf", "2".repeat(600_000))];
  await assert.rejects(prepare(halves), { code: "files_refused", message: /MB together\. One message can carry 1 MB/ });
  await assert.rejects(prepare(Array.from({ length: 21 }, (_, i) => `att_${i}`)), { code: "invalid_attachments" });
  await assert.rejects(prepare(["att_none"]), { status: 404, code: "attachment_not_found" });

  const { threadId: mail } = receive(hub, "mail", { text: "Hello", ts: NOW });
  const adapter = (hub as unknown as { adapters: Map<string, { refuseFiles?: unknown }> }).adapters.get("whatsapp")!;
  adapter.refuseFiles = ({ files }: { files: readonly { name: string }[] }) => files.length > 0 ? `No room for ${files[0]!.name}` : null;
  await assert.rejects(prepare([small], "Here it is", mail), { code: "files_refused", message: "No room for small.pdf" });
  assert.deepEqual(sent, []);
});

test("an AI tool uploads a file, sends it, and opens files that came in", async (t) => {
  const { hub, sent, threadId, messageId, upload, rpc, callTool } = await withChat(t);
  const tools = (await rpc("tools/list", {})).tools as { name: string; inputSchema: { properties: object } }[];
  assert.ok(!("path" in tools.find(({ name }) => name === "comms_upload_file")!.inputSchema.properties), "it must not read the hub's own disk");
  assert.equal((await callTool("comms_upload_file", { path: "/etc/hostname", name: "a" })).isError, true);

  const large = "x".repeat(3 * 1024 * 1024);
  const uploaded = await callTool("comms_upload_file", { name: "plan.pdf", mimeType: "application/pdf", contentBase64: Buffer.from(large).toString("base64") });
  const { id } = uploaded.value.attachment;
  assert.equal((await callTool("comms_prepare_message", { threadId, text: "" })).isError, true);
  const prepared = (await callTool("comms_prepare_message", { threadId, text: "", attachmentIds: [id] })).value;
  const { isError } = await callTool("comms_send_message", { draftId: prepared.draftId, textHash: prepared.textHash, clientRequestId: randomUUID() });
  assert.deepEqual([isError, contents(sent[0]!)], [false, [["plan.pdf", large]]]);

  const open = async (attachmentId: string) => (await callTool("comms_open_file", { attachmentId })).content;
  assert.deepEqual(await open(await upload("a.png", "png", "image/png")),
    { type: "image", data: Buffer.from("png").toString("base64"), mimeType: "image/png" });
  assert.deepEqual(await open(await upload("a.csv", "a,b", "text/csv")), { type: "text", text: "a,b" });
  const received = hub.store.getMessageById(messageId)!.attachments[0]!.id;
  const { type, resource } = await open(received);
  assert.deepEqual([type, resource.mimeType, Buffer.from(resource.blob, "base64").toString()], ["resource", "application/pdf", "bytes of brief.pdf"]);
  assert.equal((await callTool("comms_open_file", { attachmentId: await upload("big.pdf", "x".repeat(10_000_001)) })).value.code, "file_too_large");
  assert.equal((await callTool("comms_open_file", { attachmentId: "att_none" })).value.code, "attachment_not_found");
});

test("two messages prepared with the same upload both go out, and both keep their file", async (t) => {
  const { hub, client, sent, threadId, upload, prepare } = await withChat(t);
  const id = await upload("plan.pdf", "plan");
  const drafts = [await prepare([id], "First"), await prepare([id], "Second")];
  for (const { draftId, textHash } of drafts) {
    await client.sendMessage({ draftId, textHash, clientRequestId: randomUUID(), confirmations: { raceOk: true } });
  }
  assert.deepEqual(sent.map(contents), [[["plan.pdf", "plan"]], [["plan.pdf", "plan"]]]);
  const kept = hub.getThreadMessages(threadId).messages.filter(({ isFromMe }) => isFromMe).flatMap(({ attachments }) => attachments);
  assert.equal(new Set(kept.map((attachment) => attachment.id)).size, 2);
  for (const attachment of kept) assert.equal(await (await fetch(client.attachmentUrl(attachment.id))).text(), "plan");
});

test("a Mac that repeats its report leaves the sent message and its file as they are", async (t) => {
  const { hub, client, upload } = await withChat(t, { config: { channels: { imessage: { enabled: true, allowSends: true, hostAffinity: "mac" } } } });
  const { threadId } = receive(hub, "5", { text: "Hello", ts: NOW - 10 }, { channel: "imessage" });
  const { draftId, textHash } = await client.prepareMessage({ threadId, text: "Here", attachmentIds: [await upload("plan.pdf")] });
  await client.sendMessage({ draftId, textHash, clientRequestId: randomUUID() });
  hub.pullEdgeOutbox({ edgeId: "mac-edge", channels: ["imessage"] });
  const report = () => hub.ackEdgeOutbox({ edgeId: "mac-edge", draftId, outcome: "sent", externalMessageId: "guid-1", ts: NOW });
  const state = () => [database(hub).prepare("SELECT COUNT(*) AS n FROM attachments").get()!.n, hub.getThreadMessages(threadId).messages.length];
  report();
  const before = state();
  report();
  assert.deepEqual(state(), before);
  // The channel lists the message under its own id, and names the reported one.
  database(hub).prepare("UPDATE messages SET external_id = 'listed', sent_external_id = 'guid-1' WHERE external_id = 'guid-1'").run();
  report();
  assert.deepEqual(state(), before);
});

test("a message that the channel confirms late is shown with its files", async (t) => {
  const { hub, threadId, upload, prepare, client } = await withChat(t);
  const { adapters } = hub as unknown as { adapters: Map<string, { send: unknown }> };
  adapters.get("whatsapp")!.send = async () => ({
    outcome: "uncertain", error: "Not confirmed", pendingDelivery: { unconfirmedIds: ["$one", "$two"], externalMessageId: "$two" },
  });
  const { draftId, textHash } = await prepare([await upload("one.pdf"), await upload("two.pdf")]);
  const { outbox } = await client.sendMessage({ draftId, textHash, clientRequestId: randomUUID() });
  const shown = () => hub.getThreadMessages(threadId).messages.filter(({ isFromMe }) => isFromMe)
    .map(({ text, attachments }) => [text, attachments.map(({ name }) => name)]);
  assert.deepEqual([outbox.state, shown()], ["uncertain", []]);
  for (const externalMessageId of ["$one", "$two"]) {
    hub.ingestInboundEvent({ kind: "message.delivered", channel: "whatsapp", accountId: "default", externalThreadId: "ana", externalMessageId });
  }
  assert.deepEqual([hub.store.getOutboxByDraftId(draftId)!.state, shown()], ["sent", [["Here it is", ["one.pdf", "two.pdf"]]]]);
});

test("a file on the disk is always read whole, also while the same file is stored again, and a damaged one is not read", async (t) => {
  const { hub } = await withChat(t);
  const mediaDir = mkdtempSync(join(tmpdir(), "comms-files-"));
  t.after(() => rmSync(mediaDir, { recursive: true, force: true }));
  const media = new MediaStore({ mediaDir, config: hub.config.media, store: hub.store });
  const bytes = randomBytes(8_000_000);
  const { id } = await media.saveAttachment({ bytes, name: "plan.pdf", mime: "application/pdf" });
  const { storagePath } = hub.store.getAttachment(id)!;
  for (let i = 0; i < 12; i++) {
    const again = media.saveAttachment({ bytes, name: "again.pdf", mime: "application/pdf" });
    await new Promise((resolve) => setTimeout(resolve, i / 2));
    assert.equal((await media.readAttachment(id))?.bytes.byteLength, bytes.byteLength);
    await again;
  }
  assert.equal(readdirSync(join(storagePath!, "..")).length, 1, "no half-written file stays");
  writeFileSync(storagePath!, bytes.subarray(0, 5_000));
  assert.equal(await media.readAttachment(id), null);
});
