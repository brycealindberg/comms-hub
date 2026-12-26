import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { InboundEvent } from "@comms-hub/contracts";
import {
  ACTION_KEY_DERIVATION_LABEL,
  HubError,
  createActionDescriptor,
  createHubServer,
  createMemoryHub,
  resolveActionSecret,
  signActionDescriptor,
  validateConfig,
  verifyActionDescriptor,
} from "../src/index.ts";

const TOKEN = "hub-test-token";
const T0 = 1_800_000_000_000;

function inbound(
  externalId: string, senderId: string, text = "Hello", msgId = `${externalId}:m1`, ts = T0 - 60_000,
): InboundEvent {
  return {
    kind: "message.upserted",
    channel: "whatsapp",
    accountId: "default",
    thread: {
      externalId, accountId: "default", title: senderId, isGroup: false, participantHandles: [senderId],
    },
    message: {
      channel: "whatsapp", externalId: msgId, sender: "Alice", senderId, isFromMe: false,
      ts, text, edits: [], deleted: false, reactions: [], attachments: [], truncated: false,
    },
  };
}

async function setup(t: TestContext) {
  const clock = { now: T0 };
  const hub = createMemoryHub({
    config: { auth: { bearerToken: TOKEN }, server: { insecureTestMode: false } },
    nowFn: () => clock.now,
  });
  const thread = hub.ingestInboundEvent(inbound("alice@s.whatsapp.net", "alice@s.whatsapp.net")).thread!;
  const other = hub.ingestInboundEvent(inbound("bob@s.whatsapp.net", "bob@s.whatsapp.net")).thread!;
  const handle = createHubServer(hub, { heartbeatMs: 60_000 });
  const { baseUrl } = await handle.listen(0, "127.0.0.1");
  t.after(async () => {
    await handle.close();
    await hub.stop();
  });
  const call = async (path: string, body: unknown, token: string | null = TOKEN) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const sign = async (
    items: { action: string; receiptId: string; threadId?: string }[], cardId = "card-1", ttlSeconds?: number,
  ) => {
    const res = await call("/api/actions/sign", { cardId, items, ...(ttlSeconds ? { ttlSeconds } : {}) });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json.descriptors as { descriptor: string; action: string; actionId: string; expiresAt: number }[];
  };
  return { hub, thread, other, clock, call, sign };
}

const secret = resolveActionSecret({ hubToken: TOKEN })!;

test("descriptor: v1.<payload>.<hmac> format with the documented payload fields", () => {
  const { descriptor, payload } = createActionDescriptor(
    { act: "skip", rid: "r1", tid: "t1", cid: "c1", ttlSeconds: 60 }, secret, T0,
  );
  const parts = descriptor.split(".");
  assert.equal(parts.length, 3);
  assert.equal(parts[0], "v1");
  const decoded = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(decoded), ["aid", "rid", "tid", "act", "cid", "exp", "n"]);
  assert.equal(decoded.exp, T0 / 1000 + 60);
  assert.equal(parts[2], createHmac("sha256", secret).update(`v1.${parts[1]}`).digest("base64url"));
  assert.deepEqual(verifyActionDescriptor(descriptor, secret, T0), payload);
});

test("descriptor: COMMS_HUB_ACTION_SECRET wins, else HMAC-SHA256(COMMS_HUB_TOKEN, label)", () => {
  assert.deepEqual(resolveActionSecret({ actionSecret: "explicit", hubToken: TOKEN }), Buffer.from("explicit"));
  assert.deepEqual(secret, createHmac("sha256", TOKEN).update(ACTION_KEY_DERIVATION_LABEL).digest());
  const cfg = validateConfig({}, { COMMS_HUB_ACTION_SECRET: " from-env ", COMMS_HUB_TOKEN: TOKEN });
  assert.equal(cfg.auth.actionSecret, "from-env");
});

test("descriptor: tampered payload, wrong key, expiry, malformed input and unknown actions are rejected", () => {
  const { descriptor } = createActionDescriptor({ act: "skip", rid: "r", cid: "c", ttlSeconds: 10 }, secret, T0);
  const code = (fn: () => unknown) => {
    try { fn(); } catch (err) { assert.ok(err instanceof HubError); return `${err.status}:${err.code}`; }
    return "ok";
  };
  const [v, body, sig] = descriptor.split(".") as [string, string, string];
  assert.equal(code(() => verifyActionDescriptor(descriptor, Buffer.from("wrong"), T0)), "403:descriptor_forged");
  const tampered = Buffer.from(Buffer.from(body, "base64url").toString().replace('"skip"', '"send"'))
    .toString("base64url");
  assert.equal(code(() => verifyActionDescriptor(`${v}.${tampered}.${sig}`, secret, T0)), "403:descriptor_forged");
  assert.equal(code(() => verifyActionDescriptor(descriptor, secret, T0 + 10_000)), "403:descriptor_expired");
  assert.equal(code(() => verifyActionDescriptor("v1.abc", secret, T0)), "400:descriptor_malformed");
  assert.equal(code(() => verifyActionDescriptor(`v2.${body}.${sig}`, secret, T0)), "400:descriptor_malformed");
  assert.equal(code(() => verifyActionDescriptor(42, secret, T0)), "400:descriptor_malformed");
  const notJson = Buffer.from("nope").toString("base64url");
  const notJsonSig = createHmac("sha256", secret).update(`v1.${notJson}`).digest("base64url");
  assert.equal(code(() => verifyActionDescriptor(`v1.${notJson}.${notJsonSig}`, secret, T0)), "400:descriptor_malformed");
  const evil = signActionDescriptor(
    { aid: "a", rid: "r", tid: null, act: "delete_all" as never, cid: "c", exp: T0 / 1000 + 60, n: "n" }, secret,
  );
  assert.equal(code(() => verifyActionDescriptor(evil, secret, T0)), "400:action_not_allowed");
});

test("POST /api/actions/sign returns descriptors bound to the card and validates input", async (t) => {
  const { call, sign, thread } = await setup(t);
  const out = await sign([
    { action: "skip", receiptId: "rcpt-1", threadId: thread.id },
    { action: "mark_handled", receiptId: "rcpt-2", threadId: thread.id },
  ], "card-9", 120);
  assert.equal(out.length, 2);
  const p = verifyActionDescriptor(out[1]!.descriptor, secret, T0);
  assert.deepEqual([p.act, p.rid, p.tid, p.cid, p.exp], ["mark_handled", "rcpt-2", thread.id, "card-9", T0 / 1000 + 120]);
  assert.equal(out[1]!.actionId, p.aid);
  assert.notEqual(verifyActionDescriptor(out[0]!.descriptor, secret, T0).n, p.n);

  const status = async (body: unknown) => (await call("/api/actions/sign", body)).status;
  assert.equal(await status({ cardId: "c", items: [{ action: "nuke", receiptId: "r" }] }), 400);
  assert.equal(await status({ items: [{ action: "skip", receiptId: "r" }] }), 400);
  assert.equal(await status({ cardId: "c", items: [] }), 400);
  assert.equal(await status({ cardId: "c", ttlSeconds: 0, items: [{ action: "skip", receiptId: "r" }] }), 400);
  assert.equal(await status({ cardId: "c", items: [{ action: "skip", receiptId: "r", threadId: "missing" }] }), 404);
});

test("skip records only; mark_handled clears needsReply and unread", async (t) => {
  const { call, sign, hub, thread } = await setup(t);
  assert.equal(hub.store.getThread(thread.id)!.needsReply, true);
  const [skip, handled] = await sign([
    { action: "skip", receiptId: "rcpt-1", threadId: thread.id },
    { action: "mark_handled", receiptId: "rcpt-1", threadId: thread.id },
  ]);
  const s = await call("/api/actions", { action: "skip", descriptor: skip!.descriptor, cardId: "card-1" });
  assert.equal(s.status, 200);
  assert.deepEqual(s.json, { ok: true, action: "skip", receiptId: "rcpt-1", threadId: thread.id, idempotent: false });
  assert.equal(hub.store.getThread(thread.id)!.needsReply, true, "skip leaves the thread untouched");

  const h = await call("/api/actions", { action: "mark_handled", descriptor: handled!.descriptor });
  assert.equal(h.status, 200);
  assert.equal(h.json.idempotent, false);
  const after = hub.store.getThread(thread.id)!;
  assert.equal(after.needsReply, false);
  assert.equal(after.unreadCount, 0);
  assert.equal(hub.store.getActionRecord({ aid: handled!.actionId })!.action, "mark_handled");
});

test("snooze requires a future snoozeUntil and persists it", async (t) => {
  const { call, sign, hub, thread } = await setup(t);
  const [snooze] = await sign([{ action: "snooze", receiptId: "rcpt-1", threadId: thread.id }]);
  const missing = await call("/api/actions", { action: "snooze", descriptor: snooze!.descriptor });
  assert.deepEqual([missing.status, missing.json.code], [400, "invalid_snooze"]);
  const past = await call("/api/actions", { action: "snooze", descriptor: snooze!.descriptor, snoozeUntil: T0 - 1 });
  assert.equal(past.status, 400);
  const until = new Date(T0 + 3_600_000).toISOString();
  const ok = await call("/api/actions", { action: "snooze", descriptor: snooze!.descriptor, snoozeUntil: until });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.snoozedUntil, T0 + 3_600_000);
  assert.equal(hub.store.getThread(thread.id)!.snoozedUntil, T0 + 3_600_000);
});

test("mute_sender persists a sender mute; its undoDescriptor (unmute_sender) reverses it", async (t) => {
  const { call, sign, hub, thread, other } = await setup(t);
  const [mute] = await sign([{ action: "mute_sender", receiptId: "rcpt-1", threadId: thread.id }]);
  const muted = await call("/api/actions", { action: "mute_sender", descriptor: mute!.descriptor, cardId: "card-1" });
  assert.equal(muted.status, 200, JSON.stringify(muted.json));
  assert.equal(muted.json.mutedHandle, "alice@s.whatsapp.net");
  assert.equal(hub.store.getThread(thread.id)!.muted, true);
  assert.equal(hub.store.getThread(other.id)!.muted, false);
  assert.deepEqual(hub.store.listMutedSenders(), ["alice@s.whatsapp.net"]);
  const again = hub.ingestInboundEvent(
    inbound("alice@s.whatsapp.net", "alice@s.whatsapp.net", "ping", "alice:m2", T0),
  ).thread!;
  assert.equal(again.noiseKind, "muted_rule", "new mail from the muted sender is muted noise");

  const undo = verifyActionDescriptor(muted.json.undoDescriptor, secret, T0);
  assert.deepEqual([undo.act, undo.rid, undo.tid, undo.cid], ["unmute_sender", "rcpt-1", thread.id, "card-1"]);
  const unmuted = await call("/api/actions", { action: "unmute_sender", descriptor: muted.json.undoDescriptor });
  assert.equal(unmuted.status, 200, JSON.stringify(unmuted.json));
  assert.equal(unmuted.json.undoDescriptor, undefined);
  const restored = hub.store.getThread(thread.id)!;
  assert.equal(restored.muted, false);
  assert.equal(restored.noiseKind ?? null, null);
  assert.equal(restored.needsReply, true, "the message sent while muted still needs a reply");
  assert.notEqual(hub.store.getThreadDecision(thread.id)!.action, "archive_noise");
  assert.deepEqual(hub.store.listMutedSenders(), []);
});

test("idempotent retry: same aid or same idempotencyKey returns the cached result", async (t) => {
  const { call, sign, hub, thread } = await setup(t);
  const [mute] = await sign([{ action: "mute_sender", receiptId: "rcpt-1", threadId: thread.id }]);
  const body = { action: "mute_sender", descriptor: mute!.descriptor, idempotencyKey: "k-1" };
  const first = await call("/api/actions", body);
  const retry = await call("/api/actions", body);
  assert.equal(retry.status, 200);
  assert.equal(first.json.idempotent, false);
  assert.equal(retry.json.idempotent, true);
  assert.equal(retry.json.undoDescriptor, first.json.undoDescriptor);

  const [resigned] = await sign([{ action: "mute_sender", receiptId: "rcpt-1", threadId: thread.id }]);
  const viaKey = await call("/api/actions", { action: "mute_sender", descriptor: resigned!.descriptor, idempotencyKey: "k-1" });
  assert.equal(viaKey.status, 200);
  assert.equal(viaKey.json.idempotent, true);
  assert.equal(hub.store.getActionRecord({ aid: resigned!.actionId }), null);

  const [skip] = await sign([{ action: "skip", receiptId: "rcpt-2" }]);
  const conflict = await call("/api/actions", { action: "skip", descriptor: skip!.descriptor, idempotencyKey: "k-1" });
  assert.deepEqual([conflict.status, conflict.json.code], [409, "idempotency_key_conflict"]);
});

test("security: forged, malformed, cross-card, cross-action, send, missing auth, replayed nonce and expiry", async (t) => {
  const { call, sign, hub, thread, clock } = await setup(t);
  const [handled, sendD] = await sign([
    { action: "mark_handled", receiptId: "rcpt-1", threadId: thread.id },
    { action: "send", receiptId: "rcpt-1", threadId: thread.id },
  ], "card-1", 60);
  const expect = async (body: unknown, status: number, code: string) => {
    const res = await call("/api/actions", body);
    assert.deepEqual([res.status, res.json.code], [status, code]);
  };

  const forgedD = createActionDescriptor(
    { act: "mark_handled", rid: "rcpt-1", tid: thread.id, cid: "card-1" }, Buffer.from("attacker"), T0,
  ).descriptor;
  await expect({ action: "mark_handled", descriptor: forgedD }, 403, "descriptor_forged");
  await expect({ action: "mark_handled", descriptor: "v1.not-a-descriptor" }, 400, "descriptor_malformed");
  await expect({ action: "mark_handled", descriptor: handled!.descriptor, cardId: "card-2" }, 403, "card_mismatch");
  await expect({ action: "mute_sender", descriptor: handled!.descriptor }, 403, "action_mismatch");
  await expect({ action: "send", descriptor: sendD!.descriptor }, 403, "send_forbidden");
  await expect({ action: "send", descriptor: handled!.descriptor }, 403, "send_forbidden");

  assert.equal((await call("/api/actions", { action: "mark_handled", descriptor: handled!.descriptor }, null)).status, 401);
  assert.equal((await call("/api/actions/sign", { cardId: "c", items: [{ action: "skip", receiptId: "r" }] }, "wrong")).status, 401);
  assert.equal((await call("/api/actions/batch", { items: [] }, null)).status, 401);
  assert.equal(hub.store.getThread(thread.id)!.needsReply, true, "no rejected call changed state");

  assert.equal((await call("/api/actions", { action: "mark_handled", descriptor: handled!.descriptor })).status, 200);
  const original = verifyActionDescriptor(handled!.descriptor, secret, T0);
  const alteredSameNonce = signActionDescriptor({ ...original, aid: "other-aid", act: "skip" }, secret);
  await expect({ action: "skip", descriptor: alteredSameNonce }, 409, "nonce_replayed");
  const alteredSameAid = signActionDescriptor({ ...original, rid: "rcpt-other" }, secret);
  await expect({ action: "mark_handled", descriptor: alteredSameAid }, 409, "replay_rejected");

  clock.now = T0 + 61_000;
  await expect({ action: "mark_handled", descriptor: handled!.descriptor }, 403, "descriptor_expired");
});

test("agent-only actions are refused and do not consume the descriptor", async (t) => {
  const { call, sign, hub, thread } = await setup(t);
  const [draft] = await sign([{ action: "draft_reply", receiptId: "rcpt-1", threadId: thread.id }]);
  const res = await call("/api/actions", { action: "draft_reply", descriptor: draft!.descriptor });
  assert.deepEqual([res.status, res.json.code], [422, "action_requires_agent"]);
  assert.equal(hub.store.getActionRecord({ aid: draft!.actionId }), null);
});

test("signing fails closed when no action secret or hub token is configured", async (t) => {
  const hub = createMemoryHub({ config: { server: { insecureTestMode: true } } });
  t.after(() => hub.stop());
  assert.throws(() => hub.actions.sign({ cardId: "c", items: [{ action: "skip", receiptId: "r" }] }),
    (err: unknown) => err instanceof HubError && err.status === 503);
});

test("POST /api/actions/batch executes items independently with partial failures", async (t) => {
  const { call, sign, hub, thread, other } = await setup(t);
  const [skip, handled, snooze, sendD] = await sign([
    { action: "skip", receiptId: "r-1", threadId: thread.id },
    { action: "mark_handled", receiptId: "r-2", threadId: other.id },
    { action: "snooze", receiptId: "r-3", threadId: thread.id },
    { action: "send", receiptId: "r-4", threadId: thread.id },
  ]);
  const res = await call("/api/actions/batch", {
    items: [
      { action: "skip", descriptor: skip!.descriptor },
      { action: "mark_handled", descriptor: handled!.descriptor, cardId: "card-1" },
      { action: "snooze", descriptor: snooze!.descriptor, snoozeUntil: T0 + 60_000 },
      { action: "send", descriptor: sendD!.descriptor },
      { action: "skip", descriptor: "garbage" },
      { action: "mark_handled", descriptor: handled!.descriptor, cardId: "card-1" },
    ],
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  const results = res.json.results as Record<string, unknown>[];
  assert.deepEqual(results.map((r) => [r.index, r.ok]),
    [[0, true], [1, true], [2, true], [3, false], [4, false], [5, true]]);
  assert.deepEqual([results[3]!.status, results[3]!.code], [403, "send_forbidden"]);
  assert.deepEqual([results[4]!.status, results[4]!.code], [400, "descriptor_malformed"]);
  assert.equal(results[1]!.idempotent, false);
  assert.equal(results[5]!.idempotent, true);
  assert.equal(hub.store.getThread(other.id)!.needsReply, false);
  assert.equal(hub.store.getThread(thread.id)!.snoozedUntil, T0 + 60_000);
  assert.equal((await call("/api/actions/batch", { items: [] })).status, 400);
});
