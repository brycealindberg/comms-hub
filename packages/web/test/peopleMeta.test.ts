import assert from "node:assert/strict";
import { test } from "node:test";

import type { ContractorThreadOption } from "@comms-hub/contracts";

import { grantFor, grantNote } from "../src/components/comms/people/peopleMeta.ts";

const CHAT: ContractorThreadOption = {
  id: "chat", title: "Ana Lopez", channel: "whatsapp", clientId: "acme", clientName: "Acme", isGroup: false,
  lastMessageAt: 1, lastMessagePreview: "Hi", lastMessageSender: "Ana Lopez", blocked: null,
};
const EMAIL: ContractorThreadOption = { ...CHAT, id: "mail", channel: "gmail" };

test("email is shared whole, also when a start date was chosen for the chats next to it", () => {
  assert.deepEqual([CHAT, EMAIL].map((option) => grantFor(option, 500)), [
    { threadId: "chat", visibleFrom: 500 }, { threadId: "mail", visibleFrom: 0 },
  ]);
});

test("the list says Whole conversation for email, and that email with a date is not seen", () => {
  assert.equal(grantNote(EMAIL, { threadId: "mail", visibleFrom: 0 }), "Whole conversation");
  assert.match(grantNote(EMAIL, { threadId: "mail", visibleFrom: 500 }), /they don't see it/);
  assert.equal(grantNote(CHAT, { threadId: "chat", visibleFrom: 0 }), "Sees all messages");
  assert.match(grantNote(CHAT, { threadId: "chat", visibleFrom: 500 }), /^Sees messages from /);
});
