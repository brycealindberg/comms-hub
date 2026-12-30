import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DirectMcpUpworkSendTransport,
  McpBridgeUpworkTransport,
  UpworkAdapter,
  type UpworkTransport,
} from "@comms-hub/adapter-upwork";
import type {
  AdapterHealth,
  AdapterSendRequest,
  AdapterSendResult,
  BackfillOptions,
  EdgeAckRequest,
  EdgePullItem,
  EdgePullResponse,
  InboundEvent,
} from "@comms-hub/contracts";

const MAX_ACKED_IDS = 2_000;

interface PersistedUpworkCursor {
  readonly cursor: string | null;
  readonly lastSyncAt: number | null;
}

interface PersistedOutboxLedger {
  readonly version: 1;
  readonly pendingAcks: Record<string, EdgeAckRequest>;
  readonly ackedDraftIds: string[];
}

export interface UpworkOutboxLedger {
  getPendingAck(draftId: string): EdgeAckRequest | null;
  listPendingAcks(): readonly EdgeAckRequest[];
  savePendingAck(ack: EdgeAckRequest): void;
  markAcked(draftId: string): void;
  isAcked(draftId: string): boolean;
}

export class FileUpworkOutboxLedger implements UpworkOutboxLedger {
  readonly filePath: string;
  private readonly pendingAcks = new Map<string, EdgeAckRequest>();
  private readonly ackedDraftIds = new Set<string>();

  constructor(filePath: string) {
    this.filePath = filePath;
    this.load();
  }

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8").trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<PersistedOutboxLedger>;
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
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const payload: PersistedOutboxLedger = {
      version: 1,
      pendingAcks: Object.fromEntries(this.pendingAcks.entries()),
      ackedDraftIds: [...this.ackedDraftIds],
    };
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmp, this.filePath);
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

export interface UpworkEdgeAdapterLike {
  syncSince(cursor: string | null): AsyncIterable<InboundEvent>;
  backfill?(opts?: BackfillOptions): AsyncIterable<InboundEvent>;
  health(): Promise<AdapterHealth>;
  send(req: AdapterSendRequest): Promise<AdapterSendResult>;
}

export interface UpworkEdgeWorkerConfig {
  readonly hubUrl: string;
  readonly edgeToken: string;
  readonly adapter: UpworkEdgeAdapterLike;
  readonly stateDir: string;
  readonly allowSends: boolean;
  readonly ledger?: UpworkOutboxLedger;
  readonly fetchImpl?: typeof fetch;
  readonly nowFn?: () => number;
  readonly logger?: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
  };
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

function parsePositiveMs(raw: string | undefined, fallback: number, min: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

export class UpworkEdgeWorker {
  private readonly hubUrl: string;
  private readonly edgeToken: string;
  private readonly adapter: UpworkEdgeAdapterLike;
  private readonly cursorPath: string;
  private readonly allowSends: boolean;
  private readonly ledger: UpworkOutboxLedger;
  private readonly fetchImpl: typeof fetch;
  private readonly nowFn: () => number;
  private readonly logger: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
  };

  constructor(config: UpworkEdgeWorkerConfig) {
    this.hubUrl = config.hubUrl;
    this.edgeToken = config.edgeToken;
    this.adapter = config.adapter;
    mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
    this.cursorPath = join(config.stateDir, "upwork.json");
    this.allowSends = config.allowSends;
    this.ledger =
      config.ledger ?? new FileUpworkOutboxLedger(join(config.stateDir, "upwork-outbox-ledger.json"));
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.nowFn = config.nowFn ?? (() => Date.now());
    this.logger = config.logger ?? {
      info: (msg) => console.log(msg),
      warn: (msg) => console.warn(msg),
      error: (msg) => console.error(msg),
    };
  }

  private async postJson<T>(
    path: string,
    body: unknown,
    timeoutMs = 10_000,
  ): Promise<{ readonly status: number; readonly data: T | null }> {
    const response = await this.fetchImpl(new URL(path, this.hubUrl), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${this.edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let data: T | null = null;
    if (text.trim()) {
      try {
        data = JSON.parse(text) as T;
      } catch {
        data = null;
      }
    }
    return { status: response.status, data };
  }

  private async pushInbound(
    events: InboundEvent[],
    channels: AdapterHealth[],
    timeoutMs = 30_000,
  ): Promise<void> {
    let attempt = 0;
    while (true) {
      try {
        const { status, data } = await this.postJson<{ ok?: boolean }>(
          "/api/edge/inbound",
          {
            edgeId: "upwork",
            channels,
            events,
          },
          timeoutMs,
        );
        if (status >= 200 && status < 300 && data?.ok) {
          return;
        }
        if (status >= 500 && attempt < 3) {
          attempt += 1;
          await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
          continue;
        }
        throw new Error(`Edge inbound push failed (HTTP ${status})`);
      } catch (err) {
        if (attempt < 3) {
          attempt += 1;
          await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
          continue;
        }
        throw err;
      }
    }
  }

  private async sendAck(ack: EdgeAckRequest): Promise<boolean> {
    try {
      const { status } = await this.postJson<unknown>("/api/edge/ack", ack, 15_000);
      if ((status >= 200 && status < 300) || status === 404 || status === 409) {
        this.ledger.markAcked(ack.draftId);
        return true;
      }
      this.logger.warn(`Upwork outbox ack deferred for ${ack.draftId} (HTTP ${status})`);
      return false;
    } catch (err) {
      this.logger.warn(
        `Upwork outbox ack error for ${ack.draftId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  async flushPendingAcks(): Promise<number> {
    let flushed = 0;
    for (const ack of this.ledger.listPendingAcks()) {
      if (await this.sendAck(ack)) {
        flushed += 1;
      }
    }
    return flushed;
  }

  async drainOutboxOnce(limit = 10): Promise<{ readonly processed: number; readonly acked: number }> {
    let acked = await this.flushPendingAcks();
    // WARNING: An unsaved report can be the one that stops a waiting message, so no new work is taken before it is saved.
    if (!this.allowSends || this.ledger.listPendingAcks().length > 0) {
      return { processed: 0, acked };
    }

    const { status, data } = await this.postJson<EdgePullResponse>("/api/edge/pull", {
      edgeId: "upwork",
      channels: ["upwork"],
      limit,
    });
    if (status < 200 || status >= 300 || !data || !Array.isArray(data.items)) {
      throw new Error(`Upwork outbox pull failed (HTTP ${status})`);
    }

    let processed = 0;
    for (const item of data.items) {
      if (this.ledger.isAcked(item.draftId)) {
        continue;
      }
      const existingPending = this.ledger.getPendingAck(item.draftId);
      if (existingPending) {
        if (await this.sendAck(existingPending)) {
          acked += 1;
        }
        continue;
      }

      const result = await this.dispatchItem(item);
      processed += 1;
      const finalAck: EdgeAckRequest = {
        edgeId: "upwork",
        draftId: item.draftId,
        outcome: result.outcome,
        externalMessageId: result.externalMessageId ?? null,
        error: result.error ?? null,
        ts: result.ts ?? this.nowFn(),
      };
      this.ledger.savePendingAck(finalAck);
      if (await this.sendAck(finalAck)) {
        acked += 1;
      }
    }
    return { processed, acked };
  }

  private async dispatchItem(item: EdgePullItem): Promise<AdapterSendResult> {
    if (item.channel !== "upwork") {
      return {
        outcome: "failed_before_send",
        error: `Upwork edge worker cannot send channel "${item.channel}"`,
      };
    }

    this.ledger.savePendingAck({
      edgeId: "upwork",
      draftId: item.draftId,
      outcome: "uncertain",
      error: "Upwork edge worker interrupted during send; verify room before resending",
      ts: this.nowFn(),
    });

    try {
      return await this.adapter.send({
        clientRequestId: item.clientRequestId,
        accountId: item.accountId,
        externalThreadId: item.externalThreadId,
        text: item.text,
        isGroup: item.isGroup,
        replyToExternalId: item.replyToExternalId ?? undefined,
        voiceNote: item.voiceNote,
      });
    } catch (err) {
      return {
        outcome: "uncertain",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private readCursorState(): PersistedUpworkCursor {
    try {
      return JSON.parse(readFileSync(this.cursorPath, "utf8")) as PersistedUpworkCursor;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { cursor: null, lastSyncAt: null };
      }
      throw err;
    }
  }

  private writeCursorState(state: PersistedUpworkCursor): void {
    const tmp = `${this.cursorPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, this.cursorPath);
  }

  async syncInboundOnce(): Promise<{ readonly events: number }> {
    const previous = this.readCursorState();
    let cursor = previous.cursor;
    const events: InboundEvent[] = [];
    try {
      for await (const event of this.adapter.syncSince(cursor)) {
        cursor = event.cursor ?? cursor;
        events.push({ ...event, cursor: undefined });
      }
    } catch {
      await this.pushInbound([], [
        {
          ...(await this.adapter.health()),
          details: { mode: "edge" },
          status: "degraded",
          lastSyncAt: previous.lastSyncAt,
          lastError: "Upwork read failed. Check bridge login",
        },
      ]);
      throw new Error("Upwork read failed");
    }

    const total = events.length;
    const snapshot = await this.adapter.health();
    const health: AdapterHealth = {
      ...snapshot,
      details: { ...snapshot.details, mode: "edge" },
    };
    while (events.length > 10) {
      await this.pushInbound(events.splice(0, 10), []);
    }
    await this.pushInbound(events, [health]);
    this.writeCursorState({ cursor, lastSyncAt: health.lastSyncAt });
    return { events: total };
  }

  async backfillOnce(opts: {
    readonly maxRooms?: number;
    readonly maxMessagePages?: number;
    readonly batchSize?: number;
  } = {}): Promise<{ readonly rooms: number; readonly events: number }> {
    const batchSize = Math.max(1, Math.min(100, Math.floor(opts.batchSize ?? 25)));
    let roomsProcessed = 0;
    let totalEvents = 0;
    const buffer: InboundEvent[] = [];

    const stream = this.adapter.backfill
      ? this.adapter.backfill({
          maxThreads: opts.maxRooms ?? 2_000,
          maxPagesPerThread: opts.maxMessagePages ?? 50,
          onProgress: (p) => {
            roomsProcessed = p.threadsProcessed;
            if (p.threadsProcessed % 10 === 0) {
              this.logger.info(
                `Upwork backfill progress: rooms=${p.threadsProcessed} messages=${p.messagesEmitted}`,
              );
            }
          },
        })
      : this.adapter.syncSince(null);

    for await (const event of stream) {
      buffer.push({ ...event, cursor: undefined });
      totalEvents += 1;
      if (buffer.length >= batchSize) {
        await this.pushInbound(buffer.splice(0, buffer.length), [], 30_000);
      }
    }

    const snapshot = await this.adapter.health();
    const health: AdapterHealth = {
      ...snapshot,
      details: { ...snapshot.details, mode: "edge" },
    };
    await this.pushInbound(buffer, [health], 30_000);
    this.logger.info(`Upwork backfill complete: rooms=${roomsProcessed} events=${totalEvents}`);
    return { rooms: roomsProcessed, events: totalEvents };
  }
}

function buildWorkerFromEnv(env: NodeJS.ProcessEnv): {
  readonly worker: UpworkEdgeWorker;
  readonly outboxPollMs: number;
  readonly inboundPollMs: number;
  readonly serve: boolean;
  readonly backfill: boolean;
} {
  const { COMMS_HUB_EDGE_TOKEN: token, COMMS_HUB_URL: url, ...bridgeEnv } = env;
  if (!token || !url) {
    throw new Error("Missing edge configuration");
  }
  const allowSends = parseBoolEnv(env.UPWORK_ALLOW_SENDS);
  const allowGroupSends = parseBoolEnv(env.UPWORK_ALLOW_GROUP_SENDS);
  const outboxPollMs = parsePositiveMs(env.UPWORK_OUTBOX_POLL_MS, 2_500, 500);
  const inboundPollMs = parsePositiveMs(env.UPWORK_INBOUND_POLL_MS, 60_000, 10_000);
  const backfill = process.argv.includes("--backfill");
  const serve = !backfill && (process.argv.includes("--serve") || parseBoolEnv(env.UPWORK_EDGE_SERVE));
  const stateDir = env.UPWORK_STATE_DIR || join(homedir(), ".local/state/comms-hub");

  const readTransport = new McpBridgeUpworkTransport({
    env: bridgeEnv,
    timeoutMs: backfill ? 90_000 : 40_000,
  });
  const authHeader: readonly [string, string] | undefined = env.UPWORK_MCP_AUTH_HEADER
    ? ["Authorization", env.UPWORK_MCP_AUTH_HEADER]
    : undefined;
  const transport: UpworkTransport = allowSends
    ? new DirectMcpUpworkSendTransport({
        readTransport,
        env: bridgeEnv,
        mcp2cliCommand: env.UPWORK_MCP2CLI || undefined,
        headersScript: env.UPWORK_MCP_HEADERS_SCRIPT || undefined,
        authHeader,
        mcpUrl: env.UPWORK_MCP_URL || undefined,
        orgUid: env.UPWORK_ORG_UID || undefined,
      })
    : readTransport;

  const adapter = new UpworkAdapter({
    transport,
    allowSends,
    allowGroupSends,
    useRoomSummaries: !backfill,
    maxRoomsPerSync: backfill ? 2_000 : 100,
    maxRoomPages: backfill ? 50 : 20,
    maxMessagePages: backfill ? 50 : 2,
  });

  const worker = new UpworkEdgeWorker({
    hubUrl: url,
    edgeToken: token,
    adapter,
    stateDir,
    allowSends,
  });

  return { worker, outboxPollMs, inboundPollMs, serve, backfill };
}

function readIntFlag(argv: readonly string[], name: string): number | undefined {
  const idx = argv.indexOf(name);
  if (idx < 0 || !argv[idx + 1]) return undefined;
  const parsed = Number(argv[idx + 1]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

async function runCli(): Promise<void> {
  const { worker, outboxPollMs, inboundPollMs, serve, backfill } = buildWorkerFromEnv(process.env);
  if (backfill) {
    await worker.backfillOnce({
      maxRooms: readIntFlag(process.argv, "--max-rooms"),
      maxMessagePages: readIntFlag(process.argv, "--max-message-pages"),
      batchSize: readIntFlag(process.argv, "--batch-size"),
    });
    return;
  }
  if (!serve) {
    await worker.drainOutboxOnce();
    await worker.syncInboundOnce();
    return;
  }

  let stopping = false;
  let wakeSleep: (() => void) | null = null;
  const requestStop = () => {
    stopping = true;
    wakeSleep?.();
  };
  process.on("SIGTERM", requestStop);
  process.on("SIGINT", requestStop);

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (stopping) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        wakeSleep = null;
        resolve();
      }, ms);
      wakeSleep = () => {
        clearTimeout(timer);
        wakeSleep = null;
        resolve();
      };
    });

  let nextInboundAt = 0;
  while (!stopping) {
    try {
      await worker.drainOutboxOnce();
    } catch (err) {
      console.error(
        `Upwork outbox poll failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (stopping) break;

    const now = Date.now();
    if (now >= nextInboundAt) {
      nextInboundAt = now + inboundPollMs;
      try {
        await worker.syncInboundOnce();
      } catch {
        console.error("Upwork sync failed. Retaining last acknowledged cursor.");
      }
    }
    if (stopping) break;

    const waitMs = Math.max(250, Math.min(outboxPollMs, Math.max(250, nextInboundAt - Date.now())));
    await sleep(waitMs);
  }
}

const isMain =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isMain) {
  runCli().catch(() => {
    console.error("Upwork edge worker failed.");
    process.exitCode = 1;
  });
}
