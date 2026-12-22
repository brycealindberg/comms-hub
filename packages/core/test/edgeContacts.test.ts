import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";
import type { EdgeContactsSyncRequest, InboundEvent } from "@comms-hub/contracts";
import {
  createHubServer, createMemoryHub, isRawHandleTitle, normalizeHandleForMatch, phoneLookupKeys, SqliteStore,
} from "../src/index.ts";

const person = {
  externalId: "card-1", displayName: "Casey Lee",
  phones: ["+1 (555) 101-0101", "0412 345 678"], emails: ["Casey@example.test"],
};
const batch: EdgeContactsSyncRequest = { edgeId: "mac-1", contacts: [person] };

function event(channel: string, handle: string, opts: {
  title?: string; externalId?: string; sender?: string; senderId?: string; group?: boolean; fromMe?: boolean;
} = {}): InboundEvent {
  const accountId = "test";
  return {
    kind: "message.upserted", channel, accountId,
    thread: {
      externalId: opts.externalId ?? handle, accountId, title: opts.title ?? handle,
      isGroup: opts.group ?? false, participantHandles: [handle],
    },
    message: {
      channel, externalId: opts.externalId ?? handle, sender: opts.sender ?? handle,
      senderId: opts.senderId ?? handle, isFromMe: opts.fromMe ?? false,
      ts: 1, text: "Hello", edits: [], deleted: false, reactions: [], attachments: [], truncated: false,
    },
  };
}

test("lookup keys handle local, international and WhatsApp formats without changing legacy normalization", () => {
  assert.deepEqual(phoneLookupKeys("+1 (555) 101-0101"), ["15551010101", "5551010101"]);
  assert.deepEqual(phoneLookupKeys("15551010101:2@s.whatsapp.net"), phoneLookupKeys("+15551010101"));
  for (const handle of ["0412 345 678", "412345678", "+10412345678", "61412345678@lid"]) {
    assert.ok(phoneLookupKeys(handle).includes("61412345678"));
  }
  assert.ok(phoneLookupKeys("+61412345678").includes("0412345678"));
  assert.equal(normalizeHandleForMatch("0412345678", "imessage"), "+10412345678");
  for (const title of ["Casey 5551010101", "Team 2025", "Casey <casey@example.test>"]) {
    assert.equal(isRawHandleTitle(title), false);
    assert.deepEqual(phoneLookupKeys(title), []);
  }
  assert.ok(isRawHandleTitle("!room:server", "!room:server"));
  assert.ok(isRawHandleTitle("15551010101@lid"));
  assert.ok(isRawHandleTitle("CASEY@example.test"));
});

test("sync backfills direct threads once and re-resolves renamed contacts without losing handles", t => {
  const store = new SqliteStore(":memory:");
  t.after(() => store.close());
  const threads = [
    event("imessage", "+61412345678", { externalId: "41", title: "41" }),
    event("whatsapp", "15551010101@s.whatsapp.net"),
    event("calls", "(555) 101-0101"),
    event("gmail", "CASEY@EXAMPLE.TEST", { externalId: "mail-thread" }),
  ].map(e => store.ingestEvent(e).thread!);
  const named = store.ingestEvent(event("imessage", "0412345678", {
    title: "Work line", sender: "Casey from work",
  })).thread!;
  const group = store.ingestEvent(event("whatsapp", "+15551010101", {
    group: true, externalId: "group-1",
  })).thread!;
  assert.deepEqual(store.syncEdgeContacts(batch), { ok: true, synced: 1, identities: 8, threadsUpdated: 4 });
  assert.equal(store.syncEdgeContacts(batch).threadsUpdated, 0);
  assert.equal(store.listContacts().length, 1);
  assert.equal(store.listContacts()[0]?.identities.length, 8);
  assert.equal(store.getThread(named.id)?.title, "Work line");
  assert.equal(store.getThreadMessages(named.id)?.messages[0]?.sender, "Casey from work");
  assert.equal(store.getThread(group.id)?.title, "+15551010101");
  assert.equal(store.getThreadMessages(group.id)?.messages[0]?.sender, person.displayName);
  for (const thread of threads) {
    const read = store.getThread(thread.id)!;
    assert.equal(read.title, person.displayName);
    assert.equal(read.lastMessageSender, person.displayName);
    assert.equal(store.listThreads().threads.find(r => r.id === thread.id)?.title, person.displayName);
    const msg = store.getThreadMessages(thread.id)!.messages[0]!;
    assert.equal(msg.sender, person.displayName);
    assert.equal(msg.senderId, thread.participantHandles[0]);
    assert.deepEqual(read.participantHandles, thread.participantHandles);
  }
  const renamed = { ...person, displayName: "Casey Smith" };
  assert.equal(store.syncEdgeContacts({ ...batch, contacts: [renamed] }).threadsUpdated, 4);
  for (const thread of threads) {
    assert.equal(store.getThread(thread.id)?.title, renamed.displayName);
    assert.equal(store.getThreadMessages(thread.id)?.messages[0]?.sender, renamed.displayName);
  }
});

test("live ingest resolves direct titles, LID senders and emails while retaining names, subjects and outbound senders", t => {
  const store = new SqliteStore(":memory:");
  t.after(() => store.close());
  store.syncEdgeContacts(batch);
  for (const [channel, handle] of [
    ["imessage", "+10412345678"], ["calls", "+61412345678"], ["whatsapp", "15551010101@lid"],
    ["gmail", "casey@example.test"], ["imessage", "casey@example.test"],
  ] as const) {
    const result = store.ingestEvent(event(channel, handle));
    assert.equal(result.thread?.title, person.displayName);
    assert.equal(result.thread?.lastMessageSender, person.displayName);
    assert.equal(result.message?.sender, person.displayName);
    assert.equal(store.getThreadMessages(result.thread!.id)?.messages[0]?.sender, person.displayName);
  }
  const lid = store.ingestEvent(event("whatsapp", "88888888@lid", { senderId: "+15551010101" }));
  assert.equal(lid.message?.sender, person.displayName);
  assert.equal(lid.thread?.title, person.displayName);
  const subject = store.ingestEvent(event("gmail", "casey@example.test", { title: "Team meeting" }));
  assert.equal(subject.thread?.title, "Team meeting");
  assert.equal(subject.message?.sender, person.displayName);
  const replay = store.ingestEvent(event("gmail", "casey@example.test"));
  assert.equal(replay.thread?.title, "Team meeting");
  const outbound = store.ingestEvent(event("calls", "+15551010101", { fromMe: true }));
  assert.equal(outbound.thread?.lastMessageSender, "+15551010101");
  assert.equal(outbound.message?.sender, "+15551010101");
  const unmatched = store.ingestEvent(event("imessage", "+15559999999"));
  assert.equal(unmatched.thread?.title, "+15559999999");
  store.upsertContact({ displayName: "New person", identities: [{ channel: "imessage", handle: "+15559999999" }] });
  assert.equal(store.getThread(unmatched.thread!.id)?.title, "New person");
  assert.equal(store.getThreadMessages(unmatched.thread!.id)?.messages[0]?.sender, "New person");
});

test("sync preserves each protected identity and client, DNC and VIP metadata on the deterministic edge ID", t => {
  const store = new SqliteStore(":memory:");
  t.after(() => store.close());
  const id = "ct_edge_" + createHash("sha256").update("mac-1:card-1").digest("hex").slice(0, 20);
  store.upsertContact({
    id, displayName: "Old name", clientId: "unsorted", doNotContact: true, vipHold: true, identities: [],
  });
  const owners = [
    { channel: "whatsapp", doNotContact: true },
    { channel: "imessage", vipHold: true },
    { channel: "calls", clientId: "unsorted" },
  ];
  for (const owner of owners) {
    store.upsertContact({
      ...owner, id: owner.channel, displayName: "Manual " + owner.channel,
      identities: [{ channel: owner.channel, handle: "+15551010101" }],
    });
  }
  assert.equal(store.syncEdgeContacts(batch).identities, 5);
  const contact = store.getContactById(id)!;
  assert.equal(contact.displayName, person.displayName);
  assert.equal(contact.clientId, "unsorted");
  assert.ok(contact.doNotContact && contact.vipHold);
  for (const { channel } of owners) {
    assert.equal(store.getContactById(channel)?.identities[0]?.handle, "+15551010101");
  }
  const thread = store.ingestEvent(event("whatsapp", "15551010101@s.whatsapp.net")).thread!;
  assert.equal(thread.title, "Manual whatsapp");
  const matched = store.findContactsForThread(thread);
  assert.ok(matched.some(c => c.doNotContact));
  assert.ok(matched.some(c => c.vipHold));
});

test("edge contacts route requires edge auth and rejects bad batches before writing", async t => {
  const hub = createMemoryHub({ config: { auth: { edgeToken: "edge", bearerToken: "api" } } });
  t.after(() => hub.store.close());
  const { server } = createHubServer(hub);
  // Dispatch directly to the server listener without a listening socket.
  const post = (token: string, body: unknown) => new Promise<{ status: number; body: unknown }>(resolve => {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: "POST", url: "/api/edge/contacts", headers: { authorization: `Bearer ${token}` },
    });
    let status: number;
    server.emit("request", req, {
      writeHead(code: number) { status = code; },
      end(data: string) { resolve({ status, body: JSON.parse(data) }); },
    });
  });
  assert.equal((await post("api", batch)).status, 401);
  assert.equal((await post("edge", { ...batch, contacts: [person, {}] })).status, 400);
  assert.deepEqual(hub.store.listContacts(), []);
  assert.deepEqual(await post("edge", batch), {
    status: 200, body: { ok: true, synced: 1, identities: 8, threadsUpdated: 0 },
  });
  assert.equal(hub.store.listContacts().length, 1);
});

test("opaque direct handles fall back to the participant while groups never borrow another sender's name", t => {
  const store = new SqliteStore(":memory:");
  t.after(() => store.close());
  store.syncEdgeContacts(batch);
  const externalId = "!room:wa";
  const direct = store.ingestEvent(event("whatsapp", "+15551010101", {
    title: externalId, externalId, sender: externalId, senderId: "99999999@lid",
  }));
  assert.equal(direct.message?.sender, person.displayName);
  assert.equal(store.getThreadMessages(direct.thread!.id)?.messages[0]?.sender, person.displayName);
  const group = store.ingestEvent(event("whatsapp", "+15551010101", {
    title: "Work group", group: true, externalId: "group", sender: "88888888@lid", senderId: "88888888@lid",
  }));
  assert.equal(group.thread?.title, "Work group");
  assert.equal(group.thread?.lastMessageSender, "88888888@lid");
  assert.equal(group.message?.sender, "88888888@lid");
});

test("ambiguous suffixes do not pick a person and exact international numbers win", t => {
  const store = new SqliteStore(":memory:");
  t.after(() => store.close());
  store.syncEdgeContacts({ ...batch, contacts: [
    person, { ...person, externalId: "card-2", displayName: "Other", phones: ["+445551010101"], emails: [] },
  ] });
  assert.equal(store.ingestEvent(event("calls", "5551010101")).thread?.title, "5551010101");
  assert.equal(store.ingestEvent(event("calls", "+15551010101")).thread?.title, person.displayName);
  assert.equal(store.ingestEvent(event("calls", "+445551010101")).thread?.title, "Other");
});
