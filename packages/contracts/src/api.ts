import type { AdapterHealth, AttachmentDownloadContext, InboundEvent } from "./adapter.ts";
import type {
  ChannelId,
  ClientRoute,
  CommsAttachment,
  CommsContact,
  CommsMessage,
  CommsThread,
  ContactIdentity,
  ContactRole,
  DecisionAction,
  DecisionActionInput,
  NoiseKind,
  ThreadDecision,
} from "./msgschema.ts";
import type { OutboxRecord, StyleFinding } from "./policy.ts";

export interface ListThreadsQuery {
  readonly channel?: ChannelId;
  readonly clientId?: string;
  readonly decisionAction?: DecisionActionInput;
  readonly needsReply?: boolean;
  /** Only chats triage says the owner must act on, a subset of `needsReply`. */
  readonly needsYou?: boolean;
  readonly unreadOnly?: boolean;
  readonly includeSnoozed?: boolean;
  readonly excludeNoise?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface ListThreadsResponse {
  readonly threads: readonly CommsThread[];
  readonly nextCursor: string | null;
  readonly clients: readonly ClientRoute[];
  readonly totalUnread: number;
  readonly totalNeedsReply: number;
  readonly totalNeedsYou?: number;
  readonly noiseCount?: number;
}

export interface ThreadMessagesResponse {
  readonly thread: CommsThread;
  readonly messages: readonly CommsMessage[];
  readonly pendingOutbox: readonly OutboxRecord[];
  readonly deliveryFailures?: readonly OutboxRecord[];
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly more: string | null;
}

export interface SearchQuery {
  readonly q: string;
  readonly channel?: ChannelId;
  readonly clientId?: string;
  readonly limit?: number;
}

export interface SearchHit {
  readonly message: CommsMessage;
  readonly threadTitle: string;
  readonly clientId: string;
  readonly snippet: string;
}

export interface SearchResponse {
  readonly query: string;
  readonly hits: readonly SearchHit[];
}

export type HealthResponse = HubHealthResponse;

export interface HubHealthResponse {
  readonly features?: {
    callsEnabled?: boolean;
    ttsEnabled: boolean;
    sttEnabled: boolean;
    rewriterEnabled: boolean;
    voicePresets: Array<{ id: string; label: string; supportsExpressive: boolean }>;
  };
  readonly ok: boolean;
  readonly version: string;
  readonly now: number;
  readonly dbMode: "sqlite";
  readonly macEdgeConnected: boolean;
  readonly macEdgeLastSeenAt: number | null;
  readonly channels: readonly AdapterHealth[];
}

export interface ContactsResponse {
  readonly contacts: readonly CommsContact[];
}

export interface ContactLatestThreadResponse {
  readonly thread: CommsThread | null;
}

export interface ReactMessageRequest { readonly emoji: string; readonly remove?: boolean }
export interface ReactMessageResponse { readonly ok: boolean; readonly message: CommsMessage }
export interface EditMessageRequest { readonly text: string }
export interface EditMessageResponse { readonly ok: boolean; readonly message: CommsMessage }
export interface DeleteMessageResponse { readonly ok: boolean; readonly message: CommsMessage }
export interface SyncNowRequest { readonly channel?: ChannelId }
export interface SyncNowResponse {
  readonly ok: true;
  readonly ingested: Readonly<Record<string, number>>;
  /** Channels that exceeded the per-channel time limit. Their sync keeps running in the background. */
  readonly timedOut?: readonly ChannelId[];
}
export interface BackfillRequest {
  readonly channels?: readonly ChannelId[];
  readonly humanOnly?: boolean;
  readonly maxThreads?: number;
  readonly maxPagesPerThread?: number;
  readonly pageSize?: number;
  readonly concurrency?: number;
  readonly accountIds?: readonly string[];
  readonly query?: string;
}
export interface ChannelBackfillSummary {
  readonly channel: ChannelId;
  readonly ingested: number;
  readonly threadsProcessed: number;
  readonly threadsSkipped: number;
  readonly durationMs: number;
  readonly error: string | null;
}
export interface BackfillResponse {
  readonly ok: true;
  readonly results: readonly ChannelBackfillSummary[];
}
export interface AttachmentUploadRequest {
  readonly name: string;
  readonly mime: string;
  readonly bytesBase64: string;
  readonly messageId?: string;
}

export interface AttachmentUploadResponse {
  readonly attachment: CommsAttachment;
}

export interface UpdateThreadStateRequest {
  readonly unreadCount?: number;
  readonly snoozedUntil?: number | null;
  readonly clientId?: string;
  readonly muted?: boolean;
  readonly labels?: readonly string[];
  readonly noiseKind?: NoiseKind | null;
  readonly clearManualOverride?: boolean;
}

export interface MarkReadRequest {
  /** The newest message from someone else that a person has on screen. Channels with `readReceipts` tell them. */
  readonly seenMessageId?: string;
}

export interface MarkReadResponse {
  readonly thread: CommsThread;
  readonly readReceiptSent?: boolean;
}

export interface UpsertContactRequest {
  /** When editing from a snapshot, reject stale writes and identity transfers. Null creates only. */
  readonly expectedUpdatedAt?: number | null;
  readonly id?: string;
  readonly displayName: string;
  readonly clientId?: string | null;
  readonly clientIds?: readonly string[];
  readonly role?: ContactRole | null;
  readonly roleTitle?: string | null;
  readonly doNotContact?: boolean;
  readonly vipHold?: boolean;
  readonly identities: readonly ContactIdentity[];
}

export interface RoutingRule {
  readonly channel?: ChannelId;
  readonly accountId?: string;
  readonly handle?: string;
  readonly handlePattern?: string;
  readonly domain?: string;
  readonly titlePattern?: string;
  readonly externalThreadId?: string;
  readonly priority?: number;
}

export interface UpsertClientRequest extends ClientRoute {
  readonly rules: readonly RoutingRule[];
}

export interface OrganizeSettings {
  readonly clients: readonly UpsertClientRequest[];
  readonly mutedHandles: readonly string[];
}

export interface OrganizeRequest extends Partial<OrganizeSettings> {
  readonly force?: boolean;
  readonly contacts?: readonly UpsertContactRequest[];
  readonly selfHandles?: readonly string[];
}

export interface OrganizeResponse {
  readonly ok: true;
  readonly threadsProcessed: number;
  readonly clientsUpdated: number;
  readonly titlesUpdated: number;
  readonly noiseMarked: number;
  readonly noiseCleared: number;
  readonly labelsUpdated: number;
  readonly byClient: Readonly<Record<string, number>>;
  readonly byNoiseKind: Readonly<Record<string, number>>;
}

export interface EdgeSyncedContact {
  readonly externalId: string;
  readonly displayName: string;
  readonly phones: readonly string[];
  readonly emails: readonly string[];
}

export interface EdgeContactsSyncRequest {
  readonly edgeId: string;
  readonly contacts: readonly EdgeSyncedContact[];
}

export interface EdgeContactsSyncResponse {
  readonly ok: true;
  readonly synced: number;
  readonly identities: number;
  readonly threadsUpdated: number;
}

export interface EdgeInboundBatch {
  readonly edgeId: string;
  readonly channels: readonly AdapterHealth[];
  readonly events: readonly InboundEvent[];
  /**
   * `"live"` (default) runs decisions, transcription and SSE per event.
   * `"backfill"` stores history only, in small chunks that yield to the event loop.
   */
  readonly mode?: "live" | "backfill";
}

export interface EdgePullItem {
  readonly draftId: string;
  readonly clientRequestId: string;
  readonly channel: ChannelId;
  readonly accountId: string;
  readonly externalThreadId: string;
  readonly text: string;
  readonly subject?: string | null;
  readonly replyToExternalId?: string | null;
  readonly isGroup: boolean;
  readonly voiceNote?: boolean;
  /** Files to send with it. The worker reads each from `GET /api/edge/attachments/{id}`. */
  readonly attachments?: readonly { readonly id: string; readonly name: string; readonly mime: string }[];
}

/** A file someone opened. The worker answers with `POST /api/edge/attachments/{id}`. */
export interface EdgeAttachmentRequest extends AttachmentDownloadContext {
  readonly id: string;
  readonly channel: ChannelId;
  readonly accountId: string;
  readonly externalId: string;
  readonly name: string | null;
  readonly mime: string | null;
}

export interface EdgePullResponse {
  readonly items: readonly EdgePullItem[];
  readonly attachmentRequests?: readonly EdgeAttachmentRequest[];
}

/** Names the files still waiting, so the worker can go on without polling again. */
export interface EdgeAnswerAttachmentResponse {
  readonly ok: true;
  readonly attachmentRequests: readonly EdgeAttachmentRequest[];
}

export interface EdgeAckRequest {
  readonly edgeId: string;
  readonly draftId: string;
  readonly outcome: "sent" | "uncertain" | "failed_before_send";
  readonly externalMessageId?: string | null;
  readonly error?: string | null;
  readonly ts?: number;
}

export type CommsHubEvent =
  | {
      readonly seq: number;
      readonly ts: number;
      readonly kind: "hello";
      readonly generationId?: string;
      readonly replayFloor?: number;
      readonly version: string;
    }
  | {
      readonly seq: number;
      readonly ts: number;
      readonly kind: "heartbeat";
    }
  | {
      readonly seq: number;
      readonly ts: number;
      readonly kind: "message.created";
      readonly thread: CommsThread;
      readonly message: CommsMessage;
    }
  | {
      readonly seq: number;
      readonly ts: number;
      readonly kind: "message.updated";
      readonly threadId: string;
      readonly message: CommsMessage;
    }
  | {
      readonly seq: number;
      readonly ts: number;
      readonly kind: "thread.updated";
      readonly thread: CommsThread;
    }
  | {
      readonly seq: number;
      readonly ts: number;
      readonly kind: "outbox.updated";
      readonly outbox: OutboxRecord;
    }
  | {
      readonly seq: number;
      readonly ts: number;
      readonly kind: "draft.prepared";
      readonly thread: CommsThread;
      readonly outbox: OutboxRecord;
    }
  | {
      readonly seq: number;
      readonly ts: number;
      readonly kind: "channel.health";
      readonly health: AdapterHealth;
    }
  | {
      readonly seq: number;
      readonly ts: number;
      readonly kind: "decision.updated";
      readonly threadId: string;
      readonly decision: ThreadDecision;
    };

export interface DecisionFeedbackRequest {
  readonly actualAction: DecisionActionInput;
  readonly note?: string | null;
  readonly source?: string;
  readonly snoozeUntil?: number | null;
  readonly applyToThread?: boolean;
}

export interface DecisionFeedbackRecord {
  readonly id: string;
  readonly threadId: string;
  readonly messageId: string | null;
  readonly predictedAction: DecisionAction | null;
  readonly actualAction: DecisionAction;
  readonly source: string;
  readonly note: string | null;
  readonly createdAt: number;
}

export interface DecisionFeedbackResponse {
  readonly ok: true;
  readonly feedback: DecisionFeedbackRecord;
  readonly decision: ThreadDecision;
  readonly thread: CommsThread;
}

export interface RecomputeDecisionsRequest {
  readonly channel?: ChannelId;
  readonly limit?: number;
  readonly onlyUnscored?: boolean;
  readonly runModel?: boolean;
  readonly includeNoise?: boolean;
}

export interface RecomputeDecisionsResponse {
  readonly ok: true;
  readonly evaluated: number;
  readonly modelScored: number;
  readonly deterministicOnly: number;
  readonly errors: number;
  readonly byAction: Readonly<Record<string, number>>;
}

export interface DecisionStatsResponse {
  readonly ok: true;
  readonly totalDecisions: number;
  readonly byAction: Readonly<Record<string, number>>;
  readonly byTier: Readonly<Record<string, number>>;
  readonly feedbackCount: number;
  readonly feedbackOverrides: number;
  readonly agreementRate: number | null;
}

export interface ListProfilesResponse {
  readonly profiles: Array<{
    id: string;
    name: string;
    description?: string;
    channels: string[];
    isDefault?: boolean;
    hasRewriter?: boolean;
  }>;
}

export interface RewriteMessageRequest {
  readonly threadId: string;
  readonly text: string;
  readonly profileId?: string;
  readonly instruction?: string;
}

export interface RewriteMessageResponse {
  readonly ok: boolean;
  readonly profileId: string;
  readonly rewrittenText: string;
  readonly usedLlm: boolean;
  readonly styleFindings: StyleFinding[];
}

export const THREAD_ACTIONS = [
  "archive", "trash", "mark_unread", "add_label", "remove_label", "save_native_draft", "forward_draft", "resolve", "set_status",
] as const;

export interface ThreadActionRequest {
  readonly action: typeof THREAD_ACTIONS[number];
  readonly status?: string;
  readonly label?: string;
  readonly subject?: string;
  readonly text?: string;
  readonly to?: string[];
  readonly replyToId?: string;
}

export interface ThreadActionResponse {
  readonly ok: boolean;
  readonly action: string;
  readonly threadId: string;
  readonly externalDraftId?: string;
  readonly applied?: Record<string, unknown>;
}

export interface DigestQuery {
  hours?: number;
  channels?: string;
  since?: number;
  includeGroups?: boolean;
  includeAnswered?: boolean;
  limit?: number;
}

export interface DigestItem {
  hubThreadId: string;
  channel: ChannelId;
  subchannel: "dm" | "group" | "channel" | "thread" | "email" | "room";
  workspace: string | null;
  account: string | null;
  target: string;
  label: string;
  sender: string;
  clientId: string;
  project: string | null;
  ts: number;
  text: string;
  unreadCount: number;
  isGroup: boolean;
  isMention: boolean;
  category: "direct" | "group" | "alert";
  decision?: ThreadDecision | null;
  needsReply: boolean;
  money: boolean;
  dnc: boolean;
}

export interface DigestResponse {
  generatedAt: number;
  windowHours: number;
  channels: Record<string, {
    status: "connected" | "degraded" | "error" | "disconnected";
    lastSyncAt: number | null;
    checked: number;
    stale: boolean;
    error: string | null;
    accounts: string[];
  }>;
  items: DigestItem[];
  alerts: DigestItem[];
  groups: DigestItem[];
  groupCount: number;
  skipped: { automated: number; quiet_rooms: number };
}

export const WEBHOOK_EVENT_TYPES = [
  "message.received", "message.sent", "message.updated", "thread.updated",
  "decision.updated", "channel.status", "outbox.updated",
] as const;

export type WebhookEventType = typeof WEBHOOK_EVENT_TYPES[number];
export type WebhookEventFilter = "*" | WebhookEventType;

export const WEBHOOK_FILTER_LISTS = [
  "channels", "accountIds", "clientIds", "threadIds", "senderIds", "keywords",
] as const;
export const WEBHOOK_FILTER_FLAGS = ["isGroup", "hasAttachments"] as const;

/** All supplied fields must match. Lists match any entry. An empty object clears filters. */
export type WebhookFilters =
  Partial<Record<typeof WEBHOOK_FILTER_LISTS[number], readonly string[]>> &
  Partial<Record<typeof WEBHOOK_FILTER_FLAGS[number], boolean>>;

export interface WebhookOptions {
  readonly filters?: WebhookFilters;
  /** New subscriptions default to metadata. Metadata contains only routing IDs. */
  readonly payloadMode?: "metadata" | "full";
}

export interface ReceiptQuery {
  /** Omit to take a checkpoint without reading earlier messages. */
  readonly after?: number;
  readonly channel?: string;
  readonly limit?: number;
}

export interface InboundReceipt {
  readonly seq: number;
  readonly channel: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly receivedAt: number;
}

export interface ReceiptsResponse {
  readonly cursor: number;
  readonly hasMore: boolean;
  readonly receipts: readonly InboundReceipt[];
}

export interface WebhookHealth {
  readonly consecutiveFailures: number;
  readonly lastSuccessAt: number | null;
  readonly lastFailureAt: number | null;
  readonly deadLetterCount: number;
}

export interface ReplayWebhookResponse { readonly ok: true; readonly deliveryId: string }

export interface OutboundWebhook extends WebhookOptions {
  readonly health?: WebhookHealth;
  readonly id: string;
  readonly url: string;
  readonly events: readonly WebhookEventFilter[];
  readonly enabled: boolean;
  readonly description: string | null;
  readonly hasSecret: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CreateWebhookRequest extends WebhookOptions {
  readonly url: string;
  /** Defaults to `["*"]`. */
  readonly events?: readonly WebhookEventFilter[];
  /** Generated when omitted. */
  readonly secret?: string;
  readonly enabled?: boolean;
  readonly description?: string | null;
}

export interface CreateWebhookResponse {
  readonly webhook: OutboundWebhook;
  /** Shown only here. Later reads return `hasSecret` instead. */
  readonly secret: string;
}

export interface UpdateWebhookRequest extends WebhookOptions {
  readonly url?: string;
  readonly events?: readonly WebhookEventFilter[];
  readonly secret?: string;
  readonly enabled?: boolean;
  readonly description?: string | null;
}

export interface ListWebhooksResponse { readonly supportsFilters?: boolean; readonly webhooks: readonly OutboundWebhook[] }
export interface WebhookResponse { readonly webhook: OutboundWebhook }
export interface DeleteWebhookResponse { readonly ok: true; readonly id: string }

export interface WebhookDelivery {
  readonly replayable?: boolean;
  readonly id: string;
  readonly webhookId: string;
  readonly eventType: WebhookEventType | "webhook.test";
  readonly statusCode: number | null;
  readonly ok: boolean;
  readonly attempts: number;
  readonly error: string | null;
  readonly deliveredAt: number;
  readonly durationMs: number;
}

export interface TestWebhookResponse { readonly ok: boolean; readonly delivery: WebhookDelivery }
export interface WebhookDeliveriesResponse { readonly deliveries: readonly WebhookDelivery[] }

/** JSON body of every webhook POST. `X-Comms-Hub-Signature-256` is the HMAC-SHA256 of its raw bytes. */
export interface WebhookPayload {
  readonly id: string;
  readonly type: WebhookEventType | "webhook.test";
  readonly timestamp: number;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface OpenApiDocument {
  readonly openapi: "3.1.0";
  readonly info: { readonly title: string; readonly version: string; readonly description?: string };
  readonly paths: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly components: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly [key: string]: unknown;
}

/** Zero-token card actions authorized by signed action descriptors (`v1.<payload>.<hmac>`). */
export const CARD_ACTIONS = [
  "skip", "mute_sender", "unmute_sender", "mark_handled", "snooze", "draft_reply", "check_calendar", "send",
] as const;
export type CardAction = typeof CARD_ACTIONS[number];

export interface SignActionsRequest {
  readonly cardId: string;
  readonly ttlSeconds?: number;
  readonly items: readonly {
    readonly action: CardAction;
    readonly receiptId: string;
    readonly threadId?: string | null;
  }[];
}

export interface SignedActionDescriptor {
  readonly action: CardAction;
  readonly receiptId: string;
  readonly threadId: string | null;
  readonly cardId: string;
  readonly actionId: string;
  readonly expiresAt: number;
  readonly descriptor: string;
}

export interface SignActionsResponse {
  readonly ok: true;
  readonly descriptors: readonly SignedActionDescriptor[];
}

export interface ExecuteActionRequest {
  readonly action: CardAction;
  readonly descriptor: string;
  readonly idempotencyKey?: string;
  /** Snooze end: epoch milliseconds or an ISO-8601 string. Required for `snooze`. */
  readonly snoozeUntil?: number | string;
  readonly cardId?: string;
}

export interface ExecuteActionResponse {
  readonly ok: true;
  readonly action: CardAction;
  readonly receiptId: string;
  readonly threadId: string | null;
  readonly idempotent: boolean;
  readonly snoozedUntil?: number;
  readonly mutedHandle?: string;
  readonly undoDescriptor?: string;
}

export interface ExecuteActionBatchRequest {
  readonly items: readonly ExecuteActionRequest[];
}

export type ExecuteActionBatchResult =
  | ({ readonly index: number } & ExecuteActionResponse)
  | { readonly index: number; readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

export interface ExecuteActionBatchResponse {
  readonly ok: true;
  readonly results: readonly ExecuteActionBatchResult[];
}
