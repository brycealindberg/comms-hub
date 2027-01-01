import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import test from "node:test";
import type { DecisionAction, InboundEvent, UpdateThreadStateRequest } from "@comms-hub/contracts";
import {
  classifyThread,
  createHubServer,
  createMemoryHub,
  SqliteStore,
  validateConfig,
} from "../src/index.ts";

function inbound(
  channel: string,
  externalId: string,
  opts: {
    accountId?: string;
    title?: string;
    isGroup?: boolean;
    participantHandles?: string[];
    sender?: string;
    senderId?: string;
    text?: string;
    isFromMe?: boolean;
    ts?: number;
    extra?: Record<string, unknown>;
  } = {},
): InboundEvent {
  const accountId = opts.accountId ?? "default";
  const senderId = opts.senderId ?? opts.participantHandles?.[0] ?? externalId;
  return {
    kind: "message.upserted",
    channel,
    accountId,
    thread: {
      externalId,
      accountId,
      title: opts.title ?? externalId,
      isGroup: opts.isGroup ?? false,
      participantHandles: opts.participantHandles ?? [senderId],
    },
    message: {
      channel,
      externalId: `${externalId}:msg:${opts.ts ?? 1}`,
      sender: opts.sender ?? senderId,
      senderId,
      isFromMe: opts.isFromMe ?? false,
      ts: opts.ts ?? 1_700_000_000_000,
      text: opts.text ?? "Hello",
      edits: [],
      deleted: false,
      reactions: [],
      attachments: [],
      truncated: false,
      extra: opts.extra,
    },
  };
}

function invokeServer(
  handle: ReturnType<typeof createHubServer>,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = body === undefined ? "" : JSON.stringify(body);
  return new Promise((resolve) => {
    const req = Object.assign(
      Readable.from(payload ? [Buffer.from(payload)] : []),
      {
        method,
        url,
        headers: {
          authorization: "Bearer test-token",
          ...(payload ? { "content-type": "application/json" } : {}),
        },
      },
    );
    let status = 200;
    const chunks: Buffer[] = [];
    const res = {
      setHeader() {},
      writeHead(code: number) {
        status = code;
      },
      end(chunk?: string | Buffer) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve({ status, json: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} });
      },
    };
    handle.server.emit("request", req as never, res as never);
  });
}

test("self_notes handle does not poison Gmail threads with external senders, while pure self-only notes still route to self_notes", (t) => {
  const store = new SqliteStore(":memory:");
  t.after(() => store.close());

  store.setSelfHandles(["alex@example.com"]);
  store.upsertClient({
    id: "self_notes",
    slug: "self_notes",
    name: "Self Notes",
    rules: [{ channel: "gmail", handle: "alex@example.com" }],
  });
  store.upsertClient({
    id: "acme_law",
    slug: "acme_law",
    name: "Acme Law",
    rules: [{ channel: "gmail", domain: "examplelawfirm.com" }],
  });

  const clientEmail = store.ingestEvent(
    inbound("gmail", "gmail-client-1", {
      title: "Contract review",
      participantHandles: ["alex@example.com", "jordan@examplelawfirm.com"],
      sender: "Jordan Lee",
      senderId: "jordan@examplelawfirm.com",
      text: "Can you check section 4?",
    }),
  ).thread!;

  const promoEmail = store.ingestEvent(
    inbound("gmail", "gmail-promo-1", {
      title: "50% off summer sale",
      participantHandles: ["alex@example.com", "deals@brand.com"],
      sender: "Brand Deals",
      senderId: "deals@brand.com",
      text: "Limited time offer! Unsubscribe anytime.",
      extra: { labelIds: ["CATEGORY_PROMOTIONS"], listUnsubscribe: "<https://brand.com/unsub>" },
    }),
  ).thread!;

  const pureSelf = store.ingestEvent(
    inbound("gmail", "gmail-self-1", {
      title: "Grocery list",
      participantHandles: ["alex@example.com"],
      sender: "Alex",
      senderId: "alex@example.com",
      text: "Milk and eggs",
      isFromMe: true,
    }),
  ).thread!;

  assert.equal(clientEmail.clientId, "acme_law");
  assert.equal(clientEmail.noiseKind ?? null, null);
  assert.equal(clientEmail.needsReply, true);

  assert.equal(promoEmail.clientId, "unsorted");
  assert.equal(promoEmail.noiseKind, "promo");
  assert.equal(promoEmail.needsReply, false);

  assert.equal(pureSelf.clientId, "self_notes");
});

test("classification rules apply to incoming mail and reorganization without hiding alerts", (t) => {
  const hub = createMemoryHub({ config: {
    classification: {
      promoDomains: [" Offers.Example "],
      automatedSenders: [" Desk+Bot@Service.Test "],
      partnerClientIds: ["ally"],
    },
    clients: [{ id: "ally", name: "Ally", rules: [{ channel: "gmail", domain: "ally.test" }] }],
  } });
  t.after(() => hub.stop());
  const mail = (id: string, address: string, text?: string) =>
    hub.store.ingestEvent(inbound("gmail", id, { senderId: address, sender: "Pat", text })).thread!;
  const promo = mail("sale", "pat@OFFERS.example");
  assert.equal(promo.noiseKind, "promo");
  assert.equal(promo.needsReply, false);
  const automated = mail("system", "desk+bot@service.test");
  assert.equal(automated.noiseKind, "automated");
  assert.equal(mail("other", "desk@service.test").needsReply, true);
  assert.equal(mail("similar", "pat@otheroffers.example").needsReply, true);
  assert.equal(mail("generic", "no-reply@service.test").noiseKind, "automated");
  assert.equal(mail("news", "pat@news.shop.test").noiseKind, "promo");
  const billing = mail("bill", "pat@offers.example", "Payment failed");
  assert.ok(billing.labels?.includes("Billing Alert"));
  assert.equal(billing.noiseKind ?? null, null);
  const partner = mail("work", "pat@ally.test");
  assert.equal(partner.contactRole, "partner");
  assert.ok(partner.labels?.includes("Partner"));
  hub.reorganize({ force: true });
  assert.equal(hub.store.getThread(promo.id)?.noiseKind, "promo");
  assert.equal(hub.store.getThread(automated.id)?.noiseKind, "automated");
});

test("classification rejects malformed JSON rules", () => {
  for (const classification of [null, [], "bad", { promoDomains: 1 }, { automatedSenders: [false] }]) {
    assert.throws(() => validateConfig({ classification }, {}), /Invalid config: classification/);
  }
});

test("classifier suppresses promos, shortcodes, RCS bots, OTPs, TestFlight, WhatsApp Status Broadcast, and calendar RSVPs while protecting billing and client alerts", () => {
  const promo = classifyThread({
    channel: "gmail",
    accountId: "owner-gmail",
    externalId: "mail-promo-1",
    title: "Weekly digest",
    participantHandles: ["newsletter@beehiiv.com"],
    lastMessageSender: "Newsletter",
    lastMessagePreview: "Read more. View in browser.",
    lastMessageFromMe: false,
    clientId: "unsorted",
    contacts: [],
    isGroup: false,
    latestExtra: { labelIds: ["CATEGORY_PROMOTIONS"] },
  });
  assert.equal(promo.noiseKind, "promo");

  const shortcode = classifyThread({
    channel: "imessage",
    accountId: "mac-1",
    externalId: "87639",
    title: "87639",
    participantHandles: ["87639"],
    lastMessageSender: "87639",
    lastMessagePreview: "Your verification code is 492811. Reply STOP to opt out.",
    lastMessageFromMe: false,
    clientId: "unsorted",
    contacts: [],
    isGroup: false,
  });
  assert.equal(shortcode.noiseKind, "otp");

  const rcsBot = classifyThread({
    channel: "imessage",
    accountId: "mac-1",
    externalId: "shop-bot@rbm.goog",
    title: "shop-bot@rbm.goog",
    participantHandles: ["shop-bot@rbm.goog"],
    lastMessageSender: "Shop",
    lastMessagePreview: "Flash sale ends tonight!",
    lastMessageFromMe: false,
    clientId: "unsorted",
    contacts: [],
    isGroup: false,
  });
  assert.equal(rcsBot.noiseKind, "bot");

  const waBroadcast = classifyThread({
    channel: "whatsapp",
    accountId: "default",
    externalId: "!status-room",
    title: "WhatsApp Status Broadcast",
    participantHandles: ["status@broadcast"],
    lastMessageSender: "Someone",
    lastMessagePreview: "Story update",
    lastMessageFromMe: false,
    clientId: "unsorted",
    contacts: [],
    isGroup: true,
  });
  assert.equal(waBroadcast.noiseKind, "automated");

  const testflight = classifyThread({
    channel: "gmail",
    accountId: "owner-gmail",
    externalId: "mail-tf-1",
    title: "App Store Connect: Your build 42 is ready to test",
    participantHandles: ["no_reply@email.apple.com"],
    lastMessageSender: "App Store Connect",
    lastMessagePreview: "Build 42 passed processing for TestFlight.",
    lastMessageFromMe: false,
    clientId: "unsorted",
    contacts: [],
    isGroup: false,
  });
  assert.equal(testflight.noiseKind, "automated");

  const billingAlert = classifyThread({
    channel: "gmail",
    accountId: "owner-gmail",
    externalId: "mail-billing-1",
    title: "Action required: Card declined on your account",
    participantHandles: ["billing@stripe.com"],
    lastMessageSender: "Stripe Billing",
    lastMessagePreview: "Your payment was unsuccessful. Update your card to avoid account closure.",
    lastMessageFromMe: false,
    clientId: "unsorted",
    contacts: [],
    isGroup: false,
    latestExtra: { listUnsubscribe: "<https://stripe.com/unsub>" },
  });
  assert.equal(billingAlert.noiseKind, null);
  assert.ok(billingAlert.labels.includes("Billing Alert"));

  const jordanContact = {
    id: "ct_jordan",
    displayName: "Jordan Lee",
    clientId: "acme_law",
    role: "client" as const,
    roleTitle: "Managing Attorney",
    identities: [{ channel: "gmail", handle: "jordan@examplelawfirm.com" }],
    doNotContact: false,
    vipHold: false,
    updatedAt: 1,
  };
  const rsvp = classifyThread({
    channel: "gmail",
    accountId: "owner-gmail",
    externalId: "mail-rsvp-1",
    title: "Accepted: Weekly Sync @ Tue 2pm",
    participantHandles: ["jordan@examplelawfirm.com"],
    lastMessageSender: "Jordan Lee",
    lastMessagePreview: "Jordan Lee has accepted this invitation.",
    lastMessageFromMe: false,
    clientId: "acme_law",
    contacts: [jordanContact],
    senderContact: jordanContact,
    isGroup: false,
  });
  assert.equal(rsvp.noiseKind, "calendar_rsvp");
  assert.equal(rsvp.contactRole, "client");
  assert.ok(rsvp.labels.includes("Client"));

  const apiKeyExpiry = classifyThread({
    channel: "gmail",
    accountId: "owner-gmail",
    externalId: "mail-anthropic-expiry",
    title: 'Action required: Your API key "owner-api-key" expires tomorrow',
    participantHandles: ["no-reply-abc@mail.anthropic.com", "alex.morgan@gmail.example"],
    lastMessageSender: "Anthropic",
    lastMessagePreview: "API key expiring soon: owner-api-key expires tomorrow.",
    lastMessageFromMe: false,
    clientId: "unsorted",
    contacts: [],
    isGroup: false,
  });
  assert.equal(apiKeyExpiry.noiseKind, null);
  assert.ok(apiKeyExpiry.labels.includes("Alert"));

  const uberReceipt = classifyThread({
    channel: "gmail",
    accountId: "owner-gmail",
    externalId: "mail-uber-receipt",
    title: "Your Monday evening trip with Uber",
    participantHandles: ["noreply@uber.com"],
    lastMessageSender: "Uber Receipts",
    lastMessagePreview: "Thanks for riding with Uber.",
    lastMessageFromMe: false,
    clientId: "unsorted",
    contacts: [],
    isGroup: false,
  });
  assert.equal(uberReceipt.noiseKind, "receipt");
});

test("multi-client contact routes via explicit thread rule or title disambiguation, and stays unsorted + Multi-Client when ambiguous", (t) => {
  const store = new SqliteStore(":memory:");
  t.after(() => store.close());

  store.upsertClient({
    id: "alpha_co",
    slug: "alpha_co",
    name: "Alpha Co",
    rules: [{ channel: "slack", externalThreadId: "ws:C_ALPHA" }],
  });
  store.upsertClient({
    id: "beta_labs",
    slug: "beta_labs",
    name: "Beta Labs",
    rules: [],
  });
  store.upsertContact({
    id: "ct_sam",
    displayName: "Sam Patel",
    clientId: "alpha_co",
    clientIds: ["alpha_co", "beta_labs"],
    role: "client",
    roleTitle: "Co-founder",
    identities: [
      { channel: "gmail", handle: "sam@example.com" },
      { channel: "slack", handle: "U_SAM" },
    ],
  });

  const explicitSlack = store.ingestEvent(
    inbound("slack", "ws:C_ALPHA", {
      accountId: "ws",
      title: "#general",
      isGroup: true,
      participantHandles: ["U_SAM"],
      sender: "Sam Patel",
      senderId: "U_SAM",
      text: "Check staging",
    }),
  ).thread!;
  assert.equal(explicitSlack.clientId, "alpha_co");

  const titleDisambiguated = store.ingestEvent(
    inbound("gmail", "mail-beta-labs", {
      title: "Beta Labs launch checklist",
      participantHandles: ["sam@example.com"],
      sender: "Sam Patel",
      senderId: "sam@example.com",
      text: "Ready to ship?",
    }),
  ).thread!;
  assert.equal(titleDisambiguated.clientId, "beta_labs");
  assert.equal(titleDisambiguated.contactRole, "client");
  assert.equal(titleDisambiguated.contactRoleTitle, "Co-founder");

  const ambiguous = store.ingestEvent(
    inbound("gmail", "mail-generic", {
      title: "Quick question",
      participantHandles: ["sam@example.com"],
      sender: "Sam Patel",
      senderId: "sam@example.com",
      text: "Got 5 mins?",
    }),
  ).thread!;
  assert.equal(ambiguous.clientId, "unsorted");
  assert.ok(ambiguous.labels?.includes("Multi-Client"));
  assert.equal(ambiguous.noiseKind ?? null, null);
  assert.equal(ambiguous.needsReply, true);
});

test("staff within a client are tagged with Client Staff role and roleTitle across direct and group threads", (t) => {
  const store = new SqliteStore(":memory:");
  t.after(() => store.close());

  store.upsertClient({
    id: "north_ridge",
    slug: "north_ridge",
    name: "North Ridge Lodging",
    rules: [{ channel: "slack", accountId: "northridgegroup" }],
  });
  store.upsertContact({
    id: "ct_casey",
    displayName: "Casey Admin",
    clientId: "north_ridge",
    role: "client_staff",
    roleTitle: "Admin",
    identities: [
      { channel: "slack", handle: "U_CASEY" },
      { channel: "imessage", handle: "+15552223333" },
    ],
  });

  const slackGroup = store.ingestEvent(
    inbound("slack", "northridgegroup:C12345", {
      accountId: "northridgegroup",
      title: "#north-ridge-team-chat",
      isGroup: true,
      participantHandles: ["northridgegroup:C12345"],
      sender: "Casey Admin",
      senderId: "U_CASEY",
      text: "Guest needs late checkout",
    }),
  ).thread!;

  assert.equal(slackGroup.clientId, "north_ridge");
  assert.equal(slackGroup.contactRole, "client_staff");
  assert.equal(slackGroup.contactRoleTitle, "Admin");
  assert.ok(slackGroup.labels?.includes("Client Staff"));
  assert.equal(slackGroup.noiseKind ?? null, null);
});

test("Slack DM IDs and multi-handle iMessage groups resolve to human titles, and false-positive noise recovery survives reorganize", (t) => {
  const store = new SqliteStore(":memory:");
  t.after(() => store.close());

  store.upsertClient({
    id: "pulse_app",
    slug: "pulse_app",
    name: "Pulse App",
    rules: [],
  });
  store.upsertContact({
    id: "ct_taylor",
    displayName: "Taylor Brooks",
    clientId: "pulse_app",
    role: "client",
    roleTitle: "Co-founder",
    identities: [{ channel: "imessage", handle: "+15550101001" }],
  });
  store.upsertContact({
    id: "ct_morgan",
    displayName: "Morgan Reed",
    clientId: "pulse_app",
    role: "client",
    roleTitle: "Co-founder",
    identities: [{ channel: "imessage", handle: "+15550101002" }],
  });

  const groupThread = store.ingestEvent(
    inbound("imessage", "chat-pulse-group", {
      title: "+15550101001, +15550101002",
      isGroup: true,
      participantHandles: ["+15550101001", "+15550101002"],
      sender: "+15550101001",
      senderId: "+15550101001",
      text: "Let's review the build",
    }),
  ).thread!;
  assert.equal(groupThread.title, "Taylor Brooks, Morgan Reed");
  assert.equal(groupThread.clientId, "pulse_app");

  const slackDm = store.ingestEvent(
    inbound("slack", "acmews:D0000000001", {
      accountId: "acmews",
      title: "D0000000001",
      isGroup: false,
      participantHandles: ["acmews:D0000000001"],
      sender: "Jamie Rivera",
      senderId: "U0000000001",
      text: "Pushed the fix",
    }),
  ).thread!;
  assert.equal(slackDm.title, "Jamie Rivera");

  // False-positive recovery: ingest an email classified as promo, recover via updateThreadState({ noiseKind: null })
  const falsePositive = store.ingestEvent(
    inbound("gmail", "mail-fp-1", {
      title: "Special partner offer for Alex",
      participantHandles: ["partner@customshop.io"],
      sender: "Custom Shop",
      senderId: "partner@customshop.io",
      text: "Let's talk next week",
      extra: { labelIds: ["CATEGORY_PROMOTIONS"] },
    }),
  ).thread!;
  assert.equal(falsePositive.noiseKind, "promo");
  assert.equal(falsePositive.needsReply, false);

  const recovered = store.updateThreadState(falsePositive.id, { noiseKind: null });
  assert.ok(recovered);
  assert.equal(recovered.noiseKind ?? null, null);
  assert.equal(recovered.needsReply, true);

  // Subsequent reorganize (non-forced) MUST preserve the manual recovery
  store.reorganizeThreads({ force: false });
  const afterReorg = store.getThread(falsePositive.id)!;
  assert.equal(afterReorg.noiseKind ?? null, null);
  assert.equal(afterReorg.needsReply, true);
});

test("listThreads excludeNoise, noiseCount, totalNeedsReply and pagination beyond 100 threads work via HTTP /api/organize", async (t) => {
  const hub = createMemoryHub({
    config: { auth: { bearerToken: "test-token" } },
  });
  t.after(async () => {
    await hub.stop();
  });
  const handler = createHubServer(hub);

  // Ingest 105 threads: 100 automated/promo noise threads (newest) + 5 real threads needing reply (oldest, #101-#105)
  const baseTs = 1_700_000_000_000;
  for (let i = 0; i < 5; i += 1) {
    hub.store.ingestEvent(
      inbound("imessage", `+1555000010${i}`, {
        title: `Client ${i}`,
        sender: `Client ${i}`,
        senderId: `+1555000010${i}`,
        text: `Urgent question ${i}`,
        ts: baseTs + i * 1000,
      }),
    );
  }
  for (let i = 0; i < 100; i += 1) {
    hub.store.ingestEvent(
      inbound("gmail", `promo-${i}`, {
        title: `Sale #${i}`,
        participantHandles: [`deals${i}@promo.test`],
        sender: `Promo ${i}`,
        senderId: `deals${i}@promo.test`,
        text: "Limited time discount",
        ts: baseTs + 100_000 + i * 1000,
        extra: { labelIds: ["CATEGORY_PROMOTIONS"] },
      }),
    );
  }

  // Without excludeNoise and limit=100, the first 100 are promos, yet totalNeedsReply is STILL 5 and nextCursor is non-null
  const rawPage1 = await invokeServer(handler, "GET", "/api/threads?limit=100");
  assert.equal(rawPage1.status, 200);
  assert.equal((rawPage1.json.threads as unknown[]).length, 100);
  assert.equal(rawPage1.json.totalNeedsReply, 5);
  assert.equal(rawPage1.json.noiseCount, 100);
  assert.ok(rawPage1.json.nextCursor);

  // With excludeNoise=true, the 5 real threads surface immediately even though they were behind 100 promos
  const cleanPage = await invokeServer(handler, "GET", "/api/threads?limit=100&excludeNoise=true");
  assert.equal(cleanPage.status, 200);
  assert.equal((cleanPage.json.threads as unknown[]).length, 5);
  assert.equal(cleanPage.json.totalNeedsReply, 5);
  assert.equal(cleanPage.json.noiseCount, 100);
  assert.equal(cleanPage.json.nextCursor, null);

  // POST /api/organize upserts clients & contacts and reclassifies in one shot
  const orgRes = await invokeServer(handler, "POST", "/api/organize", {
    clients: [
      { id: "acme", slug: "acme", name: "Acme Co", rules: [] },
    ],
    contacts: [
      {
        id: "ct_client0",
        displayName: "Alice Acme",
        clientId: "acme",
        role: "client",
        roleTitle: "CEO",
        identities: [{ channel: "imessage", handle: "+15550000100" }],
      },
    ],
  });
  assert.equal(orgRes.status, 200);
  assert.equal(orgRes.json.ok, true);

  const acmeList = await invokeServer(handler, "GET", "/api/threads?clientId=acme&excludeNoise=true");
  assert.equal(acmeList.status, 200);
  const acmeThreads = acmeList.json.threads as Array<{
    clientId: string;
    contactRole?: string;
    contactRoleTitle?: string;
  }>;
  assert.equal(acmeThreads.length, 1);
  assert.equal(acmeThreads[0]?.clientId, "acme");
  assert.equal(acmeThreads[0]?.contactRole, "client");
  assert.equal(acmeThreads[0]?.contactRoleTitle, "CEO");
});

test("needsYou keeps only chats triage gave to the owner, and drops untriaged history", async (t) => {
  const hub = createMemoryHub({ config: { auth: { bearerToken: "test-token" } } });
  t.after(async () => {
    await hub.stop();
  });
  const handler = createHubServer(hub);
  const now = Date.now();
  const add = (id: string, action: DecisionAction | null, ageDays = 1, triagedAt = now) => {
    const { thread } = hub.store.ingestEvent(
      inbound("imessage", id, { text: "Can you look?", ts: now - ageDays * 86_400_000 }),
    );
    if (!action) return thread!.id;
    hub.store.upsertThreadDecision({
      threadId: thread!.id, evaluatedMessageId: "m", policyVersion: "v1", tier: "fast_model", action,
      priority: 1, confidence: 1, owner: "owner", reason: "", signals: [], latencyMs: 0, createdAt: triagedAt,
    });
    return thread!.id;
  };
  add("now", "needs_owner_now");
  add("today-but-old", "needs_owner_today", 60);
  add("untriaged-new", null);
  add("untriaged-history", null, 60);
  add("fyi", "fyi_keep");
  add("agent", "delegate_or_agent");
  hub.store.updateThreadState(add("muted", "needs_owner_now"), { muted: true });
  hub.store.updateThreadState(add("snoozed", "needs_owner_now"), { snoozedUntil: now + 60_000 });
  hub.store.updateThreadState(add("snooze-over", "defer_snooze", 1, now - 9), { snoozedUntil: now - 1 });
  hub.store.updateThreadState(add("deferred-after-snooze", "defer_snooze"), { snoozedUntil: now - 1 });
  add("deferred-by-triage", "defer_snooze");
  add("answered", "needs_owner_now");
  hub.store.ingestEvent(inbound("imessage", "answered", { isFromMe: true, text: "Done", ts: now }));

  const page = await invokeServer(handler, "GET", "/api/threads?needsYou=true&limit=1");
  assert.equal((page.json.threads as unknown[]).length, 1);
  assert.equal(page.json.totalNeedsYou, 4);
  assert.equal(page.json.totalNeedsReply, 9);
  const all = await invokeServer(handler, "GET", "/api/threads?needsYou=true");
  assert.deepEqual(
    (all.json.threads as { externalId: string }[]).map((item) => item.externalId).sort(),
    ["now", "snooze-over", "today-but-old", "untriaged-new"],
  );
});

test("a hidden chat is triaged again once unhidden or overtaken by an imported message", async (t) => {
  const hub = createMemoryHub({ config: { auth: { bearerToken: "test-token" } } });
  t.after(async () => {
    await hub.stop();
  });
  const now = Date.now();
  const ask = (id: string, ts: number, isFromMe = false) =>
    inbound("imessage", id, { text: "Can you send me the invoice today?", ts, isFromMe });
  const waiting = () =>
    hub.store.listThreads({ needsYou: true }).threads.map((item) => item.externalId).sort();
  const hide = (id: string, patch: UpdateThreadStateRequest) => {
    const { thread } = hub.ingestInboundEvent(ask(id, now - 2_000));
    hub.updateThreadState(thread!.id, patch);
    hub.ingestInboundEvent(ask(id, now - 1_000));
    return thread!.id;
  };
  const muted = hide("muted", { muted: true });
  const noise = hide("noise", { noiseKind: "promo" });
  const snoozed = hide("snoozed", { snoozedUntil: now + 600_000 });
  assert.deepEqual(waiting(), []);
  hub.updateThreadState(muted, { muted: false });
  hub.updateThreadState(noise, { noiseKind: null });
  hub.updateThreadState(snoozed, { snoozedUntil: null });
  assert.deepEqual(waiting(), ["muted", "noise", "snoozed"]);

  hub.ingestInboundEvent(ask("missed", now - 1_000, true));
  hub.ingestEdgeBatch({
    edgeId: "mac-studio", channels: [], mode: "backfill",
    events: [ask("missed", now), ask("history", now)],
  });
  assert.ok(waiting().includes("missed"));
  const history = hub.store.listThreads({}).threads.find((item) => item.externalId === "history");
  assert.equal(hub.store.getThreadDecision(history!.id), null);

  // The owner's mark covers the newest message, so importing an older one must not undo it.
  const missed = hub.store.listThreads({}).threads.find((item) => item.externalId === "missed")!;
  hub.store.ingestEvent(ask("missed", now + 1));
  hub.submitDecisionFeedback(missed.id, { actualAction: "delegate_or_agent" });
  hub.ingestEdgeBatch({ edgeId: "mac-studio", channels: [], mode: "backfill", events: [ask("missed", now - 500)] });
  assert.equal(hub.store.getThreadDecision(missed.id)!.action, "delegate_or_agent");
});

test("the owner's reply clears unread whatever count the channel reports", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "comms-unread-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "hub.db");
  const store = new SqliteStore(path);
  const send = (isFromMe: boolean, ts: number, unreadCount: number) => {
    const event = inbound("whatsapp", "room", { isFromMe, ts });
    assert.ok(event.kind === "message.upserted");
    return store.ingestEvent({ ...event, thread: { ...event.thread, unreadCount } }).thread!;
  };
  assert.equal(send(false, 1, 45).unreadCount, 45);
  const { id } = send(true, 2, 45);
  assert.equal(store.getThread(id)!.unreadCount, 0);
  store.ingestEvent({ kind: "thread.read", channel: "whatsapp", accountId: "default", externalThreadId: "room", unreadCount: 45 });
  assert.equal(store.getThread(id)!.unreadCount, 0);
  assert.equal(send(false, 3, 46).unreadCount, 46);
  send(true, 4, 46);

  // Marking an answered chat unread by hand is deliberate, so a restart keeps it.
  store.updateThreadState(id, { unreadCount: 1 });
  store.close();
  const reopened = new SqliteStore(path);
  assert.equal(reopened.getThread(id)!.unreadCount, 1);
  reopened.close();

  const older = new DatabaseSync(path);
  older.exec("PRAGMA user_version = 0; UPDATE threads SET unread_count = 45");
  older.close();
  const upgraded = new SqliteStore(path);
  assert.equal(upgraded.getThread(id)!.unreadCount, 0);
  upgraded.close();
});

test("owner can read, edit and reapply organization settings without losing other matchers", async (t) => {
  const hub = createMemoryHub({ config: { auth: { bearerToken: "test-token" } } });
  t.after(() => hub.stop());
  const handler = createHubServer(hub);
  const rule = { channel: "gmail", accountId: "work", domain: "example.com", externalThreadId: "123",
    handlePattern: "^accounts", titlePattern: "^Invoices", priority: 0 };
  const client = { id: "org", name: "Example", slug: "example", repoPath: null, rules: [rule] };
  const mutedHandles = ["notifications@example.com"];
  const saved = await invokeServer(handler, "POST", "/api/organize", { clients: [client], mutedHandles });
  assert.equal(saved.status, 200);
  const read = await invokeServer(handler, "GET", "/api/organize");
  assert.equal(read.status, 200);
  assert.deepEqual(read.json.mutedHandles, mutedHandles);
  assert.deepEqual((read.json.clients as { id: string }[]).find(c => c.id === client.id), client);
  await invokeServer(handler, "POST", "/api/organize", { clients: [{ ...client, rules: [] }] });
  const updated = await invokeServer(handler, "GET", "/api/organize");
  assert.deepEqual(updated.json.mutedHandles, mutedHandles);
  assert.deepEqual((updated.json.clients as { id: string }[]).find(c => c.id === client.id), { ...client, rules: [] });
});

test("editing organization contacts rejects stale snapshots and normalized identity transfers", async (t) => {
  const hub = createMemoryHub({ config: { auth: { bearerToken: "test-token" } } });
  t.after(() => hub.stop());
  const handler = createHubServer(hub);
  const contact = hub.upsertContact({
    displayName: "Example", doNotContact: true,
    identities: [{ channel: "gmail", handle: "person@example.com" }],
  });
  const result = await invokeServer(handler, "POST", "/api/organize", {
    contacts: [{ ...contact, doNotContact: false, expectedUpdatedAt: contact.updatedAt - 1 }],
  });
  assert.equal(result.status, 409);
  const collision = await invokeServer(handler, "POST", "/api/organize", {
    contacts: [{ displayName: "Other", expectedUpdatedAt: null, identities: [{ channel: "gmail", handle: "PERSON@example.com" }] }],
  });
  assert.equal(collision.status, 409);
  assert.deepEqual(hub.listContacts().contacts, [contact]);
});
