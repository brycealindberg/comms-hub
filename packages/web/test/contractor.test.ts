import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import type { ContractorDraftView, ContractorMessageView, ContractorThreadView } from "@comms-hub/contracts";

import { draftsInConversation, firstView, keepIfSame, mergeEarlier, mergeLatest, toMessage, toSearchHit, toThread } from "../src/contractor/adapt.ts";
import { ContractorApiError, HttpContractorClient } from "../src/contractor/client.ts";
import { beginSave, endSave, failSave, getUnsent, restoreText, setUnsent, unsentKey } from "../src/contractor/unsent.ts";

const message = (n: number, more: Partial<ContractorMessageView> = {}): ContractorMessageView => ({
  id: `m${n}`, threadId: "t", sender: "Ada", fromOwner: false, sentAt: n, text: `text ${n}`, formatted: null,
  deleted: false, edited: false, quote: null, attachments: [], reactions: [], ...more,
});
const page = (from: number, to: number, more: string | null, visibleFrom = 0, revision = "r1") => ({
  messages: Array.from({ length: to - from + 1 }, (_, i) => message(from + i)),
  more,
  visibleFrom,
  revision,
});
const ids = (result: { messages: readonly { id: string }[] }) => result.messages.map(({ id }) => id).join(" ");

test("a poll keeps the earlier messages that were loaded and their place", () => {
  const loaded = mergeEarlier(page(4, 6, "4"), page(1, 3, null), "4");
  const next = mergeLatest(loaded, page(5, 7, "5"));
  assert.equal(ids(next), "m1 m2 m3 m4 m5 m6 m7");
  assert.equal(next.more, null);
});

test("a poll drops a message that is gone from the newest page", () => {
  const newest = { ...page(4, 6, "4"), messages: [message(4), message(6)] };
  assert.equal(ids(mergeLatest(page(3, 6, "3"), newest)), "m3 m4 m6");
});

test("pages with a gap between them are not joined", () => {
  const next = mergeLatest(page(1, 3, null), page(8, 9, "8"));
  assert.equal(ids(next), "m8 m9");
  assert.equal(next.more, "8");
});

test("messages that a new start date hides do not stay, whichever answer comes first", () => {
  const loaded = mergeEarlier(page(4, 6, "4"), page(1, 3, null), "4");
  assert.equal(ids(mergeLatest(loaded, page(5, 6, null, 4))), "m5 m6", "the newest page is all there is");
  const next = mergeLatest(loaded, page(4, 6, "4", 2));
  assert.deepEqual([ids(next), next.more], ["m4 m5 m6", "4"]);
  assert.equal(mergeEarlier(next, page(1, 3, null), "4"), next, "an older page from before the change");
  const waiting = page(4, 6, "4");
  assert.equal(mergeEarlier(waiting, page(3, 3, null, 2), "4"), waiting, "an older page from after it");
});

test("earlier messages do not stay when one was taken away, whichever answer comes first", () => {
  const loaded = mergeEarlier(page(4, 6, "4"), page(1, 3, null), "4");
  const next = mergeLatest(loaded, page(4, 6, "4", 0, "r2"));
  assert.deepEqual([ids(next), next.more], ["m4 m5 m6", "4"]);
  assert.equal(mergeEarlier(next, page(1, 3, null), "4"), next, "an older page from before it was taken away");
  const waiting = page(4, 6, "4");
  assert.equal(mergeEarlier(waiting, page(1, 3, null, 0, "r2"), "4"), waiting, "an older page from after it");
  assert.equal(ids(mergeEarlier(next, page(1, 3, null, 0, "r2"), "4")), "m1 m2 m3 m4 m5 m6");
});

test("an older page is dropped when the messages it belongs in front of were replaced", () => {
  const replaced = mergeLatest(page(4, 6, "4"), page(8, 9, "8"));
  assert.equal(mergeEarlier(replaced, page(1, 3, null), "4"), replaced);
});

test("an unchanged answer keeps the old object", () => {
  const old = page(1, 2, null);
  assert.equal(keepIfSame(old, page(1, 2, null)), old);
  assert.notEqual(keepIfSame(old, page(1, 3, null)), old);
});

test("a message keeps its reaction counts, and a file without a name gets one", () => {
  const result = toMessage(message(1, {
    reactions: [{ emoji: "👍", count: 2 }],
    attachments: [{ id: "a", name: null, isImage: false, size: null, transcript: "Hello" }],
  }), "whatsapp");
  assert.equal(result.reactions.length, 2);
  assert.equal(result.attachments[0]?.name, "Voice note");
});

test("search marks the words as typed, also with special characters", () => {
  const hit = { threadId: "t", threadTitle: "T", channel: "slack" as const, messageId: "m", sender: "Ada", sentAt: 1, snippet: "Is it C++ or c?" };
  assert.equal(toSearchHit(hit, "c++ it").snippet, "Is <mark>it</mark> <mark>C++</mark> or c?");
});

test("a conversation shows open drafts, and a refusal only while it is the newest and recent", () => {
  const day = 86_400_000;
  const draft = (id: string, createdAt: number, state: ContractorDraftView["state"], threadId = "t"): ContractorDraftView =>
    ({ id, threadId, createdAt, state, text: id, changed: false, sentByMe: false, failed: false, reason: null });
  const shown = (drafts: ContractorDraftView[], now = 10 * day) => draftsInConversation(drafts, "t", now).map(({ id }) => id);
  assert.deepEqual(shown([draft("new", 3, "waiting"), draft("old", 1, "approved"), draft("sent", 2, "sent"), draft("other", 2, "waiting", "x")]), ["old", "new"]);
  assert.deepEqual(shown([draft("refused", 9 * day, "not_approved"), draft("gone", 9.5 * day, "withdrawn")]), ["refused"]);
  assert.deepEqual(shown([draft("refused", 9 * day, "not_approved"), draft("next", 9.5 * day, "waiting")]), ["next"]);
  assert.deepEqual(shown([draft("refused", 1 * day, "not_approved"), draft("unclear", 1 * day, "uncertain")]), []);
  assert.deepEqual(shown([draft("unclear", 9 * day, "uncertain"), draft("next", 9.5 * day, "waiting")]), ["unclear", "next"]);
});

test("a retry of the same text reuses its request id, and other text or a conflict gets a new one", () => {
  setUnsent("a", { text: "Hello" });
  const first = beginSave("a");
  assert.equal(beginSave("a"), null, "no second save while one is running");
  failSave("a", "no connection", true);
  assert.equal(getUnsent("a").text, "Hello");
  const retry = beginSave("a");
  assert.equal(retry?.clientRequestId, first?.clientRequestId);
  failSave("a", "conflict", false);
  const afterConflict = beginSave("a");
  assert.notEqual(afterConflict?.clientRequestId, first?.clientRequestId);
  failSave("a", "no connection", true);
  setUnsent("a", { ...getUnsent("a"), text: "Hello again" });
  assert.notEqual(beginSave("a")?.clientRequestId, afterConflict?.clientRequestId);
  endSave("a", "Hello again");
  assert.equal(getUnsent("a").text, "");
});

test("a draft that is put back does not replace text that was typed since", () => {
  setUnsent("b", { text: "typed" });
  restoreText("b", "draft");
  assert.equal(getUnsent("b").text, "draft\n\ntyped");
});

test("text that was typed belongs to one person, also after a reload", (t) => {
  const stored = new Map<string, string>();
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  } });
  t.after(() => {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  setUnsent(unsentKey("sam", "t"), { text: "Sam's words" });
  assert.equal(getUnsent(unsentKey("kim", "t")).text, "");
  assert.equal(getUnsent(unsentKey("sam", "t")).text, "Sam's words");
  assert.equal(stored.size, 1);
  // Lou's text is only in the storage, as after a reload.
  for (const [key, value] of [...stored]) stored.set(key.replace("sam", "lou"), value);
  assert.equal(getUnsent(unsentKey("lou", "t")).text, "Sam's words");
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("marking as read names the last message that was shown", async () => {
  const sent: unknown[] = [];
  globalThis.fetch = async (path, init) => {
    sent.push([path, init?.method, new Headers(init?.headers).get("content-type"), init?.body]);
    return Response.json({ ok: true });
  };
  await new HttpContractorClient().markRead("t", "m3");
  assert.deepEqual(sent, [["/api/threads/t/read", "POST", "application/json", '{"messageId":"m3"}']]);
});

test("sending names the conversation, the address on the screen and what was confirmed", async () => {
  const sent: unknown[] = [];
  globalThis.fetch = async (path, init) => {
    sent.push([path, init?.method, JSON.parse(String(init?.body))]);
    return Response.json({ draft: null, confirm: [], needsOwner: false });
  };
  const body = { threadId: "t", recipient: "ada@example.com", confirmed: ["moneyOk"] } as const;
  await new HttpContractorClient().sendDraft("d 1", body);
  assert.deepEqual(sent, [["/api/drafts/d%201/send", "POST", body]]);
});

async function failure(answer: () => Response) {
  globalThis.fetch = async () => answer();
  const error = await new HttpContractorClient().me().then(() => null, (reason: unknown) => reason);
  assert.ok(error instanceof ContractorApiError);
  return error;
}

test("each kind of failure is told apart", async () => {
  const redirect = Object.defineProperty(new Response(null), "type", { value: "opaqueredirect" });
  assert.equal((await failure(() => redirect)).kind, "login");
  assert.equal((await failure(() => new Response("{}", { status: 401 }))).kind, "login");
  assert.equal((await failure(() => new Response("<html>", { status: 502 }))).kind, "offline");
  assert.equal((await failure(() => { throw new TypeError("failed"); })).kind, "offline");
  const refused = await failure(() => Response.json({ message: "Too long" }, { status: 400 }));
  assert.deepEqual([refused.kind, refused.message], ["refused", "Too long"]);
});

test("a visit starts on the conversations that need a reply, or on all of them when none does", () => {
  const thread = (id: string, needsReply: boolean) => toThread({
    id, title: id, channel: "slack", clientId: null, clientName: null, isGroup: false, lastMessageAt: 1,
    lastMessagePreview: "Hi", lastMessageSender: "Ada", lastMessageFromOwner: false, needsReply, decision: null,
    unreadCount: 0, waitingDraftCount: 0, replyTo: null,
  } satisfies ContractorThreadView);
  assert.equal(firstView([thread("a", false), thread("b", true)]), "needs-reply");
  assert.equal(firstView([thread("a", false), thread("b", false)]), "all");
  assert.equal(firstView([]), "all");
});
