import { createCallsIntegration } from "../calls/integration.ts";
import { ATTACHMENT_FAILURES, MAX_MESSAGE_FILES, THREAD_ACTIONS, getChannelMeta } from "@comms-hub/contracts";
import { createVoiceProviders, resolveVoiceId, type TtsProvider, type SttProvider } from "@comms-hub/voice";
import { DraftRewriter, loadProfiles, type VoiceProfile } from "@comms-hub/style";
import { createHash, randomUUID } from "node:crypto";
import type {
  ReactMessageRequest, ReactMessageResponse, EditMessageRequest, EditMessageResponse,
  DeleteMessageResponse, SyncNowRequest, SyncNowResponse,
  BackfillRequest, BackfillResponse, ChannelBackfillSummary,
  MarkReadResponse, DecisionFeedbackRequest, DecisionFeedbackResponse, DecisionStatsResponse,
  RecomputeDecisionsRequest, RecomputeDecisionsResponse,
  AdapterDisplayMeta,
  AdapterHealth,
  AdapterReactionResult,
  AdapterTransport,
  AdapterWebhookRequest,
  CommsMessage,
  CommsReaction,
  ListProfilesResponse,
  ReplyMode,
  RewriteMessageRequest,
  RewriteMessageResponse,
  StyleFinding,
  ThreadActionRequest,
  ThreadActionResponse,
  AdapterSendRequest,
  AdapterSendResult,
  OutgoingFiles,
  AttachmentFailure,
  EdgeAnswerAttachmentResponse,
  ChannelAdapter,
  ChannelId,
  CommsAttachment,
  CommsContact,
  CommsThread,
  ContactLatestThreadResponse,
  ContactsResponse,
  EdgeAckRequest,
  EdgeContactsSyncRequest,
  EdgeContactsSyncResponse,
  EdgeInboundBatch,
  EdgePullResponse,
  HubHealthResponse,
  InboundEvent,
  InboundThreadUpsert,
  ListThreadsQuery,
  ListThreadsResponse,
  NewChatOption,
  NewChatOptionsResponse,
  OrganizeResponse,
  OutboxRecord,
  OutboxTargetHost,
  PrepareMessageRequest,
  PrepareMessageResponse,
  PrepareNewChatRequest,
  PrepareNewChatResponse,
  SearchQuery,
  SearchResponse,
  SendMessageRequest,
  SendMessageResponse,
  ThreadMessagesResponse,
  UpdateThreadStateRequest,
} from "@comms-hub/contracts";
import { MatrixAdapter, assertAdapterCapabilities } from "@comms-hub/adapter-sdk";
import { ADAPTER_TRANSPORTS, isReservedEdgeId, type ChannelConfig, type ClientConfig, type CommsHubConfig } from "../config.ts";
import { HubError } from "../errors.ts";
import { QueueService } from "../queue/service.ts";
import { ActionService } from "../actions/service.ts";
import { resolveActionSecret } from "../actions/descriptor.ts";
import { EventBroker } from "../events/broker.ts";
import { EdgeFileRequests, edgeFileError } from "../media/edgeFiles.ts";
import { TranscriptionQueue } from "../media/transcriptionQueue.ts";
import { MediaStore, type LoadedAttachment, type SaveAttachmentInput } from "../media/store.ts";
import {
  PolicyGate,
  computeDupKey,
  computeTextHash,
  safeEqualHex,
  type ExtraPolicyCheck,
} from "../policy/gate.ts";
import {
  SqliteStore,
  type DraftOptions,
  type GateAuditEntry,
  type InternalOutboxRecord,
  type StoredAttachmentRecord,
  type UpsertContactInput,
  isSameAddress,
  isSameReaction,
} from "../store/sqliteStore.ts";
import { DecisionEngine } from "../decision/engine.ts";
import type { DecisionModelProvider } from "../decision/classifierModel.ts";
import { WebhookDispatcher, type WebhookDispatcherOptions } from "../webhooks/dispatcher.ts";
import { buildDigest } from "./digest.ts";
import { noFirstMessageReason, parseNewChatAddress, sendingAccounts } from "./newChat.ts";
import type { DigestQuery } from "@comms-hub/contracts";

/** Where a person's new reaction replaces the one they had on that message. */
const ONE_REACTION_CHANNELS: ReadonlySet<string> = new Set(["whatsapp", "imessage"]);

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAC_EDGE_TTL_MS = 60_000;
const EDGE_BACKFILL_CHUNK = 25;
const MAX_EARLY_CONFIRMATIONS = 1000;
const yieldToEventLoop = (): Promise<void> => new Promise<void>(resolve => setImmediate(resolve));

const CUSTOM_EDGE_PREFIX = "edge:";
const FAST_FOLLOW_UP_MS = 1500;
const MIN_POLL_GAP_MS = 250;
const EMAILS_READ_AT_ONCE = 5;
const EMAIL_READ_ATTEMPTS = 3;
const SHARED_EMAIL_RETRY_MS = 60_000;
/** The last sync can have missed an email from just before it, because Gmail lists a change a little after its date. */
const NEW_EMAIL_MS = 5 * 60_000;
const SYNC_NOW_TIMEOUT_MS = 25_000;

interface RealtimeAdapter {
  startRealtime?: (onEvents: (events: InboundEvent[]) => Promise<void>, store?: {
    get(key: string): string | null;
    set(key: string, value: string): void;
  }) => () => void;
}

interface SyncCounts {
  readonly ingested: number;
  /** Messages stored for the first time, unlike `ingested`, which also counts repeats. */
  readonly created: number;
}

/**
 * The edge worker id for a channel served by a custom remote edge worker, or null.
 * Upwork and Mac-affinity channels keep the built-in `upwork-edge` and `mac-edge` routes.
 */
export function customEdgeIdFor(channel: ChannelId, chCfg: ChannelConfig | undefined): string | null {
  if (!chCfg?.enabled || chCfg.mode !== "edge" || channel === "upwork" || chCfg.hostAffinity === "mac") return null;
  const edgeId = typeof chCfg.edgeId === "string" && chCfg.edgeId.trim() ? chCfg.edgeId.trim() : channel;
  return isReservedEdgeId(edgeId) ? null : edgeId;
}

const MODE_TRANSPORTS: Readonly<Record<string, AdapterTransport>> = {
  edge: "edge", webhook: "webhook", "http-bridge": "http-bridge", matrix: "matrix-bridge", plugin: "plugin",
};

function validRecipients(list: unknown): list is string[] {
  return Array.isArray(list) && list.every(s => typeof s === "string" && s.trim() && !/[\r\n]/.test(s));
}

const ALSO_HOLDS_OTHERS = "This chat also lists someone else. Open it to check who is in it";

function closedOption(channel: ChannelId, reason: string, address: string | null = null): NewChatOption {
  return { channel, available: false, reason, address, accountId: null };
}

function toPublicOutbox(rec: InternalOutboxRecord): OutboxRecord {
  return {
    draftId: rec.draftId,
    clientRequestId: rec.clientRequestId,
    threadId: rec.threadId,
    channel: rec.channel,
    targetHost: rec.targetHost,
    state: rec.state,
    text: rec.text,
    textHash: rec.textHash,
    externalMessageId: rec.externalMessageId,
    error: rec.error,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    kind: rec.kind,
    subject: rec.subject,
    cc: rec.cc,
    attachmentIds: rec.attachmentIds,
    ...(rec.replyMode && { replyMode: rec.replyMode }),
    source: rec.source,
    verdict: rec.verdict,
    expiresAt: rec.expiresAt,
    ...(rec.newChatTo && { newChatTo: rec.newChatTo }),
  };
}

export interface CommsHubOptions {
  readonly tts?: TtsProvider;
  readonly stt?: SttProvider;
  readonly env?: NodeJS.ProcessEnv;
  readonly config: CommsHubConfig;
  readonly store?: SqliteStore;
  readonly broker?: EventBroker;
  readonly media?: MediaStore;
  readonly gate?: PolicyGate;
  readonly extraPolicyChecks?: readonly ExtraPolicyCheck[];
  readonly decisionProvider?: DecisionModelProvider;
  readonly fetchImpl?: typeof fetch;
  readonly nowFn?: () => number;
  readonly webhooks?: Pick<WebhookDispatcherOptions, "allowPrivateUrls" | "fetchImpl" | "timeoutMs" | "retryBaseMs">;
  readonly syncTimeoutMs?: number;
}

const confirmationKey = (
  channel: ChannelId, accountId: string, externalThreadId: string, externalMessageId: string,
): string => `${channel}\n${accountId}\n${externalThreadId}\n${externalMessageId}`;

function megabytes(bytes: number): number {
  return Math.round(bytes / 1024 / 1024 * 10) / 10;
}

function toAttachment(rec: StoredAttachmentRecord): CommsAttachment {
  const { id, externalId, name, mime, size, transcript, transcriptStatus } = rec;
  return {
    id, externalId, name, mime, size, transcript, transcriptStatus, url: `/api/attachments/${encodeURIComponent(id)}`,
  };
}

export class CommsHub {
  readonly config: CommsHubConfig;
  readonly store: SqliteStore;
  readonly queue: QueueService;
  readonly broker: EventBroker;
  readonly actions: ActionService;
  readonly media: MediaStore;
  readonly calls: ReturnType<typeof createCallsIntegration>;
  readonly gate: PolicyGate;
  readonly decisions: DecisionEngine;
  readonly webhooks: WebhookDispatcher;

  private readonly tts?: TtsProvider;
  private readonly stt?: SttProvider;
  private readonly env: NodeJS.ProcessEnv;
  private readonly rewriter: DraftRewriter;
  private readonly profiles: VoiceProfile[];
  private readonly transcriptions?: TranscriptionQueue;
  private readonly pendingSends = new Set<Promise<SendMessageResponse>>();
  /** Confirmations that came while a send was running. Its result may not be saved yet. */
  private readonly earlyConfirmations = new Set<string>();
  private refusesSends = false;
  private readonly adapters = new Map<ChannelId, ChannelAdapter>();
  private readonly pollTimers = new Map<ChannelId, ReturnType<typeof setTimeout>>();
  private readonly realtimeStops: (() => void)[] = [];
  private readonly syncTimeoutMs: number;
  private readonly syncingChannels = new Set<ChannelId>();
  private unreadableEmail: ReadonlySet<string> = new Set();
  readonly nowFn: () => number;
  private macEdgeLastSeenAt: number | null = null;
  private readonly macFiles = new EdgeFileRequests();
  private started = false;
  private readonly edgeIdByChannel = new Map<ChannelId, string>();

  constructor(opts: CommsHubOptions) {
    this.config = opts.config;
    this.env = opts.env ?? process.env;
    const providers = createVoiceProviders(opts.config.voice ?? {}, this.env, opts.fetchImpl);
    this.tts = opts.tts ?? providers.tts;
    this.stt = opts.stt ?? providers.stt;
    this.profiles = loadProfiles(this.config.style?.profilesDir);
    this.resolveProfile();
    this.rewriter = new DraftRewriter(this.config.style?.rewriter, this.env, opts.fetchImpl);
    this.nowFn = opts.nowFn ?? (() => Date.now());
    for (const [channel, chCfg] of Object.entries(this.config.channels)) {
      const edgeId = customEdgeIdFor(channel, chCfg);
      if (edgeId) this.edgeIdByChannel.set(channel, edgeId);
    }
    this.store = opts.store ?? new SqliteStore(opts.config.server.dbPath);
    this.queue = new QueueService(this.store, this.nowFn);
    const derivedSelfHandles: string[] = [...(opts.config.selfHandles ?? [])];
    const gmailAccounts = opts.config.channels.gmail?.accounts;
    if (Array.isArray(gmailAccounts)) {
      for (const acc of gmailAccounts) {
        if (acc && typeof acc === "object" && "email" in acc && typeof acc.email === "string") {
          derivedSelfHandles.push(acc.email);
        }
      }
    }
    this.store.setSelfHandles(derivedSelfHandles);
    this.store.setClassification(opts.config.classification);
    if (opts.config.mutedHandles?.length) {
      this.store.setMutedHandles(opts.config.mutedHandles);
    }
    this.store.syncClientsFromConfig(opts.config.clients);
    this.store.seedContractorPeople(opts.config.contractorAccess.people, this.nowFn());
    const both = this.store.listContractorPeople().find(({ email }) => opts.config.auth.tailscaleAllowedLogins.includes(email));
    if (both && opts.config.contractorAccess.enabled) {
      throw new Error(`Invalid config: ${both.email} is a contractor's email, and auth.tailscaleAllowedLogins would give it full access`);
    }
    this.broker = opts.broker ?? new EventBroker();
    this.actions = new ActionService({
      store: this.store,
      nowFn: this.nowFn,
      secret: () => resolveActionSecret({
        actionSecret: this.config.auth.actionSecret,
        hubToken: this.config.auth.bearerToken,
      }),
      onThreadUpdated: (thread, action) =>
        this.broker.publish({
          kind: "thread.updated",
          thread: action === "unmute_sender" ? this.retriageUnhidden(thread) : thread,
        }),
    });
    this.media =
      opts.media ??
      new MediaStore({
        mediaDir: opts.config.server.mediaDir,
        config: opts.config.media,
        store: this.store,
        fetchImpl: opts.fetchImpl,
        stt: this.stt ?? (opts.config.voice?.stt ? null : undefined),
      });
    if (this.stt) this.transcriptions = new TranscriptionQueue({
      ...opts.config.media, store: this.store, media: this.media, stt: this.stt,
      broker: this.broker, adapter: channel => this.adapters.get(channel),
    });
    this.gate =
      opts.gate ??
      new PolicyGate({
        config: opts.config,
        store: this.store,
        extraChecks: opts.extraPolicyChecks,
        nowFn: this.nowFn,
      });
    this.decisions = new DecisionEngine({
      config: opts.config,
      store: this.store,
      broker: this.broker,
      provider: opts.decisionProvider,
      env: this.env,
      fetchImpl: opts.fetchImpl,
      nowFn: this.nowFn,
    });
    this.retriageOvertaken(this.store.repairDraftSummaries());
    this.syncTimeoutMs = opts.syncTimeoutMs ?? SYNC_NOW_TIMEOUT_MS;
    this.webhooks = new WebhookDispatcher({
      store: this.store,
      broker: this.broker,
      allowPrivateUrls: this.config.webhooks.allowPrivateUrls,
      allowedPrivateUrls: this.config.webhooks.allowedPrivateUrls ?? [],
      fetchImpl: opts.fetchImpl,
      nowFn: this.nowFn,
      ...opts.webhooks,
    });
    this.calls = createCallsIntegration(this, opts.fetchImpl);
  }

  registerAdapter(adapter: ChannelAdapter): void {
    const channel = adapter.manifest.id;
    this.adapters.set(channel, adapter);
    const calls = this.calls;
    if (calls && adapter instanceof MatrixAdapter) {
      adapter.onRtcNotification = async event => {
        try { await calls.service.handleMatrixEvent(event); }
        catch { console.error("comms-hub: could not process MatrixRTC notification"); }
      };
    }
    const chCfg = this.config.channels[channel];
    const previous = this.store.listChannelHealth().find(h => h.channel === channel);
    const pushOnly = Boolean(chCfg?.enabled) && chCfg?.mode === "webhook";
    const initialHealth: AdapterHealth = this.withChannelMeta({
      channel,
      hostAffinity: adapter.manifest.hostAffinity,
      status: pushOnly ? "connected" : chCfg?.enabled ? "degraded" : "paused",
      allowSends: Boolean(chCfg?.allowSends),
      allowGroupSends: Boolean(chCfg?.allowGroupSends),
      lastSyncAt: previous?.lastSyncAt ?? null,
      lastError: chCfg?.enabled && !pushOnly ? "Waiting for first sync" : null,
      queueDepth: this.store.countQueuedOutbox(channel),
      capabilities: adapter.manifest.capabilities,
    });
    this.store.upsertChannelHealth(initialHealth);
  }

  private withChannelMeta(health: AdapterHealth): AdapterHealth {
    const chCfg = this.config.channels[health.channel];
    const manifest = this.adapters.get(health.channel)?.manifest;
    const configName = typeof chCfg?.displayName === "string" && chCfg.displayName.trim()
      ? chCfg.displayName.trim() : undefined;
    const configTransport = ADAPTER_TRANSPORTS.includes(chCfg?.transport as AdapterTransport)
      ? chCfg?.transport : typeof chCfg?.mode === "string" ? MODE_TRANSPORTS[chCfg.mode] : undefined;
    const configMeta = chCfg?.displayMeta && typeof chCfg.displayMeta === "object"
      ? chCfg.displayMeta as AdapterDisplayMeta : undefined;
    const displayName = configName ?? health.displayName ?? manifest?.displayName;
    const transport = health.transport ?? manifest?.transport ?? configTransport;
    const displayMeta = configMeta ?? health.displayMeta ?? manifest?.displayMeta;
    return {
      ...health,
      ...(displayName ? { displayName } : {}),
      ...(transport ? { transport } : {}),
      ...(displayMeta ? { displayMeta } : {}),
    };
  }

  getAdapter(channel: ChannelId): ChannelAdapter | undefined {
    return this.adapters.get(channel);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.transcriptions?.wake();
    this.store.recoverInterruptedContractorDrafts(this.nowFn());
    for (const [channel, adapter] of this.adapters.entries()) {
      if (adapter.manifest.hostAffinity !== "cloud") continue;
      const chCfg = this.config.channels[channel];
      if (!chCfg?.enabled) continue;
      if (chCfg.mode === "webhook") {
        if (channel === "gmail") void this.keepSharedEmailRead();
        continue;
      }
      this.startRealtime(channel, adapter);
      void this.pollChannel(channel, Math.max(500, chCfg.pollIntervalMs ?? 5000));
    }
  }

  /** Without polls, shared email would stay hidden after a start or a failed read until someone writes. */
  private async keepSharedEmailRead(): Promise<void> {
    const adapter = this.adapters.get("gmail") as (ChannelAdapter & {
      renewWatches?: (cursor: string | null) => Promise<string | null>;
    }) | undefined;
    if (adapter?.renewWatches) {
      const before = this.store.getCursor("gmail", "default");
      const next = await adapter.renewWatches(before);
      if (!this.started) return;
      if (next && this.store.getCursor("gmail", "default") === before) {
        this.store.setCursor("gmail", "default", next);
        await this.recordPushHealth("gmail", adapter);
      }
    }
    await this.readSharedEmail().catch((error: unknown) => {
      if (this.started) console.error("comms-hub: could not look for shared email to read:", error);
    });
    if (!this.started) return;
    const timer = setTimeout(() => void this.keepSharedEmailRead(), SHARED_EMAIL_RETRY_MS);
    timer.unref();
    this.pollTimers.set("gmail", timer);
  }

  private async pollChannel(channel: ChannelId, intervalMs: number): Promise<void> {
    const startedAt = performance.now();
    const { created } = await this.runSync(channel).catch(() => ({ created: 0 }));
    if (!this.started) return;
    const target = created > 0 ? Math.min(intervalMs, FAST_FOLLOW_UP_MS) : intervalMs;
    const wait = Math.max(MIN_POLL_GAP_MS, target - (performance.now() - startedAt));
    const timer = setTimeout(() => void this.pollChannel(channel, intervalMs), wait);
    timer.unref();
    this.pollTimers.set(channel, timer);
  }

  private startRealtime(channel: ChannelId, adapter: ChannelAdapter & RealtimeAdapter): void {
    if (typeof adapter.startRealtime !== "function") return;
    try {
      const stop = adapter.startRealtime(async (events) => {
        for (const ev of events) {
          if (!this.started) return;
          if (ev.channel !== channel) {
            throw new HubError(400, "invalid_channel", "Realtime loop returned events for a different channel");
          }
          this.ingestInboundEvent({ ...ev, cursor: null });
        }
      }, {
        get: () => this.store.getCursor(channel, "default"),
        set: (_, value) => { if (this.started) this.store.setCursor(channel, "default", value); },
      });
      if (typeof stop === "function") this.realtimeStops.push(stop);
    } catch (err) {
      console.error(`comms-hub: realtime failed to start for ${channel}, polling continues:`, err);
    }
  }

  /** Refuses new sends and waits until each one in progress has its result saved, however long that takes. */
  async finishSends(): Promise<void> {
    this.refusesSends = true;
    await Promise.allSettled(this.pendingSends);
  }

  async stop(): Promise<void> {
    this.started = false;
    for (const stop of this.realtimeStops.splice(0)) {
      try {
        stop();
      } catch (err) {
        console.error("comms-hub: realtime loop failed to stop:", err);
      }
    }
    for (const timer of this.pollTimers.values()) {
      clearTimeout(timer);
    }
    this.pollTimers.clear();
    if (this.calls) {
      for (const adapter of this.adapters.values()) {
        if (adapter instanceof MatrixAdapter) adapter.onRtcNotification = undefined;
      }
      await this.calls.close();
    }
    this.macFiles.close();
    await this.transcriptions?.close();
    await this.decisions.drain();
    await this.webhooks.close();
    this.broker.clearSubscribers();
    this.store.close();
  }

  async syncChannel(channel: ChannelId): Promise<number> {
    return (await this.runSync(channel)).ingested;
  }

  private async runSync(channel: ChannelId): Promise<SyncCounts> {
    const adapter = this.adapters.get(channel);
    if (!adapter) {
      throw new HubError(404, "adapter_not_found", `No adapter registered for "${channel}"`);
    }
    if (this.syncingChannels.has(channel)) return { ingested: 0, created: 0 };
    this.syncingChannels.add(channel);
    const chCfg = this.config.channels[channel];
    let ingested = 0;
    let created = 0;
    const previous = this.store.listChannelHealth().find(h => h.channel === channel);

    try {
      const cursor = this.store.getCursor(channel, "default");
      let completedCursor: string | undefined;
      for await (const ev of adapter.syncSince(cursor)) {
        if (ev.cursor) completedCursor = ev.cursor;
        const result = this.ingestInboundEvent(ev.accountId === "default" ? { ...ev, cursor: null } : ev);
        ingested += 1;
        if (result.created) created += 1;
      }
      completedCursor = adapter.syncCursor ?? completedCursor;
      if (completedCursor) this.store.setCursor(channel, "default", completedCursor);
      const adapterHealth = await adapter.health();
      const mergedHealth: AdapterHealth = this.withChannelMeta({
        ...adapterHealth,
        allowSends: Boolean(chCfg?.allowSends),
        allowGroupSends: Boolean(chCfg?.allowGroupSends),
        lastSyncAt: this.nowFn(),
        lastError: adapterHealth.lastError,
        queueDepth: this.store.countQueuedOutbox(channel),
      });
      this.store.upsertChannelHealth(mergedHealth);
      this.broker.publish({ kind: "channel.health", health: mergedHealth });
      return { ingested, created };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const degraded: AdapterHealth = this.withChannelMeta({
        channel,
        hostAffinity: adapter.manifest.hostAffinity,
        status: "degraded",
        allowSends: Boolean(chCfg?.allowSends),
        allowGroupSends: Boolean(chCfg?.allowGroupSends),
        lastSyncAt: previous?.lastSyncAt ?? null,
        lastError: errMsg,
        details: previous?.details,
        queueDepth: this.store.countQueuedOutbox(channel),
        capabilities: adapter.manifest.capabilities,
      });
      this.store.upsertChannelHealth(degraded);
      this.broker.publish({ kind: "channel.health", health: degraded });
      return { ingested, created };
    } finally {
      // Also after a failure, because one Gmail account can fail while another works.
      if (channel === "gmail") await this.readSharedEmail();
      this.syncingChannels.delete(channel);
    }
  }

  async syncAll(): Promise<void> {
    await this.syncNow();
  }

  submitDecisionFeedback(
    threadId: string,
    req: DecisionFeedbackRequest,
  ): DecisionFeedbackResponse {
    return this.decisions.recordFeedback(threadId, req);
  }

  recomputeDecisions(req: RecomputeDecisionsRequest = {}): Promise<RecomputeDecisionsResponse> {
    return this.decisions.recompute(req);
  }

  getDecisionStats(): DecisionStatsResponse {
    return this.store.getDecisionStats();
  }

  async syncNow(req?: SyncNowRequest): Promise<SyncNowResponse> {
    const channels = req?.channel ? [req.channel] : [...this.adapters].filter(([channel, adapter]) => {
      const cfg = this.config.channels[channel];
      return adapter.manifest.hostAffinity === "cloud" && adapter.manifest.transport !== "webhook" &&
        cfg?.enabled && cfg.mode !== "webhook";
    }).map(([channel]) => channel);
    const timedOut: ChannelId[] = [];
    const counts = await Promise.all(channels.map(async (channel) => {
      const count = await this.syncWithTimeout(channel);
      if (count === null) timedOut.push(channel);
      return [channel, count ?? 0] as const;
    }));
    return { ok: true, ingested: Object.fromEntries(counts), ...(timedOut.length > 0 && { timedOut }) };
  }

  private async syncWithTimeout(channel: ChannelId): Promise<number | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.syncTimeoutMs);
    });
    try {
      return await Promise.race([this.syncChannel(channel), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async backfill(req: BackfillRequest = {}): Promise<BackfillResponse> {
    const requested = req.channels && req.channels.length > 0 ? new Set(req.channels) : null;
    const targets = [...this.adapters.entries()].filter(([channel, adapter]) => {
      if (requested && !requested.has(channel)) return false;
      const cfg = this.config.channels[channel];
      return Boolean(cfg?.enabled) && typeof adapter.backfill === "function";
    });

    const knownHumanHandles = new Set<string>();
    for (const h of this.config.selfHandles ?? []) {
      const clean = h.trim().toLowerCase();
      if (clean) knownHumanHandles.add(clean);
    }
    for (const contact of this.store.listContacts()) {
      if (contact.role === "vendor") continue;
      for (const ident of contact.identities) {
        const clean = ident.handle.trim().toLowerCase();
        if (clean) knownHumanHandles.add(clean);
      }
    }

    const results: ChannelBackfillSummary[] = [];
    for (const [channel, adapter] of targets) {
      const startedAt = this.nowFn();
      let ingested = 0;
      let threadsProcessed = 0;
      let threadsSkipped = 0;
      let error: string | null = null;
      const batch: InboundEvent[] = [];
      const touched = new Set<string>();

      const flush = (): void => {
        if (batch.length === 0) return;
        const items = batch.splice(0, batch.length);
        this.store.inTransaction(() => {
          for (const ev of items) {
            const res = this.store.ingestEvent({ ...ev, cursor: null });
            if (res.kind !== "noop") {
              ingested += 1;
              if (res.thread) touched.add(res.thread.id);
            }
          }
        });
      };

      try {
        for await (const ev of adapter.backfill!({
          humanOnly: req.humanOnly ?? true,
          maxThreads: req.maxThreads,
          maxPagesPerThread: req.maxPagesPerThread,
          pageSize: req.pageSize,
          concurrency: req.concurrency,
          accountIds: req.accountIds,
          query: req.query,
          knownHumanHandles,
          onProgress: (p) => {
            threadsProcessed = p.threadsProcessed;
            threadsSkipped = p.threadsSkipped;
          },
        })) {
          batch.push(ev);
          if (batch.length >= 100) {
            flush();
            await yieldToEventLoop();
          }
        }
        flush();
      } catch (err) {
        flush();
        error = err instanceof Error ? err.message : String(err);
      }
      this.retriageOvertaken(touched);

      results.push({
        channel,
        ingested,
        threadsProcessed,
        threadsSkipped,
        durationMs: Math.max(0, this.nowFn() - startedAt),
        error,
      });
    }

    return { ok: true, results };
  }

  private mutationTarget(messageId: string, action: "react" | "edit" | "delete") {
    const msg = this.store.getMessageById(messageId);
    if (!msg || msg.deleted) throw new HubError(404, "message_not_found", "Message unavailable");
    const thread = this.store.getThread(msg.threadId);
    if (!thread) throw new HubError(404, "thread_not_found", "Thread not found");
    if (action !== "react" && !msg.isFromMe) throw new HubError(403, "not_message_author", "Message belongs to another author");
    const cfg = this.config.channels[thread.channel];
    if (!cfg?.enabled) throw new HubError(403, "channel_disabled", "Channel disabled");
    if (!cfg.allowSends) throw new HubError(403, "sends_disabled", "Sends disabled");
    if (thread.isGroup && !cfg.allowGroupSends) throw new HubError(403, "group_sends_disabled", "Group sends disabled");
    const adapter = this.adapters.get(thread.channel);
    if (!adapter?.manifest.capabilities[action]) throw new HubError(501, "not_supported", "Mutation unavailable");
    return { msg, thread, adapter };
  }

  private async commitMutation(
    send: () => Promise<AdapterReactionResult>, save: (result: AdapterReactionResult) => CommsMessage | null,
  ) {
    const result = await send().catch((): AdapterReactionResult => ({ ok: false, error: "Adapter request failed" }));
    if (!result.ok) throw new HubError(502, "adapter_error", result.error ?? "Mutation failed");
    const message = save(result);
    if (!message) throw new HubError(404, "message_not_found", "Message unavailable");
    this.broker.publish({ kind: "message.updated", threadId: message.threadId, message });
    return { ok: true, message };
  }

  async reactMessage(messageId: string, req: ReactMessageRequest): Promise<ReactMessageResponse> {
    const typed = typeof req?.emoji === "string" ? req.emoji.trim() : "";
    if (!typed) throw new HubError(400, "invalid_request", "Emoji required");
    const { msg, thread, adapter } = this.mutationTarget(messageId, "react");
    if (!adapter.react) throw new HubError(501, "not_supported", "Reactions unavailable");
    const emoji = adapter.canonicalEmoji?.(typed) ?? typed;
    const remove = Boolean(req.remove);
    const mine: CommsReaction = { key: emoji, emoji, sender: "Me", senderId: "me", ts: this.nowFn() };
    const known = msg.reactions.find((r) => isSameReaction(r, mine));
    if (known && !remove) return { ok: true, message: msg };
    return this.commitMutation(
      () => adapter.react!(thread.externalId, msg.externalId, known?.key ?? emoji, {
        remove, accountId: thread.accountId, ...(known?.externalId && { externalReactionId: known.externalId }),
      }),
      ({ externalReactionId }) => this.store.updateMessageReaction(
        messageId, { ...mine, ...(externalReactionId && { externalId: externalReactionId }) }, remove,
        ONE_REACTION_CHANNELS.has(thread.channel)));
  }

  async editMessage(messageId: string, req: EditMessageRequest): Promise<EditMessageResponse> {
    const text = typeof req?.text === "string" ? req.text.trim() : "";
    if (!text) throw new HubError(400, "invalid_request", "Text required");
    const { msg, thread, adapter } = this.mutationTarget(messageId, "edit");
    if (!adapter.editMessage) throw new HubError(501, "not_supported", "Editing unavailable");
    const verdict = this.gate.evaluate({
      thread,
      text,
      phase: "send",
      source: "edit",
    });
    if (verdict.hardBlocked || !verdict.allow) {
      const reasons = verdict.findings
        .filter((f) => f.severity === "error" || f.severity === "confirm_required")
        .map((f) => f.message);
      throw new HubError(
        422,
        "policy_blocked",
        reasons.join("; ") || "Edited message blocked by outbound policy gate",
        { verdict },
      );
    }
    return this.commitMutation(
      () => adapter.editMessage!(thread.externalId, msg.externalId, text, { accountId: thread.accountId }),
      () => this.store.applyMessageEdit(messageId, text, this.nowFn()));
  }

  async deleteMessage(messageId: string): Promise<DeleteMessageResponse> {
    const { msg, thread, adapter } = this.mutationTarget(messageId, "delete");
    if (!adapter.deleteMessage) throw new HubError(501, "not_supported", "Deletion unavailable");
    return this.commitMutation(
      () => adapter.deleteMessage!(thread.externalId, msg.externalId, { accountId: thread.accountId }),
      () => this.store.markMessageDeletedById(messageId));
  }

  ingestInboundEvent(ev: InboundEvent): {
    thread: CommsThread | null; ingested: boolean; created?: boolean;
  } {
    if (ev.kind === "message.delivered") return this.confirmDelivery(ev);
    if (ev.kind === "message.upserted" && ev.channel === "calls" && ev.message.externalId.startsWith("livekit:")) {
      const existing = this.store.findExternalMessage(ev.channel, ev.accountId, ev.message.externalId);
      if (existing) return { thread: this.store.getThread(String(existing.thread_id)), ingested: false };
    }
    if (this.transcriptions && ev.kind === "message.upserted" && !ev.message.isFromMe && !ev.message.deleted) {
      const attachments = ev.message.attachments.map(a => {
        if (a.transcript || !a.mime?.startsWith("audio/") ||
            (ev.channel === "calls" && a.externalId?.startsWith("livekit:"))) return a;
        const cached = this.store.getAttachment(a.id);
        return cached?.transcript || cached?.transcriptStatus === "unavailable"
          ? { ...a, transcript: cached.transcript, transcriptStatus: cached.transcriptStatus }
          : { ...a, transcriptStatus: "pending" as const };
      });
      ev = { ...ev, message: { ...ev.message, attachments } };
    }
    const res = this.transcriptions && ev.kind === "message.upserted" && ev.message.attachments.length
      ? this.store.inTransaction(() => {
          const result = this.store.ingestEvent(ev, { live: true });
          if (result.message) this.transcriptions?.enqueue(result.message);
          return result;
        })
      : this.store.ingestEvent(ev, { live: true });
    const decision =
      res.thread && (res.kind === "created" || res.kind === "updated" || res.kind === "deleted")
        ? this.decisions.evaluateThreadOnEvent(res.thread, { enqueueModel: true })
        : null;
    const threadWithDecision =
      res.thread && decision ? { ...res.thread, decision } : res.thread;
    if (res.kind === "created" && threadWithDecision && res.message) {
      this.broker.publish({
        kind: "message.created",
        thread: threadWithDecision,
        message: res.message,
      });
      return { thread: threadWithDecision, ingested: true, created: true };
    }
    if ((res.kind === "updated" || res.kind === "deleted") && threadWithDecision && res.message) {
      this.broker.publish({
        kind: "message.updated",
        threadId: threadWithDecision.id,
        message: res.message,
      });
      this.broker.publish({
        kind: "thread.updated",
        thread: threadWithDecision,
      });
      return { thread: threadWithDecision, ingested: true };
    }
    if ((res.kind === "reaction" || res.kind === "labels") && res.message) {
      this.broker.publish({ kind: "message.updated", threadId: res.message.threadId, message: res.message });
      return { thread: threadWithDecision, ingested: true };
    }
    if (res.kind === "read" && threadWithDecision) {
      this.broker.publish({
        kind: "thread.updated",
        thread: threadWithDecision,
      });
      return { thread: threadWithDecision, ingested: true };
    }
    return { thread: threadWithDecision, ingested: false };
  }

  async health(): Promise<HubHealthResponse> {
    const now = this.nowFn();
    const persisted = new Map<ChannelId, AdapterHealth>();
    for (const h of this.store.listChannelHealth()) {
      persisted.set(h.channel, {
        ...h,
        // A worker reports what the channel can do. It has no way to send a file, whatever it says.
        capabilities: { ...h.capabilities, attachments: h.capabilities.attachments && this.canSendFiles(h.channel) },
        queueDepth: this.store.countQueuedOutbox(h.channel),
      });
    }

    for (const [channel, adapter] of this.adapters.entries()) {
      const chCfg = this.config.channels[channel];
      const existing = persisted.get(channel);
      if (this.started && existing) continue;
      try {
        const live = await adapter.health();
        persisted.set(channel, {
          ...live,
          allowSends: Boolean(chCfg?.allowSends),
          allowGroupSends: Boolean(chCfg?.allowGroupSends),
          lastSyncAt: live.lastSyncAt ?? existing?.lastSyncAt ?? null,
          queueDepth: this.store.countQueuedOutbox(channel),
        });
      } catch (err) {
        persisted.set(channel, {
          channel,
          hostAffinity: adapter.manifest.hostAffinity,
          status: "degraded",
          allowSends: Boolean(chCfg?.allowSends),
          allowGroupSends: Boolean(chCfg?.allowGroupSends),
          lastSyncAt: existing?.lastSyncAt ?? null,
          lastError: err instanceof Error ? err.message : String(err),
          queueDepth: this.store.countQueuedOutbox(channel),
          capabilities: adapter.manifest.capabilities,
        });
      }
    }

    const macEdgeConnected = this.isMacEdgeConnected(now);

    return {
      ok: true,
      version: this.config.version,
      now,
      dbMode: "sqlite",
      features: {
        ...(this.calls && { callsEnabled: true }),
        ttsEnabled: Boolean(this.tts), sttEnabled: Boolean(this.stt), rewriterEnabled: this.rewriter.enabled,
        voicePresets: (this.config.voice?.presets ?? []).map(({ id, label, supportsExpressive }) =>
          ({ id, label, supportsExpressive })),
      },
      macEdgeConnected,
      macEdgeLastSeenAt: this.macEdgeLastSeenAt,
      channels: Array.from(persisted.values(), h => this.withChannelMeta(h))
        .sort((a, b) => a.channel.localeCompare(b.channel)),
    };
  }

  listThreads(query: ListThreadsQuery = {}): ListThreadsResponse {
    return this.store.listThreads(query, this.nowFn());
  }

  digest(query: DigestQuery = {}) {
    return buildDigest(this.store, this.config, this.nowFn(), query);
  }

  getThreadMessages(
    threadId: string,
    opts?: { limit?: number; before?: string },
  ): ThreadMessagesResponse {
    const res = this.store.getThreadMessages(threadId, opts);
    if (!res) {
      throw new HubError(404, "thread_not_found", `Thread "${threadId}" not found`);
    }
    return {
      ...res,
      pendingOutbox: res.pendingOutbox.map(draft =>
        draft.state === "prepared" ? { ...draft, ...this.queue.draftFreshness(draft) } : draft),
    };
  }

  updateThreadState(threadId: string, patch: UpdateThreadStateRequest): CommsThread {
    const patched = this.store.updateThreadState(threadId, patch);
    if (!patched) {
      throw new HubError(404, "thread_not_found", `Thread "${threadId}" not found`);
    }
    const lifted = patch.muted === false || patch.noiseKind === null || patch.snoozedUntil === null;
    const updated = lifted ? this.retriageUnhidden(patched) : patched;
    this.broker.publish({ kind: "thread.updated", thread: updated });
    return updated;
  }

  /** A rule or the owner filed this chat as noise or snoozed; once neither holds, that verdict must not keep hiding it. */
  private retriageUnhidden(thread: CommsThread): CommsThread {
    const decision = this.store.getThreadDecision(thread.id);
    if (decision?.tier !== "deterministic") return thread;
    if (decision.action !== "archive_noise" && decision.action !== "defer_snooze") return thread;
    if (thread.muted || thread.noiseKind || (thread.snoozedUntil ?? 0) > this.nowFn()) return thread;
    return { ...thread, decision: this.decisions.retriage(thread) };
  }

  /** Imported history is never triaged, but a chat triaged before must not keep a verdict on an older message. */
  private retriageOvertaken(threadIds: ReadonlySet<string>): void {
    for (const threadId of threadIds) {
      const decision = this.store.getThreadDecision(threadId);
      if (!decision || decision.evaluatedMessageId === this.store.getLatestMessageIdForThread(threadId)) continue;
      const thread = this.store.getThread(threadId);
      if (thread) this.decisions.evaluateThreadOnEvent(thread);
    }
  }

  /** Marks a thread read because a person looked at it. `markThreadRead` never tells the other side. */
  async markThreadSeen(threadId: string, seenMessageId: string): Promise<MarkReadResponse> {
    const message = this.store.getMessageById(seenMessageId);
    if (!message || message.threadId !== threadId) {
      throw new HubError(400, "invalid_seen_message", "The seen message belongs to another thread");
    }
    const thread = await this.markThreadRead(threadId);
    const adapter = this.config.channels[thread.channel]?.enabled ? this.adapters.get(thread.channel) : undefined;
    const readReceiptSent = !message.isFromMe && await adapter
      ?.sendReadReceipt?.(thread.externalId, message.externalId, thread.accountId).catch(() => false) === true;
    return { thread, readReceiptSent };
  }

  async markThreadRead(threadId: string): Promise<CommsThread> {
    const updated = this.store.markThreadRead(threadId);
    if (!updated) {
      throw new HubError(404, "thread_not_found", `Thread "${threadId}" not found`);
    }
    const adapter = this.adapters.get(updated.channel);
    if (adapter?.markRead) {
      await adapter.markRead(updated.externalId, updated.accountId).catch(() => undefined);
    }
    this.broker.publish({ kind: "thread.updated", thread: updated });
    return updated;
  }

  search(query: SearchQuery): SearchResponse {
    return this.store.search(query);
  }

  listContacts(): ContactsResponse {
    return { contacts: this.store.listContacts() };
  }

  upsertContact(input: UpsertContactInput): CommsContact {
    return this.store.upsertContact(input);
  }

  upsertClient(input: ClientConfig) {
    return this.store.upsertClient(input);
  }

  reorganize(opts?: {
    readonly force?: boolean;
    readonly clients?: readonly ClientConfig[];
    readonly contacts?: readonly UpsertContactInput[];
    readonly selfHandles?: readonly string[];
    readonly mutedHandles?: readonly string[];
  }): OrganizeResponse {
    if (opts?.selfHandles?.length) {
      const merged = [...(this.config.selfHandles ?? []), ...opts.selfHandles];
      const gmailAccounts = this.config.channels.gmail?.accounts;
      if (Array.isArray(gmailAccounts)) {
        for (const acc of gmailAccounts) {
          if (acc && typeof acc === "object" && "email" in acc && typeof acc.email === "string") {
            merged.push(acc.email);
          }
        }
      }
      this.store.setSelfHandles(merged);
    }
    if (opts?.mutedHandles) {
      this.store.setMutedHandles(opts.mutedHandles);
    }
    if (opts?.clients?.length) {
      this.store.syncClientsFromConfig(opts.clients);
    }
    if (opts?.contacts?.length) {
      for (const contact of opts.contacts) {
        this.store.upsertContact(contact);
      }
    }
    return this.store.reorganizeThreads({ force: opts?.force });
  }

  listGateAudit(limit?: number): GateAuditEntry[] {
    return this.store.listGateAudit(limit);
  }

  saveAttachment(input: SaveAttachmentInput): Promise<CommsAttachment> {
    return this.media.saveAttachment(input);
  }

  async readAttachment(id: string): Promise<LoadedAttachment | null> {
    const cached = await this.media.readAttachment(id);
    if (cached) return cached;
    const rec = this.store.getAttachment(id);
    if (!rec?.externalId || !rec.messageId) return null;
    const msg = this.store.getMessageById(rec.messageId);
    if (!msg) return null;
    const adapter = this.adapters.get(msg.channel);
    const thread = this.store.getThread(msg.threadId);
    const accountId = thread?.accountId ?? "default";
    const context = {
      externalThreadId: thread?.externalId ?? "", externalMessageId: msg.externalId, ts: msg.ts,
      maxBytes: this.config.media.maxAttachmentBytes,
    };
    if (!adapter?.downloadAttachment) {
      if (this.resolveTargetHost(msg.channel) !== "mac-edge") return null;
      if (rec.size !== null && rec.size > context.maxBytes) throw edgeFileError("too_large");
      if (!this.isMacEdgeConnected()) {
        throw new HubError(503, "mac_offline", "The Mac that holds this file is offline");
      }
      await this.macFiles.fetch({
        ...context, id: rec.id, channel: msg.channel, accountId, externalId: rec.externalId, name: rec.name, mime: rec.mime,
      });
      return this.media.readAttachment(id);
    }
    const attachment = toAttachment(rec);
    const downloaded = await adapter.downloadAttachment(attachment, accountId, context).catch((err: unknown) => {
      const failure = ATTACHMENT_FAILURES.find((code) => code === (err as { code?: unknown } | null)?.code);
      throw failure ? edgeFileError(failure) : err;
    });
    if (!downloaded || downloaded.bytes.byteLength === 0) return null;
    if (downloaded.bytes.byteLength > this.config.media.maxAttachmentBytes) {
      throw new HubError(413, "attachment_too_large", "Attachment exceeds maxAttachmentBytes");
    }
    const mime = downloaded.mime?.trim() || rec.mime || "application/octet-stream";
    const name = downloaded.name?.trim() || rec.name || rec.id;
    return {
      attachment: { ...attachment, mime, name, size: downloaded.bytes.byteLength },
      bytes: downloaded.bytes,
      mime,
      name,
    };
  }

  private isMacEdgeConnected(now = this.nowFn()): boolean {
    return this.macEdgeLastSeenAt !== null && now - this.macEdgeLastSeenAt <= MAC_EDGE_TTL_MS;
  }

  /** A file for a message the Mac worker is sending. Any other file stays closed to it. */
  async readMacSendAttachment(id: string): Promise<LoadedAttachment | null> {
    return this.store.isMacSendAttachment(id) ? this.media.readAttachment(id) : null;
  }

  async answerMacAttachment(
    id: string,
    answer: { failure: AttachmentFailure } | { bytes: Uint8Array; name: string; mime: string },
  ): Promise<EdgeAnswerAttachmentResponse> {
    if (!this.macFiles.has(id)) throw new HubError(404, "attachment_not_requested", "Nobody is waiting for this file");
    if ("failure" in answer) {
      this.macFiles.settle(id, edgeFileError(answer.failure));
    } else if (answer.bytes.byteLength === 0) {
      this.macFiles.settle(id, edgeFileError("unreadable"));
    } else {
      try {
        await this.media.cacheAttachment(id, answer);
      } catch (err) {
        this.macFiles.settle(id, err instanceof HubError ? err : edgeFileError("unreadable"));
        throw err;
      }
      this.macFiles.settle(id);
    }
    return { ok: true, attachmentRequests: this.macFiles.waiting(undefined) };
  }

  private resolveTargetHost(channel: ChannelId): OutboxTargetHost {
    const adapter = this.adapters.get(channel);
    if (adapter) {
      return adapter.manifest.hostAffinity === "mac" ? "mac-edge" : "cloud";
    }
    const chCfg = this.config.channels[channel];
    if (channel === "upwork" && chCfg?.enabled && chCfg.mode === "edge") {
      return "upwork-edge";
    }
    const edgeId = this.edgeIdByChannel.get(channel);
    if (edgeId) return `${CUSTOM_EDGE_PREFIX}${edgeId}`;
    if (chCfg?.hostAffinity === "mac") return "mac-edge";
    const persisted = this.store.listChannelHealth().find((h) => h.channel === channel);
    if (persisted?.hostAffinity === "mac") return "mac-edge";
    return "cloud";
  }

  /** Why a message here cannot carry these files, or null when it can. Without files: why it can carry none. */
  fileRefusal(
    { channel, externalId }: Pick<CommsThread, "channel" | "externalId">,
    { files = [], ...message }: Partial<Omit<OutgoingFiles, "externalThreadId">> = {},
  ): string | null {
    if (!this.canSendFiles(channel)) {
      return channel === "upwork"
        ? "Upwork takes files only on its own website"
        : `Files cannot be sent on ${getChannelMeta(channel).label} from here`;
    }
    const { maxAttachmentBytes } = this.config.media;
    const total = files.reduce((sum, { size }) => sum + size, 0);
    if (total > maxAttachmentBytes) {
      return `These files are ${megabytes(total)} MB together. One message can carry ${megabytes(maxAttachmentBytes)} MB`;
    }
    return this.adapters.get(channel)?.refuseFiles?.({ ...message, externalThreadId: externalId, files }) ?? null;
  }

  private canSendFiles(channel: ChannelId): boolean {
    const host = this.resolveTargetHost(channel);
    if (host === "upwork-edge" || host.startsWith(CUSTOM_EDGE_PREFIX)) return false;
    const caps = this.adapters.get(channel)?.manifest.capabilities ??
      this.store.listChannelHealth().find((health) => health.channel === channel)?.capabilities;
    return caps?.attachments !== false;
  }

  /** Checks the files of a message before anything is sent. A file from an earlier message is copied, so it stays there too. */
  private async prepareFiles(
    thread: CommsThread, requested: readonly string[] | undefined, message: Pick<OutgoingFiles, "replyToExternalId" | "hasText">,
  ): Promise<string[]> {
    if (!requested?.length) return [];
    if (!Array.isArray(requested) || !requested.every((id) => typeof id === "string" && id) || requested.length > MAX_MESSAGE_FILES) {
      throw new HubError(400, "invalid_attachments", `Attach at most ${MAX_MESSAGE_FILES} files, each by its ID`);
    }
    const requireAccepted = (files: OutgoingFiles["files"]) => {
      const refusal = this.fileRefusal(thread, { ...message, files });
      if (refusal) throw new HubError(400, "files_refused", refusal);
    };
    requireAccepted([]);
    const ids: string[] = [];
    const files: { name: string; size: number }[] = [];
    for (const id of new Set(requested)) {
      let record = this.store.getAttachment(id);
      if (record?.messageId || !record?.storagePath) {
        const label = record?.name ?? id;
        const loaded = await this.readAttachment(id).catch((err: unknown) => {
          throw err instanceof HubError ? err : new HubError(502, "attachment_unreadable", `The file "${label}" could not be read`);
        });
        if (!loaded) throw new HubError(404, "attachment_not_found", `The file "${label}" is not here. Attach it again`);
        const copy = await this.saveAttachment({ ...loaded, skipTranscription: true });
        record = this.store.getAttachment(copy.id)!;
      }
      ids.push(record.id);
      files.push({ name: record.name ?? record.id, size: record.size ?? 0 });
    }
    requireAccepted(files);
    return ids;
  }

  private collectAttachmentTexts(attachmentIds?: readonly string[]): string[] {
    if (!attachmentIds || attachmentIds.length === 0) return [];
    const texts: string[] = [];
    for (const id of attachmentIds) {
      const rec = this.store.getAttachment(id);
      if (!rec) continue;
      if (rec.name) texts.push(rec.name);
      if (rec.transcript) texts.push(rec.transcript);
    }
    return texts;
  }

  private resolveProfile(id = this.config.style?.defaultProfileId ?? "off"): VoiceProfile {
    const profile = this.profiles.find(p => p.id === id);
    if (!profile) throw new HubError(400, "unknown_profile", "Unknown style profile");
    return profile;
  }

  listProfiles(): ListProfilesResponse {
    const defaultId = this.resolveProfile().id;
    return {
      profiles: this.profiles.map(({ id, name, description, channels }) => ({
        id, name, description, channels, isDefault: id === defaultId, hasRewriter: this.rewriter.enabled,
      })),
    };
  }

  async rewriteMessage(req: RewriteMessageRequest): Promise<RewriteMessageResponse> {
    if (!req || typeof req.threadId !== "string" || typeof req.text !== "string" || !req.text.trim() ||
        (req.instruction !== undefined && typeof req.instruction !== "string")) {
      throw new HubError(400, "invalid_request", "Expected threadId, text and optional instruction");
    }
    const profile = this.resolveProfile(req.profileId);
    const context = this.getThreadMessages(req.threadId, { limit: 10 }).messages
      .filter(m => !m.deleted).map(m => `${m.isFromMe ? "self" : "other"}: ${m.text.slice(0, 2000)}`);
    try {
      return await this.rewriter.rewrite(req.text, profile, context, req.instruction);
    } catch {
      throw new HubError(502, "rewrite_failed", "Unable to rewrite draft");
    }
  }

  async performThreadAction(threadId: string, req: ThreadActionRequest): Promise<ThreadActionResponse> {
    const thread = this.store.getThread(threadId);
    if (!thread) throw new HubError(404, "thread_not_found", "Thread not found");
    if (!req || !THREAD_ACTIONS.includes(req.action) ||
        [req.label, req.text, req.subject, req.replyToId, req.status].some(s => s !== undefined && typeof s !== "string") ||
        (req.to !== undefined && !validRecipients(req.to)) ||
        ((req.action === "add_label" || req.action === "remove_label") && !req.label?.trim())) {
      throw new HubError(400, "invalid_action", "Invalid thread action or parameters");
    }
    const capabilities = {
      resolve: "conversationStatus", set_status: "conversationStatus",
      archive: "archive", trash: "trash", mark_unread: "markRead", add_label: "labels",
      remove_label: "labels", save_native_draft: "nativeDrafts", forward_draft: "forwardToDraft",
    } as const;
    const adapter = this.adapters.get(thread.channel);
    if (!this.config.channels[thread.channel]?.enabled || !adapter?.performThreadAction ||
        !adapter.manifest.capabilities[capabilities[req.action]]) {
      throw new HubError(501, "unsupported_action", "Thread action unavailable");
    }
    const reply = req.replyToId ? this.store.getMessageById(req.replyToId) : null;
    if (reply && reply.threadId !== threadId) throw new HubError(400, "invalid_reply", "Reply belongs to another thread");
    const result = await adapter.performThreadAction({
      accountId: thread.accountId, externalThreadId: thread.externalId, action: req.action,
      status: req.status, label: req.label, subject: req.subject, text: req.text, to: req.to, replyToId: req.replyToId,
      replyToExternalId: reply?.externalId ?? req.replyToId,
    });
    if (result.ok && req.action === "mark_unread") {
      this.updateThreadState(threadId, { unreadCount: Math.max(1, thread.unreadCount) });
    }
    const label = req.action === "trash" ? "TRASH" : req.action === "add_label" ? req.label!.trim().toUpperCase() : null;
    if (result.ok && thread.channel === "gmail" && (label === "TRASH" || label === "SPAM")) {
      // The next sync reports it too, but a contractor must not see these emails until then.
      for (const message of this.store.labelThread(thread, label)) {
        this.broker.publish({ kind: "message.updated", threadId: thread.id, message });
      }
    }
    return { ...result, threadId, action: req.action };
  }

  /**
   * Makes the hub hold what Gmail holds of an email conversation now: labels, senders, new emails, and which ones are gone.
   * Contractors who have it can see it from then on.
   */
  private async refreshEmail(thread: CommsThread): Promise<void> {
    const adapter = this.adapters.get(thread.channel);
    if (!adapter) throw new Error(`This hub has no ${thread.channel} adapter`);
    const { channel, accountId, externalId: externalThreadId } = thread;
    for (let attempt = 0; attempt < EMAIL_READ_ATTEMPTS; attempt += 1) {
      const held = this.store.listExternalMessages(thread.id);
      const revision = this.store.mailRevision(thread);
      const { messages, complete, thread: found } = await adapter.fetchThreadHistory(externalThreadId, { accountId });
      // Everything that is missing counts as deleted, so half an answer must not be used.
      if (!complete || messages.length === 0) throw new Error("Gmail did not return the whole conversation");
      // The hub heard about a change while it waited. This answer can be from before it.
      if (this.store.mailRevision(thread) !== revision) continue;
      const present = new Set(messages.map(({ externalId }) => externalId));
      // A sent email has a local id until Gmail reports it.
      const listed = held.filter(({ externalId, deleted }) => !deleted && !externalId.startsWith("local_"));
      const gone = listed.filter(({ externalId }) => !present.has(externalId));
      // WARNING: What is gone is deleted for the owner too, so an answer about something else must not count.
      if (listed.length > 0 && gone.length === listed.length) throw new Error("Gmail returned none of the emails the hub holds");
      const known = new Set(held.map(({ externalId }) => externalId));
      const syncedAt = this.store.listChannelHealth().find((health) => health.channel === channel)?.lastSyncAt ?? this.nowFn();
      const isNew = ({ externalId, ts }: CommsMessage) => !known.has(externalId) && ts > syncedAt - NEW_EMAIL_MS;
      const upsert: InboundThreadUpsert = {
        externalId: externalThreadId, accountId, title: found.title, isGroup: found.isGroup,
        participantHandles: found.participantHandles ?? [],
        unreadCount: messages.filter(({ extra }) => Array.isArray(extra?.labelIds) && !extra.labelIds.includes("DRAFT") && extra.labelIds.includes("UNREAD")).length,
      };
      // Not left to the next sync, because one that starts again after a gap does not list every conversation.
      for (const message of messages.filter(isNew)) {
        this.ingestInboundEvent({ kind: "message.upserted", channel, accountId, message, thread: upsert });
      }
      this.takeOverEmail(thread, upsert, messages.filter((message) => !isNew(message)), known, gone);
      return;
    }
    throw new Error("The conversation kept changing while it was read");
  }

  /** WARNING: This is history, not news. Nobody may be told that these emails were just received or sent. */
  private takeOverEmail(
    thread: CommsThread, found: InboundThreadUpsert, messages: readonly CommsMessage[], known: ReadonlySet<string>,
    gone: readonly { readonly externalId: string }[],
  ): void {
    const { channel, accountId } = thread;
    const before = this.store.getLatestMessageIdForThread(thread.id);
    const results = this.store.inTransaction(() => {
      this.store.refreshMessageExtras(thread, messages);
      const added = messages.filter(({ externalId }) => !known.has(externalId)).map((message) =>
        this.store.ingestEvent({ kind: "message.upserted", channel, accountId, message, thread: found }));
      const removed = gone.map(({ externalId }) => this.store.ingestEvent({
        kind: "message.deleted", channel, accountId, externalThreadId: thread.externalId, externalMessageId: externalId,
      }));
      this.store.setMailCurrent(thread.id);
      return [...added, ...removed];
    });
    if (results.length === 0 && before === this.store.getLatestMessageIdForThread(thread.id)) return;
    this.retriageOvertaken(new Set([thread.id]));
    for (const { kind, message } of results) {
      if (kind === "deleted" && message) this.broker.publish({ kind: "message.updated", threadId: thread.id, message });
    }
    this.broker.publish({ kind: "thread.updated", thread: this.store.getThread(thread.id)! });
  }

  /** Reads each conversation again and returns those that could not be read. */
  async refreshEmails(threads: readonly CommsThread[]): Promise<{ readonly thread: CommsThread; readonly error: unknown }[]> {
    const failures: { readonly thread: CommsThread; readonly error: unknown }[] = [];
    for (let i = 0; i < threads.length; i += EMAILS_READ_AT_ONCE) {
      await Promise.all(threads.slice(i, i + EMAILS_READ_AT_ONCE).map((thread) =>
        this.refreshEmail(thread).catch((error: unknown) => void failures.push({ thread, error }))));
    }
    return failures;
  }

  /** Shared email stays hidden after a start and after Gmail lost its history, until this has read it. */
  private async readSharedEmail(): Promise<void> {
    if (!this.config.contractorAccess.enabled) return;
    const failures = await this.refreshEmails(this.store.listSharedMailToRead());
    for (const { thread, error } of failures) {
      if (!this.unreadableEmail.has(thread.id)) {
        console.error(`comms-hub: shared email ${thread.id} stays hidden, because it could not be read again:`, error);
      }
    }
    // Each sync tries again, and one line per conversation is enough.
    this.unreadableEmail = new Set(failures.map(({ thread }) => thread.id));
  }

  async handleWebhook(req: AdapterWebhookRequest): Promise<number> {
    const adapter = this.adapters.get(req.channel);
    if (!this.config.channels[req.channel]?.enabled || !adapter?.handleWebhook) {
      throw new HubError(501, "webhook_unavailable", "Channel does not support webhooks");
    }
    let events: readonly InboundEvent[];
    try {
      events = await adapter.handleWebhook(req);
    } catch (error) {
      if (req.channel === "gmail") {
        // The push can have found that Gmail lost its history, and a failed one reports nothing.
        this.store.forgetCurrentMail();
        await this.readSharedEmail();
      }
      throw error;
    }
    if (events.some(event => event.channel !== req.channel)) {
      throw new HubError(400, "invalid_channel", "Webhook returned events for a different channel");
    }
    for (const event of events) this.ingestInboundEvent(event);
    if (req.channel === "gmail") {
      if (this.config.channels.gmail?.mode === "webhook" && adapter.syncCursor) {
        this.store.setCursor("gmail", "default", adapter.syncCursor);
      }
      await this.readSharedEmail();
    }
    if (this.config.channels[req.channel]?.mode === "webhook") await this.recordPushHealth(req.channel, adapter);
    return events.length;
  }

  private async recordPushHealth(channel: ChannelId, adapter: ChannelAdapter): Promise<void> {
    const chCfg = this.config.channels[channel];
    let live: AdapterHealth | null;
    try {
      live = await adapter.health();
    } catch {
      live = null;
    }
    const health = this.withChannelMeta({
      channel,
      hostAffinity: adapter.manifest.hostAffinity,
      status: live?.status ?? "connected",
      allowSends: Boolean(chCfg?.allowSends),
      allowGroupSends: Boolean(chCfg?.allowGroupSends),
      lastSyncAt: this.nowFn(),
      lastError: live?.lastError ?? null,
      queueDepth: this.store.countQueuedOutbox(channel),
      capabilities: adapter.manifest.capabilities,
      ...(live?.details ? { details: live.details } : {}),
    });
    this.store.upsertChannelHealth(health);
    this.broker.publish({ kind: "channel.health", health });
  }

  private assertReplyMode(channel: ChannelId, mode?: ReplyMode, excluded?: string[]): void {
    const caps = this.adapters.get(channel)?.manifest.capabilities;
    if ((mode !== undefined && !["reply", "reply_all", "forward_draft", "private_note"].includes(mode)) ||
        (excluded !== undefined && (!validRecipients(excluded) || (excluded.length && mode !== "reply_all")))) {
      throw new HubError(400, "invalid_reply_mode", "Invalid reply mode or exclusions");
    }
    if ((mode === "private_note" && !caps?.privateNotes) || (mode === "reply_all" && !caps?.replyAll) ||
        (mode === "forward_draft" && !caps?.forwardToDraft)) {
      throw new HubError(501, "unsupported_reply_mode", "Reply mode unavailable");
    }
  }

  private async synthesize(req: PrepareMessageRequest, thread: CommsThread): Promise<NonNullable<DraftOptions["audio"]>> {
    const adapter = this.adapters.get(thread.channel);
    if (!this.tts || adapter?.manifest.hostAffinity !== "cloud" || !adapter.manifest.capabilities.voiceNotes) {
      throw new HubError(501, "voice_unavailable", "Voice previews unavailable for this channel");
    }
    const presets = this.config.voice?.presets ?? [];
    const preset = req.voicePreset === undefined ? presets[0] : presets.find(p => p.id === req.voicePreset);
    if ((req.voicePreset !== undefined && !preset) || (req.expressive && preset && !preset.supportsExpressive)) {
      throw new HubError(400, "invalid_preset", "Voice preset or expressive mode unavailable");
    }
    const threadHeadSeq = this.store.threadHeadSeq(thread.id);
    const expressive = req.expressive ?? false;
    let audio;
    try {
      audio = await this.tts.synthesize(req.text, {
        voiceId: preset ? resolveVoiceId(preset, this.env) : undefined, expressive,
      });
    } catch {
      throw new HubError(502, "synthesis_failed", "Unable to synthesize preview");
    }
    if (!audio.mimeType.startsWith("audio/")) throw new HubError(502, "invalid_audio", "Expected audio");
    const bytes = Uint8Array.from(audio.bytes);
    const attachment = await this.media.saveAttachment({
      bytes, name: "preview.ogg", mime: audio.mimeType, skipTranscription: true,
    });
    return {
      audioAttachmentId: attachment.id, audioMimeType: attachment.mime!,
      audioSha256: createHash("sha256").update(bytes).digest("hex"),
      durationMs: audio.durationMs, waveform: audio.waveform, expressive, threadHeadSeq,
    };
  }

  /** Every enabled channel, with the ways to write to a contact or address there, or why there is none. */
  newChatOptions(target: { readonly contactId?: string; readonly address?: string }): NewChatOptionsResponse {
    const { contactId, address } = target;
    if ([contactId, address].some((v) => v !== undefined && (typeof v !== "string" || !v.trim())) ||
        (contactId === undefined && address === undefined)) {
      throw new HubError(400, "invalid_request", "contactId or address is required");
    }
    const contact = contactId === undefined ? null : this.requireContact(contactId);
    const health = new Map(this.store.listChannelHealth().map((h) => [h.channel, h]));
    const options = Object.keys(this.config.channels).filter((c) => this.config.channels[c]?.enabled)
      .flatMap((channel) => {
        const known = contact?.identities.filter((i) => i.channel === channel).map((i) => i.handle);
        const addresses = known && address !== undefined
          ? known.filter((h) => isSameAddress(h, address)) : known ?? [address!];
        if (!addresses.length) return [closedOption(channel, "This contact has no such address on this channel")];
        return addresses.flatMap((raw) => this.newChatOptionsAt(channel, raw, contact, health.get(channel)));
      });
    return { options };
  }

  private newChatOptionsAt(
    channel: ChannelId, raw: string, contact: CommsContact | null, health: AdapterHealth | undefined,
  ): NewChatOption[] {
    const parsed = parseNewChatAddress(channel, raw);
    const address = "address" in parsed ? parsed.address : raw.trim();
    if (this.store.isOwnAddress(address)) return [closedOption(channel, "This is your own address", address)];
    const connected = health && !["offline", "paused", "unconfigured"].includes(health.status) &&
      (this.resolveTargetHost(channel) !== "cloud" || this.adapters.has(channel));
    if (!connected) return [closedOption(channel, "This channel is not connected", address)];

    const existing = this.store.findDirectThreads(channel, raw);
    const options: NewChatOption[] = existing.map((thread) => {
      const reason = this.gate.blockedReason(thread, false);
      return { channel, available: !reason, reason, address, accountId: thread.accountId, threadId: thread.id };
    });
    const closed = !health.capabilities.startChats ? noFirstMessageReason(channel, health)
      : "reason" in parsed ? parsed.reason : null;
    if (closed || "reason" in parsed) return options.length ? options : [closedOption(channel, closed!, address)];

    const accounts = sendingAccounts(health);
    if (!accounts.length && !options.length) {
      return [closedOption(channel, "This channel has not said yet which account would send", address)];
    }
    for (const account of accounts) {
      const label = account.label && { accountLabel: account.label };
      const at = options.findIndex((o) => o.accountId === account.id);
      if (at >= 0) {
        options[at] = { ...options[at]!, ...label };
        continue;
      }
      const taken = this.store.chatInTheWay(channel, account.id, parsed.externalId);
      if (taken) {
        options.push({
          channel, available: false, reason: ALSO_HOLDS_OTHERS, address, accountId: account.id, ...label, threadId: taken.id,
        });
        continue;
      }
      const reason = !account.connected ? "This account is not connected" : this.gate.blockedReason({
        id: "", channel, accountId: account.id, externalId: parsed.externalId, clientId: "unsorted",
        title: contact?.displayName ?? this.store.contactName(channel, [address]) ?? address, isGroup: false,
        participantHandles: [address], lastMessageAt: 0, lastMessagePreview: "", lastMessageSender: "",
        lastMessageFromMe: true, needsReply: false, unreadCount: 0, snoozedUntil: null, muted: false,
        pendingOutboxCount: 0,
      }, true);
      options.push({ channel, available: !reason, reason, address, accountId: account.id, ...label });
    }
    return options;
  }

  async prepareNewChat(req: PrepareNewChatRequest): Promise<PrepareNewChatResponse> {
    if (!req || typeof req.channel !== "string" || typeof req.text !== "string") {
      throw new HubError(400, "invalid_request", "channel and text are required");
    }
    const options = this.newChatOptions(req).options.filter((o) => o.channel === req.channel &&
      (req.accountId === undefined || o.accountId === null || o.accountId === req.accountId));
    const open = options.filter((o) => o.available);
    if (open.length > 1) {
      throw new HubError(400, "new_chat_choice_required",
        "More than one address or account fits. Pass the address and accountId to use", { options: open });
    }
    const [option] = open;
    if (!option?.address || !option.accountId) {
      throw new HubError(409, "new_chat_unavailable", options[0]?.reason ?? "This account or channel cannot send here",
        { options });
    }
    const { channel, address, accountId } = option;
    let threadId = option.threadId;
    if (!threadId) {
      const parsed = parseNewChatAddress(channel, address);
      if ("reason" in parsed) throw new HubError(409, "new_chat_unavailable", parsed.reason);
      this.assertFirstMessage(channel, req);
      const opened = this.store.openNewChat({
        channel, accountId, address, externalId: parsed.externalId, now: this.nowFn(),
      });
      if (!opened) throw new HubError(409, "new_chat_unavailable", ALSO_HOLDS_OTHERS);
      threadId = opened.id;
    }
    const requestedSince = req.sinceMessageId?.trim() || undefined;
    const existingSince = option.threadId
      ? (requestedSince ?? this.store.getLatestMessage(threadId)?.id)
      : undefined;
    const prepared = await this.prepareMessage({
      threadId, text: req.text, attachmentIds: req.attachmentIds, profileId: req.profileId, source: req.source,
      ...(existingSince && { sinceMessageId: existingSince }),
      ...(!option.threadId && { subject: req.subject }),
    });
    return { ...prepared, address, accountId, newChat: !option.threadId };
  }

  /** A first message reaches only the one address a person confirms, as plain content they can check. */
  private assertFirstMessage(channel: ChannelId, req: Partial<PrepareMessageRequest>): void {
    if (req.kind === "voice" || req.voiceClone || req.cc?.length || req.replyToId ||
        (req.replyMode && req.replyMode !== "reply")) {
      throw new HubError(400, "invalid_first_message", "A first message cannot be a voice note or reply, or have a cc");
    }
    if (this.adapters.get(channel)?.manifest.capabilities.subject && !req.subject?.trim()) {
      throw new HubError(400, "subject_required", "A new email needs a subject");
    }
  }

  private requireContact(contactId: string): CommsContact {
    const contact = this.store.getContactById(contactId);
    if (!contact) throw new HubError(404, "contact_not_found", `Contact "${contactId}" not found`);
    return contact;
  }

  latestThreadForContact(contactId: string, channel?: ChannelId): ContactLatestThreadResponse {
    this.requireContact(contactId);
    return { thread: this.store.latestThreadForContact(contactId, channel) };
  }

  /** `contractorDraftId` and `expectedRecipient` are not part of the request, so no caller of the API can set them. */
  async prepareMessage(
    req: PrepareMessageRequest, contractorDraftId?: string, expectedRecipient?: string,
  ): Promise<PrepareMessageResponse> {
    if (!req || typeof req.threadId !== "string" || !req.threadId) {
      throw new HubError(400, "invalid_request", "threadId is required");
    }
    if (typeof req.text !== "string") {
      throw new HubError(400, "invalid_request", "text must be a string");
    }

    if ((req.kind !== undefined && !["text", "voice"].includes(req.kind)) ||
        (req.expressive !== undefined && typeof req.expressive !== "boolean")) {
      throw new HubError(400, "invalid_request", "Invalid kind or expressive flag");
    }
    const voice = req.kind === "voice" || req.voiceClone === true;
    if (!voice && (req.expressive || req.voicePreset !== undefined)) {
      throw new HubError(400, "invalid_voice", "Voice options require a voice draft");
    }
    if (voice && (req.attachmentIds?.length || req.replyMode === "forward_draft" || req.kind === "text")) {
      throw new HubError(400, "invalid_voice", "Voice requires a standalone voice draft");
    }
    const profile = this.resolveProfile(req.profileId);
    const thread = this.store.getThread(req.threadId);
    if (!thread) {
      throw new HubError(404, "thread_not_found", `Thread "${req.threadId}" not found`);
    }
    const newChatTo = this.store.newChatAddress(thread.id) ?? undefined;
    if (newChatTo) this.assertFirstMessage(thread.channel, req);

    let replyToExternalId: string | null = null;
    if (req.replyToId) {
      const replyMsg = this.store.getMessageById(req.replyToId);
      if (replyMsg && replyMsg.threadId !== thread.id) {
        throw new HubError(400, "invalid_reply", "Reply belongs to another thread");
      }
      replyToExternalId = replyMsg?.externalId ?? req.replyToId;
    }

    const attachmentIds = await this.prepareFiles(thread, req.attachmentIds, {
      replyToExternalId, hasText: req.text.trim() !== "",
    });
    const now = this.nowFn();
    const draftId = `dr_${randomUUID()}`;
    const textHash = computeTextHash(req.text);
    const dupKey = computeDupKey({
      channel: thread.channel,
      accountId: thread.accountId,
      externalThreadId: thread.externalId,
      text: req.text,
      files: this.store.fileKeys(attachmentIds),
    });
    const attachmentTexts = this.collectAttachmentTexts(attachmentIds);
    const verdict = this.gate.evaluate({
      draftId,
      thread,
      text: req.text,
      subject: req.subject,
      attachmentIds,
      attachmentTexts,
      sinceMessageId: req.sinceMessageId,
      newChatTo,
      recipient: expectedRecipient,
      profile,
      phase: "prepare",
      source: req.source ?? "api",
      nowMs: now,
    });

    const targetHost = this.resolveTargetHost(thread.channel);
    const expiresAt = now + this.config.policy.draftTtlMs;
    this.assertReplyMode(thread.channel, req.replyMode, req.excludeRecipients);
    const audio = voice && verdict.wouldAllow ? await this.synthesize(req, thread) : undefined;
    const styleFindings = verdict.findings.flatMap(f => f.stage === "draft_style" && f.details?.style
      ? [f.details.style as StyleFinding] : []);

    const outbox = this.store.insertOutbox({
      draftId,
      threadId: thread.id,
      channel: thread.channel,
      accountId: thread.accountId,
      externalThreadId: thread.externalId,
      isGroup: thread.isGroup,
      targetHost,
      state: verdict.hardBlocked || (voice && !audio) ? "denied" : "prepared",
      text: req.text,
      textHash,
      dupKey,
      subject: req.subject ?? null,
      cc: req.cc ?? [],
      replyToId: req.replyToId ?? null,
      replyToExternalId,
      attachmentIds,
      sinceMessageId: req.sinceMessageId ?? null,
      voiceNote: voice,
      options: {
        audio,
        profileId: profile.id,
        replyMode: req.replyMode,
        excludeRecipients: req.excludeRecipients,
        newChatTo,
        expectedRecipient,
        ...(req.sinceMessageId ? { sinceHeadSeq: this.store.threadHeadSeq(thread.id) } : {}),
      },
      source: req.source ?? "api",
      contractorDraftId,
      verdict,
      expiresAt,
      now,
    });
    if (outbox.state === "prepared") {
      this.broker.publish({ kind: "draft.prepared", thread, outbox: toPublicOutbox(outbox) });
    }

    return {
      draftId,
      threadId: thread.id,
      channel: thread.channel,
      textHash,
      expiresAt,
      verdict,
      kind: voice ? "voice" : "text",
      profileId: profile.id,
      styleFindings,
      previewAttachmentId: audio?.audioAttachmentId ?? null,
      ...(audio && {
        audioAttachmentId: audio.audioAttachmentId, audioMimeType: audio.audioMimeType,
        audioSha256: audio.audioSha256, durationMs: audio.durationMs, waveform: audio.waveform,
        threadHeadSeq: audio.threadHeadSeq,
      }),
    };
  }

  async sendMessage(req: SendMessageRequest): Promise<SendMessageResponse> {
    if (this.refusesSends) throw new HubError(503, "hub_stopping", "The hub is stopping, so nothing was sent");
    const sending = this.sendPreparedMessage(req);
    this.pendingSends.add(sending);
    try {
      return await sending;
    } finally {
      this.pendingSends.delete(sending);
      if (this.pendingSends.size === 0) this.earlyConfirmations.clear();
    }
  }

  private async sendPreparedMessage(req: SendMessageRequest): Promise<SendMessageResponse> {
    if (!req || typeof req.draftId !== "string" || !req.draftId) {
      throw new HubError(400, "invalid_request", "draftId is required");
    }
    if (typeof req.clientRequestId !== "string" || !UUID_RE.test(req.clientRequestId)) {
      throw new HubError(
        400,
        "invalid_client_request_id",
        "clientRequestId must be a valid UUID",
      );
    }
    if (typeof req.textHash !== "string" || !req.textHash) {
      throw new HubError(400, "invalid_request", "textHash is required");
    }

    if (req.overrideStyleReason !== undefined && typeof req.overrideStyleReason !== "string") {
      throw new HubError(400, "invalid_request", "Expected a style override reason");
    }
    const existingByReqId = this.store.getOutboxByClientRequestId(req.clientRequestId);
    if (existingByReqId) {
      if (existingByReqId.draftId !== req.draftId) {
        throw new HubError(
          409,
          "client_request_id_conflict",
          "clientRequestId was already used for a different draft",
        );
      }
      return { outbox: toPublicOutbox(existingByReqId), deduplicated: true };
    }

    const draft = this.store.getOutboxByDraftId(req.draftId);
    if (!draft) {
      throw new HubError(404, "draft_not_found", `Draft "${req.draftId}" not found`);
    }
    if (draft.state === "denied") {
      throw new HubError(403, "draft_denied", "Draft was denied by outbound policy. Prepare again");
    }
    if (draft.state !== "prepared") {
      throw new HubError(
        409,
        "draft_already_consumed",
        `Draft "${req.draftId}" is already in state "${draft.state}"`,
      );
    }

    const { audio, replyMode, excludeRecipients, profileId, expectedRecipient } = draft.options;
    let preview: LoadedAttachment | null = null;
    if (draft.voiceNote) {
      if (!audio || typeof req.audioSha256 !== "string" || !safeEqualHex(req.audioSha256, audio.audioSha256)) {
        throw new HubError(409, "audio_hash_mismatch", "Confirm the exact preview hash before sending");
      }
      preview = await this.media.readAttachment(audio.audioAttachmentId);
      // WARNING: Disk reads yield to concurrent sends. Recheck before claiming without another await.
      const prior = this.store.getOutboxByClientRequestId(req.clientRequestId);
      if (prior?.draftId === draft.draftId) return { outbox: toPublicOutbox(prior), deduplicated: true };
      if (prior || this.store.getOutboxByDraftId(draft.draftId)?.state !== "prepared") {
        throw new HubError(409, "draft_already_consumed", "Draft or request ID already consumed");
      }
      if (!preview || preview.mime !== audio.audioMimeType ||
          !safeEqualHex(createHash("sha256").update(preview.bytes).digest("hex"), audio.audioSha256)) {
        throw new HubError(409, "audio_hash_mismatch", "Preview is missing or changed. Prepare again");
      }
      if ((req.threadHeadSeq !== undefined && req.threadHeadSeq !== audio.threadHeadSeq) ||
          this.store.threadHeadSeq(draft.threadId) !== audio.threadHeadSeq) {
        throw new HubError(409, "stale_preview", "Thread changed. Prepare a new voice preview");
      }
    }
    const now = this.nowFn();
    if (draft.voiceNote && now >= draft.expiresAt) {
      throw new HubError(409, "draft_expired", "Voice preview expired. Prepare again");
    }
    if (now > draft.expiresAt) {
      throw new HubError(410, "draft_expired", `Draft "${req.draftId}" has expired`);
    }

    const recomputedHash = computeTextHash(draft.text);
    if (!safeEqualHex(req.textHash, draft.textHash) || !safeEqualHex(req.textHash, recomputedHash)) {
      throw new HubError(
        409,
        "text_hash_mismatch",
        "Provided textHash does not match the prepared draft text",
      );
    }

    const thread = this.store.getThread(draft.threadId);
    if (!thread) {
      throw new HubError(404, "thread_not_found", `Thread "${draft.threadId}" not found`);
    }

    const attachmentTexts = this.collectAttachmentTexts(draft.attachmentIds);
    const verdict = this.gate.evaluate({
      draftId: draft.draftId,
      thread,
      text: draft.text,
      subject: draft.subject,
      attachmentIds: draft.attachmentIds,
      attachmentTexts,
      sinceMessageId: draft.sinceMessageId,
      sinceHeadSeq: draft.options.sinceHeadSeq,
      newChatTo: draft.newChatTo,
      recipient: expectedRecipient,
      profile: this.resolveProfile(profileId),
      overrideStyleReason: req.overrideStyleReason ?? req.confirmations?.overrideReason,
      approvals: req.confirmations,
      phase: "send",
      source: draft.source ?? "api",
      nowMs: now,
    });

    if (!verdict.allow) {
      if (verdict.hardBlocked) {
        const denied = this.store.updateOutbox(draft.draftId, {
          state: "denied",
          verdict,
          now,
          error: verdict.findings
            .filter((f) => f.severity === "hard_block" || f.severity === "error")
            .map((f) => f.message)
            .join("; "),
        });
        if (denied) this.broker.publish({ kind: "outbox.updated", outbox: denied });
      }
      throw new HubError(403, "gate_denied", "Outbound policy gate denied send", {
        verdict,
      });
    }

    const reviewedHead = draft.verdict.findings.find(f => f.stage === "race_guard")?.details?.latestMessageId;
    const currentHead = verdict.findings.find(f => f.stage === "race_guard")?.details?.latestMessageId;
    if (req.confirmations?.raceOk && reviewedHead && reviewedHead !== currentHead) {
      throw new HubError(409, "stale_preview", "Another message arrived. Review the conversation again.");
    }

    const targetHost = this.resolveTargetHost(draft.channel);
    this.assertReplyMode(thread.channel, replyMode, excludeRecipients);
    this.store.listNewChat(thread.id, now);
    const customEdge = targetHost.startsWith(CUSTOM_EDGE_PREFIX);
    if (targetHost === "mac-edge" || targetHost === "upwork-edge" || customEdge) {
      if (
        draft.voiceNote ||
        // The worker's queue carries no expected recipient, so nobody would check the address.
        expectedRecipient !== undefined ||
        replyMode === "reply_all" ||
        replyMode === "forward_draft" ||
        replyMode === "private_note" ||
        ((targetHost === "upwork-edge" || customEdge) && draft.attachmentIds.length > 0)
      ) {
        throw new HubError(501, "unsupported_capability", "Unsupported edge message type");
      }
      const queued = this.store.updateOutbox(draft.draftId, {
        state: "queued",
        targetHost,
        clientRequestId: req.clientRequestId,
        verdict,
        error: null,
        now,
      })!;
      this.broker.publish({ kind: "outbox.updated", outbox: queued });
      return { outbox: queued, deduplicated: false };
    }

    const adapter = this.adapters.get(draft.channel);
    if (!adapter) {
      const failed = this.store.updateOutbox(draft.draftId, {
        state: "failed_before_send",
        clientRequestId: req.clientRequestId,
        verdict,
        error: `No cloud adapter registered for channel "${draft.channel}"`,
        now,
      })!;
      this.broker.publish({ kind: "outbox.updated", outbox: failed });
      throw new HubError(
        503,
        "adapter_unavailable",
        `No cloud adapter registered for channel "${draft.channel}"`,
      );
    }

    const capError = assertAdapterCapabilities(adapter.manifest.capabilities, {
      isGroup: draft.isGroup,
      hasAttachments: draft.attachmentIds.length > 0,
      voiceNote: draft.voiceNote,
    });
    if (capError) {
      const failed = this.store.updateOutbox(draft.draftId, {
        state: "failed_before_send",
        clientRequestId: req.clientRequestId,
        verdict,
        error: capError,
        now,
      })!;
      this.broker.publish({ kind: "outbox.updated", outbox: failed });
      throw new HubError(400, "unsupported_capability", capError);
    }

    const dispatching = this.store.updateOutbox(draft.draftId, {
      state: "dispatching",
      targetHost: "cloud",
      clientRequestId: req.clientRequestId,
      verdict,
      error: null,
      now,
    })!;
    this.broker.publish({ kind: "outbox.updated", outbox: dispatching });

    const loadedAttachments: NonNullable<AdapterSendRequest["attachments"]>[number][] = [];
    for (const attId of draft.attachmentIds) {
      const loaded = await this.media.readAttachment(attId);
      if (!loaded) continue;
      loadedAttachments.push({
        id: loaded.attachment.id,
        name: loaded.name,
        mime: loaded.mime,
        localPath: loaded.localPath,
        bytesBase64: Buffer.from(loaded.bytes).toString("base64"),
      });
    }
    const allLoaded = loadedAttachments.length === draft.attachmentIds.length;

    const sendReq: AdapterSendRequest = {
      clientRequestId: req.clientRequestId,
      accountId: draft.accountId,
      externalThreadId: draft.externalThreadId,
      text: draft.text,
      subject: draft.subject,
      cc: draft.cc.length > 0 ? draft.cc : undefined,
      replyToExternalId: draft.replyToExternalId,
      attachments: loadedAttachments.length > 0 ? loadedAttachments : undefined,
      isGroup: draft.isGroup,
      voiceNote: draft.voiceNote,
      kind: draft.voiceNote ? "voice" : "text",
      replyMode, excludeRecipients,
      ...(expectedRecipient !== undefined && { expectedRecipient }),
      ...(audio && preview && {
        audioAttachmentId: audio.audioAttachmentId, audioBytes: Uint8Array.from(preview.bytes),
        audioMimeType: audio.audioMimeType, durationMs: audio.durationMs,
        waveform: audio.waveform, expressive: audio.expressive,
      }),
    };

    let result: AdapterSendResult;
    try {
      result = allLoaded
        ? await adapter.send(sendReq)
        : { outcome: "failed_before_send", error: "An attached file could not be read, so nothing was sent" };
    } catch (err) {
      result = {
        outcome: "uncertain",
        error: err instanceof Error ? err.message : String(err),
      };
    }
    result = this.applyEarlyConfirmations(draft, result);

    const finalOutbox = this.store.updateOutbox(draft.draftId, {
      state: result.outcome,
      externalMessageId: result.externalMessageId ?? null,
      error: result.error ?? null,
      pendingDelivery: result.pendingDelivery,
      now: this.nowFn(),
    })!;
    this.publishSendResult(finalOutbox);

    if (result.outcome === "sent" && replyMode !== "forward_draft") {
      if (result.externalThreadId || result.recipientIds) this.store.adoptNewChat(draft.threadId, result);
      // WARNING: A sync during the send may have joined this chat to the channel's own. Read it again.
      const current = this.store.getThread(draft.threadId) ?? thread;
      this.recordSentOutboundMessage(draft, current, { ...result, startedAt: now }, preview?.attachment);
    }

    return { outbox: finalOutbox, deduplicated: false };
  }

  private applyEarlyConfirmations(
    draft: InternalOutboxRecord, result: AdapterSendResult,
  ): AdapterSendResult {
    if (result.outcome !== "uncertain" || !result.pendingDelivery) return result;
    const { unconfirmedIds: ids, ...receipt } = result.pendingDelivery;
    const room = receipt.externalThreadId ?? draft.externalThreadId;
    const unconfirmedIds = ids.filter((id) =>
      !this.earlyConfirmations.has(confirmationKey(draft.channel, draft.accountId, room, id)));
    return unconfirmedIds.length === 0 ? { outcome: "sent", ...receipt }
      : { ...result, pendingDelivery: { ...receipt, unconfirmedIds } };
  }

  private confirmDelivery(
    { channel, accountId, externalThreadId, externalMessageId }: Extract<InboundEvent, { kind: "message.delivered" }>,
  ): { thread: CommsThread | null; ingested: boolean } {
    if (this.pendingSends.size > 0) {
      const [oldest] = this.earlyConfirmations;
      if (oldest && this.earlyConfirmations.size >= MAX_EARLY_CONFIRMATIONS) this.earlyConfirmations.delete(oldest);
      this.earlyConfirmations.add(confirmationKey(channel, accountId, externalThreadId, externalMessageId));
    }
    const confirmed = this.store.confirmDelivery(channel, accountId, externalThreadId, externalMessageId, this.nowFn());
    if (!confirmed) return { thread: null, ingested: false };
    const { draft, outbox, receipt } = confirmed;
    this.publishSendResult(outbox);
    if (receipt.externalThreadId || receipt.recipientIds) this.store.adoptNewChat(draft.threadId, receipt);
    const target = this.store.getThread(draft.threadId);
    if (!target) return { thread: null, ingested: true };
    const voice = draft.options.audio && this.store.getAttachment(draft.options.audio.audioAttachmentId);
    this.recordSentOutboundMessage(draft, target, {
      externalMessageId: receipt.externalMessageId, startedAt: draft.createdAt,
    }, voice ? toAttachment(voice) : undefined);
    const thread = this.store.getThread(target.id)!;
    this.broker.publish({ kind: "thread.updated", thread });
    return { thread, ingested: true };
  }

  private publishSendResult(outbox: OutboxRecord): void {
    this.broker.publish({ kind: "outbox.updated", outbox });
    for (const stopped of this.store.listAttemptsStoppedBy(outbox)) {
      this.broker.publish({ kind: "outbox.updated", outbox: stopped });
    }
  }

  /** `startedAt` is the date to use when the channel reports none. It must not be later than the real send. */
  private recordSentOutboundMessage(
    draft: InternalOutboxRecord,
    thread: CommsThread,
    { externalMessageId, ts, startedAt }: Pick<AdapterSendResult, "ts"> & {
      readonly externalMessageId?: string | null; readonly startedAt: number;
    },
    audio?: CommsAttachment,
  ): void {
    const extId = externalMessageId ?? `local_${draft.clientRequestId ?? draft.draftId}`;
    // A sync can store the channel's own copy first. That one has the exact date, and any edits and reactions since.
    if (this.store.holdsSentMessage(draft.channel, draft.accountId, extId)) return;
    // A file belongs to one message. Two that were prepared with the same upload each get their own.
    const files = draft.attachmentIds.filter((id) => id !== audio?.id).flatMap((id) => this.store.getAttachment(id) ?? [])
      .map((file) => file.messageId
        ? this.store.saveAttachment({ ...file, id: `att_${randomUUID()}`, messageId: null, externalId: null }) : toAttachment(file));
    this.ingestInboundEvent({
      kind: "message.upserted",
      channel: draft.channel,
      accountId: draft.accountId,
      thread: {
        externalId: thread.externalId,
        accountId: thread.accountId,
        title: thread.title,
        isGroup: thread.isGroup,
        participantHandles: thread.participantHandles,
      },
      message: {
        externalId: extId,
        channel: draft.channel,
        sender: "Me",
        senderId: "me",
        isFromMe: true,
        ts: ts ?? startedAt,
        text: draft.text,
        subject: draft.subject,
        replyTo: draft.replyToExternalId ? { id: draft.replyToExternalId } : null,
        edits: [],
        deleted: false,
        reactions: [],
        attachments: audio ? [audio, ...files] : files,
        truncated: false,
        more: null,
        ...((ts || draft.replyMode === "private_note") && { extra: { ...(ts && { dated: true }),
          ...(draft.replyMode === "private_note" && { private: true }) } }),
      },
    });
  }

  syncEdgeContacts(req: EdgeContactsSyncRequest): EdgeContactsSyncResponse {
    const nonempty = (value: unknown) => typeof value === "string" && value.trim().length > 0;
    if (!nonempty(req?.edgeId) || !Array.isArray(req.contacts) || !req.contacts.every((c) =>
      nonempty(c?.externalId) && nonempty(c.displayName) &&
      Array.isArray(c.phones) && c.phones.every(nonempty) &&
      Array.isArray(c.emails) && c.emails.every(nonempty)
    )) {
      throw new HubError(400, "invalid_request", "Expected an edge ID and an array of contacts");
    }
    const result = this.store.syncEdgeContacts(req);
    this.macEdgeLastSeenAt = this.nowFn();
    return result;
  }

  ingestEdgeBatch(batch: EdgeInboundBatch): { ingested: number } {
    this.authorizeEdgeBatch(batch);
    let healthEvents: AdapterHealth[] = [];
    const touched = new Set<string>();
    const ingested = this.store.inTransaction(() => {
      healthEvents = this.upsertEdgeHealth(batch);
      if (batch.mode === "backfill") return this.storeBackfillEvents(this.edgeBatchEvents(batch), touched);
      let count = 0;
      for (const ev of this.edgeBatchEvents(batch)) {
        const res = this.ingestInboundEvent(ev);
        if (res.ingested) count += 1;
      }
      return count;
    });
    this.publishEdgeHealth(healthEvents);
    this.retriageOvertaken(touched);
    return { ingested };
  }

  async ingestEdgeBatchAsync(batch: EdgeInboundBatch): Promise<{ ingested: number }> {
    if (batch?.mode !== "backfill") return this.ingestEdgeBatch(batch);
    this.authorizeEdgeBatch(batch);
    const healthEvents = this.store.inTransaction(() => this.upsertEdgeHealth(batch));
    this.publishEdgeHealth(healthEvents);
    const events = this.edgeBatchEvents(batch);
    let ingested = 0;
    const touched = new Set<string>();
    for (let i = 0; i < events.length; i += EDGE_BACKFILL_CHUNK) {
      const chunk = events.slice(i, i + EDGE_BACKFILL_CHUNK);
      ingested += this.store.inTransaction(() => this.storeBackfillEvents(chunk, touched));
      if (i + EDGE_BACKFILL_CHUNK < events.length) await yieldToEventLoop();
    }
    this.retriageOvertaken(touched);
    return { ingested };
  }

  private authorizeEdgeBatch(batch: EdgeInboundBatch): void {
    if (batch?.mode !== undefined && batch.mode !== "live" && batch.mode !== "backfill") {
      throw new HubError(400, "invalid_request", 'Edge batch mode must be "live" or "backfill"');
    }
    const upwork = this.config.channels.upwork;
    const edgeUpwork = upwork?.enabled && upwork.mode === "edge";
    const incoming = [...batch.channels ?? [], ...batch.events ?? []];
    if (incoming.some(e => e.channel === "upwork" && !edgeUpwork)) {
      throw new HubError(403, "invalid_edge_channel", "Upwork edge sync is disabled");
    }
    const customEdge = this.isCustomEdgeId(batch.edgeId);
    for (const e of incoming) {
      const owner = this.edgeIdByChannel.get(e.channel);
      if (owner ? owner !== batch.edgeId : customEdge) {
        throw new HubError(403, "invalid_edge_channel", `Edge worker may not push "${e.channel}"`);
      }
    }
    if (!customEdge && batch.edgeId !== "upwork" && !incoming.some(e => e.channel === "upwork")) {
      this.macEdgeLastSeenAt = this.nowFn();
    }
  }

  private upsertEdgeHealth(batch: EdgeInboundBatch): AdapterHealth[] {
    const healthEvents: AdapterHealth[] = [];
    for (const h of batch.channels ?? []) {
      const chCfg = this.config.channels[h.channel];
      if (h.channel === "imessage" && chCfg?.backend === "imessage-rs") continue;
      const ownedByCustomEdge = this.edgeIdByChannel.has(h.channel);
      const merged: AdapterHealth = this.withChannelMeta({
        ...h,
        hostAffinity: h.channel === "upwork" ? "cloud" :
          ownedByCustomEdge ? (chCfg?.hostAffinity === "mac" ? "mac" : "cloud") : "mac",
        allowSends: Boolean(chCfg?.allowSends ?? h.allowSends),
        allowGroupSends: Boolean(chCfg?.allowGroupSends ?? h.allowGroupSends),
        queueDepth: this.store.countQueuedOutbox(h.channel),
        ...(ownedByCustomEdge && !h.transport ? { transport: "edge" as const } : {}),
      });
      this.store.upsertChannelHealth(merged);
      healthEvents.push(merged);
    }
    return healthEvents;
  }

  private publishEdgeHealth(healthEvents: readonly AdapterHealth[]): void {
    for (const merged of healthEvents) {
      this.broker.publish({ kind: "channel.health", health: merged });
    }
  }

  private edgeBatchEvents(batch: EdgeInboundBatch): InboundEvent[] {
    const skipImessage = this.config.channels.imessage?.backend === "imessage-rs";
    return (batch.events ?? []).filter(ev => !(skipImessage && ev.channel === "imessage"));
  }

  private storeBackfillEvents(events: readonly InboundEvent[], touched: Set<string>): number {
    let count = 0;
    for (const ev of events) {
      const res = this.store.ingestEvent({ ...ev, cursor: null });
      if (res.kind === "noop") continue;
      count += 1;
      if (res.thread) touched.add(res.thread.id);
    }
    return count;
  }

  pullEdgeOutbox(opts: {
    readonly edgeId: string;
    readonly channels?: readonly ChannelId[];
    readonly limit?: number;
  }): EdgePullResponse {
    if (this.isCustomEdgeId(opts.edgeId)) {
      const own = [...this.edgeIdByChannel].filter(([, id]) => id === opts.edgeId).map(([channel]) => channel);
      if (opts.channels?.some(c => !own.includes(c))) {
        throw new HubError(403, "invalid_edge_channel", "Edge worker may only claim its own channels");
      }
      const channels = opts.channels?.length ? opts.channels : own;
      const { items, records } = this.store.claimEdgeOutbox(
        channels, opts.limit, `${CUSTOM_EDGE_PREFIX}${opts.edgeId}`,
      );
      for (const rec of records) {
        this.broker.publish({ kind: "outbox.updated", outbox: rec });
      }
      return { items };
    }
    if (opts.channels?.some(c => this.edgeIdByChannel.has(c))) {
      throw new HubError(403, "invalid_edge_channel", "Channel belongs to another edge worker");
    }
    const wantsUpwork =
      opts.edgeId === "upwork" || Boolean(opts.channels?.includes("upwork"));
    if (wantsUpwork) {
      const upwork = this.config.channels.upwork;
      if (!upwork?.enabled || upwork.mode !== "edge") {
        throw new HubError(403, "invalid_edge_channel", "Upwork edge sync is disabled");
      }
      if (
        opts.edgeId !== "upwork" ||
        (opts.channels && opts.channels.some((c) => c !== "upwork"))
      ) {
        throw new HubError(
          403,
          "invalid_edge_channel",
          "Upwork edge pull may only claim upwork channel items",
        );
      }
      const { items, records } = this.store.claimEdgeOutbox(["upwork"], opts.limit, "upwork-edge");
      for (const rec of records) {
        this.broker.publish({ kind: "outbox.updated", outbox: rec });
      }
      return { items };
    }
    this.macEdgeLastSeenAt = this.nowFn();
    const { items, records } = this.store.claimEdgeOutbox(opts.channels, opts.limit, "mac-edge");
    for (const rec of records) {
      this.broker.publish({ kind: "outbox.updated", outbox: rec });
    }
    const attachmentRequests = this.macFiles.waiting(opts.channels);
    return attachmentRequests.length > 0 ? { items, attachmentRequests } : { items };
  }

  private isCustomEdgeId(edgeId: unknown): edgeId is string {
    if (typeof edgeId !== "string") return false;
    for (const id of this.edgeIdByChannel.values()) if (id === edgeId) return true;
    return false;
  }

  ackEdgeOutbox(req: EdgeAckRequest): { outbox: OutboxRecord } {
    const existing = this.store.getOutboxByDraftId(req.draftId);
    if (!existing) {
      throw new HubError(404, "draft_not_found", `Outbox draft "${req.draftId}" not found`);
    }
    if (existing.targetHost === "upwork-edge") {
      if (req.edgeId !== "upwork") {
        throw new HubError(
          409,
          "invalid_target_host",
          `Outbox draft "${req.draftId}" is assigned to upwork-edge`,
        );
      }
    } else if (existing.targetHost.startsWith(CUSTOM_EDGE_PREFIX)) {
      if (req.edgeId !== existing.targetHost.slice(CUSTOM_EDGE_PREFIX.length)) {
        throw new HubError(
          409,
          "invalid_target_host",
          `Outbox draft "${req.draftId}" is assigned to another edge worker`,
        );
      }
    } else if (existing.targetHost === "mac-edge") {
      if (req.edgeId === "upwork" || this.isCustomEdgeId(req.edgeId)) {
        throw new HubError(
          409,
          "invalid_target_host",
          `Outbox draft "${req.draftId}" is assigned to mac-edge`,
        );
      }
      this.macEdgeLastSeenAt = this.nowFn();
    } else {
      throw new HubError(
        409,
        "invalid_target_host",
        `Outbox draft "${req.draftId}" is not assigned to an edge worker`,
      );
    }

    // Workers repeat a report when they miss the answer, sometimes much later. Once a message counts as sent, that stands.
    const isKnown = existing.state === "sent";
    const updated = isKnown ? toPublicOutbox(existing) : this.store.updateOutbox(req.draftId, {
      state: req.outcome,
      externalMessageId: req.externalMessageId ?? null,
      error: req.error ?? null,
      now: this.nowFn(),
    })!;
    if (!isKnown) this.publishSendResult(updated);

    // Also for a repeated report, because storing the message can have failed the first time.
    const thread = req.outcome === "sent" ? this.store.getThread(existing.threadId) : null;
    if (thread) {
      this.recordSentOutboundMessage(existing, thread, {
        externalMessageId: updated.externalMessageId,
        ts: req.ts,
        startedAt: existing.state === "dispatching" ? existing.updatedAt : existing.createdAt,
      });
    }

    return { outbox: updated };
  }
}
