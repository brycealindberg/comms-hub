import assert from "node:assert/strict";
import test from "node:test";
import type { AdapterHealth, NewChatOption, PrepareNewChatResponse } from "@comms-hub/contracts";
import { composerAvailability } from "../src/components/comms/drafts.ts";
import { checkChatTarget, matchesRecipient, newChatRequest } from "../src/components/comms/newChat.ts";
import { filterSnippets, isSnippetShortcut, readSnippets } from "../src/components/comms/snippets.ts";
import { threadOffsets, threadWindow } from "../src/components/comms/threadWindow.ts";

test("quick replies restore valid entries and respect deletion of all starters", () => {
  const defaults = readSnippets(null);
  assert.ok(defaults.length > 0);
  assert.deepEqual(readSnippets("not-json"), defaults);
  assert.deepEqual(readSnippets("[]"), []);
  const item = { title: "Next steps", body: "Pick a date" };
  const saved = readSnippets(JSON.stringify([null, {}, { title: "", body: "x" }, item]));
  assert.deepEqual(saved, [item]);
  assert.deepEqual(filterSnippets(saved, " DATE "), [item]);
  assert.deepEqual(filterSnippets(saved, "next"), [item]);
  assert.deepEqual(filterSnippets(saved, "other"), []);
});

test("slash inserts at a word boundary and leaves URLs and dates alone", () => {
  assert.ok(isSnippetShortcut("", 0));
  assert.ok(isSnippetShortcut("Thanks ", 7));
  assert.ok(!isSnippetShortcut("https:", 6));
  assert.ok(!isSnippetShortcut("01", 2));
});

const option: NewChatOption = {
  channel: "gmail", accountId: "work", address: "one@example.com", available: true, reason: null,
};
const draft: PrepareNewChatResponse = {
  channel: "gmail", accountId: "work", address: "one@example.com", newChat: true,
  draftId: "draft", threadId: "thread", textHash: "sample", expiresAt: 100,
  verdict: { mode: "report", allow: true, hardBlocked: false, wouldAllow: true,
    requiredConfirmations: ["newChatTo"], findings: [] },
};

test("prepare binds the account, contact and exact text, requiring a subject only for new mail", () => {
  assert.throws(() => newChatRequest(option, "text", " ", true), /subject/);
  assert.throws(() => newChatRequest({ ...option, available: false }, "text", "title", true));
  assert.deepEqual(newChatRequest(option, " text ", " Title ", true, "contact"), {
    contactId: "contact", channel: "gmail", accountId: "work", address: option.address, text: " text ", subject: "Title",
  });
  assert.equal(newChatRequest({ ...option, threadId: "old" }, "text", "old subject", false).subject, undefined);
});

test("recipient confirmation fails closed on a different address, account or conversation", () => {
  checkChatTarget(option, draft);
  checkChatTarget({ ...option, threadId: "thread" }, {
    ...draft, newChat: false, verdict: { ...draft.verdict, requiredConfirmations: [] },
  });
  for (const change of [{ address: "two@example.com" }, { accountId: "other" }, { channel: "slack" }, { newChat: false }]) {
    assert.throws(() => checkChatTarget(option, { ...draft, ...change }));
  }
  assert.ok(matchesRecipient(option.address, draft.address));
  for (const answer of [true, "YES", "One@example.com", "one@example.com ", undefined]) {
    assert.ok(!matchesRecipient(option.address, answer));
  }
  assert.ok(!matchesRecipient(undefined, undefined));
});

test("thread windows preserve small lists and bound work at both ends of a long inbox", () => {
  const rows = Array.from({ length: 10_000 }, (_, i) => ({ id: String(i) }));
  const offsets = threadOffsets(rows, new Map([["0", 120], ["1", 50]]), false);
  assert.equal(offsets[2], 174);
  assert.ok(threadOffsets(rows, new Map(), true)[100]! < offsets[100]!);
  assert.deepEqual(threadWindow(offsets.slice(0, 101), 1000, 600), { start: 0, end: 100 });
  assert.deepEqual(threadWindow([0], 0, 0), { start: 0, end: 0 });
  assert.ok(threadWindow(offsets.slice(0, 102), 0, 600).end < 101);
  const mid = threadWindow(offsets, offsets[5000]!, 600);
  assert.ok(mid.start < 5000 && mid.end > 5005 && mid.end - mid.start < 30);
  assert.equal(threadWindow(offsets, offsets.at(-1)!, 600).end, rows.length);
  assert.equal(threadWindow(offsets, -10, 600).start, 0);
});

test("composer allows normal sends when allowSends is true even if quoted replies are unsupported", () => {
  const health: AdapterHealth = {
    channel: "whatsapp",
    hostAffinity: "cloud",
    status: "connected",
    allowSends: true,
    allowGroupSends: false,
    lastSyncAt: null,
    lastError: null,
    queueDepth: 0,
    capabilities: {
      reply: false,
      react: false,
      edit: false,
      delete: false,
      markRead: false,
      attachments: false,
      voiceNotes: false,
      subject: false,
      threads: false,
      realtime: false,
      groupSend: false,
    },
  };
  const thread = { id: "thr_wa", channel: "whatsapp" as const, isGroup: false };
  const normal = composerAvailability({
    thread, health, replyTo: null, filesCount: 0, voice: false, canVoice: false, all: false, subject: "", cc: "",
  });
  assert.equal(normal.notice, "");
  assert.equal(normal.invalid, "");

  const quoted = composerAvailability({
    thread,
    health,
    replyTo: { threadId: "thr_wa", deleted: false },
    filesCount: 0,
    voice: false,
    canVoice: false,
    all: false,
    subject: "",
    cc: "",
  });
  assert.equal(quoted.notice, "");
  assert.match(quoted.invalid, /quoted replies/i);
});
