import assert from "node:assert/strict";
import test from "node:test";
import { runAdapterConformanceSuite } from "@comms-hub/adapter-sdk";
import {
  WhatsAppAdapter,
  isDirectConversationJid,
  isGroupJid,
  isMatrixRoomId,
  normalizeWhatsAppJid,
  resolveWhatsAppHandle,
  type FetchLike,
} from "../src/index.ts";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string | null;
}

interface FakeWaShimState {
  readonly requests: RecordedRequest[];
  readonly sendCalls: RecordedRequest[];
  nextSendSeq: number;
}

function createFakeWaShim(opts: {
  readonly apiKey?: string;
  readonly chats?: readonly Record<string, unknown>[];
  readonly contacts?: readonly Record<string, unknown>[];
  readonly messagesByTarget?: Readonly<Record<string, Record<string, unknown>>>;
  readonly healthOk?: boolean;
} = {}): { readonly fetchImpl: FetchLike; readonly state: FakeWaShimState } {
  const expectedKey = opts.apiKey ?? "test-wa-key";
  const state: FakeWaShimState = {
    requests: [],
    sendCalls: [],
    nextSendSeq: 1,
  };

  const defaultChats = opts.chats ?? [
    {
      jid: "15551234567@s.whatsapp.net",
      name: "Alice Client",
      lastMessage: "",
      lastTimestamp: 1734567890,
      messageCount: 2,
    },
  ];

  const defaultMessages: Record<string, Record<string, unknown>> = {
    "15551234567@s.whatsapp.net": {
      jid: "15551234567@s.whatsapp.net",
      name: "Alice Client",
      messages: [
        {
          from: "15551234567@s.whatsapp.net",
          fromMe: false,
          body: "Full untruncated message body from Alice about the Q4 invoice",
          formatted_body: "Full untrunc...",
          timestamp: 1734567890,
          pushName: "Alice",
          messageId: "WAMID_001",
          hasMedia: false,
          isVoiceNote: false,
          transcription: null,
        },
      ],
    },
    ...(opts.messagesByTarget ?? {}),
  };

  const fetchImpl: FetchLike = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(urlStr);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : null;
    const record: RecordedRequest = { method, url: urlStr, headers, body };
    state.requests.push(record);

    if (parsed.pathname === "/health" && method === "GET") {
      return Response.json({
        ok: opts.healthOk ?? true,
        portals: defaultChats.length,
        self: "15550000000",
        sends: true,
      });
    }

    if (headers.get("X-API-Key") !== expectedKey) {
      return Response.json({ success: false, error: "Unauthorized" }, { status: 401 });
    }

    if (parsed.pathname === "/chats" && method === "GET") {
      return Response.json(defaultChats);
    }

    if (parsed.pathname === "/contacts" && method === "GET") {
      return Response.json(opts.contacts ?? []);
    }

    const msgMatch = /^\/chats\/([^/]+)\/messages$/.exec(parsed.pathname);
    if (msgMatch?.[1] && method === "GET") {
      const target = decodeURIComponent(msgMatch[1]);
      const found = defaultMessages[target];
      if (!found) {
        return Response.json({ error: "portal not found" }, { status: 404 });
      }
      return Response.json(found);
    }

    if (
      (parsed.pathname === "/messages/send" || parsed.pathname === "/messages/send-group") &&
      method === "POST"
    ) {
      state.sendCalls.push(record);
      const payload = body ? (JSON.parse(body) as { to?: string; message?: string; idempotencyKey?: string }) : {};
      const seq = state.nextSendSeq++;
      return Response.json({
        success: true,
        messageId: `WAMID_SENT_${seq}`,
        eventId: `$evt_${seq}`,
        jid: payload.to ?? "",
        timestamp: 1734567999,
      });
    }

    return Response.json({ error: "not found" }, { status: 404 });
  };

  return { fetchImpl, state };
}

runAdapterConformanceSuite("whatsapp", () => {
  const { fetchImpl } = createFakeWaShim();
  const adapter = new WhatsAppAdapter({
    shimBaseUrl: "http://wa-shim.local:3100",
    apiKey: "test-wa-key",
    allowSends: true,
    allowGroupSends: false,
    fetchImpl,
  });
  return {
    adapter,
    sampleThreadExternalId: "15551234567@s.whatsapp.net",
    sampleSendRequest: {
      clientRequestId: "11111111-1111-4111-8111-111111111111",
      accountId: "default",
      externalThreadId: "15551234567@s.whatsapp.net",
      text: "Got it, thanks!",
      isGroup: false,
    },
  };
});

test("whatsapp: LID mapping resolves @lid and lid- handles to E.164 phones", async () => {
  const lidJid = "100000000000001@lid";
  const { fetchImpl } = createFakeWaShim({
    chats: [
      {
        jid: lidJid,
        name: "Bob LID",
        lastMessage: "",
        lastTimestamp: 1734568000,
        messageCount: 1,
      },
    ],
    messagesByTarget: {
      [lidJid]: {
        jid: lidJid,
        name: "Bob LID",
        messages: [
          {
            from: lidJid,
            senderId: "lid-100000000000001",
            fromMe: false,
            text: "Hey from a LID account",
            timestamp: 1734568000,
            pushName: "Bob",
            messageId: "WAMID_LID_1",
          },
        ],
      },
    },
  });

  const adapter = new WhatsAppAdapter({
    shimBaseUrl: "http://wa-shim.local:3100",
    apiKey: "test-wa-key",
    lidMap: {
      "100000000000001@lid": "+1 (555) 987-6543",
    },
    fetchImpl,
  });

  const events = [];
  for await (const ev of adapter.syncSince(null)) {
    events.push(ev);
  }
  assert.equal(events.length, 1);
  const first = events[0];
  assert.ok(first && first.kind === "message.upserted");
  assert.deepEqual(first.thread.participantHandles, ["+15559876543"]);
  assert.equal(first.message.senderId, "+15559876543");

  const env = await adapter.fetchThreadHistory(lidJid);
  assert.deepEqual(env.thread.participantHandles, ["+15559876543"]);
  assert.equal(env.messages[0]?.senderId, "+15559876543");

  assert.equal(
    resolveWhatsAppHandle("lid-100000000000001", new Map([["100000000000001", "+15559876543"]])),
    "+15559876543",
  );
});

test("whatsapp: preserves case-sensitive Matrix !room:server IDs and normalizes phone JIDs", async () => {
  const roomId = "!AbCdEfGhIjKlMnOpQr:matrix.example.internal";
  assert.equal(isMatrixRoomId(roomId), true);
  assert.equal(normalizeWhatsAppJid(roomId), roomId);
  assert.equal(normalizeWhatsAppJid("+1 (555) 222-3333"), "15552223333@s.whatsapp.net");
  assert.equal(normalizeWhatsAppJid("15552223333@S.WHATSAPP.NET"), "15552223333@s.whatsapp.net");
  assert.equal(normalizeWhatsAppJid("15550100001'; DROP TABLE portal; --"), "");
  assert.equal(isDirectConversationJid("status@broadcast"), false);
  assert.equal(isGroupJid("120363012345678901@g.us"), true);
  assert.equal(isGroupJid("120363012345678901@G.US"), false);

  const { fetchImpl, state } = createFakeWaShim({
    chats: [
      {
        jid: "15552223333@s.whatsapp.net",
        roomId,
        name: "Case Sensitive Portal",
        lastTimestamp: 1734568100,
      },
    ],
    messagesByTarget: {
      [roomId]: {
        jid: roomId,
        name: "Case Sensitive Portal",
        messages: [
          {
            from: "15552223333@s.whatsapp.net",
            fromMe: false,
            body: "Full message body inside Matrix room",
            formatted_body: "Truncated...",
            timestamp: 1734568100,
            messageId: "WAMID_ROOM_1",
          },
        ],
      },
    },
  });

  const adapter = new WhatsAppAdapter({
    shimBaseUrl: "http://wa-shim.local:3100",
    apiKey: "test-wa-key",
    allowSends: true,
    fetchImpl,
  });

  const env = await adapter.fetchThreadHistory(roomId);
  assert.equal(env.thread.externalId, roomId);
  assert.equal(env.messages[0]?.text, "Full message body inside Matrix room");

  const sendRes = await adapter.send({
    clientRequestId: "22222222-2222-4222-8222-222222222222",
    accountId: "default",
    externalThreadId: roomId,
    text: "Reply to room",
    isGroup: false,
  });
  assert.equal(sendRes.outcome, "sent");
  const sentBody = JSON.parse(state.sendCalls[0]?.body ?? "{}") as { to?: string };
  assert.equal(sentBody.to, roomId);
});

test("whatsapp: maps voice notes and attachments with transcriptStatus pending/ok/none", async () => {
  const jid = "15553334444@s.whatsapp.net";
  const { fetchImpl } = createFakeWaShim({
    messagesByTarget: {
      [jid]: {
        jid,
        name: "Voice Sender",
        messages: [
          {
            from: jid,
            fromMe: false,
            text: "",
            timestamp: 1734568200,
            messageId: "WAMID_VN_PENDING",
            hasMedia: true,
            isVoiceNote: true,
            mimetype: "audio/ogg; codecs=opus",
            fileName: "ptt.ogg",
            transcription: null,
          },
          {
            from: jid,
            fromMe: false,
            text: "",
            timestamp: 1734568210,
            messageId: "WAMID_VN_OK",
            hasMedia: true,
            isVoiceNote: true,
            mimetype: "audio/ogg",
            fileName: "ptt2.ogg",
            transcription: "Call me at 3pm",
          },
          {
            from: jid,
            fromMe: false,
            body: "Contract attached — full text preserved",
            formatted_body: "Contract...",
            timestamp: 1734568220,
            messageId: "WAMID_PDF",
            hasMedia: true,
            isVoiceNote: false,
            mimetype: "application/pdf",
            fileName: "contract.pdf",
            transcription: null,
          },
        ],
      },
    },
  });

  const adapter = new WhatsAppAdapter({
    shimBaseUrl: "http://wa-shim.local:3100",
    apiKey: "test-wa-key",
    fetchImpl,
  });

  const env = await adapter.fetchThreadHistory(jid);
  assert.equal(env.messages.length, 3);
  assert.equal(env.messages[0]?.attachments[0]?.transcriptStatus, "pending");
  assert.equal(env.messages[0]?.attachments[0]?.transcript, null);
  assert.equal(env.messages[1]?.attachments[0]?.transcriptStatus, "ok");
  assert.equal(env.messages[1]?.attachments[0]?.transcript, "Call me at 3pm");
  assert.equal(env.messages[2]?.attachments[0]?.transcriptStatus, "none");
  assert.equal(env.messages[2]?.text, "Contract attached — full text preserved");
});

test("whatsapp: kill-switch denies sends with zero network calls", async () => {
  const { fetchImpl, state } = createFakeWaShim();
  const adapter = new WhatsAppAdapter({
    shimBaseUrl: "http://wa-shim.local:3100",
    apiKey: "test-wa-key",
    allowSends: false,
    allowGroupSends: true,
    fetchImpl,
  });

  const res = await adapter.send({
    clientRequestId: "33333333-3333-4333-8333-333333333333",
    accountId: "default",
    externalThreadId: "15551234567@s.whatsapp.net",
    text: "Should be blocked",
    isGroup: false,
  });

  assert.equal(res.outcome, "failed_before_send");
  assert.match(res.error ?? "", /allowSends=false/);
  assert.equal(state.sendCalls.length, 0);
});

test("whatsapp: the shim cannot send files, so a message with one is not sent without it", async () => {
  const { fetchImpl, state } = createFakeWaShim();
  const adapter = new WhatsAppAdapter({ shimBaseUrl: "http://wa-shim.local:3100", apiKey: "test-wa-key", allowSends: true, fetchImpl });
  assert.equal(adapter.manifest.capabilities.attachments, false);
  const res = await adapter.send({
    clientRequestId: "33333333-3333-4333-8333-333333333334", accountId: "default", externalThreadId: "15551234567@s.whatsapp.net",
    text: "The plan is attached", isGroup: false,
    attachments: [{ id: "att-1", name: "plan.pdf", mime: "application/pdf", bytesBase64: "eA==" }],
  });
  assert.equal(res.outcome, "failed_before_send");
  assert.equal(state.sendCalls.length, 0);
});

test("whatsapp: group-send kill switch blocks groups, and enables /messages/send-group when allowed", async () => {
  const groupJid = "120363012345678901@g.us";

  const blockedShim = createFakeWaShim();
  const blockedAdapter = new WhatsAppAdapter({
    shimBaseUrl: "http://wa-shim.local:3100",
    apiKey: "test-wa-key",
    allowSends: true,
    allowGroupSends: false,
    fetchImpl: blockedShim.fetchImpl,
  });

  const blockedRes = await blockedAdapter.send({
    clientRequestId: "44444444-4444-4444-8444-444444444444",
    accountId: "default",
    externalThreadId: groupJid,
    text: "Hello group",
    isGroup: true,
  });
  assert.equal(blockedRes.outcome, "failed_before_send");
  assert.match(blockedRes.error ?? "", /allowGroupSends=false/);
  assert.equal(blockedShim.state.sendCalls.length, 0);

  const spoofRes = await blockedAdapter.send({
    clientRequestId: "44444444-4444-4444-8444-444444444445",
    accountId: "default",
    externalThreadId: groupJid,
    text: "Spoofed group send",
    isGroup: false,
  });
  assert.equal(spoofRes.outcome, "failed_before_send");
  assert.equal(blockedShim.state.sendCalls.length, 0);

  const broadcastRes = await blockedAdapter.send({
    clientRequestId: "44444444-4444-4444-8444-444444444446",
    accountId: "default",
    externalThreadId: "status@broadcast",
    text: "Never publish to status",
    isGroup: false,
  });
  assert.equal(broadcastRes.outcome, "failed_before_send");
  assert.equal(blockedShim.state.sendCalls.length, 0);

  const allowedShim = createFakeWaShim();
  const allowedAdapter = new WhatsAppAdapter({
    shimBaseUrl: "http://wa-shim.local:3100",
    apiKey: "test-wa-key",
    allowSends: true,
    allowGroupSends: true,
    fetchImpl: allowedShim.fetchImpl,
  });

  const req = {
    clientRequestId: "55555555-5555-4555-8555-555555555555",
    accountId: "default",
    externalThreadId: groupJid,
    text: "Approved group message",
    isGroup: true,
  };
  const first = await allowedAdapter.send(req);
  const second = await allowedAdapter.send(req);
  assert.equal(first.outcome, "sent");
  assert.equal(second.outcome, "sent");
  assert.equal(second.externalMessageId, first.externalMessageId);
  assert.equal(allowedShim.state.sendCalls.length, 1);
  assert.ok(allowedShim.state.sendCalls[0]?.url.endsWith("/messages/send-group"));

  const conflict = await allowedAdapter.send({ ...req, text: "Different text" });
  assert.equal(conflict.outcome, "failed_before_send");
  assert.match(conflict.error ?? "", /idempotency key conflict/i);
  assert.equal(allowedShim.state.sendCalls.length, 1);
});

const voiceRequest = {
  kind: "voice",
  clientRequestId: "66666666-6666-4666-8666-666666666666",
  accountId: "default",
  externalThreadId: "15551234567@s.whatsapp.net",
  isGroup: false,
  text: "Private script for the preview",
  audioBytes: Uint8Array.of(99, 79, 103, 103, 83, 0, 255, 99).subarray(1, 7),
  durationMs: 2345,
} as const;

const shimConfig = { shimBaseUrl: "http://wa-shim.local:3100", apiKey: "test-wa-key" };

function voiceShim(allowSends: boolean, allowGroupSends: boolean) {
  const calls: { request: Request; body: RequestInit["body"] }[] = [];
  const adapter = new WhatsAppAdapter({
    ...shimConfig,
    allowSends,
    allowGroupSends,
    async fetchImpl(input, init) {
      calls.push({ request: new Request(input, init), body: init?.body });
      return Response.json({ success: true, messageId: "WAMID_PTT", timestamp: 1734567999 });
    },
  });
  return { adapter, calls };
}

test("whatsapp: v0.2 advertises native voice notes and posts the exact preview as multipart Opus", async () => {
  const { adapter, calls } = voiceShim(true, false);
  assert.equal(adapter.manifest.version, "0.2.0");
  assert.equal(adapter.manifest.capabilities.voiceNotes, true);
  const req = { ...voiceRequest, expressive: true, waveform: [0, 32, 99], replyToExternalId: "WAMID_PARENT" };
  const sent = await adapter.send(req);
  assert.deepEqual(sent, { outcome: "sent", externalMessageId: "WAMID_PTT", ts: 1734567999000 });
  assert.equal(calls.length, 1);
  const { request, body } = calls[0]!;
  assert.equal(request.method, "POST");
  assert.equal(request.url, shimConfig.shimBaseUrl + "/messages/send-voice");
  assert.equal(request.headers.get("X-API-Key"), shimConfig.apiKey);
  assert.match(request.headers.get("Content-Type") ?? "", /^multipart\/form-data; boundary=/);
  assert.ok(body instanceof FormData);
  const audio = body.get("audio");
  assert.ok(audio instanceof File);
  assert.match(audio.name, /\.ogg$/);
  assert.equal(audio.type, "audio/ogg; codecs=opus");
  assert.deepEqual(new Uint8Array(await audio.arrayBuffer()), req.audioBytes);
  const { audio: _audio, ...metadata } = Object.fromEntries(body);
  assert.deepEqual(metadata, {
    chatId: req.externalThreadId,
    clientRequestId: req.clientRequestId,
    voiceMemo: "true",
    ptt: "true",
    durationMs: "2345",
    waveform: "[0,32,99]",
    expressive: "true",
    replyToExternalId: req.replyToExternalId,
  });
});

test("whatsapp: voice retries bind the key to the audio, metadata and send kind", async () => {
  const { adapter, calls } = voiceShim(true, false);
  const sent = await adapter.send(voiceRequest);
  assert.equal(sent.outcome, "sent");
  assert.deepEqual(await adapter.send({ ...voiceRequest, audioBytes: voiceRequest.audioBytes.slice() }), sent);
  for (const change of [{ audioBytes: Uint8Array.of(9) }, { durationMs: 42 }, { kind: "text" as const }]) {
    const result = await adapter.send({ ...voiceRequest, ...change });
    assert.equal(result.outcome, "failed_before_send");
    assert.match(result.error ?? "", /idempotency key conflict/);
  }
  assert.equal(calls.length, 1);
});

test("whatsapp: disabled sends and disabled groups block voice before any HTTP request", async () => {
  const disabled = voiceShim(false, true);
  const group = { ...voiceRequest, externalThreadId: "120363012345678901@g.us", isGroup: true };
  for (const req of [voiceRequest, group]) {
    const result = await disabled.adapter.send(req);
    assert.equal(result.outcome, "failed_before_send");
    assert.match(result.error ?? "", /allowSends=false/);
  }
  assert.equal(disabled.calls.length, 0);
  const dmOnly = voiceShim(true, false);
  for (const req of [group, { ...group, isGroup: false }, { ...group, externalThreadId: "!Room:matrix.test" }]) {
    const result = await dmOnly.adapter.send(req);
    assert.equal(result.outcome, "failed_before_send");
    assert.match(result.error ?? "", /allowGroupSends=false/);
  }
  assert.equal(dmOnly.calls.length, 0);
});

test("whatsapp: enabled voice groups use the group endpoint for JIDs and Matrix rooms", async () => {
  for (const [field, target] of [["chatId", "120363012345678901@g.us"], ["roomId", "!Room:matrix.test"]] as const) {
    const { adapter, calls } = voiceShim(true, true);
    const result = await adapter.send({
      ...voiceRequest, externalThreadId: target, isGroup: true, audioMimeType: "audio/ogg",
    });
    assert.equal(result.outcome, "sent");
    assert.equal(calls.length, 1);
    const { request, body } = calls[0]!;
    assert.equal(request.url, shimConfig.shimBaseUrl + "/messages/send-voice-group");
    assert.ok(body instanceof FormData);
    assert.equal(body.get(field), target);
    assert.equal(body.has(field === "roomId" ? "chatId" : "roomId"), false);
    assert.equal(body.get("expressive"), "false");
    assert.equal(body.has("waveform"), false);
    assert.equal(body.has("replyToExternalId"), false);
    const audio = body.get("audio");
    assert.ok(audio instanceof File);
    assert.equal(audio.type, "audio/ogg");
  }
});

test("whatsapp: missing or empty voice bytes throw without text or media fallback", async () => {
  const { adapter, calls } = voiceShim(true, true);
  for (const audioBytes of [undefined, new Uint8Array()]) {
    await assert.rejects(adapter.send({ ...voiceRequest, audioBytes }), /audioBytes/);
  }
  assert.equal(calls.length, 0);
});

test("whatsapp: inbound PTT metadata reaches sync and raw audio downloads stay on the shim", async () => {
  const jid = voiceRequest.externalThreadId;
  const mimeType = "audio/ogg; codecs=opus";
  const downloadUrl = "https://other.invalid/media/ignored";
  const shim = createFakeWaShim({
    messagesByTarget: {
      [jid]: { messages: [
        { messageId: "A", isVoiceNote: true, mediaId: "a/b?", mimeType, downloadUrl },
        { messageId: "B", attachments: [{ isVoiceNote: true, mimeType, downloadUrl: "/media/b" }] },
        { messageId: "C", isVoiceNote: true, transcription: "Already done", attachments: [{ id: "c" }] },
      ] },
    },
  });
  const downloads: Request[] = [];
  const adapter = new WhatsAppAdapter({
    ...shimConfig,
    async fetchImpl(input, init) {
      const request = new Request(input, init);
      if (!new URL(request.url).pathname.startsWith("/media/")) return shim.fetchImpl(input, init);
      downloads.push(request);
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.of(0, 255));
          controller.enqueue(Uint8Array.of(128, 1));
          controller.close();
        },
      }), { headers: { "Content-Type": "application/octet-stream" } });
    },
  });
  const attachments = [];
  for await (const event of adapter.syncSince(null)) {
    if (event.kind === "message.upserted") attachments.push(...event.message.attachments);
  }
  assert.equal(attachments.length, 3);
  assert.equal(attachments[0]?.externalId, "a/b?");
  assert.equal(attachments[0]?.url, downloadUrl);
  assert.equal(attachments[1]?.url, "/media/b");
  for (const att of attachments.slice(0, 2)) {
    assert.ok("isVoiceNote" in att && att.isVoiceNote === true);
    assert.equal(att.mime, mimeType);
    assert.equal(att.transcriptStatus, "pending");
    assert.equal(att.transcript, null);
    const audio = await adapter.downloadAttachment(att);
    assert.equal(audio.mime, mimeType);
    assert.equal(audio.name, "voice-note.ogg");
    assert.deepEqual(audio.bytes, Uint8Array.of(0, 255, 128, 1));
  }
  assert.equal(attachments[2]?.transcriptStatus, "ok");
  assert.equal(attachments[2]?.transcript, "Already done");
  assert.deepEqual(downloads.map(r => r.url), [
    shimConfig.shimBaseUrl + "/media/a%2Fb%3F", shimConfig.shimBaseUrl + "/media/b",
  ]);
  for (const request of downloads) {
    assert.equal(request.headers.get("X-API-Key"), shimConfig.apiKey);
    assert.equal(request.redirect, "error");
  }
});

test("whatsapp: a failed native endpoint never falls back to relaying the script", async () => {
  const calls: string[] = [];
  const adapter = new WhatsAppAdapter({
    ...shimConfig,
    allowSends: true,
    async fetchImpl(input) {
      calls.push(String(input));
      return Response.json({ error: "Voice unavailable" }, { status: 501 });
    },
  });
  const result = await adapter.send(voiceRequest);
  assert.equal(result.outcome, "failed_before_send");
  assert.equal(result.error, "Voice unavailable");
  assert.deepEqual(calls, [shimConfig.shimBaseUrl + "/messages/send-voice"]);
});

test("whatsapp: audio downloads enforce the byte limit across chunks without Content-Length", async () => {
  const adapter = new WhatsAppAdapter({
    ...shimConfig,
    maxAudioBytes: 3,
    async fetchImpl() {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.of(1, 2));
          controller.enqueue(Uint8Array.of(3, 4));
          controller.close();
        },
      }));
    },
  });
  await assert.rejects(adapter.downloadAttachment({ id: "audio", mime: "audio/ogg" }), /maxAudioBytes/);
});

test("WhatsApp shim history preserves reaction metadata", async () => {
  const reaction = { emoji: "👍", sender: "Peer", senderId: "peer", ts: 12 };
  const adapter = new WhatsAppAdapter({
    shimBaseUrl: "https://shim.example", apiKey: "",
    fetchImpl: async () => Response.json({ messages: [
      { messageId: "m", from: "room@g.us", body: "hello", timestamp: 10, reactions: [reaction] },
    ] }),
  });
  const page = await adapter.fetchThreadHistory("room@g.us");
  assert.deepEqual(page.messages[0]?.reactions, [{ key: "👍", ...reaction }]);
});
