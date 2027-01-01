import assert from "node:assert/strict";
import test from "node:test";
import { fromMsgschemaV1, importKitArchive, toMsgschemaV1, type KitMessage } from "../src/index.ts";

const kit: KitMessage = {
  id: "m1", chat_id: "room", channel: "slack", sender: "Jane", sender_id: "jane", is_from_me: false,
  ts: 1_700_000_000.123456, text: "Hello\n👋", reply_to: { id: "m0", text: null, deleted: false, incomplete: true },
  edits: [{ text: "first", ts: 1700000000.1 }, { text: "undated", ts: null }], deleted: false,
  reactions: [{ sender: "Max", key: "👍" }], attachments: [{
    id: null, name: "voice.ogg", size: 12, mime: "audio/ogg", local_path: "/private/voice.ogg",
    transcript: "test", transcript_status: "ok",
  }],
  truncated: true, more: "cursor", extra: { raw_id: "123", flags: [1, 2] },
};

const wire = (value: unknown) => JSON.parse(JSON.stringify(value));

test("CommsKit full reads survive a JSON wire round trip including nullable and high precision times", () => {
  const hub = fromMsgschemaV1(kit);
  assert.equal(hub.ts, 1_700_000_000_123);
  assert.equal(hub.threadId, kit.chat_id);
  assert.equal(hub.externalId, kit.id);
  assert.equal(hub.edits[0]?.ts, 1_700_000_000_100);
  assert.equal(hub.attachments[0]?.transcriptStatus, "ok");
  assert.ok(hub.attachments[0]?.id);
  assert.equal(hub.attachments[0]?.url, undefined);
  assert.deepEqual(wire(toMsgschemaV1(wire(hub))), kit);
  const unknown = fromMsgschemaV1({ ...kit, ts: null });
  assert.equal(unknown.ts, 0);
  assert.equal(toMsgschemaV1(unknown).ts, null);
  assert.equal(toMsgschemaV1({ ...hub, ts: 42 }).ts, 0.042);
});

test("Hub ids, edit and reaction times survive export to Kit and back", () => {
  const hub = {
    ...fromMsgschemaV1({ ...kit, ts: 123.456 }), externalId: "provider", subject: "subject",
    attachments: [{ id: "internal", externalId: "provider-file", transcriptStatus: "pending" as const }],
    reactions: [{ key: "x", sender: "Sam", senderId: "u", externalId: "rx", ts: 123_789 }],
  };
  const old = toMsgschemaV1(hub);
  assert.equal(old.reactions?.[0]?.ts, 123.789);
  assert.equal(old.edits?.[0]?.ts, 1_700_000_000.1);
  assert.deepEqual(wire(fromMsgschemaV1(wire(old))), wire(hub));
});

test("archive converts raw messages, envelopes and multiple rooms, reporting bad lines without including content", () => {
  const room = { chat: { label: "Work", is_group: true }, messages: [kit] };
  const envelope = { schema: "msgschema/1", channel: "slack", ...room };
  const events = [...importKitArchive([
    "", JSON.stringify(kit), JSON.stringify(envelope), JSON.stringify({ ...envelope, rooms: [room, room] }),
    JSON.stringify({ body: JSON.stringify(envelope) }),
  ], "workspace")];
  assert.equal(events.length, 5);
  const event = events[1]!;
  assert.equal(event.kind, "message.upserted");
  assert.equal(event.thread.accountId, "workspace");
  assert.equal(event.thread.title, "Work");
  assert.equal(event.thread.isGroup, true);
  assert.equal(event.message.ts, 1_700_000_000_123);
  for (const bad of ["{private", "null", '{"schema":"msgschema/2"}', JSON.stringify({ ...kit, ts: "yesterday" })]) {
    assert.throws(() => [...importKitArchive(["", bad], "workspace")], /line 2: (?!.*private)/);
  }
});
