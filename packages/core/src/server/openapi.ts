import {
  WEBHOOK_FILTER_SCHEMA, WEBHOOK_PAYLOAD_MODE_SCHEMA,
  CARD_ACTIONS,
  CLAIM_ASSIGNEE_TYPES, DEFAULT_CLAIM_TTL_MS, MAX_CLAIM_TTL_MS,
  CONTACT_ROLES,
  DECISION_ACTIONS,
  DECISION_OWNERS,
  NOISE_KINDS,
  THREAD_ACTIONS,
  WEBHOOK_EVENT_TYPES,
  type ContractorChangeKind,
  type ContractorDraftState,
  type OpenApiDocument,
} from "@comms-hub/contracts";

type Schema = Readonly<Record<string, unknown>>;

const str: Schema = { type: "string" };
const bool: Schema = { type: "boolean" };
const int: Schema = { type: "integer" };
const num: Schema = { type: "number" };
const epochMs: Schema = { type: "integer", description: "Epoch milliseconds." };
const anyObject: Schema = { type: "object", additionalProperties: true };
const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const list = (items: Schema): Schema => ({ type: "array", items });
const nullable = (type: string): Schema => ({ type: [type, "null"] });
const oneOf = (values: readonly string[]): Schema => ({ type: "string", enum: values });
const orNull = (schema: Schema): Schema => ({ oneOf: [schema, { type: "null" }] });
const counts: Schema = { type: "object", additionalProperties: int };

/** Properties ending in `?` are optional. Responses may gain fields, so extra properties stay allowed. */
function obj(properties: Readonly<Record<string, Schema>>): Schema {
  const names = Object.keys(properties);
  const required = names.filter((name) => !name.endsWith("?"));
  return {
    type: "object",
    properties: Object.fromEntries(names.map((name) => [name.replace(/\?$/, ""), properties[name]])),
    ...(required.length > 0 && { required }),
  };
}

const webhookEvents = list(oneOf(["*", ...WEBHOOK_EVENT_TYPES]));

const CONTRACTOR_DRAFT_STATES = ["pending", "approved", "rejected", "withdrawn"] satisfies ContractorDraftState[];

const confirmations = obj({
  "moneyOk?": bool, "devOk?": bool, "resendOk?": bool, "raceOk?": bool, "overrideReason?": str, "typedYes?": str,
  "newChatTo?": str,
});

const actionTarget = { action: oneOf(CARD_ACTIONS), receiptId: str };
const actionResult = {
  ...actionTarget, ok: { const: true }, threadId: nullable("string"), idempotent: bool,
  "snoozedUntil?": epochMs, "mutedHandle?": str, "undoDescriptor?": str,
};

const SCHEMAS: Readonly<Record<string, Schema>> = {
  SignActionsRequest: obj({
    cardId: str, "ttlSeconds?": { ...int, minimum: 1, maximum: 2592000, default: 86400 },
    items: { ...list(obj({ ...actionTarget, "threadId?": nullable("string") })), minItems: 1, maxItems: 100 },
  }),
  SignActionsResponse: obj({
    ok: { const: true }, descriptors: list(obj({
      ...actionTarget, threadId: nullable("string"), cardId: str, actionId: str, descriptor: str,
      expiresAt: { ...int, description: "Epoch seconds." },
    })),
  }),
  ExecuteActionRequest: {
    ...obj({
      action: oneOf(["skip", "mark_handled", "mute_sender", "unmute_sender", "snooze"]), descriptor: str,
      "cardId?": str, "idempotencyKey?": { ...str, pattern: "^[A-Za-z0-9._:-]{1,200}$" },
      "snoozeUntil?": { oneOf: [epochMs, { ...str, format: "date-time" }], description: "Within the next 366 days." },
    }),
    if: { properties: { action: { const: "snooze" } } }, then: { required: ["snoozeUntil"] },
  },
  ExecuteActionResponse: obj(actionResult),
  ExecuteActionBatchRequest: obj({ items: { ...list(ref("ExecuteActionRequest")), minItems: 1, maxItems: 50 } }),
  ExecuteActionBatchResponse: obj({
    ok: { const: true }, results: list({ oneOf: [
      obj({ index: int, ...actionResult }),
      obj({ index: int, ok: { const: false }, status: int, code: str, message: str }),
    ] }),
  }),
  Error: obj({ code: str, message: str, "details?": anyObject }),
  Attachment: obj({
    id: str, "externalId?": nullable("string"), "name?": nullable("string"), "mime?": nullable("string"),
    "size?": nullable("integer"), "transcript?": nullable("string"), transcriptStatus: str,
    "url?": nullable("string"),
  }),
  Message: obj({
    id: str, externalId: str, threadId: str, channel: str, sender: str, "senderId?": nullable("string"),
    isFromMe: bool, ts: epochMs, text: str, "subject?": nullable("string"),
    "replyTo?": orNull(obj({ id: nullable("string"), "text?": nullable("string") })),
    edits: list(obj({ ts: nullable("integer"), text: str })), deleted: bool,
    reactions: list(obj({ key: str, "emoji?": str, sender: str, "senderId?": nullable("string"), "ts?": epochMs })),
    attachments: list(ref("Attachment")), truncated: bool, "more?": nullable("string"), "extra?": anyObject,
  }),
  ThreadClaim: obj({
    threadId: str, assignee: str, assigneeType: oneOf(CLAIM_ASSIGNEE_TYPES),
    claimedAt: epochMs, expiresAt: epochMs, note: nullable("string"), issueRef: nullable("string"),
  }),
  ClaimThreadRequest: obj({
    assignee: { ...str, minLength: 1 }, assigneeType: oneOf(CLAIM_ASSIGNEE_TYPES),
    "ttlMs?": { ...int, minimum: 1, maximum: MAX_CLAIM_TTL_MS, default: DEFAULT_CLAIM_TTL_MS },
    "note?": str, "issueRef?": str, "force?": { ...bool, description: "Only a human can take over an active claim." },
  }),
  ReleaseThreadClaimRequest: obj({ "assignee?": str, "force?": bool }),
  ThreadDecision: obj({
    threadId: str, evaluatedMessageId: str, policyVersion: str,
    tier: oneOf(["deterministic", "fast_model", "deep_model"]), action: oneOf(DECISION_ACTIONS),
    priority: { type: "integer", minimum: 0, maximum: 3 }, confidence: num,
    owner: oneOf(DECISION_OWNERS), reason: str, signals: list(str),
    "suggestedReplyIntent?": nullable("string"), "followUpAt?": nullable("integer"),
    "modelId?": nullable("string"), latencyMs: num, createdAt: epochMs, "updatedAt?": epochMs,
  }),
  Thread: obj({
    id: str, channel: str, accountId: str, externalId: str, clientId: str, "clientName?": nullable("string"),
    title: str, isGroup: bool, participantHandles: list(str), lastMessageAt: epochMs, lastMessagePreview: str,
    lastMessageSender: str, lastMessageFromMe: bool, needsReply: bool, unreadCount: int,
    snoozedUntil: nullable("integer"), muted: bool, pendingOutboxCount: int, "labels?": list(str),
    "noiseKind?": orNull(oneOf(NOISE_KINDS)), "contactRole?": orNull(oneOf(CONTACT_ROLES)),
    "contactRoleTitle?": nullable("string"), "decision?": orNull(ref("ThreadDecision")),
    "alertGroup?": orNull(obj({ kind: oneOf(["billing"]), key: str, name: str, count: int })),
  }),
  ThreadResponse: obj({ thread: ref("Thread") }),
  ChannelHealth: obj({
    channel: str, hostAffinity: oneOf(["cloud", "mac"]),
    status: oneOf(["connected", "degraded", "offline", "paused", "unconfigured"]),
    allowSends: bool, allowGroupSends: bool, lastSyncAt: nullable("integer"), lastError: nullable("string"),
    queueDepth: int, capabilities: { type: "object", additionalProperties: bool }, "details?": anyObject,
    "displayName?": str, "transport?": str, "displayMeta?": anyObject,
  }),
  Health: obj({
    ok: bool, version: str, now: epochMs, dbMode: { const: "sqlite" }, macEdgeConnected: bool,
    macEdgeLastSeenAt: nullable("integer"), channels: list(ref("ChannelHealth")), "features?": anyObject,
  }),
  Client: obj({ id: str, name: str, "slug?": nullable("string"), "repoPath?": nullable("string") }),
  ThreadList: obj({
    threads: list(ref("Thread")), nextCursor: nullable("string"), clients: list(ref("Client")),
    totalUnread: int, totalNeedsReply: int, "totalNeedsYou?": int, "noiseCount?": int,
  }),
  OutboxRecord: obj({
    "stale?": { const: true }, "staleWarning?": str,
    draftId: str, clientRequestId: nullable("string"), threadId: str, channel: str, targetHost: str,
    state: oneOf(["prepared", "queued", "dispatching", "sent", "uncertain", "failed_before_send", "denied"]),
    text: str, textHash: str, externalMessageId: nullable("string"), error: nullable("string"),
    createdAt: epochMs, updatedAt: epochMs, "kind?": oneOf(["text", "voice"]), "subject?": nullable("string"),
    "cc?": list(str), "attachmentIds?": list(str), "replyMode?": oneOf(["reply", "reply_all", "forward_draft", "private_note"]),
    "source?": nullable("string"), "verdict?": ref("GateVerdict"), "expiresAt?": epochMs,
    "newChatTo?": str,
  }),
  ThreadMessages: obj({
    thread: ref("Thread"), messages: list(ref("Message")), pendingOutbox: list(ref("OutboxRecord")),
    "deliveryFailures?": list(ref("OutboxRecord")),
    complete: bool, truncated: bool, more: nullable("string"),
  }),
  MarkReadRequest: obj({ "seenMessageId?": str }),
  MarkReadResponse: obj({ thread: ref("Thread"), "readReceiptSent?": bool }),
  UpdateThreadRequest: obj({
    "unreadCount?": int, "snoozedUntil?": nullable("integer"), "clientId?": str, "muted?": bool,
    "labels?": list(str), "noiseKind?": orNull(oneOf(NOISE_KINDS)), "clearManualOverride?": bool,
  }),
  ThreadActionRequest: obj({
    action: oneOf(THREAD_ACTIONS), "status?": str, "label?": str, "subject?": str, "text?": str, "to?": list(str),
    "replyToId?": str,
  }),
  ThreadActionResponse: obj({
    ok: bool, action: str, threadId: str, "externalDraftId?": str, "applied?": anyObject,
  }),
  GateVerdict: obj({
    mode: oneOf(["enforce", "report"]), allow: bool, wouldAllow: bool, hardBlocked: bool,
    requiredConfirmations: list(str),
    findings: list(obj({
      stage: str, severity: oneOf(["hard_block", "confirm_required", "advisory", "error"]), code: str,
      message: str, "confirmation?": str, "details?": anyObject,
    })),
  }),
  PrepareMessageRequest: obj({
    threadId: str, text: { type: "string", description: "The exact text. It can be empty when there are files." },
    "subject?": nullable("string"), "cc?": list(str), "replyToId?": nullable("string"),
    "attachmentIds?": {
      ...list(str), description: "Files in the order they go out: uploads, or files of earlier messages, which are copied. At most 20.",
    },
    "sinceMessageId?": nullable("string"), "kind?": oneOf(["text", "voice"]),
    "voicePreset?": str, "expressive?": bool, "profileId?": str,
    "replyMode?": oneOf(["reply", "reply_all", "forward_draft", "private_note"]), "excludeRecipients?": list(str), "source?": str,
  }),
  NewChatOption: obj({
    channel: str, available: bool, reason: nullable("string"), address: nullable("string"),
    accountId: nullable("string"), "accountLabel?": str, "threadId?": str,
  }),
  PrepareNewChatRequest: obj({
    channel: str, "contactId?": str, "address?": str, "accountId?": str, text: str, "subject?": nullable("string"),
    "attachmentIds?": list(str), "sinceMessageId?": nullable("string"), "profileId?": str, "source?": str,
  }),
  PrepareNewChatResponse: {
    allOf: [ref("PrepareMessageResponse"), obj({ address: str, accountId: str, newChat: bool })],
  },
  PrepareMessageResponse: obj({
    draftId: str, threadId: str, channel: str, textHash: str, expiresAt: epochMs, verdict: ref("GateVerdict"),
    "kind?": oneOf(["text", "voice"]), "profileId?": str, "styleFindings?": list(anyObject),
    "previewAttachmentId?": nullable("string"), "audioAttachmentId?": str, "audioSha256?": str,
    "audioMimeType?": str, "durationMs?": num, "waveform?": list(num), "threadHeadSeq?": int,
  }),
  SendMessageRequest: obj({
    draftId: str, clientRequestId: { type: "string", format: "uuid", description: "Idempotency key." },
    textHash: { type: "string", description: "Exact SHA-256 textHash returned by prepare." },
    "audioSha256?": str, "threadHeadSeq?": int, "overrideStyleReason?": str,
    "confirmations?": confirmations,
  }),
  ContractorDraft: obj({
    "stale?": { const: true }, "staleWarning?": str,
    id: str, personId: str, personName: str, threadId: str, threadTitle: str, channel: str, text: str,
    files: {
      ...list(obj({ id: str, name: str, size: int })), description: "Files that go out with it. Open one with GET /api/attachments/{id}.",
    },
    state: oneOf(CONTRACTOR_DRAFT_STATES), sentText: nullable("string"),
    sentByContractor: { ...bool, description: "The contractor sent it without the owner's approval." },
    sentByAiTool: { ...bool, description: "The contractor's AI tool sent it. Then sentByContractor is true too." },
    recipient: {
      ...orNull(obj({ name: nullable("string"), address: str })), description: "Who a pending email reply goes to right now.",
    },
    delivery: orNull(obj({ state: str, error: nullable("string") })),
    reason: nullable("string"), createdAt: epochMs, decidedAt: orNull(epochMs),
  }),
  ContractorGrant: obj({
    threadId: str, visibleFrom: { ...epochMs, description: "Epoch milliseconds. Messages dated at or before it stay hidden. Always 0 for email." },
  }),
  ContractorGrantChange: obj({
    threadId: str,
    visibleFrom: {
      anyOf: [epochMs, oneOf(["now"])], description: "Messages dated at or before it stay hidden. `now` is the hub's own time.",
    },
    "expected?": {
      ...orNull(epochMs),
      description: "The start this change is based on, or null for a conversation that is not shared. " +
        "If the stored start is another one, nothing is stored.",
    },
  }),
  Contractor: obj({
    id: str, name: str, email: str, enabled: bool, mcpEnabled: bool,
    canSend: { ...bool, description: "Their replies go out from their page without the owner's approval." },
    aiCanSend: { ...bool, description: "Their AI tools can send too. Only true while mcpEnabled and canSend are." },
    createdAt: epochMs, lastSeenAt: orNull(epochMs),
    grants: list(ref("ContractorGrant")),
  }),
  ContractorThreadOption: obj({
    id: str, title: str, channel: str, clientId: str, clientName: nullable("string"), isGroup: bool, lastMessageAt: epochMs,
    lastMessagePreview: str, lastMessageSender: str,
    blocked: {
      ...orNull(oneOf(["unsupported_channel", "missing"])), description: "Why this conversation cannot be shared.",
    },
  }),
  ContractorChange: obj({
    id: str, at: epochMs, personId: str, personName: str,
    kind: oneOf([
      "person_added", "person_updated", "person_removed", "access_on", "access_off", "mcp_on", "mcp_off", "send_on",
      "send_off", "ai_send_on", "ai_send_off", "thread_added", "thread_removed", "thread_date_changed",
    ] satisfies ContractorChangeKind[]),
    threadId: nullable("string"), threadTitle: nullable("string"), visibleFrom: orNull(epochMs),
  }),
  SendMessageResponse: obj({ outbox: ref("OutboxRecord"), deduplicated: bool }),
  RewriteMessageRequest: obj({ threadId: str, text: str, "profileId?": str, "instruction?": str }),
  RewriteMessageResponse: obj({
    ok: bool, profileId: str, rewrittenText: str, usedLlm: bool, styleFindings: list(anyObject),
  }),
  ReactionRequest: obj({ emoji: str, "remove?": bool }),
  EditMessageRequest: obj({ text: str }),
  MessageMutationResponse: obj({ ok: bool, message: ref("Message") }),
  SearchResponse: obj({
    query: str, hits: list(obj({ message: ref("Message"), threadTitle: str, clientId: str, snippet: str })),
  }),
  DigestItem: obj({
    hubThreadId: str, channel: str, subchannel: str, workspace: nullable("string"), account: nullable("string"),
    target: str, label: str, sender: str, clientId: str, project: nullable("string"), ts: epochMs, text: str,
    unreadCount: int, isGroup: bool, isMention: bool, category: oneOf(["direct", "group", "alert"]),
    "decision?": orNull(ref("ThreadDecision")), needsReply: bool, money: bool, dnc: bool,
  }),
  Digest: obj({
    generatedAt: epochMs, windowHours: num,
    channels: {
      type: "object",
      additionalProperties: obj({
        status: oneOf(["connected", "degraded", "error", "disconnected"]), lastSyncAt: nullable("integer"),
        checked: int, stale: bool, error: nullable("string"), accounts: list(str),
      }),
    },
    items: list(ref("DigestItem")), alerts: list(ref("DigestItem")), groups: list(ref("DigestItem")),
    groupCount: int, skipped: obj({ automated: int, quiet_rooms: int }),
  }),
  DecisionFeedbackRequest: obj({
    actualAction: oneOf(DECISION_ACTIONS), "note?": nullable("string"), "source?": str,
    "snoozeUntil?": nullable("integer"), "applyToThread?": bool,
  }),
  DecisionFeedbackResponse: obj({
    ok: { const: true }, decision: ref("ThreadDecision"), thread: ref("Thread"),
    feedback: obj({
      id: str, threadId: str, messageId: nullable("string"), predictedAction: nullable("string"),
      actualAction: str, source: str, note: nullable("string"), createdAt: epochMs,
    }),
  }),
  RecomputeDecisionsRequest: obj({
    "channel?": str, "limit?": int, "onlyUnscored?": bool, "runModel?": bool, "includeNoise?": bool,
  }),
  RecomputeDecisionsResponse: obj({
    ok: { const: true }, evaluated: int, modelScored: int, deterministicOnly: int, errors: int, byAction: counts,
  }),
  DecisionStats: obj({
    ok: { const: true }, totalDecisions: int, byAction: counts, byTier: counts, feedbackCount: int,
    feedbackOverrides: int, agreementRate: nullable("number"),
  }),
  SyncRequest: obj({ "channel?": str }),
  SyncResponse: obj({
    ok: { const: true }, ingested: counts,
    "timedOut?": { ...list(str), description: "Slow channels whose sync continues in the background." },
  }),
  BackfillRequest: obj({
    "channels?": list(str), "humanOnly?": bool, "maxThreads?": int, "maxPagesPerThread?": int, "pageSize?": int,
    "concurrency?": int, "accountIds?": list(str), "query?": str,
  }),
  BackfillResponse: obj({
    ok: { const: true },
    results: list(obj({
      channel: str, ingested: int, threadsProcessed: int, threadsSkipped: int, durationMs: num,
      error: nullable("string"),
    })),
  }),
  ContactIdentity: obj({
    channel: str, handle: str, "accountId?": nullable("string"), "displayName?": nullable("string"),
  }),
  Contact: obj({
    id: str, displayName: str, "clientId?": nullable("string"), "clientIds?": list(str),
    "role?": orNull(oneOf(CONTACT_ROLES)), "roleTitle?": nullable("string"), doNotContact: bool, vipHold: bool,
    identities: list(ref("ContactIdentity")), updatedAt: epochMs,
  }),
  UpsertContactRequest: obj({
    "expectedUpdatedAt?": orNull(epochMs),
    "id?": str, displayName: str, "clientId?": nullable("string"), "clientIds?": list(str),
    "role?": orNull(oneOf(CONTACT_ROLES)), "roleTitle?": nullable("string"), "doNotContact?": bool,
    "vipHold?": bool, identities: list(ref("ContactIdentity")),
  }),
  UpsertClientRequest: obj({
    id: str, name: str, "slug?": nullable("string"), "repoPath?": nullable("string"), rules: list(anyObject),
  }),
  OrganizeRequest: obj({
    "force?": bool, "selfHandles?": list(str), "mutedHandles?": list(str),
    "clients?": list(ref("UpsertClientRequest")), "contacts?": list(ref("UpsertContactRequest")),
  }),
  OrganizeResponse: obj({
    ok: { const: true }, threadsProcessed: int, clientsUpdated: int, titlesUpdated: int, noiseMarked: int,
    noiseCleared: int, labelsUpdated: int, byClient: counts, byNoiseKind: counts,
  }),
  ProfileList: obj({
    profiles: list(obj({
      id: str, name: str, "description?": str, channels: list(str), "isDefault?": bool, "hasRewriter?": bool,
    })),
  }),
  AttachmentUploadRequest: obj({
    bytesBase64: { type: "string", contentEncoding: "base64" }, "name?": str, "mime?": str, "messageId?": str,
  }),
  InboundReceipt: obj({
    seq: int, channel: str, threadId: str, messageId: str, receivedAt: epochMs,
  }),
  ReceiptsResponse: obj({
    cursor: int, hasMore: bool, receipts: list(ref("InboundReceipt")),
  }),
  WebhookFilters: WEBHOOK_FILTER_SCHEMA,
  Webhook: obj({
    "health?": obj({
      consecutiveFailures: int, lastSuccessAt: nullable("integer"), lastFailureAt: nullable("integer"), deadLetterCount: int,
    }),
    "filters?": ref("WebhookFilters"), "payloadMode?": WEBHOOK_PAYLOAD_MODE_SCHEMA,
    id: str, url: { type: "string", format: "uri" }, events: webhookEvents, enabled: bool,
    description: nullable("string"), hasSecret: bool, createdAt: epochMs, updatedAt: epochMs,
  }),
  CreateWebhookRequest: obj({
    "filters?": ref("WebhookFilters"), "payloadMode?": { ...WEBHOOK_PAYLOAD_MODE_SCHEMA, default: "metadata" },
    url: { type: "string", format: "uri" }, "events?": { ...webhookEvents, minItems: 1, default: ["*"] },
    "secret?": { type: "string", minLength: 8, maxLength: 512, description: "Generated when omitted." },
    "enabled?": { type: "boolean", default: false }, "description?": nullable("string"),
  }),
  UpdateWebhookRequest: obj({
    "filters?": ref("WebhookFilters"), "payloadMode?": WEBHOOK_PAYLOAD_MODE_SCHEMA,
    "url?": { type: "string", format: "uri" }, "events?": { ...webhookEvents, minItems: 1 },
    "secret?": { type: "string", minLength: 8, maxLength: 512 }, "enabled?": bool,
    "description?": nullable("string"),
  }),
  WebhookDelivery: obj({
    "replayable?": bool,
    id: str, webhookId: str, eventType: oneOf([...WEBHOOK_EVENT_TYPES, "webhook.test"]),
    statusCode: nullable("integer"), ok: bool, attempts: int, error: nullable("string"), deliveredAt: epochMs,
    durationMs: int,
  }),
  WebhookPayload: obj({
    id: str, type: oneOf([...WEBHOOK_EVENT_TYPES, "webhook.test"]), timestamp: epochMs,
    data: {
      ...anyObject,
      description: "Metadata deliveries contain only the available channel, threadId and messageId. Test events use synthetic data.",
    },
  }),
  HubEvent: obj({
    seq: int, ts: epochMs,
    kind: oneOf([
      "hello", "heartbeat", "message.created", "message.updated", "thread.updated", "outbox.updated",
      "channel.health", "decision.updated", "draft.prepared",
    ]),
  }),
  JsonRpcMessage: obj({
    jsonrpc: { const: "2.0" }, "id?": { type: ["string", "number", "null"] }, "method?": str, "params?": anyObject,
    "result?": {}, "error?": obj({ code: int, message: str, "data?": {} }),
  }),
};

const ok = obj({ ok: { const: true } });
const json = (schema: Schema): Schema => ({ "application/json": { schema } });
const body = (schema: Schema, required = true): Schema => ({ required, content: json(schema) });
const query = (name: string, schema: Schema, required = false): Schema => ({ name, in: "query", required, schema });
const header = (name: string, description: string): Schema => ({ name, in: "header", description, schema: str });
const failure = (description: string): Schema => ({ description, content: json(ref("Error")) });

const contractorName: Schema = { type: "string", minLength: 1, maxLength: 80 };
const contractorConflict = failure("Another contractor already has this email, or contractor access is off.");

interface OperationOptions {
  readonly params?: readonly Schema[];
  readonly body?: Schema;
  readonly status?: number;
  readonly description?: string;
  readonly responses?: Readonly<Record<string, Schema>>;
  readonly security?: readonly Schema[];
}

type Operation = readonly [
  method: string, path: string, operationId: string, tag: string, summary: string, response: Schema | null,
  options?: OperationOptions,
];

const EDGE: OperationOptions = { security: [{ edgeToken: [] }] };
const batchOf = (schema: Schema): Schema => ({ oneOf: [schema, { type: "array", items: schema, minItems: 1 }] });
const MCP: OperationOptions = {
  description:
    "Stateless MCP Streamable HTTP transport. Supports initialize, ping, tools/list, tools/call, resources/list " +
    "and resources/read. Notifications return 202.",
  body: body(batchOf(ref("JsonRpcMessage"))),
  responses: {
    202: { description: "Notification accepted." }, 403: { description: "Cross-origin request." },
    415: { description: "Content-Type is not application/json." },
  },
};

const OPERATIONS: readonly Operation[] = [
  ["get", "/healthz", "getLiveness", "System", "Process liveness", ok, { security: [] }],
  ["post", "/api/actions/sign", "signActions", "Actions", "Sign card actions", ref("SignActionsResponse"), {
    body: body(ref("SignActionsRequest")),
    description: "Bind each receipt to a card and optional thread. Signing never authorizes an outbound send.",
    responses: { 404: failure("Thread not found."), 503: failure("Signing key unavailable.") },
  }],
  ["post", "/api/actions", "executeAction", "Actions", "Execute one signed action", ref("ExecuteActionResponse"), {
    body: body(ref("ExecuteActionRequest")),
    description: "Only skip can omit a thread. Sending requires message preparation and a separate send request.",
    responses: {
      403: failure("Forbidden action or descriptor mismatch."), 404: failure("Thread not found."),
      409: failure("Replay or idempotency conflict."), 422: failure("Action cannot be applied."),
      503: failure("Signing key unavailable."),
    },
  }],
  ["post", "/api/actions/batch", "executeActionBatch", "Actions", "Execute signed actions in order",
    ref("ExecuteActionBatchResponse"), {
      body: body(ref("ExecuteActionBatchRequest")),
      description: "Each item commits independently. Inspect results by index for individual errors. Sends are forbidden.",
      responses: { 503: failure("Signing key unavailable.") },
    }],
  ["get", "/api/health", "getHealth", "System", "Hub and channel health", ref("Health")],
  ["get", "/api/openapi.json", "getOpenApi", "System", "This document", anyObject],
  ["get", "/api/events", "streamEvents", "Events", "Live event stream (Server-Sent Events)", null, {
    params: [
      query("since", int), header("Last-Event-ID", "Resume after this sequence number when since is not set."),
    ],
    responses: {
      200: {
        description: "Each data line holds one HubEvent.",
        content: { "text/event-stream": { schema: ref("HubEvent") } },
      },
    },
  }],
  ["get", "/api/receipts", "listReceipts", "Events", "Check for individual incoming messages", ref("ReceiptsResponse"), {
    description:
      "Omit after to obtain the current cursor with no earlier messages. Pass that cursor as after to poll, " +
      "or use 0 for all recorded arrivals. Keep a separate cursor for each channel selection. Save it after " +
      "processing each page and continue while hasMore is true. These cursors are independent of SSE sequences.",
    params: [
      query("after", { ...int, minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
      query("channel", { ...str, minLength: 1 }),
      query("limit", { ...int, minimum: 1, maximum: 200, default: 50 }),
    ],
    responses: {
      400: failure("Invalid cursor, channel or page size."),
      409: failure("The cursor is ahead of this hub."),
    },
  }],
  ["get", "/api/claims", "listClaims", "Threads", "List thread claims", obj({ claims: list(ref("ThreadClaim")) }), {
    params: [query("activeOnly", { ...bool, default: true }), query("assignee", str), query("threadId", str)],
    responses: { 400: failure("Invalid filter."), 404: failure("Thread not found.") },
  }],
  ["post", "/api/threads/{threadId}/claim", "claimThread", "Threads", "Claim a thread or renew a lease",
    obj({ claim: ref("ThreadClaim") }), {
      body: body(ref("ClaimThreadRequest")), responses: { 409: failure("Thread already claimed.") },
    }],
  ["delete", "/api/threads/{threadId}/claim", "releaseThreadClaim", "Threads", "Release a thread claim",
    obj({ released: bool }), {
      description: "Supply the active assignee or force release. Fields in the JSON body override query parameters.",
      body: body(ref("ReleaseThreadClaimRequest"), false), params: [query("assignee", str), query("force", bool)],
      responses: { 409: failure("Assignee does not match the active claim.") },
    }],
  ["get", "/api/threads", "listThreads", "Threads", "List inbox threads", ref("ThreadList"), {
    params: [
      query("channel", str), query("clientId", str), query("needsReply", bool), query("needsYou", bool), query("decisionAction", oneOf(DECISION_ACTIONS)), query("unreadOnly", bool),
      query("includeSnoozed", bool), query("excludeNoise", bool), query("cursor", str), query("limit", int),
    ],
  }],
  ["patch", "/api/threads/{threadId}", "updateThread", "Threads", "Update thread state", ref("ThreadResponse"), {
    body: body(ref("UpdateThreadRequest")),
  }],
  ["get", "/api/threads/{threadId}/messages", "getThreadMessages", "Threads", "Read a thread", ref("ThreadMessages"), {
    params: [query("limit", int), query("before", str)],
  }],
  ["post", "/api/threads/{threadId}/read", "markThreadRead", "Threads", "Mark a thread as read", ref("MarkReadResponse"), {
    description: "seenMessageId can show the sender that a person saw it. Agents and scripts must leave it out.",
    body: body(ref("MarkReadRequest"), false),
  }],
  ["post", "/api/threads/{threadId}/actions", "performThreadAction", "Threads", "Apply a mailbox action",
    ref("ThreadActionResponse"), { body: body(ref("ThreadActionRequest")) }],
  ["post", "/api/messages/prepare", "prepareMessage", "Messages", "Check a draft against the outbound policy",
    ref("PrepareMessageResponse"), {
      description: "Never sends. Returns the draftId and textHash that send requires.",
      body: body(ref("PrepareMessageRequest")),
      responses: {
        400: failure("files_refused: this channel or conversation cannot take these files. The message says why."),
        404: failure("The conversation or a file does not exist."),
      },
    }],
  ["get", "/api/new-chat/options", "listNewChatOptions", "Messages", "Ways to write to a contact or address",
    obj({ options: list(ref("NewChatOption")) }), {
      description: "Pass contactId or address. Lists every enabled channel, with a reason where writing is not possible.",
      params: [query("contactId", str), query("address", str)],
      responses: { 400: failure("Neither contactId nor address."), 404: failure("Unknown contact.") },
    }],
  ["post", "/api/new-chat/prepare", "prepareNewChat", "Messages", "Prepare a message to a contact or address",
    ref("PrepareNewChatResponse"), {
      description:
        "Never sends. Uses the one-to-one chat with that address if there is one. Otherwise the draft is a first " +
        "message, and send needs confirmations.newChatTo set to the exact address.",
      body: body(ref("PrepareNewChatRequest")),
      responses: {
        400: failure("Missing subject, or more than one address or account fits."), 404: failure("Unknown contact."),
        409: failure("The channel, account or address cannot be written to."),
      },
    }],
  ["post", "/api/messages/send", "sendMessage", "Messages", "Send a prepared draft", ref("SendMessageResponse"), {
    description: "Fails closed: the policy runs again, and the textHash must match the prepared draft.",
    body: body(ref("SendMessageRequest")),
    responses: {
      403: failure("Denied by the outbound policy."),
      409: failure("Hash mismatch, reused request ID or consumed draft."), 410: failure("Draft expired."),
    },
  }],
  ["get", "/api/contractor-drafts", "listContractorDrafts", "Contractor drafts", "List replies written by contractors",
    obj({
      enabled: { type: "boolean", description: "False when contractor access is not configured." },
      drafts: list(ref("ContractorDraft")),
    }), {
      description: "Every waiting draft with `state=pending`. Otherwise only the newest 200.",
      params: [query("state", oneOf(CONTRACTOR_DRAFT_STATES))],
    }],
  ["post", "/api/contractor-drafts/{draftId}/approve", "approveContractorDraft", "Contractor drafts",
    "Check a contractor's draft against the outbound policy and send it",
    obj({
      draft: ref("ContractorDraft"),
      prepared: orNull(ref("PrepareMessageResponse")),
    }), {
      description: "When the policy stops the send, prepared holds the verdict and the draft stays pending.",
      body: body(obj({
        threadId: { type: "string", description: "The draft's threadId, as shown to the owner." },
        text: { type: "string", description: "The exact text to send. It can be empty when the draft has files." },
        "recipient?": { type: "string", description: "The recipient's address, as shown to the owner. Required for email." },
        clientRequestId: { type: "string", format: "uuid", description: "Idempotency key." },
        "confirmations?": confirmations, "overrideStyleReason?": str,
      })),
      responses: { 409: failure("Already decided, moved to another conversation, now goes to another address, a reused request ID, or contractor access is off.") },
    }],
  ["post", "/api/contractor-drafts/{draftId}/reject", "rejectContractorDraft", "Contractor drafts",
    "Decline a contractor's draft", obj({ draft: ref("ContractorDraft") }), {
      body: body(obj({ "reason?": { type: "string", description: "Shown to the contractor." } })),
      responses: { 409: failure("Already decided, or contractor access is off.") },
    }],
  ["get", "/api/contractors", "listContractors", "Contractors", "List contractors, what they can see and what changed",
    obj({
      enabled: { type: "boolean", description: "False when contractor access is not configured." },
      pageUrl: { ...nullable("string"), description: "Where contractors sign in." },
      people: list(ref("Contractor")),
      threads: { ...list(ref("ContractorThreadOption")), description: "Every conversation that is shared with anyone." },
      changes: { ...list(ref("ContractorChange")), description: "The newest 100 changes, newest first." },
    })],
  ["post", "/api/contractors", "createContractor", "Contractors", "Add a contractor, who sees nothing at first",
    obj({ person: ref("Contractor") }), {
      description: "Their email must also be allowed in the Cloudflare Access policy of the contractor page.",
      body: body(obj({ name: contractorName, email: str })), responses: { 409: contractorConflict },
    }],
  ["patch", "/api/contractors/{personId}", "updateContractor", "Contractors", "Change a contractor or turn access on or off",
    obj({ person: ref("Contractor") }), {
      description: "aiCanSend can only be turned on while mcpEnabled and canSend are on. Turning either of them off turns it off too.",
      body: body(obj({
        "name?": contractorName, "email?": str, "enabled?": bool, "mcpEnabled?": bool, "canSend?": bool, "aiCanSend?": bool,
      })),
      responses: { 409: contractorConflict },
    }],
  ["delete", "/api/contractors/{personId}", "removeContractor", "Contractors", "Remove a contractor and everything shared with them",
    ok, { responses: { 409: failure("Contractor access is off.") } }],
  ["put", "/api/contractors/{personId}/grants", "updateContractorGrants", "Contractors",
    "Share conversations with a contractor or stop sharing them", obj({ person: ref("Contractor") }), {
      description: "All or nothing, with at most 500 conversations in a call. Email is shared only as a whole, so its visibleFrom must be 0.",
      body: body(obj({ "set?": list(ref("ContractorGrantChange")), "remove?": list(str) })),
      responses: {
        409: failure("Contractor access is off, or a start is not the `expected` one."),
        503: failure("Email could not be read again, so nothing was changed."),
      },
    }],
  ["get", "/api/contractor-threads", "listContractorThreadOptions", "Contractors", "List conversations to share",
    obj({ threads: list(ref("ContractorThreadOption")), nextCursor: nullable("string") }), {
      params: [
        { ...query("q", str), description: "Matches the title, the client name and the people in the conversation." },
        query("clientId", str), query("channel", str), query("cursor", str),
        query("limit", { type: "integer", minimum: 1, maximum: 200, default: 50 }),
      ],
    }],
  ["post", "/api/messages/rewrite", "rewriteMessage", "Messages", "Rewrite a draft without sending",
    ref("RewriteMessageResponse"), { body: body(ref("RewriteMessageRequest")) }],
  ["post", "/api/messages/{messageId}/reactions", "reactToMessage", "Messages", "Add or remove a reaction",
    ref("MessageMutationResponse"), { body: body(ref("ReactionRequest")) }],
  ["patch", "/api/messages/{messageId}", "editMessage", "Messages", "Edit a sent message",
    ref("MessageMutationResponse"), { body: body(ref("EditMessageRequest")) }],
  ["delete", "/api/messages/{messageId}", "deleteMessage", "Messages", "Delete a sent message",
    ref("MessageMutationResponse")],
  ["get", "/api/profiles", "listProfiles", "Messages", "List writing profiles", ref("ProfileList")],
  ["get", "/api/search", "search", "Search", "Full-text message search", ref("SearchResponse"), {
    params: [query("q", str, true), query("channel", str), query("clientId", str), query("limit", int)],
  }],
  ["get", "/api/digest", "getDigest", "Search", "Conversations that need attention", ref("Digest"), {
    params: [
      query("hours", num), query("since", epochMs), query("limit", int),
      query("channels", { type: "string", description: "Comma-separated channel ids." }),
      query("includeGroups", bool), query("includeAnswered", bool),
    ],
  }],
  ["post", "/api/threads/{threadId}/decision/feedback", "submitDecisionFeedback", "Decisions",
    "Record the correct triage action", ref("DecisionFeedbackResponse"),
    { body: body(ref("DecisionFeedbackRequest")) }],
  ["post", "/api/decisions/recompute", "recomputeDecisions", "Decisions", "Re-run triage decisions",
    ref("RecomputeDecisionsResponse"), { body: body(ref("RecomputeDecisionsRequest"), false) }],
  ["get", "/api/decisions/stats", "getDecisionStats", "Decisions", "Triage statistics", ref("DecisionStats")],
  ["post", "/api/sync", "syncNow", "Sync", "Fetch new messages now", ref("SyncResponse"), {
    body: body(ref("SyncRequest"), false),
  }],
  ["post", "/api/backfill", "backfill", "Sync", "Import message history", ref("BackfillResponse"), {
    body: body(ref("BackfillRequest"), false),
  }],
  ["get", "/api/contacts", "listContacts", "Contacts", "List contacts", obj({ contacts: list(ref("Contact")) })],
  ["get", "/api/contacts/{contactId}/latest-thread", "getContactLatestThread", "Contacts",
    "The newest one-to-one chat with a contact", obj({ thread: orNull(ref("Thread")) }), {
      description: "Matched by address or number, never by name.",
      params: [query("channel", str)],
      responses: { 404: failure("Unknown contact.") },
    }],
  ["post", "/api/contacts", "upsertContacts", "Contacts", "Create or update one or many contacts", ok, {
    body: body({ oneOf: [ref("UpsertContactRequest"), obj({ contacts: list(ref("UpsertContactRequest")) })] }),
  }],
  ["post", "/api/clients", "upsertClients", "Contacts", "Create or update one or many client routes", ok, {
    body: body({ oneOf: [ref("UpsertClientRequest"), obj({ clients: list(ref("UpsertClientRequest")) })] }),
  }],
  ["get", "/api/organize", "getOrganizeSettings", "Contacts", "Read client routes and configured muted handles",
    obj({ clients: list(ref("UpsertClientRequest")), mutedHandles: list(str) })],
  ["post", "/api/organize", "organize", "Contacts", "Re-route and re-label stored threads", ref("OrganizeResponse"), {
    body: body(ref("OrganizeRequest"), false),
  }],
  ["post", "/api/attachments", "uploadAttachment", "Attachments", "Upload an attachment",
    obj({ attachment: ref("Attachment") }), {
      status: 201,
      params: [
        query("name", str), query("messageId", str),
        header("X-Attachment-Name", "File name for a raw upload."), header("X-Message-Id", "Message to attach to."),
      ],
      body: {
        required: true,
        content: { ...json(ref("AttachmentUploadRequest")), "application/octet-stream": { schema: {} } },
      },
      responses: { 413: failure("Attachment is too large.") },
    }],
  ["get", "/api/attachments/{attachmentId}", "downloadAttachment", "Attachments", "Download an attachment", null, {
    params: [header("Range", "One bytes range.")],
    responses: {
      200: { description: "The file.", content: { "application/octet-stream": { schema: {} } } },
      206: { description: "Requested range.", content: { "application/octet-stream": { schema: {} } } },
      416: { description: "Range is not satisfiable." },
    },
  }],
  ["get", "/api/webhooks", "listWebhooks", "Webhooks", "List outbound webhooks",
    obj({ webhooks: list(ref("Webhook")), "supportsFilters?": {
      type: "boolean", description: "Require true before configuring filters or metadata delivery on older hubs.",
    } })],
  ["post", "/api/webhooks", "createWebhook", "Webhooks", "Create an outbound webhook",
    obj({ webhook: ref("Webhook"), secret: { type: "string", description: "Signing secret, shown only once." } }),
    { status: 201, body: body(ref("CreateWebhookRequest")) }],
  ["patch", "/api/webhooks/{webhookId}", "updateWebhook", "Webhooks", "Update an outbound webhook",
    obj({ webhook: ref("Webhook") }), { body: body(ref("UpdateWebhookRequest")) }],
  ["delete", "/api/webhooks/{webhookId}", "deleteWebhook", "Webhooks", "Delete an outbound webhook",
    obj({ ok: { const: true }, id: str })],
  ["post", "/api/webhooks/{webhookId}/test", "testWebhook", "Webhooks", "Send a signed webhook.test event",
    obj({ ok: bool, delivery: ref("WebhookDelivery") })],
  ["post", "/api/webhooks/{webhookId}/deliveries/{deliveryId}/replay", "replayWebhookDelivery", "Webhooks",
    "Requeue a failed delivery with the original ID and payload",
    obj({ ok: { const: true }, deliveryId: str }), { status: 202 }],
  ["get", "/api/webhooks/{webhookId}/deliveries", "listWebhookDeliveries", "Webhooks", "Recent deliveries",
    obj({ deliveries: list(ref("WebhookDelivery")) }),
    { params: [query("limit", { type: "integer", minimum: 1, maximum: 200, default: 50 })] }],
  ["post", "/api/webhooks/{webhookId}", "receiveChannelWebhook", "Inbound", "Push events into a channel",
    obj({ ok: { const: true }, ingested: int }), {
      description: "Inbound only. Here the path value is the channel id, not an outbound webhook ID.",
      body: body({}), security: [{ inboundWebhookSecret: [] }],
    }],
  ["post", "/api/mcp", "mcp", "MCP", "MCP over Streamable HTTP", batchOf(ref("JsonRpcMessage")), MCP],
  ["post", "/mcp", "mcpAlias", "MCP", "MCP over Streamable HTTP (alias)", batchOf(ref("JsonRpcMessage")), MCP],
  ["get", "/api/auth/google/status", "googleAuthStatus", "Auth", "List Google OAuth presets and connected accounts", anyObject],
  ["post", "/api/auth/google/start", "googleAuthStart", "Auth", "Start a Google OAuth PKCE sign-in flow", anyObject, { body: body(anyObject) }],
  ["get", "/api/auth/google/callback", "googleAuthCallback", "Auth", "Handle Google OAuth browser callback", null, {
    security: [],
    params: [query("code", str), query("state", str), query("error", str)],
    responses: { 200: { description: "HTML completion page." } },
  }],
  ["delete", "/api/auth/google/accounts/{email}", "googleAuthDisconnect", "Auth", "Disconnect a managed Google account", ok],
  ["get", "/api/channels/catalog", "channelCatalog", "Channels", "List modular channel adapters and setup status", anyObject],
  ["post", "/api/edge/inbound", "edgeInbound", "Edge", "Push events from an edge worker",
    obj({ ok: { const: true }, ingested: int }), { ...EDGE, body: body(anyObject) }],
  ["post", "/api/edge/pull", "edgePull", "Edge", "Claim queued outbound messages",
    obj({ items: list(anyObject), "attachmentRequests?": list(anyObject) }), { ...EDGE, body: body(anyObject) }],
  ["get", "/api/edge/attachments/{attachmentId}", "edgeReadAttachment", "Edge", "Read a file of a message being sent", null, {
    ...EDGE, responses: { 200: { description: "The file's bytes." } },
  }],
  ["post", "/api/edge/attachments/{attachmentId}", "edgeAnswerAttachment", "Edge", "Deliver a requested file, or say why not",
    obj({ ok: bool, attachmentRequests: list(anyObject) }), {
    ...EDGE, params: [query("name", str), query("failure", str)],
  }],
  ["post", "/api/edge/ack", "edgeAck", "Edge", "Report an outbound result",
    obj({ outbox: ref("OutboxRecord") }), { ...EDGE, body: body(anyObject) }],
  ["post", "/api/edge/contacts", "edgeContacts", "Edge", "Sync contacts from an edge worker", ok,
    { ...EDGE, body: body(anyObject) }],
];

function buildPaths(): OpenApiDocument["paths"] {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [method, path, operationId, tag, summary, response, options = {}] of OPERATIONS) {
    const pathParams = [...path.matchAll(/\{(\w+)\}/g)]
      .map((match) => ({ name: match[1], in: "path", required: true, schema: str }));
    const parameters = [...pathParams, ...options.params ?? []];
    (paths[path] ??= {})[method] = {
      operationId, summary, tags: [tag],
      ...(options.description && { description: options.description }),
      ...(options.security && { security: options.security }),
      ...(parameters.length > 0 && { parameters }),
      ...(options.body && { requestBody: options.body }),
      responses: {
        ...(response && { [options.status ?? 200]: { description: "Success", content: json(response) } }),
        ...(options.body && { 400: failure("Invalid request.") }),
        ...(options.security?.length !== 0 && { 401: failure("Missing or invalid credentials.") }),
        ...(pathParams.length > 0 && { 404: failure("Not found.") }),
        ...options.responses,
      },
    };
  }
  return paths;
}

export function buildOpenApiDocument(version: string): OpenApiDocument {
  return {
    openapi: "3.1.0",
    info: {
      title: "Comms Hub API",
      version,
      description: "One API for every connected channel. Outbound messages always go through prepare, then send.",
    },
    jsonSchemaDialect: "https://json-schema.org/draft/2020-12/schema",
    servers: [{ url: "/" }],
    security: [{ bearerAuth: [] }, { cloudflareAccess: [] }, { tailscaleLogin: [] }],
    paths: buildPaths(),
    webhooks: {
      event: {
        post: {
          operationId: "onWebhookEvent",
          summary: "Event delivered to your webhook URL",
          description:
            "Verify X-Comms-Hub-Signature-256 as sha256= plus the hex HMAC-SHA256 of the raw body, keyed with the " +
            "signing secret. The body repeats the delivery ID and timestamp, so the signature covers both. Network " +
            "errors, 429 (honoring Retry-After), and 5xx responses are retried, up to 3 attempts with the same delivery ID.",
          security: [],
          parameters: [
            header("X-Comms-Hub-Signature-256", "sha256=<hex>"), header("X-Comms-Hub-Event", "Event type."),
            header("X-Comms-Hub-Delivery", "Delivery ID."),
            header("X-Comms-Hub-Timestamp", "Event time in epoch milliseconds."),
          ],
          requestBody: body(ref("WebhookPayload")),
          responses: { "2XX": { description: "Accepted." } },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer" },
        cloudflareAccess: { type: "apiKey", in: "header", name: "Cf-Access-Jwt-Assertion" },
        tailscaleLogin: { type: "apiKey", in: "header", name: "Tailscale-User-Login" },
        edgeToken: { type: "apiKey", in: "header", name: "X-Comms-Edge-Token" },
        inboundWebhookSecret: { type: "apiKey", in: "header", name: "X-Comms-Webhook-Secret" },
      },
      schemas: SCHEMAS,
    },
  };
}
