import type {
  AdapterCapabilities,
  AdapterDisplayMeta,
  AdapterHealth,
  AdapterManifest,
  AdapterSendRequest,
  AdapterSendResult,
  AdapterStatus,
  AdapterThreadActionRequest,
  AdapterThreadActionResult,
  AdapterTransport,
  AdapterWebhookRequest,
  ChannelAdapter,
  CommsReaction,
  ChannelId,
  FullReadEnvelope,
  HistoryOptions,
  InboundEvent,
} from "@comms-hub/contracts";
import { MSGSCHEMA_VERSION, validateEnvelope } from "@comms-hub/contracts";
import { createHealthSnapshot } from "./helpers.ts";

export interface HttpBridgeOptions {
  readonly displayName?: string;
  readonly displayMeta?: AdapterDisplayMeta;
  /** Defaults to "http-bridge", or "webhook" when `webhookOnly` is set. */
  readonly transport?: AdapterTransport;
  /** Bridge root, e.g. `http://127.0.0.1:8080`. Without it the adapter only accepts webhooks. */
  readonly baseUrl?: string;
  /** Sent in the `authHeader` header (default `X-API-Key`). */
  readonly apiKey?: string;
  /** Sent as `Authorization: Bearer <token>`. */
  readonly bearerToken?: string;
  /** Header name that carries `apiKey`. */
  readonly authHeader?: string;
  readonly allowSends?: boolean;
  readonly allowGroupSends?: boolean;
  /** Push-only: no polling, no outbound calls. Events arrive through `handleWebhook`. */
  readonly webhookOnly?: boolean;
  readonly capabilities?: Partial<AdapterCapabilities>;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

const EVENT_KINDS = new Set(["message.upserted", "message.edited", "message.reaction", "message.deleted", "thread.read"]);
const SEND_OUTCOMES = new Set(["sent", "uncertain", "failed_before_send"]);
const STATUSES = new Set<AdapterStatus>(["connected", "degraded", "offline", "paused", "unconfigured"]);

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isReaction(value: unknown): value is CommsReaction {
  return isObject(value) && !!str(value.key) && !!str(value.sender) &&
    [value.emoji, value.senderId, value.externalId].every(v => v === undefined || v === null || typeof v === "string");
}

function shortError(value: unknown): string | null {
  const text = str(value)?.trim();
  return text ? text.slice(0, 300) : null;
}

/**
 * A config-only adapter for any bridge that speaks the comms-hub HTTP bridge contract
 * (see docs/plugins-and-bridges.md), or for push-only services that POST events to
 * `/api/webhooks/:channel`.
 */
export class HttpBridgeAdapter implements ChannelAdapter {
  readonly manifest: AdapterManifest;
  syncCursor?: string;
  private readonly options: HttpBridgeOptions;
  private readonly baseUrl: string | null;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private lastSyncAt: number | null = null;
  private lastError: string | null = null;

  constructor(channel: ChannelId, opts: HttpBridgeOptions = {}) {
    if (typeof channel !== "string" || !channel.trim()) throw new Error("HttpBridgeAdapter needs a channel id");
    this.options = opts;
    const base = opts.baseUrl?.trim().replace(/\/+$/, "");
    this.baseUrl = base ? base : null;
    if (this.baseUrl && !/^https?:\/\//i.test(this.baseUrl)) {
      throw new Error(`HttpBridgeAdapter baseUrl for "${channel}" must be http(s)`);
    }
    this.now = opts.now ?? Date.now;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    const transport = opts.transport ?? (opts.webhookOnly ? "webhook" : "http-bridge");
    this.manifest = {
      id: channel,
      displayName: opts.displayName?.trim() || channel,
      hostAffinity: "cloud",
      version: "0.1.0",
      transport,
      ...(opts.displayMeta && { displayMeta: opts.displayMeta }),
      capabilities: {
        reply: true, react: false, edit: false, delete: false, markRead: false,
        attachments: false, voiceNotes: false, subject: false, threads: true,
        realtime: Boolean(opts.webhookOnly), groupSend: Boolean(opts.allowGroupSends),
        ...opts.capabilities,
      },
    };
  }

  private get pushOnly(): boolean {
    return Boolean(this.options.webhookOnly) || !this.baseUrl;
  }

  private headers(json: boolean): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (json) headers["Content-Type"] = "application/json";
    if (this.options.apiKey) headers[this.options.authHeader?.trim() || "X-API-Key"] = this.options.apiKey;
    if (this.options.bearerToken) headers.Authorization = `Bearer ${this.options.bearerToken}`;
    return headers;
  }

  private async call(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
    if (!this.baseUrl) throw new Error("Bridge baseUrl is not configured");
    const hasBody = init.body !== undefined;
    return this.fetchImpl(this.baseUrl + path, {
      method: init.method ?? (hasBody ? "POST" : "GET"),
      headers: { ...this.headers(hasBody), ...init.headers },
      body: hasBody ? JSON.stringify(init.body) : undefined,
      // WARNING: Following a redirect could forward credentials to another host.
      redirect: "error",
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
    });
  }

  private async getJson(path: string): Promise<unknown> {
    const res = await this.call(path);
    if (!res.ok) throw new Error(`Bridge HTTP ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new Error("Bridge returned invalid JSON");
    }
  }

  /** Checks one event from a bridge or webhook, filling the channel when it is left out. */
  normalizeEvent(raw: unknown): InboundEvent {
    if (!isObject(raw) || typeof raw.kind !== "string" || !EVENT_KINDS.has(raw.kind)) {
      throw new Error("Bridge event has no valid kind");
    }
    const channel = raw.channel ?? this.manifest.id;
    if (channel !== this.manifest.id) throw new Error("Bridge event is for a different channel");
    const accountId = str(raw.accountId) ?? "default";
    if (raw.kind === "message.upserted") {
      const thread = raw.thread;
      const message = raw.message;
      if (!isObject(thread) || !str(thread.externalId) || !isObject(message) || !str(message.externalId) ||
          typeof message.text !== "string" || typeof message.ts !== "number" || !Number.isFinite(message.ts)) {
        throw new Error("Bridge message event is missing thread.externalId, message.externalId, text or ts");
      }
      if (message.channel !== undefined && message.channel !== this.manifest.id) {
        throw new Error("Bridge event is for a different channel");
      }
      return {
        ...(raw as unknown as InboundEvent & { kind: "message.upserted" }),
        channel: this.manifest.id,
        accountId,
        thread: {
          ...thread,
          externalId: thread.externalId as string,
          accountId: str(thread.accountId) ?? accountId,
          title: str(thread.title) ?? (thread.externalId as string),
          isGroup: thread.isGroup === true,
          participantHandles: Array.isArray(thread.participantHandles)
            ? thread.participantHandles.filter((h): h is string => typeof h === "string") : [],
        },
        message: {
          ...message,
          externalId: message.externalId as string,
          channel: this.manifest.id,
          sender: str(message.sender) ?? "",
          isFromMe: message.isFromMe === true,
          ts: message.ts,
          text: message.text,
          edits: Array.isArray(message.edits) ? message.edits : [],
          deleted: message.deleted === true,
          reactions: Array.isArray(message.reactions) ? message.reactions.filter(isReaction) : [],
          attachments: Array.isArray(message.attachments) ? message.attachments : [],
          truncated: message.truncated === true,
        } as (InboundEvent & { kind: "message.upserted" })["message"],
      };
    }
    if (!str(raw.externalThreadId)) throw new Error("Bridge event is missing externalThreadId");
    if (raw.kind === "message.edited" || raw.kind === "message.reaction") {
      const { reaction } = raw;
      const valid = raw.kind === "message.edited"
        ? typeof raw.text === "string" && Number.isFinite(raw.ts)
        : isReaction(reaction);
      if (!str(raw.externalMessageId) || !valid) throw new Error(`Bridge ${raw.kind} event is incomplete`);
      return { ...(raw as unknown as InboundEvent), channel: this.manifest.id, accountId } as InboundEvent;
    }
    if (raw.kind === "message.deleted") {
      if (!str(raw.externalMessageId)) throw new Error("Bridge delete event is missing externalMessageId");
      return {
        kind: "message.deleted", channel: this.manifest.id, accountId,
        externalThreadId: raw.externalThreadId as string, externalMessageId: raw.externalMessageId as string,
        cursor: str(raw.cursor) ?? null,
      };
    }
    return {
      kind: "thread.read", channel: this.manifest.id, accountId,
      externalThreadId: raw.externalThreadId as string,
      unreadCount: typeof raw.unreadCount === "number" ? raw.unreadCount : 0,
      cursor: str(raw.cursor) ?? null,
    };
  }

  private normalizeBatch(body: unknown): InboundEvent[] {
    const list = Array.isArray(body) ? body : isObject(body) && Array.isArray(body.events) ? body.events : null;
    if (!list) throw new Error("Expected an array of events or { events: [...] }");
    return list.map(ev => this.normalizeEvent(ev));
  }

  async health(): Promise<AdapterHealth> {
    const base = {
      allowSends: Boolean(this.options.allowSends),
      allowGroupSends: Boolean(this.options.allowGroupSends),
      lastSyncAt: this.lastSyncAt,
    };
    if (this.pushOnly) {
      return this.decorate(createHealthSnapshot(this.manifest, { ...base, status: "connected", lastError: null }));
    }
    try {
      const res = await this.call("/health");
      if (!res.ok) {
        return this.decorate(createHealthSnapshot(this.manifest, {
          ...base, status: "degraded", lastError: `Bridge health check failed (HTTP ${res.status})`,
        }));
      }
      const body: unknown = await res.json().catch(() => ({}));
      const reported = isObject(body) ? body : {};
      const status = typeof reported.status === "string" && STATUSES.has(reported.status as AdapterStatus)
        ? reported.status as AdapterStatus : "connected";
      return this.decorate(createHealthSnapshot(this.manifest, {
        ...base,
        status: this.lastError && status === "connected" ? "degraded" : status,
        lastError: shortError(reported.lastError) ?? this.lastError,
        details: isObject(reported.details) ? reported.details : undefined,
      }));
    } catch {
      return this.decorate(createHealthSnapshot(this.manifest, {
        ...base, status: "degraded", lastError: "Bridge unreachable",
      }));
    }
  }

  private decorate(health: AdapterHealth): AdapterHealth {
    return {
      ...health,
      displayName: this.manifest.displayName,
      transport: this.manifest.transport,
      ...(this.manifest.displayMeta && { displayMeta: this.manifest.displayMeta }),
    };
  }

  async *syncSince(cursor: string | null): AsyncIterable<InboundEvent> {
    if (this.pushOnly) return;
    let events: InboundEvent[];
    let next: string | null | undefined;
    try {
      const query = cursor ? `?since=${encodeURIComponent(cursor)}` : "";
      const body = await this.getJson(`/events${query}`);
      events = this.normalizeBatch(body);
      next = isObject(body) ? (str(body.cursor) ?? (body.cursor === null ? null : undefined)) : undefined;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : "Bridge sync failed";
      throw err instanceof Error ? err : new Error(this.lastError);
    }
    if (next) this.syncCursor = next;
    this.lastSyncAt = this.now();
    this.lastError = null;
    yield* events;
  }

  async fetchThreadHistory(externalThreadId: string, opts: HistoryOptions = {}): Promise<FullReadEnvelope> {
    const params = new URLSearchParams();
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts.before) params.set("before", opts.before);
    if (opts.accountId) params.set("accountId", opts.accountId);
    const query = params.toString() ? `?${params}` : "";
    const body = await this.getJson(`/threads/${encodeURIComponent(externalThreadId)}/messages${query}`);
    if (!isObject(body) || body.schema !== MSGSCHEMA_VERSION || !Array.isArray(body.messages)) {
      throw new Error(`Bridge history must be a ${MSGSCHEMA_VERSION} envelope with messages`);
    }
    if (body.channel !== undefined && body.channel !== this.manifest.id) {
      throw new Error("Bridge history is for a different channel");
    }
    const envelope = { ...body, channel: this.manifest.id } as unknown as FullReadEnvelope;
    const problems = validateEnvelope(envelope);
    if (problems.length) throw new Error(`Invalid bridge history: ${problems.slice(0, 3).join("; ")}`);
    return envelope;
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResult> {
    const blocked = (error: string): AdapterSendResult => ({ outcome: "failed_before_send", error });
    if (!this.options.allowSends) return blocked("Sends are disabled for this channel");
    if (req.isGroup && !this.options.allowGroupSends) return blocked("Group sends are disabled for this channel");
    if (!req.clientRequestId) return blocked("clientRequestId is required");
    if (!req.text.trim() && !req.attachments?.length && !req.voiceNote) return blocked("Nothing to send");
    if (this.options.webhookOnly || !this.baseUrl) return blocked("Channel has no bridge to send through");

    const { audioBytes, ...rest } = req;
    const payload = {
      ...rest,
      ...(audioBytes && { audioBytesBase64: Buffer.from(audioBytes).toString("base64") }),
    };
    let res: Response;
    try {
      res = await this.call("/send", { body: payload, headers: { "Idempotency-Key": req.clientRequestId } });
    } catch {
      return { outcome: "uncertain", error: "Bridge did not answer the send" };
    }
    const body: unknown = await res.json().catch(() => null);
    const bridgeError = isObject(body) ? shortError(body.error) : null;
    if (res.status >= 400 && res.status < 500) {
      return blocked(bridgeError ?? `Bridge rejected send (HTTP ${res.status})`);
    }
    if (!res.ok) return { outcome: "uncertain", error: bridgeError ?? `Bridge HTTP ${res.status}` };
    if (!isObject(body) || typeof body.outcome !== "string" || !SEND_OUTCOMES.has(body.outcome)) {
      return { outcome: "uncertain", error: "Bridge returned no valid send outcome" };
    }
    return {
      outcome: body.outcome as AdapterSendResult["outcome"],
      externalMessageId: str(body.externalMessageId) ?? null,
      ...(str(body.externalThreadId) && { externalThreadId: str(body.externalThreadId) }),
      ...(Array.isArray(body.recipientIds) && {
        recipientIds: body.recipientIds.filter((id): id is string => typeof id === "string"),
      }),
      ...(typeof body.ts === "number" && Number.isFinite(body.ts) && { ts: body.ts }),
      error: bridgeError,
    };
  }

  react(externalThreadId: string, externalMessageId: string, emoji: string, opts?: { accountId?: string; remove?: boolean }) {
    return this.mutate("react", "/reactions", {
      externalThreadId, externalMessageId, emoji, accountId: opts?.accountId, remove: Boolean(opts?.remove),
    });
  }

  editMessage(externalThreadId: string, id: string, text: string, opts?: { accountId?: string }) {
    return this.mutate("edit", `/messages/${encodeURIComponent(id)}`, { externalThreadId, text, accountId: opts?.accountId });
  }

  deleteMessage(externalThreadId: string, id: string, opts?: { accountId?: string }) {
    return this.mutate("delete", `/messages/${encodeURIComponent(id)}`, { externalThreadId, accountId: opts?.accountId });
  }

  private async mutate(action: "react" | "edit" | "delete", path: string, body: unknown) {
    if (!this.options.allowSends || this.pushOnly || !this.manifest.capabilities[action]) {
      return { ok: false, error: "Bridge mutation disabled" };
    }
    const method = { react: "POST", edit: "PATCH", delete: "DELETE" }[action];
    const res = await this.call(path, { method, body });
    if (res.status === 204) return { ok: true };
    const result: unknown = await res.json().catch(() => null);
    if (res.ok && isObject(result) && result.ok === true) return { ok: true };
    return { ok: false, error: (isObject(result) && shortError(result.error)) || `Bridge mutation failed (HTTP ${res.status})` };
  }

  async markRead(externalThreadId: string, accountId: string): Promise<void> {
    if (!this.manifest.capabilities.markRead || this.pushOnly) return;
    const res = await this.call(`/threads/${encodeURIComponent(externalThreadId)}/read`, { body: { accountId } });
    if (!res.ok) throw new Error(`Bridge HTTP ${res.status}`);
  }

  async performThreadAction(req: AdapterThreadActionRequest): Promise<AdapterThreadActionResult> {
    if (this.pushOnly) throw new Error("Channel has no bridge for thread actions");
    const res = await this.call(`/threads/${encodeURIComponent(req.externalThreadId)}/actions`, { body: req });
    if (!res.ok) throw new Error(`Bridge HTTP ${res.status}`);
    const body: unknown = await res.json().catch(() => null);
    if (!isObject(body)) return { ok: true };
    const externalDraftId = str(body.externalDraftId);
    return {
      ok: body.ok !== false,
      ...(externalDraftId ? { externalDraftId } : {}),
      ...(isObject(body.applied) ? { applied: body.applied } : {}),
    };
  }

  async handleWebhook(req: AdapterWebhookRequest): Promise<InboundEvent[]> {
    if (req.channel !== this.manifest.id) throw new Error("Webhook is for a different channel");
    const events = this.normalizeBatch(req.body);
    this.lastSyncAt = this.now();
    return events;
  }
}
