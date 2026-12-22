import assert from "node:assert/strict";
import test from "node:test";
import type { CommsThread } from "@comms-hub/contracts";
import { createMemoryHub } from "../src/index.ts";

const now = 1_798_000_000_000;
const LONG_URL = `https://click-notification.example.com/track/${"a1b2c3d4".repeat(50)}`;
const PREHEADER = "\u034f\u00ad ".repeat(40);

function fixture() {
  const hub = createMemoryHub({
    config: {
      channels: Object.fromEntries(["gmail", "slack", "upwork", "imessage"].map(c => [c, { enabled: true }])),
    },
    nowFn: () => now,
    fetchImpl: async () => {
      throw new Error("No upstream requests permitted");
    },
  });
  let n = 0;
  function add(channel: string, text: string, opts: {
    group?: boolean;
    extra?: Record<string, unknown>;
    title?: string;
  } = {}): CommsThread {
    n += 1;
    const accountId = "account";
    const externalId = `room${n}`;
    const thread = hub.ingestInboundEvent({
      kind: "message.upserted",
      channel,
      accountId,
      thread: { externalId, accountId, title: opts.title ?? `Thread ${n}`, isGroup: !!opts.group, participantHandles: [] },
      message: {
        channel,
        externalId: `m${n}`,
        sender: "Sample Sender",
        ts: now - n,
        text,
        isFromMe: false,
        attachments: [],
        reactions: [],
        edits: [],
        deleted: false,
        truncated: false,
        ...(opts.extra ? { extra: opts.extra } : {}),
      },
    }).thread;
    assert.ok(thread);
    return thread;
  }
  return { hub, add };
}

function digestItem(hub: ReturnType<typeof fixture>["hub"], threadId: string) {
  const digest = hub.digest({ includeGroups: true, includeAnswered: true });
  const item = [...digest.items, ...digest.groups, ...digest.alerts].find(i => i.hubThreadId === threadId);
  assert.ok(item, `digest item for ${threadId}`);
  return item;
}

function assertNoRawNoise(value: string): void {
  assert.doesNotMatch(value, /[\u034f\u00ad\u200b-\u200f]/);
  assert.doesNotMatch(value, /click-notification\.example\.com\/track/);
  assert.doesNotMatch(value, /\]\(https?:/);
  assert.doesNotMatch(value, /<https?:[^>]*\|/);
  assert.doesNotMatch(value, /&amp;/);
  assert.doesNotMatch(value, /\s{2,}/);
}

test("gmail thread preview and digest item drop preheader spacers and long markdown link URLs", t => {
  const { hub, add } = fixture();
  t.after(() => hub.stop());
  const text = `Your weekly summary is ready ${PREHEADER}\n\n[Download the App](${LONG_URL}) to see more.`;
  const thread = add("gmail", text, { title: "Weekly summary" });

  assertNoRawNoise(thread.lastMessagePreview);
  assert.match(thread.lastMessagePreview, /^Your weekly summary is ready Download the App to see more\.$/);
  assert.ok(thread.lastMessagePreview.length <= 180);

  const listed = hub.listThreads({}).threads.find(th => th.id === thread.id);
  assert.equal(listed?.lastMessagePreview, thread.lastMessagePreview);

  const item = digestItem(hub, thread.id);
  assertNoRawNoise(item.text);
  assert.equal(item.text, thread.lastMessagePreview);
});

test("gmail search hit cleans preheader noise in FTS snippets and keeps highlight brackets", t => {
  const { hub, add } = fixture();
  t.after(() => hub.stop());
  add("gmail", `Quarterly lighthouse report ${PREHEADER} attached for review`);

  const hits = hub.search({ q: "lighthouse" }).hits;
  assert.equal(hits.length, 1);
  const snippet = hits[0]!.snippet;
  assert.match(snippet, /\[lighthouse\]/);
  assert.doesNotMatch(snippet, /[\u034f\u00ad\u200b-\u200f]/);
  assert.doesNotMatch(snippet, /\s{2,}/);
  assert.equal(snippet, snippet.trim());
});

test("slack thread preview and digest item format links and entities while mentions still count", t => {
  const { hub, add } = fixture();
  t.after(() => hub.stop());
  const text = "<@UOWNER> please review <https://example.com/pull/12|PR #12> for build &amp; deploy";
  const thread = add("slack", text, {
    group: true,
    title: "#eng",
    extra: { mentionNames: { UOWNER: "Owner" } },
  });

  assertNoRawNoise(thread.lastMessagePreview);
  assert.doesNotMatch(thread.lastMessagePreview, /<@UOWNER>/);
  assert.match(thread.lastMessagePreview, /PR #12/);
  assert.match(thread.lastMessagePreview, /build & deploy/);
  assert.match(thread.lastMessagePreview, /@Owner/);

  const item = digestItem(hub, thread.id);
  assert.equal(item.isMention, true);
  assert.equal(item.category, "direct");
  assertNoRawNoise(item.text);
  assert.doesNotMatch(item.text, /<@UOWNER>/);
  assert.match(item.text, /@Owner please review PR #12 for build & deploy/);
});

test("slack digest mention detection works without mention names", t => {
  const { hub, add } = fixture();
  t.after(() => hub.stop());
  const thread = add("slack", "<@UOWNER> ship <https://example.com/x|the fix> &amp; tag it", { group: true });
  const item = digestItem(hub, thread.id);
  assert.equal(item.isMention, true);
  assert.doesNotMatch(item.text, /<@UOWNER>|&amp;|<https?:/);
  assert.match(item.text, /the fix & tag it/);
});

test("upwork thread preview formats angle-bracket links into their labels", t => {
  const { hub, add } = fixture();
  t.after(() => hub.stop());
  const thread = add("upwork", "Please sign the <https://example.com/contracts/123|Contract> today");

  assertNoRawNoise(thread.lastMessagePreview);
  assert.equal(thread.lastMessagePreview, "Please sign the Contract today");
  assert.equal(digestItem(hub, thread.id).text, "Please sign the Contract today");
});

test("imessage thread preview keeps literal stars and underscores", t => {
  const { hub, add } = fixture();
  t.after(() => hub.stop());
  const text = "Use *stars* and _underscores_ in snake_case_name and 2*3*4";
  const thread = add("imessage", text);

  assert.equal(thread.lastMessagePreview, text);
  assert.equal(digestItem(hub, thread.id).text, text);
});

test("previews cap at 180 characters with an ellipsis", t => {
  const { hub, add } = fixture();
  t.after(() => hub.stop());
  const thread = add("imessage", "word ".repeat(100));
  assert.ok(thread.lastMessagePreview.length <= 180);
  assert.ok(thread.lastMessagePreview.endsWith("\u2026"));
});

test("digest text caps at 180 code points so emoji-heavy messages keep their full width", t => {
  const { hub, add } = fixture();
  t.after(() => hub.stop());
  const thread = add("imessage", `Status update ${"\u{1F98A}".repeat(220)}`);
  const text = digestItem(hub, thread.id).text;
  assert.equal(Array.from(text).length, 180);
  assert.ok(text.startsWith("Status update \u{1F98A}"));
  assert.ok(text.endsWith("\u2026"));
});

test("getThreadMessages and search attach backend formatted AST across channels", t => {
  const { hub, add } = fixture();
  t.after(() => hub.stop());

  const emailBody = [
    `Hello team ${PREHEADER}`,
    "",
    "See [Design Doc](https://example.com/spec) for details.",
    "",
    "--",
    "Sent from my iPhone",
    "",
    "On Mon, Jan 5, 2026 at 9:00 AM Alice <alice@example.com> wrote:",
    "> Earlier reply line",
  ].join("\n");
  const gmailThread = add("gmail", emailBody, { title: "Spec review" });
  const gmailMsg = hub.getThreadMessages(gmailThread.id).messages[0]!;
  assert.ok(gmailMsg.formatted);
  assert.equal(gmailMsg.formatted.layout, "email");
  assert.equal(gmailMsg.formatted.channel, "gmail");
  assert.ok(gmailMsg.formatted.quoted);
  assert.ok(gmailMsg.formatted.signature);
  assertNoRawNoise(gmailMsg.formatted.previewText);

  const searchHits = hub.search({ q: "Design Doc" }).hits;
  assert.equal(searchHits.length, 1);
  assert.equal(searchHits[0]!.message.formatted?.layout, "email");

  const slackThread = hub.ingestInboundEvent({
    kind: "message.upserted",
    channel: "slack",
    accountId: "account",
    thread: { externalId: "C_ENG", accountId: "account", title: "#eng", isGroup: true, participantHandles: [] },
    message: {
      channel: "slack",
      externalId: "sm1",
      sender: "Alice Chen",
      senderId: "U01ALICE",
      ts: now - 20,
      text: "Hello everyone",
      isFromMe: false,
      attachments: [],
      reactions: [],
      edits: [],
      deleted: false,
      truncated: false,
    },
  }).thread!;
  hub.ingestInboundEvent({
    kind: "message.upserted",
    channel: "slack",
    accountId: "account",
    thread: { externalId: "C_ENG", accountId: "account", title: "#eng", isGroup: true, participantHandles: [] },
    message: {
      channel: "slack",
      externalId: "sm2",
      sender: "Bob",
      senderId: "U02BOB",
      ts: now - 10,
      text: "<@U01ALICE> check <https://example.com/pr/4|PR #4> &amp; ship",
      isFromMe: false,
      attachments: [],
      reactions: [],
      edits: [],
      deleted: false,
      truncated: false,
    },
  });
  const slackMsgs = hub.getThreadMessages(slackThread.id).messages;
  const mentionMsg = slackMsgs[1]!;
  assert.equal(mentionMsg.formatted?.layout, "chat");
  assert.match(mentionMsg.formatted?.previewText ?? "", /@Alice Chen check PR #4 & ship/);

  const upworkThread = add("upwork", "Please review <https://example.com/c/9|Milestone 2>");
  const upworkMsg = hub.getThreadMessages(upworkThread.id).messages[0]!;
  assert.equal(upworkMsg.formatted?.layout, "room");
  assert.equal(upworkMsg.formatted?.previewText, "Please review Milestone 2");

  const edited = hub.store.applyMessageEdit(upworkMsg.id, "Updated *bold* text", now);
  assert.equal(edited?.formatted?.previewText, "Updated bold text");
  assert.ok(
    edited?.formatted?.blocks[0]?.kind === "paragraph" &&
      edited.formatted.blocks[0].children.some((node) => node.kind === "bold"),
  );

  const deleted = hub.store.markMessageDeletedById(upworkMsg.id);
  assert.equal(deleted?.formatted, null);
});
