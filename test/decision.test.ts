import assert from "node:assert/strict";
import test from "node:test";
import type { CommsContact, CommsMessage, CommsThread } from "@comms-hub/contracts";
import {
  CommsHub,
  HttpDecisionModelProvider,
  createHubServer,
  evaluateDeterministicDecision,
  loadConfig,
  type DecisionModelInput,
  type DecisionModelOutput,
  type DecisionModelProvider,
} from "@comms-hub/core";

function makeThread(overrides: Partial<CommsThread> = {}): CommsThread {
  const now = 1_750_000_000_000;
  return {
    id: "gmail:acct1:t1",
    channel: "gmail",
    externalId: "t1",
    accountId: "acct1",
    title: "Alex Rivera",
    isGroup: false,
    participantHandles: ["alex@example.com"],
    clientId: "unsorted",
    clientName: null,
    lastMessageAt: now,
    lastMessagePreview: "Can we confirm the rollout window?",
    lastMessageSender: "Alex Rivera",
    lastMessageFromMe: false,
    unreadCount: 1,
    needsReply: true,
    muted: false,
    snoozedUntil: null,
    noiseKind: null,
    labels: [],
    contactRole: null,
    contactRoleTitle: null,
    pendingOutboxCount: 0,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<CommsMessage> = {}): CommsMessage {
  const now = 1_750_000_000_000;
  return {
    id: "msg-1",
    threadId: "gmail:acct1:t1",
    channel: "gmail",
    externalId: "m1",
    sender: "Alex Rivera",
    senderId: "alex@example.com",
    isFromMe: false,
    ts: now,
    text: "Can we confirm the rollout window?",
    subject: "Rollout window",
    attachments: [],
    replyTo: null,
    reactions: [],
    edits: [],
    deleted: false,
    truncated: false,
    more: null,
    extra: {},
    ...overrides,
  };
}

function makeContact(overrides: Partial<CommsContact> = {}): CommsContact {
  const now = 1_750_000_000_000;
  return {
    id: "contact-1",
    displayName: "Alex Rivera",
    role: "client",
    roleTitle: "Founder",
    clientId: "acme",
    vipHold: false,
    doNotContact: false,
    identities: [{ channel: "gmail", handle: "alex@example.com" }],
    updatedAt: now,
    ...overrides,
  };
}

test("Tier 0 deterministic classifier covers noise, owner sent last, billing, urgent alerts, snooze, unmentioned groups, and VIP", () => {
  const now = 1_750_000_000_000;

  const noise = evaluateDeterministicDecision({
    thread: makeThread({ noiseKind: "newsletter" }),
    latestMessage: makeMessage({ text: "Weekly digest" }),
    recentMessages: [],
    contacts: [],
    policyVersion: "v1",
    now,
  });
  assert.equal(noise.decision.action, "archive_noise");
  assert.equal(noise.decision.priority, 3);
  assert.equal(noise.needsModel, false);

  const waiting = evaluateDeterministicDecision({
    thread: makeThread({ lastMessageFromMe: true, clientId: "acme" }),
    latestMessage: makeMessage({ isFromMe: true, text: "Sent the updated quote." }),
    recentMessages: [],
    contacts: [],
    policyVersion: "v1",
    now,
  });
  assert.equal(waiting.decision.action, "waiting_on_other");
  assert.equal(waiting.decision.priority, 2);
  assert.equal(waiting.needsModel, false);
  assert.ok(waiting.decision.followUpAt && waiting.decision.followUpAt > now);

  const billing = evaluateDeterministicDecision({
    thread: makeThread({ title: "Cloud Billing", lastMessagePreview: "Your card declined for invoice #99" }),
    latestMessage: makeMessage({
      sender: "Cloud Billing",
      senderId: "no-reply@cloud.example",
      text: "Payment failed: card declined for monthly invoice.",
    }),
    recentMessages: [],
    contacts: [],
    policyVersion: "v1",
    now,
  });
  assert.equal(billing.decision.action, "needs_owner_today");
  assert.equal(billing.decision.priority, 2);
  assert.ok(billing.decision.signals.includes("billing_alert"));
  assert.equal(billing.needsModel, false);

  const urgentAlert = evaluateDeterministicDecision({
    thread: makeThread({ title: "Ops Monitor" }),
    latestMessage: makeMessage({ text: "Action required: production outage detected on primary API." }),
    recentMessages: [],
    contacts: [],
    policyVersion: "v1",
    now,
  });
  assert.equal(urgentAlert.decision.action, "needs_owner_now");
  assert.equal(urgentAlert.decision.priority, 0);
  assert.equal(urgentAlert.needsModel, false);

  const snoozed = evaluateDeterministicDecision({
    thread: makeThread({ snoozedUntil: now + 3_600_000 }),
    latestMessage: makeMessage({ text: "Follow up next week" }),
    recentMessages: [],
    contacts: [],
    policyVersion: "v1",
    now,
  });
  assert.equal(snoozed.decision.action, "defer_snooze");
  assert.equal(snoozed.needsModel, false);

  const groupChatter = evaluateDeterministicDecision({
    thread: makeThread({ channel: "whatsapp", isGroup: true, title: "Ops Squad" }),
    latestMessage: makeMessage({ channel: "whatsapp", text: "Deployed build 42 to staging." }),
    recentMessages: [],
    contacts: [],
    ownerNames: ["Owner"],
    mentionHandles: ["owner"],
    policyVersion: "v1",
    now,
  });
  assert.equal(groupChatter.decision.action, "fyi_keep");
  assert.equal(groupChatter.needsModel, false);

  const vipDm = evaluateDeterministicDecision({
    thread: makeThread({ clientId: "acme" }),
    latestMessage: makeMessage({ text: "Quick question about Friday." }),
    recentMessages: [],
    contacts: [makeContact({ vipHold: true })],
    policyVersion: "v1",
    now,
  });
  assert.equal(vipDm.decision.action, "needs_owner_now");
  assert.equal(vipDm.floorAction, "needs_owner_now");
  assert.equal(vipDm.allowNoiseDowngrade, false);
  assert.equal(vipDm.needsModel, true);
});

test("Tier 1 HttpDecisionModelProvider sends OpenRouter and Anthropic payloads and enforces guardrails", async () => {
  const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const fakeKey = ["test", "key", "value"].join("-");

  const openRouterFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ url, headers, body });
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                action: "archive_noise",
                priority: 3,
                confidence: 0.91,
                owner: "none",
                reason: "Model mistakenly predicted noise",
                suggestedReplyIntent: null,
                followUpHours: null,
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const provider = new HttpDecisionModelProvider(
    {
      enabled: true,
      provider: "openrouter",
      model: "anthropic/claude-haiku-4.5",
      apiKeyEnv: "TEST_DECISION_KEY",
    },
    { TEST_DECISION_KEY: fakeKey },
    openRouterFetch,
  );
  assert.equal(provider.enabled, true);

  const protectedInput: DecisionModelInput = {
    thread: makeThread({ clientId: "acme" }),
    recentMessages: [makeMessage()],
    signals: ["client_thread", "direct_ask"],
    hoursSinceLastMessage: 1.5,
    allowNoiseDowngrade: false,
    floorAction: "needs_owner_today",
  };
  const guarded = await provider.classify(protectedInput);
  assert.equal(requests[0]?.url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(requests[0]?.headers.get("authorization"), `Bearer ${fakeKey}`);
  assert.equal(guarded.action, "needs_owner_today");
  assert.equal(guarded.priority, 1);

  const anthropicFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ url, headers, body });
    return new Response(
      JSON.stringify({
        content: [
          {
            text: "```json\n{\"action\":\"defer_snooze\",\"priority\":3,\"confidence\":0.45,\"owner\":\"owner\",\"reason\":\"Uncertain urgency\",\"suggestedReplyIntent\":null,\"followUpHours\":24}\n```",
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const anthropicProvider = new HttpDecisionModelProvider(
    {
      enabled: true,
      provider: "anthropic",
      model: "claude-haiku-4-5",
      apiKeyEnv: "TEST_DECISION_KEY",
    },
    { TEST_DECISION_KEY: fakeKey },
    anthropicFetch,
  );

  const lowConfidence = await anthropicProvider.classify({
    ...protectedInput,
    allowNoiseDowngrade: true,
    floorAction: null,
  });
  assert.equal(requests[1]?.url, "https://api.anthropic.com/v1/messages");
  assert.equal(requests[1]?.headers.get("x-api-key"), fakeKey);
  assert.equal(lowConfidence.action, "needs_owner_today");
  assert.equal(lowConfidence.priority, 1);

  const eagerProvider = new HttpDecisionModelProvider(
    { enabled: true, provider: "anthropic", apiKeyEnv: "TEST_DECISION_KEY" },
    { TEST_DECISION_KEY: fakeKey },
    async () => new Response(JSON.stringify({
      content: [{ text: '{"action":"needs_bryce_now","priority":0,"confidence":0.99,"owner":"bryce","reason":"Payment failed"}' }],
    })),
  );
  const cappedBilling = await eagerProvider.classify({ ...protectedInput, automatedBilling: true });
  assert.deepEqual([cappedBilling.action, cappedBilling.priority], ["needs_owner_today", 2]);
  const personBilling = await eagerProvider.classify(protectedInput);
  assert.equal(personBilling.owner, "owner");
  assert.deepEqual([personBilling.action, personBilling.priority], ["needs_owner_now", 0]);
});

test("DecisionEngine integrates with CommsHub, HTTP feedback/recompute/stats endpoints, implicit reply feedback, and Digest sorting", async () => {
  let modelCalls = 0;
  const stubProvider: DecisionModelProvider = {
    enabled: true,
    modelId: "stub-fast-model",
    async classify(input: DecisionModelInput): Promise<DecisionModelOutput> {
      modelCalls += 1;
      const latestText = input.recentMessages.at(-1)?.text ?? "";
      if (/urgent|blocked/i.test(latestText)) {
        return {
          action: "needs_owner_now",
          priority: 0,
          confidence: 0.94,
          owner: "owner",
          reason: "Client is blocked and needs immediate reply",
          suggestedReplyIntent: "Unblock client immediately",
          followUpHours: null,
          modelId: "stub-fast-model",
          latencyMs: 12,
        };
      }
      if (/heads up|deployed/i.test(latestText)) {
        return {
          action: "fyi_keep",
          priority: 3,
          confidence: 0.92,
          owner: "none",
          reason: "Informational deployment note only",
          suggestedReplyIntent: null,
          followUpHours: null,
          modelId: "stub-fast-model",
          latencyMs: 9,
        };
      }
      return {
        action: "needs_owner_today",
        priority: 1,
        confidence: 0.88,
        owner: "owner",
        reason: "Direct question expecting reply today",
        suggestedReplyIntent: "Answer question",
        followUpHours: null,
        modelId: "stub-fast-model",
        latencyMs: 10,
      };
    },
  };

  const base = loadConfig();
  const hub = new CommsHub({
    config: {
      ...base,
      channels: {
        ...base.channels,
        gmail: { ...base.channels.gmail, enabled: true, allowSends: false },
      },
      server: { ...base.server, dbPath: ":memory:", insecureTestMode: true, port: 0 },
      decision: {
        enabled: true,
        provider: "openrouter",
        policyVersion: "v1",
        concurrency: 2,
      },
    },
    decisionProvider: stubProvider,
  });

  const server = createHubServer(hub);
  const { baseUrl } = await server.listen(0, "127.0.0.1");

  const makeInboundMessage = (overrides: {
    externalId: string;
    sender: string;
    senderId: string;
    isFromMe: boolean;
    ts: number;
    text: string;
    subject: string;
  }) => ({
    channel: "gmail" as const,
    attachments: [],
    replyTo: null,
    reactions: [],
    edits: [],
    deleted: false,
    truncated: false,
    more: null,
    extra: {},
    ...overrides,
  });

  try {
    const now = Date.now();
    const urgentIngest = hub.ingestInboundEvent({
      kind: "message.upserted",
      channel: "gmail",
      accountId: "work",
      thread: {
        externalId: "t-urgent",
        accountId: "work",
        title: "Morgan Lee",
        isGroup: false,
        participantHandles: ["morgan@client.example"],
      },
      message: makeInboundMessage({
        externalId: "m-urgent-1",
        sender: "Morgan Lee",
        senderId: "morgan@client.example",
        isFromMe: false,
        ts: now - 300_000,
        text: "Urgent: production checkout is blocked, can you look now?",
        subject: "Checkout blocked",
      }),
    });

    const todayIngest = hub.ingestInboundEvent({
      kind: "message.upserted",
      channel: "gmail",
      accountId: "work",
      thread: {
        externalId: "t-today",
        accountId: "work",
        title: "Jordan Park",
        isGroup: false,
        participantHandles: ["jordan@partner.example"],
      },
      message: makeInboundMessage({
        externalId: "m-today-1",
        sender: "Jordan Park",
        senderId: "jordan@partner.example",
        isFromMe: false,
        ts: now - 60_000,
        text: "Can you share feedback on the proposal sometime today?",
        subject: "Proposal feedback",
      }),
    });

    const fyiIngest = hub.ingestInboundEvent({
      kind: "message.upserted",
      channel: "gmail",
      accountId: "work",
      thread: {
        externalId: "t-fyi",
        accountId: "work",
        title: "Casey Lin",
        isGroup: false,
        participantHandles: ["casey@team.example"],
      },
      message: makeInboundMessage({
        externalId: "m-fyi-1",
        sender: "Casey Lin",
        senderId: "casey@team.example",
        isFromMe: false,
        ts: now - 120_000,
        text: "Heads up: deployed the analytics job cleanly.",
        subject: "Deploy status",
      }),
    });

    const urgentId = urgentIngest.thread!.id;
    const todayId = todayIngest.thread!.id;
    const fyiId = fyiIngest.thread!.id;

    await hub.decisions.drain();
    assert.equal(modelCalls, 3);

    const urgentThread = hub.store.getThread(urgentId);
    assert.equal(urgentThread?.decision?.action, "needs_owner_now");
    assert.equal(urgentThread?.decision?.priority, 0);
    assert.equal(urgentThread?.decision?.tier, "fast_model");

    const fyiThread = hub.store.getThread(fyiId);
    assert.equal(fyiThread?.decision?.action, "fyi_keep");

    const digestRes = await fetch(`${baseUrl}/api/digest?hours=24`);
    assert.equal(digestRes.status, 200);
    const digest = (await digestRes.json()) as {
      items: Array<{ hubThreadId: string; decision?: { priority: number; action: string } }>;
    };
    const urgentIdx = digest.items.findIndex((i) => i.hubThreadId === urgentId);
    const todayIdx = digest.items.findIndex((i) => i.hubThreadId === todayId);
    assert.ok(urgentIdx >= 0 && todayIdx >= 0);
    assert.ok(urgentIdx < todayIdx);
    assert.equal(digest.items[urgentIdx]?.decision?.priority, 0);

    const badFb = await fetch(
      `${baseUrl}/api/threads/${encodeURIComponent(todayId)}/decision/feedback`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ actualAction: "invalid_action" }),
      },
    );
    assert.equal(badFb.status, 400);

    const goodFb = await fetch(
      `${baseUrl}/api/threads/${encodeURIComponent(todayId)}/decision/feedback`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ actualAction: "fyi_keep", note: "Already handled on call" }),
      },
    );
    assert.equal(goodFb.status, 200);
    const fbJson = (await goodFb.json()) as {
      ok: boolean;
      decision: { action: string; reason: string };
      thread: { needsReply: boolean };
    };
    assert.equal(fbJson.ok, true);
    assert.equal(fbJson.decision.action, "fyi_keep");
    assert.equal(fbJson.decision.reason, "Already handled on call");
    assert.equal(fbJson.thread.needsReply, false);

    hub.ingestInboundEvent({
      kind: "message.upserted",
      channel: "gmail",
      accountId: "work",
      thread: {
        externalId: "t-fyi",
        accountId: "work",
        title: "Casey Lin",
        isGroup: false,
        participantHandles: ["casey@team.example"],
      },
      message: makeInboundMessage({
        externalId: "m-fyi-reply",
        sender: "Me",
        senderId: "me@example.com",
        isFromMe: true,
        ts: now - 10_000,
        text: "Thanks Casey, appreciate the update!",
        subject: "Deploy status",
      }),
    });

    const statsRes = await fetch(`${baseUrl}/api/decisions/stats`);
    assert.equal(statsRes.status, 200);
    const stats = (await statsRes.json()) as {
      ok: boolean;
      totalDecisions: number;
      feedbackCount: number;
      feedbackOverrides: number;
    };
    assert.equal(stats.ok, true);
    assert.equal(stats.totalDecisions, 3);
    assert.equal(stats.feedbackCount, 2);
    assert.equal(stats.feedbackOverrides, 2);

    const recomputeRes = await fetch(`${baseUrl}/api/decisions/recompute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ onlyUnscored: true, runModel: true }),
    });
    assert.equal(recomputeRes.status, 200);
    const recompute = (await recomputeRes.json()) as { ok: boolean; evaluated: number };
    assert.equal(recompute.ok, true);
    assert.equal(recompute.evaluated, 0);
  } finally {
    await server.close();
    await hub.stop();
  }
});
