import { open } from "node:fs/promises";
import type { AdapterWebhookRequest, HistoryOptions } from "@comms-hub/contracts";
import { FeedAdapter, feedManifest, historyPage, refused, timestampMs, type FeedMessage, type FeedOptions } from "@comms-hub/adapter-sdk";

export interface CallsOptions extends FeedOptions {
  jsonlPath?: string;
  readChunk?: typeof readChunk;
  feedUrl?: string;
  bearerToken?: string;
}

async function readChunk(path: string, offset: number) {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const start = offset <= size ? offset : 0;
    if (start === size) return { text: "", next: size };
    const chunks: Buffer[] = [];
    for await (const chunk of file.createReadStream({ start, end: size - 1, autoClose: false })) chunks.push(chunk);
    return { text: Buffer.concat(chunks).toString("utf8"), next: size };
  } finally {
    await file.close();
  }
}

interface Segment {
  speaker_name?: string;
  speaker_id?: number;
  speaker?: string;
  identifier?: string;
  actorId?: string;
  start?: number;
  text?: string;
  transcript?: string;
  content?: string;
}

function dialogue(rows: Segment[]): string {
  return rows.map(row => {
    const speaker = row.speaker_name || row.speaker || row.identifier || row.actorId ||
      (row.speaker_id != null ? `Speaker ${row.speaker_id}` : "Speaker");
    const sec = Math.floor(row.start ?? 0);
    const time = row.start == null ? "" : `[${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}] `;
    return time + speaker + ": " + (row.content ?? row.transcript ?? row.text ?? "").trim();
  }).join("\n");
}

interface Call {
  source?: string;
  id?: string | number;
  ident?: string;
  ts?: number;
  createdAt?: string;
  started_at?: string;
  title?: string;
  phone?: string;
  participants?: (string | { phoneNumber: string })[];
  duration?: number;
  durationSeconds?: number;
  meta?: { duration?: string; participants?: string; direction?: string };
  direction?: string;
  status?: string;
  locked?: boolean;
  deleted?: boolean;
  text?: string;
  texts?: string[];
  transcript?: string | Segment[];
  segments?: Segment[];
  dialogue?: Segment[];
  transcripts?: { startTime?: string; status?: string; dialogue?: Segment[] }[];
}

function records(body: unknown): Call[] {
  if (typeof body === "string") return body.split(/\r?\n/).filter(s => s.trim()).map(line => JSON.parse(line));
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== "object") throw new Error("Expected call records");
  if ("items" in body) return records(body.items);
  if ("data" in body) return records(body.data);
  return [body as Call];
}

export class CallsAdapter extends FeedAdapter {
  readonly manifest;
  private readonly config: CallsOptions;
  private readonly recent = new Map<string, FeedMessage>();

  constructor(options: CallsOptions) {
    super({ ...options, allowSends: false });
    this.config = options;
    this.manifest = { ...feedManifest("calls", "Calls", { reply: false, markRead: false }),
      transport: options.feedUrl || options.jsonlPath ? "http-bridge" as const : "webhook" as const };
  }

  private normalize(row: Call): FeedMessage[] {
    if (row.locked || row.deleted) return [];
    const id = row.id ?? row.ident;
    if (id == null || id === "") throw new Error("Missing call ID");
    const source = row.source || (row.ident ? "notes" : row.transcripts ? "quo" : "litepipe");
    const externalId = `${source}:${id}`;
    const handles = row.participants?.map(p => typeof p === "string" ? p : p.phoneNumber).filter(Boolean)
      ?? row.meta?.participants?.split(/,\s*/) ?? (row.phone ? [row.phone] : []);
    const title = row.title || handles.join(", ") || externalId;
    const parts = [...row.transcripts ?? []].sort((a, b) => (a.startTime ?? "").localeCompare(b.startTime ?? ""));
    const segments = row.segments ?? row.dialogue ?? (Array.isArray(row.transcript) ? row.transcript :
      parts.flatMap(part => !part.status || part.status === "completed" ? part.dialogue ?? [] : []));
    const text = dialogue(segments) || row.texts?.join("\n\n") || row.text ||
      (typeof row.transcript === "string" ? row.transcript : "");
    const duration = row.durationSeconds ?? row.duration ?? parseFloat(row.meta?.duration ?? "");
    const event = this.event({
      externalId: handles.length === 1 ? handles[0]! : externalId, title, isGroup: handles.length > 1, participantHandles: handles,
    }, {
      externalId, sender: title, senderId: handles[0], isFromMe: false, ts: timestampMs(row.ts ?? row.createdAt ?? row.started_at ?? ""),
      text, extra: { source, durationSeconds: Number.isFinite(duration) ? duration : null, direction: row.direction ?? row.meta?.direction,
        status: row.status ?? (text ? "ok" : "pending"), transcriptParts: parts.map(p => p.status) },
    });
    this.recent.set(externalId, event);
    if (this.recent.size > 1000) this.recent.delete(this.recent.keys().next().value!);
    return [event];
  }

  async handleWebhook(req: AdapterWebhookRequest) {
    if (req.channel !== "calls") throw new Error("Unexpected channel");
    return records(req.body).flatMap(row => this.normalize(row));
  }

  private async feed(cursor: string | null) {
    const { jsonlPath, feedUrl, bearerToken, fetchImpl } = this.config;
    if (jsonlPath) {
      const offset = Number(cursor);
      const start = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
      const { text, next } = await (this.config.readChunk ?? readChunk)(jsonlPath, start);
      return { rows: records(text), next: String(next) };
    }
    if (!feedUrl) return { rows: [], next: undefined };
    const url = new URL(feedUrl);
    if (cursor) url.searchParams.set("cursor", cursor);
    const res = await (fetchImpl ?? fetch)(url, { redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: bearerToken ? { Authorization: "Bearer " + bearerToken } : {} });
    if (!res.ok) throw new Error(`Calls feed HTTP ${res.status}`);
    const raw = await res.text();
    let body: unknown;
    try { body = JSON.parse(raw); } catch { body = raw; }
    const next = body && typeof body === "object" && "nextCursor" in body ? body.nextCursor : undefined;
    return { rows: records(body), next: typeof next === "string" ? next : undefined };
  }

  async *syncSince(cursor: string | null) {
    const { rows, next } = await this.feed(cursor);
    for (const row of rows) yield* this.normalize(row);
    this.syncCursor = next;
  }

  async fetchThreadHistory(id: string, opts?: HistoryOptions) {
    const { rows } = await this.feed(null);
    const events = new Map(this.recent);
    for (const row of rows) for (const e of this.normalize(row)) events.set(e.message.externalId, e);
    return historyPage("calls", id, [...events.values()], opts);
  }

  protected async deliver() { return refused("Calls are read-only"); }
}
