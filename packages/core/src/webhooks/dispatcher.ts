import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  WEBHOOK_EVENT_TYPES,
  type CommsHubEvent,
  type CreateWebhookRequest,
  type CreateWebhookResponse,
  type DeleteWebhookResponse,
  type ListWebhooksResponse,
  type OutboundWebhook,
  type OutboxRecord,
  type ReplayWebhookResponse,
  type TestWebhookResponse,
  type UpdateWebhookRequest,
  type WebhookDeliveriesResponse,
  type WebhookDelivery,
  type WebhookEventFilter,
  type WebhookEventType,
  type WebhookPayload,
  type WebhookResponse,
} from "@comms-hub/contracts";
import { retryAfterMs } from "@comms-hub/adapter-sdk";
import { eventContext, matches, metadata, parseFilters, parsePayloadMode } from "./filters.ts";
import { HubError } from "../errors.ts";
import type { EventBroker } from "../events/broker.ts";
import type { SqliteStore, StoredWebhook } from "../store/sqliteStore.ts";

const MAX_ATTEMPTS = 3;
const MAX_CONCURRENT_PER_WEBHOOK = 4;
const MAX_QUEUED_PER_WEBHOOK = 1000;
const MAX_FINGERPRINTS = 5000;

const PRIVATE_NETWORKS = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) PRIVATE_NETWORKS.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2002::", 16],
  ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) PRIVATE_NETWORKS.addSubnet(network, prefix, "ipv6");

export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/%.*$/, "");
  const family = isIP(bare);
  return family === 0 || PRIVATE_NETWORKS.check(bare, family === 6 ? "ipv6" : "ipv4");
}

export function validateWebhookUrl(
  raw: unknown, allowPrivateUrls = false, allowedPrivateUrls: readonly string[] = [],
): string {
  const url = typeof raw === "string" && raw.length <= 2048 ? URL.parse(raw) : null;
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new HubError(400, "invalid_webhook_url", "Webhook url must be an absolute http or https URL");
  }
  if (url.username || url.password) {
    throw new HubError(400, "invalid_webhook_url", "Webhook url must not contain credentials");
  }
  url.hash = "";
  if (!allowPrivateUrls) {
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    const blocked = isIP(host)
      ? isPrivateAddress(host)
      : !host.includes(".") || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host);
    if (blocked && !(isIP(host) && allowedPrivateUrls.includes(url.href))) {
      throw new HubError(
        400, "private_webhook_url",
        "Private webhook target blocked. Configure an exact IP URL in webhooks.allowedPrivateUrls",
      );
    }
  }
  return url.href;
}

export function signWebhookBody(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

interface WebhookRequest {
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
}
type WebhookTransport = (url: string, req: WebhookRequest) => Promise<{
  status: number; retryAfter?: string | null;
}>;

class BlockedAddressError extends Error {}

/** Checks the address the socket actually connects to, so DNS cannot be used to reach a private host. */
function createSocketTransport(allowPrivateUrls: boolean): WebhookTransport {
  const lookup: LookupFunction = (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
      const first = addresses?.[0];
      if (err || !first) {
        callback(err ?? new Error(`No address found for ${hostname}`), "", 0);
      } else if (!allowPrivateUrls && addresses.some((a) => isPrivateAddress(a.address))) {
        callback(new BlockedAddressError("Webhook host resolves to a private address"), "", 0);
      } else if (options.all) {
        callback(null, addresses);
      } else {
        callback(null, first.address, first.family);
      }
    });
  };
  return (url, { headers, body, signal }) => new Promise((resolve, reject) => {
    const request = url.startsWith("https:") ? httpsRequest : httpRequest;
    const req = request(url, {
      method: "POST", signal, lookup,
      headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
    }, (res) => {
      res.on("error", () => undefined);
      resolve({ status: res.statusCode ?? 0, retryAfter: res.headers["retry-after"] });
      res.destroy();
    });
    req.on("error", reject);
    req.end(body);
  });
}

function createFetchTransport(fetchImpl: typeof fetch): WebhookTransport {
  return async (url, { headers, body, signal }) => {
    const res = await fetchImpl(url, { method: "POST", headers, body, signal, redirect: "manual" });
    await res.body?.cancel();
    return { status: res.status, retryAfter: res.headers.get("retry-after") };
  };
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const code = (err.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? `${err.message} (${code})` : err.message || err.name;
}

function publicOutbox(o: OutboxRecord): OutboxRecord {
  return {
    draftId: o.draftId, clientRequestId: o.clientRequestId, threadId: o.threadId, channel: o.channel,
    targetHost: o.targetHost, state: o.state, text: o.text, textHash: o.textHash,
    externalMessageId: o.externalMessageId, error: o.error, createdAt: o.createdAt, updatedAt: o.updatedAt,
  };
}

function toWebhookEvent(ev: CommsHubEvent): { type: WebhookEventType; data: Record<string, unknown> } | null {
  switch (ev.kind) {
    case "message.created":
      if (ev.message.deleted) return null;
      return {
        type: ev.message.isFromMe ? "message.sent" : "message.received",
        data: { thread: ev.thread, message: ev.message },
      };
    case "message.updated":
      return { type: "message.updated", data: { threadId: ev.threadId, message: ev.message } };
    case "thread.updated":
      return { type: "thread.updated", data: { thread: ev.thread } };
    case "decision.updated":
      return { type: "decision.updated", data: { threadId: ev.threadId, decision: ev.decision } };
    case "outbox.updated":
      return { type: "outbox.updated", data: { outbox: publicOutbox(ev.outbox) } };
    case "channel.health":
      return { type: "channel.status", data: { channel: ev.health.channel, health: ev.health } };
    default:
      return null;
  }
}

function validateFields(request: unknown): void {
  const allowed = ["url", "events", "secret", "enabled", "description", "filters", "payloadMode"];
  if (!request || typeof request !== "object" || Array.isArray(request) ||
      Object.keys(request).some(key => !allowed.includes(key))) {
    throw new HubError(400, "invalid_request", "Expected a webhook object with known fields");
  }
}

function parseEvents(raw: unknown): readonly WebhookEventFilter[] {
  const known: readonly unknown[] = ["*", ...WEBHOOK_EVENT_TYPES];
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((e) => !known.includes(e))) {
    throw new HubError(400, "invalid_webhook_events", `events must be a non-empty list of: ${known.join(", ")}`);
  }
  return [...new Set(raw as WebhookEventFilter[])];
}

function parseSecret(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length < 8 || raw.length > 512) {
    throw new HubError(400, "invalid_webhook_secret", "secret must be 8 to 512 characters");
  }
  return raw;
}

function parseEnabled(raw: unknown): boolean {
  if (typeof raw !== "boolean") throw new HubError(400, "invalid_request", "enabled must be a boolean");
  return raw;
}

function parseDescription(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== "string" || raw.length > 500) {
    throw new HubError(400, "invalid_request", "description must be a string of at most 500 characters");
  }
  return raw.trim() || null;
}

function toPublic(hook: StoredWebhook, store: SqliteStore): OutboundWebhook {
  const { secret, ...rest } = hook;
  return { ...rest, hasSecret: secret.length > 0, health: store.webhookHealth(hook.id) };
}

interface Queue {
  readonly active: Set<string>;
  readonly controller: AbortController;
  scheduled: boolean;
  dropped: number;
}

export interface WebhookDispatcherOptions {
  readonly store: SqliteStore;
  readonly broker: EventBroker;
  readonly allowPrivateUrls?: boolean;
  readonly allowedPrivateUrls?: readonly string[];
  readonly fetchImpl?: typeof fetch;
  readonly nowFn?: () => number;
  readonly timeoutMs?: number;
  readonly retryBaseMs?: number;
}

export class WebhookDispatcher {
  private readonly store: SqliteStore;
  private readonly allowPrivateUrls: boolean;
  private readonly allowedPrivateUrls: readonly string[];
  private readonly transport: WebhookTransport;
  private readonly nowFn: () => number;
  private readonly timeoutMs: number;
  private readonly retryBaseMs: number;
  private readonly unsubscribe: () => void;
  private readonly hooks = new Map<string, StoredWebhook>();
  private readonly queues = new Map<string, Queue>();
  private readonly running = new Set<Promise<unknown>>();
  private readonly fingerprints = new Map<string, string>();
  private readonly closing = new AbortController();

  constructor(opts: WebhookDispatcherOptions) {
    this.store = opts.store;
    this.allowPrivateUrls = opts.allowPrivateUrls ?? false;
    this.allowedPrivateUrls = [...(opts.allowedPrivateUrls ?? [])];
    this.transport = opts.fetchImpl
      ? createFetchTransport(opts.fetchImpl)
      : createSocketTransport(this.allowPrivateUrls);
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.retryBaseMs = opts.retryBaseMs ?? 1000;
    for (const hook of this.store.listWebhooks()) {
      this.hooks.set(hook.id, hook);
      if (hook.enabled) this.schedule(hook.id);
    }
    this.unsubscribe = opts.broker.subscribe(undefined, (ev) => this.onEvent(ev)).unsubscribe;
  }

  list(): ListWebhooksResponse {
    return { supportsFilters: true, webhooks: [...this.hooks.values()].map(hook => toPublic(hook, this.store)) };
  }

  create(req: CreateWebhookRequest): CreateWebhookResponse {
    validateFields(req);
    const now = this.nowFn();
    const hook: StoredWebhook = {
      id: `wh_${randomUUID()}`,
      url: validateWebhookUrl(req?.url, this.allowPrivateUrls, this.allowedPrivateUrls),
      filters: req.filters === undefined ? {} : parseFilters(req.filters),
      payloadMode: req.payloadMode === undefined ? "metadata" : parsePayloadMode(req.payloadMode),
      events: req.events === undefined ? ["*"] : parseEvents(req.events),
      secret: req.secret === undefined ? `whsec_${randomBytes(32).toString("base64url")}` : parseSecret(req.secret),
      enabled: req.enabled === undefined ? false : parseEnabled(req.enabled),
      description: req.description === undefined ? null : parseDescription(req.description),
      createdAt: now,
      updatedAt: now,
    };
    this.save(hook);
    return { webhook: toPublic(hook, this.store), secret: hook.secret };
  }

  update(id: string, patch: UpdateWebhookRequest): WebhookResponse {
    const current = this.require(id);
    validateFields(patch);
    const hook: StoredWebhook = {
      ...current,
      ...(patch?.filters !== undefined && { filters: parseFilters(patch.filters) }),
      ...(patch?.payloadMode !== undefined && { payloadMode: parsePayloadMode(patch.payloadMode) }),
      ...(patch?.url !== undefined && { url: validateWebhookUrl(patch.url, this.allowPrivateUrls, this.allowedPrivateUrls) }),
      ...(patch?.events !== undefined && { events: parseEvents(patch.events) }),
      ...(patch?.secret !== undefined && { secret: parseSecret(patch.secret) }),
      ...(patch?.enabled !== undefined && { enabled: parseEnabled(patch.enabled) }),
      ...(patch?.description !== undefined && { description: parseDescription(patch.description) }),
      updatedAt: this.nowFn(),
    };
    const destinationChanged = hook.url !== current.url ||
      hook.secret !== current.secret || (hook.payloadMode ?? "full") !== (current.payloadMode ?? "full") ||
      !isDeepStrictEqual(hook.events, current.events) || !isDeepStrictEqual(hook.filters ?? {}, current.filters ?? {});
    const routingChanged = destinationChanged || hook.enabled !== current.enabled;
    this.store.inTransaction(() => {
      this.store.saveWebhook(hook);
      if (destinationChanged) this.store.clearWebhookDeadLetters(id);
      if (routingChanged) this.store.clearPendingWebhooks(id);
    });
    this.hooks.set(id, hook);
    if (routingChanged) this.cancel(id);
    return { webhook: toPublic(hook, this.store) };
  }

  delete(id: string): DeleteWebhookResponse {
    this.require(id);
    this.store.deleteWebhook(id);
    this.hooks.delete(id);
    this.cancel(id);
    return { ok: true, id };
  }

  async test(id: string): Promise<TestWebhookResponse> {
    const hook = this.require(id);
    const delivery = await this.track(this.deliver(
      hook, { id: `whd_${randomUUID()}`, type: "webhook.test", timestamp: this.nowFn(),
        data: { webhookId: id, message: "Comms Hub test event" } }, 1, this.closing.signal,
    ));
    return { ok: delivery.ok, delivery };
  }

  replayDelivery(subscriptionId: string, deliveryId: string): ReplayWebhookResponse {
    const hook = this.require(subscriptionId);
    if (!hook.enabled) throw new HubError(409, "webhook_paused", "Enable the webhook before replaying deliveries");
    this.store.requeueWebhook(subscriptionId, deliveryId, MAX_QUEUED_PER_WEBHOOK);
    this.schedule(subscriptionId);
    return { ok: true, deliveryId };
  }

  deliveries(id: string, limit?: number): WebhookDeliveriesResponse {
    this.require(id);
    return { deliveries: this.store.listWebhookDeliveries(id, limit) };
  }

  /** Leave unacknowledged jobs in SQLite for the next process, including their original delivery IDs. */
  async close(): Promise<void> {
    this.unsubscribe();
    this.queues.clear();
    this.closing.abort(new Error("Comms Hub is shutting down"));
    await Promise.allSettled(this.running);
  }

  private require(id: string): StoredWebhook {
    const hook = this.hooks.get(id);
    if (!hook) throw new HubError(404, "webhook_not_found", `Webhook "${id}" not found`);
    return hook;
  }

  private save(hook: StoredWebhook): void {
    this.store.saveWebhook(hook);
    this.hooks.set(hook.id, hook);
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.running.add(work);
    const done = (): void => void this.running.delete(work);
    work.then(done, done);
    return work;
  }

  private onEvent(ev: CommsHubEvent): void {
    if (this.closing.signal.aborted) return;
    const hooks = [...this.hooks.values()].filter((h) => h.enabled);
    if (hooks.length === 0) return;
    const event = toWebhookEvent(ev);
    if (!event || this.isRepeat(ev)) return;
    const context = eventContext(ev, this.store);
    for (const hook of hooks) {
      if (!hook.events.includes("*") && !hook.events.includes(event.type)) continue;
      if (hook.filters && !matches(hook.filters, context)) continue;
      const payload = {
        id: `whd_${randomUUID()}`, type: event.type, timestamp: ev.ts,
        data: hook.payloadMode === "metadata" ? metadata(context) : event.data,
      };
      const queued = this.store.enqueueWebhook(hook.id, payload, MAX_QUEUED_PER_WEBHOOK);
      const queue = this.schedule(hook.id);
      if (!queued) queue.dropped += 1;
    }
  }

  /** Polling re-reads recent items and syncs report health every time. Only real changes go out. */
  private isRepeat(ev: CommsHubEvent): boolean {
    let key: string;
    let value: unknown;
    if (ev.kind === "message.created" || ev.kind === "message.updated") {
      key = ev.message.id;
      value = ev.message;
    } else if (ev.kind === "thread.updated") {
      const { decision, ...thread } = ev.thread;
      key = ev.thread.id;
      value = [thread, decision?.action, decision?.priority];
    } else if (ev.kind === "channel.health") {
      key = `channel:${ev.health.channel}`;
      value = [ev.health.status, ev.health.lastError];
      if (!this.fingerprints.has(key) && ev.health.status === "connected" && !ev.health.lastError) {
        this.remember(key, value);
        return true;
      }
    } else {
      return false;
    }
    return !this.remember(key, value);
  }

  private remember(key: string, value: unknown): boolean {
    const next = createHash("sha256").update(JSON.stringify(value)).digest("base64url");
    const changed = this.fingerprints.get(key) !== next;
    this.fingerprints.delete(key);
    this.fingerprints.set(key, next);
    if (this.fingerprints.size > MAX_FINGERPRINTS) {
      this.fingerprints.delete(this.fingerprints.keys().next().value!);
    }
    return changed;
  }

  private cancel(id: string): void {
    this.queues.get(id)?.controller.abort(new Error("Webhook configuration changed"));
    this.queues.delete(id);
  }

  private schedule(id: string): Queue {
    let queue = this.queues.get(id);
    if (!queue) {
      queue = { active: new Set(), controller: new AbortController(), scheduled: false, dropped: 0 };
      this.queues.set(id, queue);
    }
    if (!queue.scheduled && queue.active.size < MAX_CONCURRENT_PER_WEBHOOK) {
      queue.scheduled = true;
      setImmediate(() => this.pump(id, queue));
    }
    return queue;
  }

  private pump(id: string, queue: Queue): void {
    if (this.queues.get(id) !== queue) return;
    queue.scheduled = false;
    const hook = this.hooks.get(id);
    if (!hook?.enabled) return;
    const signal = AbortSignal.any([this.closing.signal, queue.controller.signal]);
    // Active jobs remain in SQLite until their result and removal commit together.
    for (const job of this.store.pendingWebhooks(id, MAX_CONCURRENT_PER_WEBHOOK)) {
      if (queue.active.has(job.id) || queue.active.size >= MAX_CONCURRENT_PER_WEBHOOK) continue;
      queue.active.add(job.id);
      const finished = (): void => {
        queue.active.delete(job.id);
        if (signal.aborted) return;
        this.logDropped(id, queue, job.type);
        this.schedule(id);
      };
      void this.track(this.deliver(hook, job, MAX_ATTEMPTS, signal))
        .then(finished, () => queue.active.delete(job.id));
    }
  }

  private logDropped(id: string, queue: Queue, eventType: WebhookPayload["type"]): void {
    if (queue.dropped === 0 || this.closing.signal.aborted) return;
    const error = `Dropped ${queue.dropped} events because the delivery queue was full`;
    queue.dropped = 0;
    this.store.insertWebhookDelivery({
      id: `whd_${randomUUID()}`, webhookId: id, eventType, statusCode: null, ok: false, attempts: 0,
      error, deliveredAt: this.nowFn(), durationMs: 0,
    });
  }

  private async deliver(
    hook: StoredWebhook,
    payload: WebhookPayload,
    maxAttempts: number,
    cancelled: AbortSignal,
  ): Promise<WebhookDelivery> {
    const { id, type, timestamp } = payload;
    const body = JSON.stringify(payload);
    const headers = {
      "content-type": "application/json",
      "user-agent": "comms-hub-webhooks/1",
      "x-comms-hub-event": type,
      "x-comms-hub-delivery": id,
      "x-comms-hub-timestamp": String(timestamp),
      "x-comms-hub-signature-256": signWebhookBody(hook.secret, body),
    };
    const startedAt = performance.now();
    let statusCode: number | null = null;
    let error: string | null = null;
    let attempts = 0;
    while (attempts < maxAttempts) {
      attempts += 1;
      let retryable: boolean;
      let retryMs: number | undefined;
      try {
        const url = validateWebhookUrl(hook.url, this.allowPrivateUrls, this.allowedPrivateUrls);
        const signal = AbortSignal.any([cancelled, AbortSignal.timeout(this.timeoutMs)]);
        const response = await untilAborted(this.transport(url, { headers, body, signal }), signal);
        statusCode = response.status;
        if (statusCode === 429) retryMs = retryAfterMs(response.retryAfter, this.nowFn());
        error = statusCode >= 200 && statusCode < 300 ? null : `HTTP ${statusCode}`;
        retryable = statusCode >= 500 || statusCode === 429;
      } catch (err) {
        statusCode = null;
        error = describeError(err);
        retryable = !(err instanceof BlockedAddressError) && !(err instanceof HubError);
      }
      if (error === null || !retryable || attempts >= maxAttempts || cancelled.aborted) break;
      const wait = retryMs ?? this.retryBaseMs * 2 ** (attempts - 1);
      if (wait > 2_147_483_647) break;
      await delay(wait, undefined, { signal: cancelled })
        .catch(() => undefined);
      if (cancelled.aborted) break;
    }
    const delivery: WebhookDelivery = {
      id, webhookId: hook.id, eventType: type, statusCode, ok: error === null, attempts, error,
      deliveredAt: this.nowFn(), durationMs: Math.round(performance.now() - startedAt),
    };
    if (!cancelled.aborted) {
      const current = type !== "webhook.test" || this.hooks.get(hook.id) === hook;
      this.store.insertWebhookDelivery(delivery, !delivery.ok && current ? payload : undefined);
    }
    return delivery;
  }
}
