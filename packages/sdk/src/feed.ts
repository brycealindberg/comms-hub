import {
  MSGSCHEMA_VERSION, type AdapterManifest, type AdapterSendRequest, type AdapterSendResult,
  type ChannelAdapter, type FullReadEnvelope, type HistoryOptions, type InboundEvent, type InboundThreadUpsert,
} from "@comms-hub/contracts";
import { createHealthSnapshot } from "./helpers.ts";

export type FeedMessage = Extract<InboundEvent, { kind: "message.upserted" }>;

export interface FeedOptions {
  accountId?: string;
  allowSends?: boolean;
  allowGroupSends?: boolean;
  fetchImpl?: typeof fetch;
}

export function timestampMs(raw: number | string): number {
  if (raw == null || !String(raw).trim()) throw new Error("Missing message timestamp");
  const value = Number(raw);
  const ts = Number.isFinite(value) ? (value < 1e11 ? value * 1000 : value) : Date.parse(String(raw));
  if (!Number.isFinite(ts)) throw new Error("Missing or invalid message timestamp");
  return ts;
}

export function feedManifest(id: string, displayName: string, overrides: Partial<AdapterManifest["capabilities"]> = {}): AdapterManifest {
  return {
    id, displayName, hostAffinity: "cloud", version: "0.1.0", transport: "official-api",
    capabilities: {
      reply: true, react: false, edit: false, delete: false, markRead: true, attachments: false,
      voiceNotes: false, subject: false, threads: true, realtime: false, groupSend: false, ...overrides,
    },
  };
}

export function historyPage(channel: string, id: string, events: FeedMessage[], opts: HistoryOptions = {},
  more: string | null = null): FullReadEnvelope {
  const rows = events.filter(e => e.thread.externalId === id).sort((a, b) => a.message.ts - b.message.ts);
  const before = opts.before ? rows.findIndex(e => e.message.externalId === opts.before) : -1;
  const end = before < 0 ? rows.length : before;
  const start = Math.max(0, end - Math.max(1, opts.limit ?? end));
  const messages = rows.slice(start, end).map(({ message }) => ({ ...message, id: message.externalId, threadId: id }));
  const cursor = start > 0 ? messages[0]!.externalId : more;
  return { schema: MSGSCHEMA_VERSION, channel, thread: rows[0]?.thread ?? { externalId: id, title: id, isGroup: false },
    messages, count: messages.length, complete: !cursor, truncated: !!cursor, more: cursor };
}

export const refused = (error: string): AdapterSendResult => ({ outcome: "failed_before_send", error });

class RequestFailure extends Error {
  readonly uncertain: boolean;
  constructor(message: string, uncertain: boolean) {
    super(message);
    this.uncertain = uncertain;
  }
}

/** Shared transport and normalization for a single provider account. Durable idempotency belongs to the Hub outbox. */
export abstract class FeedAdapter implements ChannelAdapter {
  abstract readonly manifest: AdapterManifest;
  abstract syncSince(cursor: string | null): AsyncIterable<InboundEvent>;
  abstract fetchThreadHistory(id: string, opts?: HistoryOptions): Promise<FullReadEnvelope>;
  protected abstract deliver(req: AdapterSendRequest): Promise<AdapterSendResult>;
  protected readonly accountId: string;
  protected readonly options: FeedOptions;
  private readonly receipts = new Map<string, Promise<AdapterSendResult>>();
  syncCursor?: string;

  constructor(options: FeedOptions) {
    this.options = options;
    this.accountId = options.accountId ?? "default";
  }

  async health() {
    return createHealthSnapshot(this.manifest, {
      status: "connected", allowSends: this.manifest.capabilities.reply && !!this.options.allowSends,
      allowGroupSends: this.manifest.capabilities.groupSend && !!this.options.allowGroupSends,
      details: { accountId: this.accountId },
    });
  }

  protected event(thread: Omit<InboundThreadUpsert, "accountId">, message:
    Pick<FeedMessage["message"], "externalId" | "sender" | "isFromMe" | "ts" | "text"> & Partial<FeedMessage["message"]>): FeedMessage {
    const channel = this.manifest.id;
    const accountId = this.accountId;
    if (!thread.externalId || !message.externalId) throw new Error("Missing thread or message ID");
    return { kind: "message.upserted", channel, accountId, thread: { ...thread, accountId },
      message: { channel, edits: [], deleted: false, reactions: [], attachments: [], truncated: false, ...message } };
  }

  protected async request<T>(url: string, headers: Record<string, string>, method = "GET", body?: unknown): Promise<T> {
    const write = method !== "GET";
    try {
      const response = await (this.options.fetchImpl ?? fetch)(url, {
        method, headers: { ...headers, ...(body !== undefined && { "Content-Type": "application/json" }) },
        body: JSON.stringify(body), signal: AbortSignal.timeout(30_000), redirect: "error",
      });
      if (!response.ok) throw new RequestFailure(`${this.manifest.displayName} HTTP ${response.status}`,
        write && (response.status >= 500 || response.status === 408));
      const text = await response.text();
      return JSON.parse(text || "null");
    } catch (error) {
      if (error instanceof RequestFailure) throw error;
      throw new RequestFailure(`${this.manifest.displayName} request failed`, write);
    }
  }

  protected receipt(id: string | number | undefined): AdapterSendResult {
    return id ? { outcome: "sent", externalMessageId: String(id) } : { outcome: "uncertain", error: "Missing provider receipt" };
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResult> {
    const caps = this.manifest.capabilities;
    if (!caps.reply || !this.options.allowSends || req.accountId !== this.accountId ||
        (req.isGroup && (!caps.groupSend || !this.options.allowGroupSends))) return refused("Sends disabled for this target");
    if (!req.clientRequestId || !req.text.trim() || req.kind === "voice" || req.voiceNote || req.attachments?.length ||
        req.cc?.length || req.expectedRecipient || (req.replyMode && req.replyMode !== "reply" &&
        !(caps.privateNotes && req.replyMode === "private_note"))) return refused("Unsupported send options");
    const previous = this.receipts.get(req.clientRequestId);
    if (previous) return previous;
    const result = this.deliver(req).catch((err): AdapterSendResult =>
      err instanceof RequestFailure && !err.uncertain ? refused(err.message) : { outcome: "uncertain", error: "Delivery could not be confirmed" });
    this.receipts.set(req.clientRequestId, result);
    if (this.receipts.size > 1000) this.receipts.delete(this.receipts.keys().next().value!);
    return result;
  }
}
