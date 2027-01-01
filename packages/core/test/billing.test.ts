import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { CommsContact, CommsMessage, CommsThread, InboundEvent } from "@comms-hub/contracts";
import { createMemoryHub, evaluateDeterministicDecision, SqliteStore } from "../src/index.ts";
import { automatedBiller } from "../src/decision/billing.ts";

const NOW = 1_798_000_000_000;
const DAY = 86_400_000;

interface Mail {
  readonly id: string;
  readonly from: string;
  readonly name?: string;
  readonly ts?: number;
  readonly text?: string;
}

function mail({ id, from, name = from, ts = NOW - 1_000, text = "Your payment failed. Please update your card." }: Mail): InboundEvent {
  return {
    kind: "message.upserted", channel: "gmail", accountId: "acct",
    thread: { externalId: id, accountId: "acct", title: "Payment failed", isGroup: false, participantHandles: [from] },
    message: {
      channel: "gmail", externalId: `${id}:${ts}`, sender: name, senderId: from, isFromMe: false, ts,
      text, edits: [], deleted: false, reactions: [],
      attachments: [], truncated: false,
    },
  };
}

function setup(t: TestContext) {
  const hub = createMemoryHub({
    nowFn: () => NOW,
    fetchImpl: async () => { throw new Error("No upstream requests permitted"); },
  });
  t.after(() => hub.stop());
  const add = (m: Mail) => hub.ingestInboundEvent(mail(m)).thread!;
  const rows = () => {
    const page = hub.listThreads({ needsYou: true });
    assert.equal(page.totalNeedsYou, page.threads.length, "the count matches the rows");
    return page.threads.map((x) => x.externalId);
  };
  return { hub, add, rows };
}

const message = (from: string, name: string, extra: Record<string, unknown> = {}, threadId = "t"): CommsMessage => ({
  id: "m", externalId: "m", threadId, channel: "gmail", sender: name, senderId: from, isFromMe: false, ts: NOW,
  text: "Payment failed", edits: [], deleted: false, reactions: [], attachments: [], truncated: false, extra,
});

test("only senders that are clearly machines count as automated billers", () => {
  const biller = (from: string, name = "Acme", extra = {}) => automatedBiller("Payment failed", message(from, name, extra), []);
  for (const from of [
    "no-reply@acme.example", "noreply-123@acme.example", "acme-noreply@acme.example", "alerts@acme.example",
    "notifications@acme.example", "failed-payments@acme.example", "billing@stripe.com", "service@paypal.com",
  ]) assert.ok(biller(from), from);
  assert.ok(biller("billing@acme.example", "Acme", { labelIds: ["CATEGORY_UPDATES"] }));
  assert.ok(biller("hello@acme.example", "Acme", { autoSubmitted: "auto-generated" }));
  assert.equal(biller("acme@notification.acme.example", "Acme | Gold Card")?.key, "acme.example", "the company's own notices");
  assert.equal(biller("jane@notification.acme.example", "Jane"), null, "a name other than the company's");
  assert.equal(biller("acme@acme.example", "Acme"), null, "a mailbox people answer from");
  assert.equal(biller("acme@notifications.acme.example", "jane", { listId: "team" }), null, "a relayed comment");

  assert.equal(biller("jane@acme.example", "Jane"), null);
  assert.equal(biller("billing@acme.example", "Jane at Acme"), null, "a shared mailbox alone proves nothing");
  assert.equal(biller("jane@stripe.com", "Jane"), null, "an employee of a processor");
  assert.equal(biller("jane@acme.example", "Jane", { precedence: "list", listUnsubscribe: "<x>" }), null, "a mailing list");
  assert.equal(biller("jane@acme.example", "Jane", { autoSubmitted: "auto-replied" }), null, "an out-of-office reply");
  assert.equal(biller("notifications@github.com", "jane", { listId: "org/repo" }), null, "a relayed comment");
  assert.equal(biller("comments-noreply@docs.google.com", "Jane (Google Docs)"), null);
  assert.equal(biller("no-reply@helpdesk.example", "Jane via Helpdesk"), null);
  assert.equal(automatedBiller("Payment failed", { ...message("no-reply@acme.example", "A"), channel: "imessage" }, []), null);
});

test("a biller is its domain, plus the merchant when a processor mails for many", () => {
  const biller = (from: string, name: string, threadId = "t") => automatedBiller("Payment failed", message(from, name, {}, threadId), [])!;
  const key = (...args: Parameters<typeof biller>) => biller(...args).key;
  assert.equal(key("no-reply@acme.example", "Acme"), key("alerts@mail.acme.example", "Acme Billing"));
  assert.equal(biller("no-reply@acme.example", "Acme Billing").name, "Acme");
  assert.equal(biller("no-reply@mail.acme.example", "no-reply@mail.acme.example").name, "Acme");
  assert.equal(key("no-reply@shop.co.uk", "Shop"), "shop.co.uk");
  assert.equal(key("no-reply@mail.co.uk", "Mail"), "mail.co.uk");

  assert.equal(key("billing@stripe.com", "Fig LLC"), key("failed-payments@stripe.com", "FIG  LLC"));
  assert.notEqual(key("billing@stripe.com", "Fig LLC"), key("billing@stripe.com", "Plum Inc"));
  // Signed by the processor itself, so the merchant is unknown.
  assert.notEqual(key("billing@stripe.com", "Stripe", "a"), key("billing@stripe.com", "Stripe", "b"));
  assert.notEqual(key("billing@paddle.com", "Paddle.com", "a"), key("billing@paddle.com", "Paddle.com", "b"));
  assert.equal(
    key("failed-payments+acct_1x@stripe.com", "Stripe", "a"), key("failed-payments+acct_1x@stripe.com", "Stripe", "b"),
  );
  // A name every merchant could use says no more than the processor's own.
  for (const name of ["Billing", "Payments Team", "Accounts Receivable", "No-Reply", "Billing & Support"]) {
    assert.notEqual(key("billing@stripe.com", name, "a"), key("billing@stripe.com", name, "b"), name);
    assert.equal(biller("billing@stripe.com", name).name, "Stripe");
  }
  assert.equal(key("billing@stripe.com", "Billing Boss", "a"), key("billing@stripe.com", "Billing Boss", "b"));
  // Two merchants can share a name. Their accounts still differ.
  const invoice = (account: string, threadId: string) => key(`invoice+statements+${account}@stripe.com`, "Apex", threadId);
  assert.notEqual(invoice("acct_1x", "a"), invoice("acct_2y", "b"));
  assert.equal(invoice("acct_1x", "a"), invoice("acct_1x", "b"));
});

test("a person, client or VIP reporting a failed payment stays urgent, and so do other alerts", () => {
  const thread: CommsThread = {
    id: "t", channel: "gmail", accountId: "acct", externalId: "t", clientId: "acme", title: "Account",
    isGroup: false, participantHandles: [], lastMessageAt: NOW, lastMessagePreview: "", lastMessageSender: "",
    lastMessageFromMe: false, needsReply: true, unreadCount: 1, snoozedUntil: null, muted: false, pendingOutboxCount: 0,
  };
  const contact = (handle: string, extra: Partial<CommsContact>): CommsContact => ({
    id: "c", displayName: "C", doNotContact: false, vipHold: false, identities: [{ channel: "gmail", handle }],
    updatedAt: NOW, ...extra,
  });
  const judge = (latestMessage: CommsMessage, contacts: CommsContact[] = []) => evaluateDeterministicDecision({
    thread, latestMessage, recentMessages: [], contacts, policyVersion: "v1", now: NOW,
  });
  for (const urgent of [
    judge(message("jane@acme.example", "Jane")),
    judge(message("no-reply@acme.example", "Acme"), [contact("no-reply@acme.example", { role: "client" })]),
    judge(message("no-reply@acme.example", "Acme"), [contact("no-reply@acme.example", { vipHold: true })]),
    judge(message("no-reply@acme.example", "Acme"), [contact("no-reply@acme.example", { clientId: "acme" })]),
    judge(message("no-reply@acme.example", "Acme"), [contact("No-Reply@acme.example", { clientIds: ["acme"] })]),
  ]) {
    assert.deepEqual([urgent.decision.action, urgent.decision.priority], ["needs_owner_now", 0]);
    assert.equal(urgent.floorAction, "needs_owner_now");
    assert.ok(urgent.decision.signals.includes("billing_alert"));
  }
  // A client who is merely copied in did not write the alert.
  for (const contacts of [
    [contact("jane@acme.example", { role: "client", clientId: "acme" })],
    [contact("no-reply@host.example", { clientId: "notifications" })],
  ]) {
    const { decision } = judge(message("no-reply@host.example", "Host"), contacts);
    assert.deepEqual([decision.action, decision.priority], ["needs_owner_today", 2]);
  }

  for (const text of ["Your API key expires tomorrow", "Your account is locked: account locked", "Production outage"]) {
    const { decision } = judge({ ...message("no-reply@host.example", "Host"), text });
    assert.deepEqual([decision.action, decision.priority], ["needs_owner_now", 0], text);
  }
});

test("needs me shows a biller's newest alert, and Done or Snooze on it brings no older one back", (t) => {
  const { hub, add, rows } = setup(t);
  const from = "no-reply@host.example";
  const name = "Host Billing";
  const oldest = add({ id: "try-1", from, name, ts: NOW - 4 * DAY });
  add({ id: "jane", from: "jane@acme.example", name: "Jane", ts: NOW - 3 * DAY });
  add({ id: "try-2", from, name, ts: NOW - 2 * DAY });
  const newest = add({ id: "try-3", from, name, ts: NOW - DAY });
  assert.deepEqual(newest.alertGroup, { kind: "billing", key: "host.example", name: "Host", count: 3 });
  assert.deepEqual(rows(), ["try-3", "jane"]);

  hub.submitDecisionFeedback(newest.id, { actualAction: "fyi_keep" });
  assert.deepEqual(rows(), ["jane"]);

  const repeat = add({ id: "try-4", from, name, ts: NOW - 5_000 });
  assert.equal(repeat.alertGroup?.count, 4);
  assert.deepEqual(rows(), ["try-4", "jane"], "a repeat after Done is one new row");

  hub.updateThreadState(repeat.id, { snoozedUntil: NOW + DAY });
  assert.deepEqual(rows(), ["jane"]);
  const last = add({ id: "try-5", from, name, ts: NOW - 1_000 });
  assert.deepEqual(rows(), ["try-5", "jane"], "a repeat after Snooze is one new row");

  hub.updateThreadState(last.id, { muted: true });
  assert.deepEqual(rows(), ["jane"]);

  // Older alerts stay in All and in search, untouched.
  const all = hub.listThreads({ includeSnoozed: true }).threads;
  assert.equal(all.filter((x) => x.alertGroup?.key === "host.example").length, 5);
  assert.equal(all.find((x) => x.id === oldest.id)?.alertGroup?.count, 1);
  assert.equal(all.find((x) => x.id === oldest.id)?.needsReply, true);
  assert.equal(all.find((x) => x.externalId === "jane")?.alertGroup, undefined);
  assert.ok(hub.search({ q: "payment failed" }).hits.some((h) => h.message.threadId === oldest.id));
});

test("merchants on one processor keep their own rows", (t) => {
  const { add, rows } = setup(t);
  add({ id: "fig-1", from: "billing@stripe.com", name: "Fig LLC", ts: NOW - 4_000 });
  add({ id: "plum-1", from: "billing@stripe.com", name: "Plum Inc", ts: NOW - 3_000 });
  add({ id: "fig-2", from: "billing@stripe.com", name: "Fig LLC", ts: NOW - 2_000 });
  assert.deepEqual(rows(), ["fig-2", "plum-1"]);
});

test("a person writing in a billing thread takes it out of the group", (t) => {
  const { add, rows } = setup(t);
  const from = "no-reply@host.example";
  add({ id: "a", from, ts: NOW - 4_000 });
  add({ id: "b", from, ts: NOW - 3_000 });
  const taken = add({ id: "a", from: "jane@host.example", name: "Jane", ts: NOW - 2_000 });
  assert.equal(taken.alertGroup, undefined);
  assert.equal(taken.decision?.priority, 0);
  assert.deepEqual(rows(), ["a", "b"]);
});

test("paging across folded rows neither skips nor repeats one", (t) => {
  const { hub, add, rows } = setup(t);
  for (let i = 0; i < 24; i += 1) {
    const ts = NOW - 100_000 + Math.floor(i / 3) * 1_000; // Three threads share each timestamp.
    if (i % 4 === 0) add({ id: `person-${i}`, from: `p${i}@acme.example`, name: `P${i}`, ts });
    else add({ id: `bill-${i}`, from: `no-reply@host${i % 4}.example`, ts });
  }
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = hub.listThreads({ needsYou: true, limit: 2, cursor });
    assert.equal(page.totalNeedsYou, 9);
    seen.push(...page.threads.map((x) => x.externalId));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  assert.equal(seen.length, 9, "six people and three billers");
  assert.equal(new Set(seen).size, 9);
  assert.deepEqual(seen, rows());
});

test("alerts stored under the old rule are ranked and grouped when the hub opens the database", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "comms-billing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hub.db");
  const before = new SqliteStore(path);
  const ids = new Map<string, string>();
  const store = (m: Mail, signals: string[]) => {
    const { thread } = before.ingestEvent(mail(m));
    ids.set(m.id, thread!.id);
    before.upsertThreadDecision({
      threadId: thread!.id, evaluatedMessageId: "m", policyVersion: "v1", tier: "deterministic", action: "needs_owner_now",
      priority: 0, confidence: 1, owner: "owner", reason: "old", signals, latencyMs: 0, createdAt: NOW,
    });
  };
  const from = "no-reply@host.example";
  store({ id: "old", from, ts: NOW - 3_000 }, ["billing_alert"]);
  store({ id: "new", from, ts: NOW - 2_000 }, ["billing_alert"]);
  store({ id: "person", from: "jane@acme.example", name: "Jane", ts: NOW - 1_000 }, ["billing_alert"]);
  store({ id: "marked", from: "no-reply@other.example", ts: NOW - 500 }, ["billing_alert", "user_override"]);
  // Imported, so labelled but never triaged.
  before.ingestEvent(mail({ id: "imported", from, ts: NOW - 4_000 }));
  before.close();

  // The shape an older build left behind.
  const old = new DatabaseSync(path);
  old.exec("DROP INDEX idx_threads_alert; DROP INDEX idx_threads_alert_sender");
  for (const column of ["key", "name", "sender", "checked_id"]) old.exec(`ALTER TABLE threads DROP COLUMN alert_${column}`);
  old.close();

  for (const run of ["upgrade", "restart"]) {
    const after = new SqliteStore(path);
    const page = after.listThreads({ needsYou: true }, NOW);
    assert.deepEqual(page.threads.map((x) => x.externalId), ["marked", "person", "new"], run);
    assert.equal(page.totalNeedsYou, 3);
    assert.deepEqual(page.threads.map((x) => x.decision?.priority), [0, 0, 2]);
    assert.equal(page.threads[2]?.decision?.action, "needs_owner_today");
    assert.equal(page.threads[2]?.alertGroup?.count, 3);
    assert.equal(after.getThreadDecision(ids.get("old")!)?.priority, 2);
    assert.equal(after.getThread(ids.get("old")!)?.needsReply, true);
    after.close();
  }
});

test("mail judged by an earlier billing rule is judged again on the next open", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "comms-rule-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hub.db");
  const before = new SqliteStore(path);
  const ids = ["older", "newer"].map((id, i) => {
    const { thread } = before.ingestEvent(mail({ id, from: "acme@notification.acme.example", name: "Acme", ts: NOW - 2_000 + i }));
    before.upsertThreadDecision({
      threadId: thread!.id, evaluatedMessageId: "m", policyVersion: "v1", tier: "deterministic", action: "needs_owner_now",
      priority: 0, confidence: 1, owner: "owner", reason: "old", signals: ["billing_alert"], latencyMs: 0, createdAt: NOW,
    });
    return thread!.id;
  });
  before.close();

  // The first rule took these for a person's mail and stored the bare message id.
  const old = new DatabaseSync(path);
  for (const id of ids) {
    old.prepare(
      `UPDATE threads SET alert_key = NULL, alert_name = NULL, alert_sender = NULL,
         alert_checked_id = (SELECT id FROM messages WHERE thread_id = threads.id) WHERE id = ?`,
    ).run(id);
  }
  old.close();

  const after = new SqliteStore(path);
  t.after(() => after.close());
  const { threads } = after.listThreads({ needsYou: true }, NOW);
  assert.deepEqual(threads.map((x) => [x.externalId, x.decision?.priority, x.alertGroup?.count]), [["newer", 2, 2]]);
});

test("a bill that also reports an outage, expiry or lockout stays urgent and on its own row", (t) => {
  const { add, rows } = setup(t);
  const from = "no-reply@host.example";
  const urgent = [
    "Payment failed during a production outage", "Payment failed and your API key expires tomorrow",
    "Payment failed. Your certificate has expired", "Payment failed: domain acme.example expires soon",
    "Payment failed, so your account has been suspended", "Payment failed. Account locked",
  ];
  urgent.forEach((text, i) => {
    const thread = add({ id: `urgent-${i}`, from, text, ts: NOW - 10_000 + i });
    assert.deepEqual([thread.decision?.priority, thread.alertGroup], [0, undefined], text);
  });
  for (const text of ["Action required: your payment failed", "Payment failed. Pay now or your account will be suspended"]) {
    const plain = add({ id: "plain", from, text, ts: NOW - 1_000 });
    assert.deepEqual([plain.decision?.priority, plain.alertGroup?.count], [2, 1], text);
  }
  assert.deepEqual(rows(), ["plain", ...urgent.map((_, i) => `urgent-${i}`).reverse()], "a newer bill hides none of them");
});

test("alerts stored by an older build during a rollback are picked up on the next open", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "comms-rollback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hub.db");
  const from = "no-reply@host.example";
  const first = new SqliteStore(path);
  const known = first.ingestEvent(mail({ id: "known", from, ts: NOW - 9_000 })).thread!;
  const joined = first.ingestEvent(mail({ id: "joined", from, ts: NOW - 8_000 })).thread!;
  for (const id of ["later", "marked"]) first.ingestEvent(mail({ id, from, ts: NOW - 7_000, text: "Welcome" }));
  first.close();

  // An older build knows none of the new columns: it adds messages and decisions and leaves the columns as they were.
  const old = new DatabaseSync(path);
  const say = (thread: string, sender: string, ts: number, text: string) => {
    const row = old.prepare("SELECT * FROM messages LIMIT 1").get() as Record<string, string | number | null>;
    const next = { ...row, id: `old-${ts}`, external_id: `old-${ts}`, thread_id: thread, sender, sender_id: sender, ts, text };
    old.prepare(`INSERT INTO messages (${Object.keys(next).join(",")}) VALUES (${Object.keys(next).map(() => "?").join(",")})`)
      .run(...Object.values(next));
    old.prepare("UPDATE threads SET last_message_at = ?, needs_reply = 1, participant_handles_json = ? WHERE id = ?")
      .run(ts, JSON.stringify([sender]), thread);
  };
  const judge = (thread: string, signals: string[]) => old.prepare(
    `INSERT INTO thread_decisions (thread_id, evaluated_message_id, policy_version, tier, action, priority, confidence, owner,
       reason, signals_json, created_at, updated_at)
     VALUES (?, 'm', 'v1', 'deterministic', 'needs_bryce_now', 0, 1, 'bryce', 'old', ?, 1, 1)`,
  ).run(thread, JSON.stringify(signals));
  const idOf = (external: string) =>
    String((old.prepare("SELECT id FROM threads WHERE external_id = ?").get(external) as { id: string }).id);
  judge(known.id, ["billing_alert"]);
  say(joined.id, "jane@host.example", NOW - 3_000, "The payment failed, can you help?");
  judge(joined.id, ["billing_alert"]);
  say(idOf("later"), from, NOW - 2_000, "Your payment failed.");
  judge(idOf("later"), ["billing_alert"]);
  say(idOf("marked"), "no-reply@other.example", NOW - 1_000, "Your payment failed.");
  judge(idOf("marked"), ["billing_alert", "user_override"]);
  old.prepare(`INSERT INTO decision_feedback (id, thread_id, predicted_action, actual_action, source, created_at)
    VALUES ('legacy', ?, 'needs_bryce_today', 'needs_bryce_now', 'cli', 1)`).run(joined.id);
  old.close();

  for (const run of ["upgrade", "restart"]) {
    const store = new SqliteStore(path);
    const { threads, totalNeedsYou } = store.listThreads({ needsYou: true }, NOW);
    assert.deepEqual(
      threads.map((x) => [x.externalId, x.decision?.priority, x.alertGroup?.count]),
      [["marked", 0, 1], ["later", 2, 2], ["joined", 0, undefined]], run,
    );
    assert.equal(totalNeedsYou, 3);
    assert.deepEqual(threads.map(t => [t.decision?.action, t.decision?.owner]), [
      ["needs_owner_now", "owner"], ["needs_owner_today", "owner"], ["needs_owner_now", "owner"],
    ], run);
    store.close();
    const upgraded = new DatabaseSync(path);
    assert.deepEqual({ ...upgraded.prepare("SELECT predicted_action, actual_action FROM decision_feedback WHERE id = 'legacy'").get() },
      { predicted_action: "needs_owner_today", actual_action: "needs_owner_now" }, run);
    upgraded.close();
  }
});

test("a stored alert is urgent again once its sender becomes a client, a person or a VIP", (t) => {
  const { hub, add } = setup(t);
  const seen = (id: string) => {
    const thread = hub.store.getThreadByExternal("gmail", "acct", id)!;
    return [hub.store.getThreadDecision(thread.id)?.priority, thread.alertGroup?.count];
  };
  hub.store.upsertClient({ id: "acme", name: "Acme", slug: "acme", rules: [] });
  const identities = (handle: string) => [{ channel: "gmail", handle }];
  const cases = { client: { clientId: "acme" }, person: { role: "partner" }, vip: { vipHold: true } } as const;
  for (const [name, change] of Object.entries(cases)) {
    const from = `no-reply@${name}.example`;
    add({ id: name, from });
    assert.deepEqual(seen(name), [2, 1]);
    hub.store.upsertContact({ displayName: name, identities: identities(from) });
    assert.deepEqual(seen(name), [2, 1], "a name in the address book proves nothing");
    hub.store.upsertContact({ displayName: name, identities: identities(from), ...change });
    assert.deepEqual(seen(name), [0, undefined], name);
  }

  const marked = add({ id: "marked", from: "no-reply@marked.example" });
  hub.submitDecisionFeedback(marked.id, { actualAction: "fyi_keep" });
  hub.store.upsertContact({ displayName: "M", clientId: "acme", identities: identities("no-reply@marked.example") });
  assert.equal(hub.store.getThreadDecision(marked.id)?.action, "fyi_keep");

  // The Mac later finds a client's other address.
  const sync = (emails: string[]) => hub.store.syncEdgeContacts({
    edgeId: "mac", contacts: [{ externalId: "1", displayName: "Edge", phones: [], emails }],
  });
  add({ id: "edge", from: "no-reply@edge.example" });
  sync(["jane@edge.example"]);
  const edge = hub.store.listContacts().find((c) => c.displayName === "Edge")!;
  hub.store.upsertContact({ ...edge, clientId: "acme" });
  assert.deepEqual(seen("edge"), [2, 1]);
  sync(["jane@edge.example", "no-reply@edge.example"]);
  assert.deepEqual(seen("edge"), [0, undefined]);
});
