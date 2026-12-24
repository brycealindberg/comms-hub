import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ATTACHMENT_FAILURES,
  type AdapterHealth,
  type AdapterSendRequest,
  type AdapterSendResult,
  type EdgeAnswerAttachmentResponse,
  type EdgeAttachmentRequest,
  type BackfillOptions,
  type ChannelAdapter,
  type EdgeAckRequest,
  type EdgeContactsSyncResponse,
  type EdgeSyncedContact,
  type EdgeInboundBatch,
  type EdgePullItem,
  type EdgePullResponse,
  type InboundEvent,
} from "@comms-hub/contracts";
import { fingerprintEdgeContacts } from "./macContacts.ts";

export interface EdgeCursorStore {
  get(key: string): string | null | Promise<string | null>;
  set(key: string, value: string): void | Promise<void>;
}

export interface EdgeOutboxLedger {
  getPendingAck(draftId: string): EdgeAckRequest | null | Promise<EdgeAckRequest | null>;
  listPendingAcks(): readonly EdgeAckRequest[] | Promise<readonly EdgeAckRequest[]>;
  savePendingAck(ack: EdgeAckRequest): void | Promise<void>;
  markAcked(draftId: string): void | Promise<void>;
  isAcked(draftId: string): boolean | Promise<boolean>;
}

export interface EdgeStateStore extends EdgeCursorStore, EdgeOutboxLedger {}

const MAX_ACKED_IDS = 2000;

interface PersistedEdgeState {
  version: 1;
  cursors: Record<string, string>;
  pendingAcks: Record<string, EdgeAckRequest>;
  ackedDraftIds: string[];
}

export class InMemoryEdgeStateStore implements EdgeStateStore {
  private readonly cursors = new Map<string, string>();
  private readonly pendingAcks = new Map<string, EdgeAckRequest>();
  private readonly ackedDraftIds = new Set<string>();

  get(key: string): string | null {
    return this.cursors.get(key) ?? null;
  }

  set(key: string, value: string): void {
    this.cursors.set(key, value);
  }

  getPendingAck(draftId: string): EdgeAckRequest | null {
    return this.pendingAcks.get(draftId) ?? null;
  }

  listPendingAcks(): readonly EdgeAckRequest[] {
    return [...this.pendingAcks.values()];
  }

  savePendingAck(ack: EdgeAckRequest): void {
    this.pendingAcks.set(ack.draftId, ack);
  }

  markAcked(draftId: string): void {
    this.pendingAcks.delete(draftId);
    this.ackedDraftIds.add(draftId);
    if (this.ackedDraftIds.size > MAX_ACKED_IDS) {
      const oldest = this.ackedDraftIds.values().next().value;
      if (oldest !== undefined) this.ackedDraftIds.delete(oldest);
    }
  }

  isAcked(draftId: string): boolean {
    return this.ackedDraftIds.has(draftId);
  }
}

export class FileEdgeStateStore implements EdgeStateStore {
  readonly filePath: string;
  private readonly cursors = new Map<string, string>();
  private readonly pendingAcks = new Map<string, EdgeAckRequest>();
  private readonly ackedDraftIds = new Set<string>();

  constructor(filePath: string) {
    this.filePath = filePath;
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    const raw = fs.readFileSync(this.filePath, "utf8").trim();
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<PersistedEdgeState>;
    if (parsed.cursors && typeof parsed.cursors === "object") {
      for (const [k, v] of Object.entries(parsed.cursors)) {
        if (typeof v === "string") this.cursors.set(k, v);
      }
    }
    if (parsed.pendingAcks && typeof parsed.pendingAcks === "object") {
      for (const [k, v] of Object.entries(parsed.pendingAcks)) {
        if (v && typeof v === "object" && typeof v.draftId === "string") {
          this.pendingAcks.set(k, v);
        }
      }
    }
    if (Array.isArray(parsed.ackedDraftIds)) {
      for (const id of parsed.ackedDraftIds) {
        if (typeof id === "string") this.ackedDraftIds.add(id);
      }
    }
  }

  private persist(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: PersistedEdgeState = {
      version: 1,
      cursors: Object.fromEntries(this.cursors.entries()),
      pendingAcks: Object.fromEntries(this.pendingAcks.entries()),
      ackedDraftIds: [...this.ackedDraftIds],
    };
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, this.filePath);
  }

  get(key: string): string | null {
    return this.cursors.get(key) ?? null;
  }

  set(key: string, value: string): void {
    this.cursors.set(key, value);
    this.persist();
  }

  getPendingAck(draftId: string): EdgeAckRequest | null {
    return this.pendingAcks.get(draftId) ?? null;
  }

  listPendingAcks(): readonly EdgeAckRequest[] {
    return [...this.pendingAcks.values()];
  }

  savePendingAck(ack: EdgeAckRequest): void {
    this.pendingAcks.set(ack.draftId, ack);
    this.persist();
  }

  markAcked(draftId: string): void {
    this.pendingAcks.delete(draftId);
    this.ackedDraftIds.add(draftId);
    while (this.ackedDraftIds.size > MAX_ACKED_IDS) {
      const oldest = this.ackedDraftIds.values().next().value;
      if (oldest === undefined) break;
      this.ackedDraftIds.delete(oldest);
    }
    this.persist();
  }

  isAcked(draftId: string): boolean {
    return this.ackedDraftIds.has(draftId);
  }
}

export interface EdgeLogger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

const SILENT_LOGGER: EdgeLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

export interface MacEdgeWorkerOptions {
  readonly edgeId?: string;
  readonly hubUrl: string;
  readonly edgeToken?: string;
  readonly adapters: readonly ChannelAdapter[];
  readonly contactsLoader?: () => readonly EdgeSyncedContact[];
  readonly contactsSyncIntervalMs?: number;
  readonly cursorStore?: EdgeCursorStore;
  readonly outboxLedger?: EdgeOutboxLedger;
  readonly stateStore?: EdgeStateStore;
  readonly fetchImpl?: typeof fetch;
  readonly basePollMs?: number;
  readonly maxBackoffMs?: number;
  readonly requestTimeoutMs?: number;
  readonly wakeGraceDelayMs?: number;
  readonly maxInboundBatchSize?: number;
  /** Where files to send wait until Messages has read them. */
  readonly sendFilesDir?: string;
  readonly logger?: EdgeLogger;
  readonly now?: () => number;
  readonly sleepImpl?: (ms: number) => Promise<void>;
}

export interface EdgeTickResult {
  readonly hubReachable: boolean;
  readonly inboundPushed: number;
  readonly outboxPulled: number;
  readonly outboxAcked: number;
  readonly consecutiveFailures: number;
  readonly nextDelayMs: number;
  readonly errors: readonly string[];
}

const TRANSIENT_SOCKET_CODES = new Set([
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ECONNABORTED",
  "EAI_AGAIN",
]);

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause && typeof cause === "object") {
      const code =
        typeof (cause as { code?: unknown }).code === "string"
          ? (cause as { code: string }).code
          : "";
      const cmsg =
        typeof (cause as { message?: unknown }).message === "string"
          ? (cause as { message: string }).message
          : "";
      const detail = [code, cmsg].filter(Boolean).join(": ");
      if (detail && !err.message.includes(detail)) {
        return `${err.message} (${detail})`;
      }
    }
    return err.message;
  }
  return String(err);
}

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "AbortError" || /aborted/i.test(err.message);
}

function isTransientFetchError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (isAbortError(err)) return false;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" && TRANSIENT_SOCKET_CODES.has(code)) {
      return true;
    }
  }
  return (
    err.message === "fetch failed" ||
    /\b(ECONNRESET|EPIPE|UND_ERR_SOCKET)\b|socket hang up|other side closed/i.test(err.message)
  );
}

export interface EdgeRetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly retryHttpStatuses: readonly number[];
  readonly retryTimeouts: boolean;
}

export const BACKFILL_RETRY_POLICY: EdgeRetryPolicy = {
  maxAttempts: 5,
  baseDelayMs: 1_000,
  maxDelayMs: 8_000,
  retryHttpStatuses: [429, 502, 503, 504],
  retryTimeouts: true,
};

function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

const DEFAULT_BACKFILL_BATCH_DELAY_MS = 150;
const FILE_TRANSFER_TIMEOUT_MS = 5 * 60_000;
/** Messages can read a file some time after the send call returns. */
const SEND_FILE_KEEP_MS = 10 * 60_000;

function nonNegativeInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

export class MacEdgeWorker {
  readonly edgeId: string;
  readonly hubUrl: string;
  private readonly edgeToken?: string;
  private readonly adapters: readonly ChannelAdapter[];
  private readonly adapterMap: ReadonlyMap<string, ChannelAdapter>;
  private readonly contactsLoader?: () => readonly EdgeSyncedContact[];
  private readonly contactsSyncIntervalMs: number;
  private lastContactsCheck: number | null = null;
  private contactsFingerprint: string | null = null;
  private readonly cursorStore: EdgeCursorStore;
  private readonly outboxLedger: EdgeOutboxLedger;
  private readonly fetchImpl: typeof fetch;
  private readonly basePollMs: number;
  private readonly maxBackoffMs: number;
  private readonly requestTimeoutMs: number;
  private readonly wakeGraceDelayMs: number;
  private readonly maxInboundBatchSize: number;
  private readonly sendFilesDir: string;
  private readonly logger: EdgeLogger;
  private readonly now: () => number;
  private readonly sleepImpl?: (ms: number) => Promise<void>;

  private consecutiveFailures = 0;
  /** Events the hub did not take and no cursor can bring back, such as a tapback on an older message. */
  private unsent: InboundEvent[] = [];
  private readonly openingFiles = new Set<string>();
  private tickInFlight = false;
  private running = false;
  private stopRequested = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sleepTimer: ReturnType<typeof setTimeout> | null = null;
  private sleepResolver: (() => void) | null = null;
  private lastTickAt: number | null = null;

  constructor(opts: MacEdgeWorkerOptions) {
    this.edgeId = opts.edgeId ?? `mac-edge:${os.hostname()}`;
    this.hubUrl = opts.hubUrl.replace(/\/+$/, "");
    this.edgeToken = opts.edgeToken;
    this.adapters = opts.adapters;
    this.contactsLoader = opts.contactsLoader;
    this.contactsSyncIntervalMs = opts.contactsSyncIntervalMs ?? 10 * 60_000;
    this.adapterMap = new Map(opts.adapters.map((a) => [a.manifest.id, a]));

    const fallbackStore = opts.stateStore ?? new InMemoryEdgeStateStore();
    this.cursorStore = opts.cursorStore ?? fallbackStore;
    this.outboxLedger = opts.outboxLedger ?? fallbackStore;

    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.basePollMs = Math.max(100, opts.basePollMs ?? 4_000);
    this.maxBackoffMs = Math.max(this.basePollMs, opts.maxBackoffMs ?? 60_000);
    this.requestTimeoutMs = Math.max(1_000, opts.requestTimeoutMs ?? 30_000);
    this.wakeGraceDelayMs = Math.max(0, opts.wakeGraceDelayMs ?? 8_000);
    this.maxInboundBatchSize = Math.max(1, opts.maxInboundBatchSize ?? 100);
    this.sendFilesDir = opts.sendFilesDir ?? path.join(os.tmpdir(), "comms-hub-edge-files");
    this.logger = opts.logger ?? SILENT_LOGGER;
    this.now = opts.now ?? Date.now;
    this.sleepImpl = opts.sleepImpl;
  }

  private async waitForDelay(ms: number): Promise<void> {
    if (ms <= 0 || this.stopRequested) return;
    if (this.sleepImpl) {
      await this.sleepImpl(ms);
      return;
    }
    await new Promise<void>((resolve) => {
      this.sleepResolver = resolve;
      this.sleepTimer = setTimeout(() => {
        this.sleepTimer = null;
        this.sleepResolver = null;
        resolve();
      }, ms);
    });
  }

  get currentBackoffMs(): number {
    if (this.consecutiveFailures === 0) return this.basePollMs;
    const delay = this.basePollMs * 2 ** this.consecutiveFailures;
    return Math.min(this.maxBackoffMs, delay);
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      accept: "application/json",
      "content-type": "application/json",
    };
    if (this.edgeToken) {
      h.authorization = `Bearer ${this.edgeToken}`;
    }
    return h;
  }

  private async postJson<T>(
    endpointPath: string,
    body: unknown,
    opts?: { readonly retryTransient?: boolean; readonly retryPolicy?: EdgeRetryPolicy },
  ): Promise<{ ok: true; status: number; data: T } | { ok: false; status: number; error: string }> {
    const policy = opts?.retryPolicy;
    const maxAttempts = policy ? Math.max(1, Math.floor(policy.maxAttempts)) : opts?.retryTransient ? 2 : 1;
    const payload = JSON.stringify(body);
    const backoffMs = (attempt: number): number =>
      policy ? Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1)) : 150;
    const retryAfter = async (attempt: number, delayMs: number): Promise<boolean> => {
      if (policy) this.logger.warn("Hub request retrying", { endpointPath, attempt, maxAttempts, delayMs });
      await this.waitForDelay(delayMs);
      return !this.stopRequested;
    };
    const shutdownResult = {
      ok: false as const,
      status: 0,
      error: `Hub request ${endpointPath} aborted during shutdown`,
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const reqStart = this.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
      try {
        const res = await this.fetchImpl(`${this.hubUrl}${endpointPath}`, {
          method: "POST",
          headers: this.headers(),
          body: payload,
          signal: controller.signal,
        });
        const text = await res.text();
        if (!res.ok) {
          const error = `POST ${endpointPath} failed (${res.status}): ${text.slice(0, 300)}`;
          if (attempt < maxAttempts && policy?.retryHttpStatuses.includes(res.status)) {
            const hinted = retryAfterMs(res.headers?.get?.("retry-after") ?? null);
            const delayMs = hinted === null ? backoffMs(attempt) : Math.min(policy.maxDelayMs, hinted);
            if (!(await retryAfter(attempt, delayMs))) return shutdownResult;
            continue;
          }
          return { ok: false, status: res.status, error };
        }
        if (!text.trim()) {
          return { ok: true, status: res.status, data: {} as T };
        }
        try {
          return { ok: true, status: res.status, data: JSON.parse(text) as T };
        } catch (err) {
          return {
            ok: false,
            status: res.status,
            error: `Invalid JSON from ${endpointPath}: ${errorMessage(err)}`,
          };
        }
      } catch (err) {
        const elapsedMs = this.now() - reqStart;
        const aborted = controller.signal.aborted || isAbortError(err);
        const sleepAborted = aborted && elapsedMs > this.requestTimeoutMs * 2;
        const retryable =
          sleepAborted ||
          (!controller.signal.aborted && isTransientFetchError(err)) ||
          (Boolean(policy?.retryTimeouts) && aborted && !this.stopRequested);
        if (attempt < maxAttempts && retryable) {
          const retryDelayMs = sleepAborted && this.wakeGraceDelayMs > 0
            ? Math.max(this.wakeGraceDelayMs, policy ? backoffMs(attempt) : 0)
            : backoffMs(attempt);
          if (!(await retryAfter(attempt, retryDelayMs))) return shutdownResult;
          continue;
        }
        return {
          ok: false,
          status: 0,
          error: `Hub request ${endpointPath} failed: ${errorMessage(err)}`,
        };
      } finally {
        clearTimeout(timer);
      }
    }

    return {
      ok: false,
      status: 0,
      error: `Hub request ${endpointPath} failed`,
    };
  }

  private async syncContactsIfDue(now: number): Promise<void> {
    if (!this.contactsLoader) return;
    if (this.lastContactsCheck !== null && now >= this.lastContactsCheck &&
        now - this.lastContactsCheck < this.contactsSyncIntervalMs) return;
    this.lastContactsCheck = now;
    try {
      const contacts = this.contactsLoader();
      const fingerprint = fingerprintEdgeContacts(contacts);
      if (fingerprint === this.contactsFingerprint) return;

      const response = await this.postJson<EdgeContactsSyncResponse>(
        "/api/edge/contacts", { edgeId: this.edgeId, contacts }, { retryTransient: true },
      );
      if (!response.ok || response.data?.ok !== true) {
        this.logger.warn("Mac contact sync failed", { status: response.status });
        return;
      }
      this.contactsFingerprint = fingerprint;
      const { synced, identities, threadsUpdated } = response.data;
      this.logger.info("Mac contacts synced", { synced, identities, threadsUpdated });
    } catch (err) {
      this.logger.warn("Mac contact sync failed", { error: errorMessage(err) });
    }
  }

  private async submitAck(ack: EdgeAckRequest): Promise<{ ok: boolean; error?: string }> {
    const res = await this.postJson<unknown>("/api/edge/ack", ack, { retryTransient: true });
    if (!res.ok) {
      return { ok: false, error: res.error };
    }
    await this.outboxLedger.markAcked(ack.draftId);
    return { ok: true };
  }

  private async transferFile(id: string, query = "", upload?: { body: Uint8Array; mime: string }): Promise<Response> {
    const res = await this.fetchImpl(`${this.hubUrl}/api/edge/attachments/${encodeURIComponent(id)}${query}`, {
      method: upload ? "POST" : "GET",
      headers: { ...this.headers(), ...(upload && { "content-type": upload.mime }) },
      ...(upload && { body: upload.body as BodyInit }),
      signal: AbortSignal.timeout(FILE_TRANSFER_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Hub file transfer failed (${res.status})`);
    return res;
  }

  private async fetchSendFiles(item: EdgePullItem): Promise<NonNullable<AdapterSendRequest["attachments"]>> {
    if (!item.attachments?.length) return [];
    fs.mkdirSync(this.sendFilesDir, { recursive: true, mode: 0o700 });
    const folder = fs.mkdtempSync(path.join(this.sendFilesDir, "send-"));
    return Promise.all(item.attachments.map(async (file, index) => {
      const res = await this.transferFile(file.id);
      const own = path.join(folder, String(index));
      fs.mkdirSync(own, { mode: 0o700 });
      const name = file.name.replace(/[/\\\0]/g, "_");
      const localPath = path.join(own, /^\.*$/.test(name) ? "attachment" : name);
      fs.writeFileSync(localPath, new Uint8Array(await res.arrayBuffer()), { mode: 0o600 });
      return { ...file, localPath };
    }));
  }

  private removeOldSendFiles(): void {
    try {
      for (const name of fs.readdirSync(this.sendFilesDir)) {
        const folder = path.join(this.sendFilesDir, name);
        if (this.now() - fs.statSync(folder).mtimeMs > SEND_FILE_KEEP_MS) fs.rmSync(folder, { recursive: true, force: true });
      }
    } catch (err) {
      if ((err as { code?: unknown }).code !== "ENOENT") this.logger.warn("Could not remove old files");
    }
  }

  /** Runs beside the polling, so a large video does not hold up messages. */
  private openFiles(requests: readonly EdgeAttachmentRequest[]): void {
    for (const request of requests) {
      if (this.stopRequested || this.openingFiles.has(request.id)) continue;
      this.openingFiles.add(request.id);
      void this.answerFileRequest(request).then((next) => {
        this.openingFiles.delete(request.id);
        this.openFiles(next);
      });
    }
  }

  /** Hands one opened file to the hub and returns the files it still waits for. It asks again for a lost answer. */
  private async answerFileRequest(request: EdgeAttachmentRequest): Promise<readonly EdgeAttachmentRequest[]> {
    let query: string;
    let upload: { body: Uint8Array; mime: string } = { body: new Uint8Array(), mime: "application/octet-stream" };
    try {
      const adapter = this.adapterMap.get(request.channel);
      if (!adapter?.downloadAttachment) throw new Error("Channel has no files");
      const file = await adapter.downloadAttachment(request, request.accountId, request);
      query = `?name=${encodeURIComponent(file.name)}`;
      upload = { body: file.bytes, mime: file.mime };
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      query = `?failure=${ATTACHMENT_FAILURES.find((failure) => failure === code) ?? "unreadable"}`;
    }
    try {
      const res = await this.transferFile(request.id, query, upload);
      return ((await res.json()) as Partial<EdgeAnswerAttachmentResponse>).attachmentRequests ?? [];
    } catch (err) {
      this.logger.warn("Could not hand a file to the hub", { error: errorMessage(err) });
      return [];
    }
  }

  private async executeOutboxItem(item: EdgePullItem): Promise<EdgeAckRequest> {
    const adapter = this.adapterMap.get(item.channel);
    let result: AdapterSendResult;
    if (!adapter) {
      result = {
        outcome: "failed_before_send",
        externalMessageId: null,
        ts: this.now(),
        error: `No Mac edge adapter registered for channel "${item.channel}"`,
      };
    } else {
      let attachments: AdapterSendRequest["attachments"];
      try {
        attachments = await this.fetchSendFiles(item);
      } catch (err) {
        this.logger.warn("Could not get a file to send", { code: (err as { code?: unknown }).code ?? null });
        return {
          edgeId: this.edgeId, draftId: item.draftId, outcome: "failed_before_send", externalMessageId: null,
          error: "The Mac could not get the attached file, so nothing was sent", ts: this.now(),
        };
      }
      try {
        result = await adapter.send({
          clientRequestId: item.clientRequestId,
          accountId: item.accountId,
          externalThreadId: item.externalThreadId,
          text: item.text,
          subject: item.subject,
          replyToExternalId: item.replyToExternalId,
          isGroup: item.isGroup,
          voiceNote: item.voiceNote,
          ...(attachments.length > 0 && { attachments }),
        });
      } catch (err) {
        result = {
          outcome: "uncertain",
          externalMessageId: null,
          ts: this.now(),
          error: `Adapter send threw unexpectedly: ${errorMessage(err)}`,
        };
      }
    }

    return {
      edgeId: this.edgeId,
      draftId: item.draftId,
      outcome: result.outcome,
      externalMessageId: result.externalMessageId ?? null,
      error: result.error ?? null,
      ts: result.ts ?? this.now(),
    };
  }

  async runTick(): Promise<EdgeTickResult> {
    if (this.tickInFlight) {
      return {
        hubReachable: this.consecutiveFailures === 0,
        inboundPushed: 0,
        outboxPulled: 0,
        outboxAcked: 0,
        consecutiveFailures: this.consecutiveFailures,
        nextDelayMs: this.currentBackoffMs,
        errors: ["tick skipped: previous tick still in flight"],
      };
    }

    this.tickInFlight = true;
    const errors: string[] = [];
    let inboundPushed = 0;
    let outboxPulled = 0;
    let outboxAcked = 0;
    let hubErrorOccurred = false;

    try {
      const tickStart = this.now();
      if (this.lastTickAt !== null && tickStart - this.lastTickAt > this.maxBackoffMs * 2) {
        const gapMs = tickStart - this.lastTickAt;
        this.consecutiveFailures = 0;
        if (this.wakeGraceDelayMs > 0) {
          this.logger.info(
            "Mac wake or clock jump detected; waiting for network recovery before catch-up",
            {
              gapMs,
              delayMs: this.wakeGraceDelayMs,
            },
          );
          await this.waitForDelay(this.wakeGraceDelayMs);
          if (this.stopRequested) {
            return {
              hubReachable: true,
              inboundPushed: 0,
              outboxPulled: 0,
              outboxAcked: 0,
              consecutiveFailures: this.consecutiveFailures,
              nextDelayMs: this.currentBackoffMs,
              errors,
            };
          }
        } else {
          this.logger.info(
            "Mac wake or clock jump detected; resetting backoff for immediate catch-up",
            {
              gapMs,
            },
          );
        }
      }
      const syncNow = this.now();
      this.lastTickAt = syncNow;
      this.removeOldSendFiles();
      await this.syncContactsIfDue(syncNow);

      const pendingAcks = await this.outboxLedger.listPendingAcks();
      for (const pending of pendingAcks) {
        const flushed = await this.submitAck(pending);
        if (flushed.ok) {
          outboxAcked += 1;
        } else {
          hubErrorOccurred = true;
          errors.push(flushed.error ?? "failed to flush pending ack");
          break;
        }
      }

      if (hubErrorOccurred) {
        this.consecutiveFailures += 1;
        return {
          hubReachable: false,
          inboundPushed,
          outboxPulled,
          outboxAcked,
          consecutiveFailures: this.consecutiveFailures,
          nextDelayMs: this.currentBackoffMs,
          errors,
        };
      }

      const healthSnapshots: AdapterHealth[] = [];
      const collectedEvents = this.unsent;
      this.unsent = [];
      const candidateCursors = new Map<string, string>();

      for (const adapter of this.adapters) {
        const channelId = adapter.manifest.id;
        const health = await adapter.health();
        healthSnapshots.push(health);

        if (health.status === "offline") {
          if (health.lastError) {
            errors.push(`${channelId} offline: ${health.lastError}`);
          }
          continue;
        }

        const prevCursor = await this.cursorStore.get(channelId);
        let latestCursor: string | null = null;
        try {
          for await (const ev of adapter.syncSince(prevCursor)) {
            collectedEvents.push(ev);
            if (ev.cursor) {
              latestCursor = ev.cursor;
            }
          }
          if (latestCursor && latestCursor !== prevCursor) {
            candidateCursors.set(channelId, latestCursor);
          }
        } catch (err) {
          errors.push(`${channelId} syncSince failed: ${errorMessage(err)}`);
        }
      }

      const eventChunks: InboundEvent[][] = [];
      if (collectedEvents.length === 0) {
        eventChunks.push([]);
      } else {
        for (let i = 0; i < collectedEvents.length; i += this.maxInboundBatchSize) {
          eventChunks.push(collectedEvents.slice(i, i + this.maxInboundBatchSize));
        }
      }

      for (let i = 0; i < eventChunks.length; i += 1) {
        const chunk = eventChunks[i]!;
        const batch: EdgeInboundBatch = {
          edgeId: this.edgeId,
          channels: i === 0 ? healthSnapshots : [],
          events: chunk,
        };

        const inboundRes = await this.postJson<unknown>("/api/edge/inbound", batch, {
          retryTransient: true,
        });
        if (!inboundRes.ok) {
          this.consecutiveFailures += 1;
          this.unsent = eventChunks.slice(i).flat().filter((ev) => !ev.cursor);
          errors.push(inboundRes.error);
          this.logger.warn("Hub unreachable during inbound push; retaining cursors", {
            error: inboundRes.error,
            consecutiveFailures: this.consecutiveFailures,
            nextDelayMs: this.currentBackoffMs,
          });
          return {
            hubReachable: false,
            inboundPushed,
            outboxPulled: 0,
            outboxAcked,
            consecutiveFailures: this.consecutiveFailures,
            nextDelayMs: this.currentBackoffMs,
            errors,
          };
        }

        const chunkCursors = new Map<string, string>();
        for (const ev of chunk) {
          if (ev.cursor) {
            chunkCursors.set(ev.channel, ev.cursor);
          }
        }
        for (const [channelId, nextCursor] of chunkCursors.entries()) {
          await this.cursorStore.set(channelId, nextCursor);
        }
        inboundPushed += chunk.length;
      }

      for (const [channelId, nextCursor] of candidateCursors.entries()) {
        await this.cursorStore.set(channelId, nextCursor);
      }

      const pullRes = await this.postJson<EdgePullResponse>("/api/edge/pull", {
        edgeId: this.edgeId,
        channels: this.adapters.map((a) => a.manifest.id),
      });
      if (!pullRes.ok) {
        this.consecutiveFailures += 1;
        errors.push(pullRes.error);
        return {
          hubReachable: false,
          inboundPushed,
          outboxPulled: 0,
          outboxAcked,
          consecutiveFailures: this.consecutiveFailures,
          nextDelayMs: this.currentBackoffMs,
          errors,
        };
      }

      const items = Array.isArray(pullRes.data?.items) ? pullRes.data.items : [];
      outboxPulled = items.length;

      for (const item of items) {
        if (await this.outboxLedger.isAcked(item.draftId)) {
          continue;
        }

        let ack = await this.outboxLedger.getPendingAck(item.draftId);
        if (!ack) {
          ack = await this.executeOutboxItem(item);
          await this.outboxLedger.savePendingAck(ack);
        }

        const ackRes = await this.submitAck(ack);
        if (ackRes.ok) {
          outboxAcked += 1;
        } else {
          hubErrorOccurred = true;
          errors.push(ackRes.error ?? `ack failed for draft ${item.draftId}`);
        }
      }

      this.openFiles(pullRes.data?.attachmentRequests ?? []);

      if (hubErrorOccurred) {
        this.consecutiveFailures += 1;
      } else {
        this.consecutiveFailures = 0;
      }

      return {
        hubReachable: !hubErrorOccurred,
        inboundPushed,
        outboxPulled,
        outboxAcked,
        consecutiveFailures: this.consecutiveFailures,
        nextDelayMs: this.currentBackoffMs,
        errors,
      };
    } finally {
      this.lastTickAt = this.now();
      this.tickInFlight = false;
    }
  }

  async runBackfill(opts: {
    readonly maxThreads?: number;
    readonly maxPagesPerThread?: number;
    readonly pageSize?: number;
    readonly batchSize?: number;
    readonly batchDelayMs?: number;
    readonly skipThreads?: number;
    readonly retryPolicy?: EdgeRetryPolicy;
  } = {}): Promise<{
    readonly ok: boolean;
    readonly threadsProcessed: number;
    readonly threadsSkipped: number;
    readonly resumeSkipThreads: number;
    readonly eventsPushed: number;
    readonly errors: readonly string[];
  }> {
    const batchSize = Math.max(1, Math.min(200, Math.floor(opts.batchSize ?? this.maxInboundBatchSize)));
    const batchDelayMs = nonNegativeInt(opts.batchDelayMs, DEFAULT_BACKFILL_BATCH_DELAY_MS);
    const skipThreads = nonNegativeInt(opts.skipThreads, 0);
    const retryPolicy = opts.retryPolicy ?? BACKFILL_RETRY_POLICY;
    const errors: string[] = [];
    let batchesPushed = 0;
    let threadsProcessed = 0;
    let threadsSkipped = 0;
    let resumeSkipThreads = skipThreads;
    let eventsPushed = 0;
    const result = (ok: boolean) => ({ ok, threadsProcessed, threadsSkipped, resumeSkipThreads, eventsPushed, errors });

    await this.syncContactsIfDue(this.now());

    const healthSnapshots: AdapterHealth[] = [];
    for (const adapter of this.adapters) {
      try {
        healthSnapshots.push(await adapter.health());
      } catch (err) {
        errors.push(`health(${adapter.manifest.id}) failed: ${errorMessage(err)}`);
      }
    }

    const flushBatch = async (events: InboundEvent[], includeHealth: boolean): Promise<boolean> => {
      const batch: EdgeInboundBatch = {
        edgeId: this.edgeId,
        channels: includeHealth ? healthSnapshots : [],
        events,
        mode: "backfill",
      };
      if (batchesPushed > 0) await this.waitForDelay(batchDelayMs);
      const res = await this.postJson<{ ok: boolean }>("/api/edge/inbound", batch, { retryPolicy });
      batchesPushed += 1;
      if (!res.ok) {
        errors.push(res.error);
        this.logger.error("Mac edge backfill batch push failed", { error: res.error });
        return false;
      }
      eventsPushed += events.length;
      resumeSkipThreads = Math.max(resumeSkipThreads, threadsProcessed + threadsSkipped);
      return true;
    };

    for (const adapter of this.adapters) {
      const backfillOpts: BackfillOptions = {
        maxThreads: opts.maxThreads,
        maxPagesPerThread: opts.maxPagesPerThread,
        pageSize: opts.pageSize,
        skipThreads,
        onProgress: (p) => {
          threadsProcessed = p.threadsProcessed;
          threadsSkipped = p.threadsSkipped;
          if (p.threadsProcessed % 50 === 0) {
            this.logger.info("Mac edge backfill progress", {
              channel: p.channel,
              threadsProcessed: p.threadsProcessed,
              threadsSkipped: p.threadsSkipped,
              messagesEmitted: p.messagesEmitted,
              eventsPushed,
              resumeSkipThreads,
              detail: p.detail,
            });
          }
        },
      };
      const stream = adapter.backfill ? adapter.backfill(backfillOpts) : adapter.syncSince(null);
      const buffer: InboundEvent[] = [];
      try {
        for await (const ev of stream) {
          buffer.push({ ...ev, cursor: undefined });
          if (buffer.length >= batchSize) {
            const ok = await flushBatch(buffer.splice(0, buffer.length), false);
            if (!ok) {
              return result(false);
            }
          }
        }
        if (buffer.length > 0 || healthSnapshots.length > 0) {
          const ok = await flushBatch(buffer, true);
          if (!ok) {
            return result(false);
          }
        }
      } catch (err) {
        const msg = `backfill(${adapter.manifest.id}) failed: ${errorMessage(err)}`;
        errors.push(msg);
        this.logger.error(msg);
      }
    }

    this.logger.info("Mac edge backfill complete", {
      threadsProcessed,
      threadsSkipped,
      resumeSkipThreads,
      eventsPushed,
      errors: errors.length,
    });
    return result(errors.length === 0);
  }

  start(): void {
    if (this.running) return;
    this.stopRequested = false;
    this.running = true;

    const loop = async (): Promise<void> => {
      if (!this.running) return;
      const result = await this.runTick();
      if (!this.running) return;
      this.timer = setTimeout(() => {
        void loop();
      }, result.nextDelayMs);
    };

    void loop();
  }

  stop(): void {
    this.stopRequested = true;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.sleepTimer) {
      clearTimeout(this.sleepTimer);
      this.sleepTimer = null;
    }
    if (this.sleepResolver) {
      const resolve = this.sleepResolver;
      this.sleepResolver = null;
      resolve();
    }
  }
}
