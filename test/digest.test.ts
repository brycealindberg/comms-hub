import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CommsHubClient, type ChannelAdapter } from "@comms-hub/contracts";
import {
  createDefaultConfig, createHubServer, createMemoryHub, loadConfig, validateConfig, type CommsHubConfigInput,
} from "@comms-hub/core";
import { createHealthSnapshot } from "@comms-hub/adapter-sdk";
import { UPWORK_MANIFEST } from "@comms-hub/adapter-upwork";

const now = 1_798_000_000_000;
const channels = ["gmail", "slack", "upwork", "whatsapp", "instagram", "imessage"];
function fixture(identity: Pick<CommsHubConfigInput, "ownerNames" | "mentionHandles"> = {}) {
  const hub = createMemoryHub({
    config: {
      ...identity,
      auth: { bearerToken: "fixture" },
      channels: Object.fromEntries(channels.map(c => [c, { enabled: true }])),
      policy: { doNotContact: ["Ada"] },
    },
    nowFn: () => now,
    fetchImpl: async () => { throw new Error("No upstream requests permitted"); },
  });
  let n = 0;
  function add(channel: string, label: string, text: string, opts: {
    group?: boolean; sender?: string; mine?: boolean; ts?: number; mention?: boolean;
  } = {}) {
    const accountId = "account";
    const externalId = "room" + (++n);
    return hub.ingestInboundEvent({
      kind: "message.upserted", channel, accountId,
      thread: { externalId, accountId, title: label, isGroup: !!opts.group, participantHandles: [], unreadCount: 2 },
      message: {
        channel, externalId, sender: opts.sender ?? "Bob", ts: opts.ts ?? now - n, text, isFromMe: !!opts.mine,
        attachments: [], reactions: [], edits: [], deleted: false, truncated: false, extra: { isMention: opts.mention },
      },
    }).thread!;
  }
  return { hub, add };
}

test("digest identity lists default to empty and normalize literal names and handles", () => {
  const defaults = createDefaultConfig();
  assert.deepEqual(defaults.ownerNames, []);
  assert.deepEqual(defaults.mentionHandles, []);
  const config = createDefaultConfig({
    ownerNames: [" Alex ", "", "Alex", "Sam"],
    mentionHandles: [" team.lead", "team.lead ", "  "],
  });
  assert.deepEqual(config.ownerNames, ["Alex", "Sam"]);
  assert.deepEqual(config.mentionHandles, ["team.lead"]);
  assert.throws(() => validateConfig({ ownerNames: "Alex" }), /ownerNames/);
  assert.throws(() => validateConfig({ mentionHandles: [42] }), /mentionHandles/);
  const example = loadConfig(fileURLToPath(new URL("../comms.config.example.json", import.meta.url)), {});
  assert.deepEqual(example.ownerNames, ["Alex"]);
  assert.deepEqual(example.mentionHandles, ["alex"]);
});

test("configured direct addresses and mentions promote only matching group messages", t => {
  const { hub, add } = fixture({ ownerNames: ["Alex", "A.J."], mentionHandles: ["lead", "team.lead", "李"] });
  t.after(() => hub.stop());
  for (const text of [
    "Hey ALEX, ready?", "Hi A.J.! Ready?", "Alex thoughts?", "@LEAD ready?", "FYI (@team.lead)", "Hi @李!",
    "Malex, ready?", "Hi AxJy! Ready?", "FYI @teamXlead", "@leader ready?", "mail@lead", "@Alex, ready?",
  ]) add("slack", "#team", text, { group: true });

  const digest = hub.digest({ includeGroups: true });
  assert.deepEqual(digest.items.map(i => [i.text, i.isMention]), [
    ["Hey ALEX, ready?", false], ["Hi A.J.! Ready?", false], ["Alex thoughts?", false],
    ["@LEAD ready?", true], ["FYI (@team.lead)", true], ["Hi @李!", true],
  ]);
  assert.deepEqual(digest.groups.map(i => [i.text, i.decision?.priority]), [
    ["Malex, ready?", 1], ["Hi AxJy! Ready?", 1], ["@leader ready?", 1], ["@Alex, ready?", 1],
    ["FYI @teamXlead", 3], ["mail@lead", 3],
  ]);
});

test("unconfigured names and handles stay in groups while generic asks still surface", t => {
  const { hub, add } = fixture();
  t.after(() => hub.stop());
  for (const text of ["Hey Alex, ready?", "@alex ready?", "Could you help?", "Please check this"]) {
    add("slack", "#team", text, { group: true });
  }
  const digest = hub.digest({ includeGroups: true });
  assert.deepEqual(digest.groups.map(i => i.text), ["Hey Alex, ready?", "@alex ready?"]);
  assert.deepEqual(digest.items.map(i => i.text), ["Could you help?", "Please check this"]);
});

test("digest requires bearer auth, reads only SQLite and separates direct, group, automation and answered threads", async t => {
  const { hub, add } = fixture();
  let probes = 0;
  const adapter: ChannelAdapter = {
    manifest: UPWORK_MANIFEST,
    async health() { probes++; throw new Error("No adapter calls"); },
    async *syncSince() { yield* []; },
    async send() { throw new Error("No sends"); },
    async fetchThreadHistory() { throw new Error("No history"); },
  };
  hub.registerAdapter(adapter);
  const recent = createHealthSnapshot(UPWORK_MANIFEST, { status: "connected", allowSends: false, lastSyncAt: now - 60 });
  hub.store.upsertChannelHealth(recent);
  hub.store.upsertChannelHealth({ ...recent, channel: "gmail", lastSyncAt: now - 600001 });
  hub.store.upsertChannelHealth({ ...recent, channel: "instagram", status: "degraded" });
  const ada = add("whatsapp", "Ada", "Send the $40 quote\n" + "🦊".repeat(220));
  add("slack", "#maintenance", "Fixed - new screws", { group: true });
  add("slack", "#general", "<@U123> there?", { group: true });
  add("slack", "#review", "Can you check this?", { group: true });
  add("whatsapp", "Team", "Here", { group: true, mention: true });
  add("gmail", "Invitation: Hetzner", "Join this project");
  add("gmail", "News", "Hello", { sender: "no-reply@example.com" });
  add("gmail", "Payment failed", "Retry");
  add("upwork", "Client", "Bob rescheduled a meeting");
  add("upwork", "Client", "System event: updated offer");
  add("whatsapp", "Service alerts", "Incident");
  add("imessage", "Short code", "Transaction", { sender: "12345" });
  add("imessage", "Bank", "Your OTP is 000000");
  add("instagram", "Photo", "Thanks", { mine: true });
  add("gmail", "Old", "Archive", { ts: now - 86400001 });
  const muted = add("slack", "quiet", "Off");
  hub.updateThreadState(muted.id, { muted: true });
  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0);
  t.after(async () => { await server.close(); await hub.stop(); });
  assert.equal((await fetch(baseUrl + "/api/digest")).status, 401);
  const client = new CommsHubClient({ baseUrl, token: "fixture" });
  const digest = await client.digest();
  assert.equal(digest.windowHours, 24);
  assert.equal(digest.generatedAt, now);
  assert.equal(digest.items.length, 4);
  assert.ok(digest.items.every(i => i.category === "direct"));
  assert.equal(digest.items.filter(i => i.isMention).length, 2);
  assert.equal(digest.alerts.length, 8);
  assert.ok(digest.alerts.every(a => a.category === "alert" && !a.needsReply));
  assert.equal(digest.groupCount, 1);
  assert.deepEqual(digest.groups, []);
  assert.equal(digest.skipped.quiet_rooms, 1);
  const first = digest.items[0]!;
  assert.equal(first.hubThreadId, ada.id);
  assert.equal(first.target, ada.externalId);
  assert.equal(first.ts, (now - 1) / 1000);
  assert.equal(Array.from(first.text).length, 180);
  assert.doesNotMatch(first.text, /\n/);
  assert.ok(first.money && first.dnc);
  assert.equal(digest.channels.upwork?.stale, false);
  assert.equal(digest.channels.gmail?.stale, true);
  assert.equal(digest.channels.instagram?.stale, true);
  assert.equal(digest.channels.slack?.status, "disconnected");
  const groups = await client.digest({ includeGroups: true, channels: "slack,instagram", includeAnswered: true });
  assert.equal(groups.groups[0]?.text, "Fixed - new screws");
  assert.deepEqual(Object.keys(groups.channels).sort(), ["instagram", "slack"]);
  assert.ok(groups.items.some(i => !i.needsReply && i.channel === "instagram"));
  assert.equal((await client.digest({ since: now - 2 })).items.length, 1);
  assert.equal((await client.digest({ hours: 48, channels: "gmail" })).items.length, 1);
  assert.equal((await client.digest({ limit: 1 })).items.length, 1);
  await assert.rejects(() => client.digest({ since: -1 }), { status: 400 });
  assert.equal(probes, 0);
});

test("indexed SQLite digest stays below 20 ms median with 250 current and 500 older threads", t => {
  const { hub, add } = fixture();
  t.after(() => hub.stop());
  for (let i = 0; i < 750; i++) {
    add(channels[i % channels.length]!, "Chat", "A short preview", { ts: now - (i < 250 ? i : 90000000 + i) });
  }
  const elapsed: number[] = [];
  for (let i = 0; i < 25; i++) {
    const start = performance.now();
    const result = hub.digest();
    elapsed.push(performance.now() - start);
    assert.equal(result.items.length, 100);
  }
  elapsed.sort((a, b) => a - b);
  t.diagnostic("digest median " + elapsed[12]!.toFixed(2) + " ms");
  assert.ok(elapsed[12]! < 20);
});

test("a completed multi-account poll checkpoints once and a failed poll preserves the last successful timestamp", async t => {
  const { hub } = fixture();
  t.after(() => hub.stop());
  let count = 0;
  const cursors: (string | null)[] = [];
  const adapter: ChannelAdapter = {
    manifest: UPWORK_MANIFEST,
    async health() { return createHealthSnapshot(UPWORK_MANIFEST, { status: "connected", allowSends: false }); },
    async *syncSince(cursor) {
      cursors.push(cursor);
      count++;
      yield { kind: "thread.read", channel: "upwork", accountId: "work", externalThreadId: "a", unreadCount: 0, cursor: String(count) };
      if (count === 2) throw new Error("fixture failure");
    },
    async send() { throw new Error("No sends"); },
    async fetchThreadHistory() { throw new Error("No history"); },
  };
  hub.registerAdapter(adapter);
  await hub.syncChannel("upwork");
  await hub.syncChannel("upwork");
  assert.equal(hub.digest().channels.upwork?.lastSyncAt, now);
  assert.equal(hub.digest().channels.upwork?.stale, true);
  await hub.syncChannel("upwork");
  assert.deepEqual(cursors, [null, "1", "1"]);
});

test("digest suppresses low-signal noise kinds and routine CI/TestFlight spam while keeping real action-required alerts", t => {
  const { hub, add } = fixture();
  t.after(() => hub.stop());
  const addWithExtra = (
    channel: string,
    label: string,
    text: string,
    opts: { sender?: string; senderId?: string; handles?: string[]; extra?: Record<string, unknown> } = {},
  ) =>
    hub.ingestInboundEvent({
      kind: "message.upserted",
      channel,
      accountId: "fixture-gmail",
      thread: {
        externalId: `noise-${Math.random().toString(36).slice(2)}`,
        accountId: "fixture-gmail",
        title: label,
        isGroup: false,
        participantHandles: opts.handles ?? [],
        unreadCount: 1,
      },
      message: {
        channel,
        externalId: `msg-${Math.random().toString(36).slice(2)}`,
        sender: opts.sender ?? "Sender",
        senderId: opts.senderId,
        ts: now - 10,
        text,
        isFromMe: false,
        attachments: [],
        reactions: [],
        edits: [],
        deleted: false,
        truncated: false,
        extra: opts.extra,
      },
    }).thread!;

  addWithExtra("gmail", "60% OFF SFX Pack", "Limited time offer. Unsubscribe.", {
    sender: "Editors Den",
    handles: ["promo@emails.shop.example"],
    extra: { labelIds: ["CATEGORY_PROMOTIONS"] },
  });
  addWithExtra("gmail", "Accepted: Weekly Sync", "Alice has accepted this invitation.", {
    sender: "Alice",
    handles: ["alice@example.com"],
  });
  addWithExtra("gmail", "Your receipt from Tailscale US Inc. #1234", "Paid $18.00", {
    sender: "Tailscale",
    handles: ["billing@tailscale.com"],
  });
  addWithExtra("gmail", "[example/project] Run failed: checks", "workflow run failed", {
    sender: "Alex Example",
    handles: ["notifications@github.com"],
  });
  addWithExtra("gmail", "App Store Connect: Version 2.6.1 (21) is ready", "Build processed for TestFlight", {
    sender: "App Store Connect",
    handles: ["no_reply@email.apple.com"],
  });
  addWithExtra("imessage", "shop-bot@rbm.goog", "Flash sale!", {
    sender: "Shop",
    handles: ["shop-bot@rbm.goog"],
  });

  addWithExtra(
    "gmail",
    'Action required: Your API key "fixture-api-key" expires tomorrow',
    "The API key fixture-api-key expires tomorrow.",
    {
      sender: "Anthropic",
      senderId: "no-reply-123@mail.anthropic.com",
      handles: ["no-reply-123@mail.anthropic.com"],
      extra: { labelIds: ["UNREAD", "CATEGORY_UPDATES"] },
    },
  );
  addWithExtra(
    "gmail",
    "$12.41 payment to Text Chest LLC was unsuccessful again",
    "We were unable to charge your card.",
    {
      sender: "Text Chest LLC",
      senderId: "failed-payments@billing.example",
      handles: ["failed-payments@billing.example"],
    },
  );
  addWithExtra("gmail", "Security alert: New sign-in on Linux", "Did you sign in from a new device?", {
    sender: "Google",
    senderId: "no-reply@accounts.google.com",
    handles: ["no-reply@accounts.google.com"],
  });
  add("whatsapp", "Real Client", "Hey Alex can we jump on a call?");

  const digest = hub.digest();
  assert.equal(digest.skipped.automated, 6);
  assert.equal(digest.items.length, 1);
  assert.equal(digest.items[0]?.label, "Real Client");
  const alertTitles = digest.alerts.map(a => a.label);
  assert.equal(alertTitles.length, 3);
  assert.ok(alertTitles.some(l => l.includes("fixture-api-key")));
  assert.ok(alertTitles.some(l => l.includes("Text Chest LLC")));
  assert.ok(alertTitles.some(l => l.includes("Security alert")));
});

test("an automated billing alert among the digest items sorts below people", t => {
  const { hub } = fixture();
  t.after(() => hub.stop());
  const add = (id: string, sender: string, senderId: string, text: string, ts: number) => hub.ingestInboundEvent({
    kind: "message.upserted", channel: "gmail", accountId: "account",
    thread: { externalId: id, accountId: "account", title: id, isGroup: false, participantHandles: [senderId] },
    message: {
      channel: "gmail", externalId: id, sender, senderId, ts, text, isFromMe: false,
      attachments: [], reactions: [], edits: [], deleted: false, truncated: false,
    },
  });
  add("Question", "Jane", "jane@acme.example", "Which day suits you?", now - 2);
  add("Low funds", "Host", "alerts@host.example", "Your account balance is getting low.", now - 1);
  const { items } = hub.digest();
  assert.deepEqual(items.map(i => [i.label, i.decision?.priority]), [["Question", 1], ["Low funds", 2]]);
});
