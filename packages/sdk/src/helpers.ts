import type {
  AdapterCapabilities,
  AdapterHealth,
  AdapterManifest,
  AdapterStatus,
} from "@comms-hub/contracts";

export function normalizePhoneE164(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  if (!digits) return trimmed;
  if (hasPlus) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length >= 11) return `+${digits}`;
  return digits;
}

export function normalizeEmail(raw: string): string {
  const match = raw.match(/<([^>]+)>/);
  const inner = (match ? match[1]! : raw).trim().toLowerCase();
  return inner;
}

export function createHealthSnapshot(
  manifest: AdapterManifest,
  opts: {
    status: AdapterStatus;
    allowSends: boolean;
    allowGroupSends?: boolean;
    lastSyncAt?: number | null;
    lastError?: string | null;
    queueDepth?: number;
    details?: Readonly<Record<string, unknown>>;
  },
): AdapterHealth {
  return {
    channel: manifest.id,
    hostAffinity: manifest.hostAffinity,
    status: opts.status,
    allowSends: opts.allowSends,
    allowGroupSends: opts.allowGroupSends ?? false,
    lastSyncAt: opts.lastSyncAt ?? null,
    lastError: opts.lastError ?? null,
    queueDepth: opts.queueDepth ?? 0,
    capabilities: manifest.capabilities,
    details: opts.details,
  };
}

export function assertAdapterCapabilities(
  caps: AdapterCapabilities,
  req: { isGroup?: boolean; hasAttachments?: boolean; voiceNote?: boolean },
): string | null {
  if (req.isGroup && !caps.groupSend) return "adapter does not support group sends";
  if (req.hasAttachments && !caps.attachments) return "adapter does not support attachments";
  if (req.voiceNote && !caps.voiceNotes) return "adapter does not support voice notes";
  return null;
}

export interface RetryOptions {
  readonly attempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly shouldRetry?: (err: unknown, attempt: number) => boolean;
}

export async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  const baseDelayMs = opts.baseDelayMs ?? 100;
  const maxDelayMs = opts.maxDelayMs ?? 2000;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= attempts || (opts.shouldRetry && !opts.shouldRetry(err, attempt))) {
        throw err;
      }
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastErr;
}

export class InMemoryCursorStore {
  private readonly cursors = new Map<string, string>();

  get(key: string): string | null {
    return this.cursors.get(key) ?? null;
  }

  set(key: string, value: string): void {
    this.cursors.set(key, value);
  }
}

/** One checkpoint per conversation. A legacy numeric cursor is the starting point for unmigrated rooms. */
export class RoomCheckpoints {
  private readonly baseline: number;
  private readonly rooms = new Map<string, number>();
  private readonly seen = new Map<string, Set<string>>();
  private readonly signatures = new Map<string, string>();

  constructor(cursor: string | null) {
    const state = cursor ? JSON.parse(cursor) : 0;
    this.baseline = typeof state === "number" ? state : state.baseline;
    if (!Number.isFinite(this.baseline) || this.baseline < 0) throw new Error("Invalid room sync cursor");
    if (typeof state === "number") return;
    for (const [key, ts] of Object.entries(state.rooms)) {
      if (typeof ts !== "number" || !Number.isFinite(ts) || ts < 0) throw new Error("Invalid room checkpoint");
      this.rooms.set(key, ts);
    }
    if (state.seen && typeof state.seen === "object") {
      for (const [key, ids] of Object.entries(state.seen)) {
        if (!Array.isArray(ids)) throw new Error("Invalid room checkpoint seen list");
        const valid = ids.filter((id): id is string => typeof id === "string" && id.length > 0);
        if (valid.length > 0) this.seen.set(key, new Set(valid));
      }
    }
    if (state.sig && typeof state.sig === "object") {
      for (const [key, value] of Object.entries(state.sig)) {
        if (typeof value !== "string") throw new Error("Invalid room checkpoint signature");
        this.signatures.set(key, value);
      }
    }
  }

  since(room: string): number {
    return this.rooms.get(room) ?? this.baseline;
  }

  hasSeen(room: string, ts: number, id: string): boolean {
    return ts === this.since(room) && (this.seen.get(room)?.has(id) ?? false);
  }

  signature(room: string): string | undefined {
    return this.signatures.get(room);
  }

  setSignature(room: string, value: string | null): void {
    if (value === null) this.signatures.delete(room);
    else this.signatures.set(room, value);
  }

  advance(room: string, ts: number, id?: string): void {
    const prev = this.since(room);
    if (ts > prev) {
      this.rooms.set(room, ts);
      if (id) this.seen.set(room, new Set([id]));
      else this.seen.delete(room);
    } else if (ts === prev && id) {
      let ids = this.seen.get(room);
      if (!ids) {
        ids = new Set();
        this.seen.set(room, ids);
      }
      ids.add(id);
    }
  }

  serialize(): string {
    const seen = Object.fromEntries(
      [...this.seen.entries()].filter(([, ids]) => ids.size > 0).map(([key, ids]) => [key, [...ids]]),
    );
    const sig = Object.fromEntries(this.signatures);
    return JSON.stringify({
      baseline: this.baseline,
      rooms: Object.fromEntries(this.rooms),
      ...(Object.keys(seen).length > 0 ? { seen } : {}),
      ...(Object.keys(sig).length > 0 ? { sig } : {}),
    });
  }
}

/** Retry-After accepts either delta seconds or an HTTP date (RFC 9110 §10.2.3). */
export function retryAfterMs(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value?.trim()) return;
  const raw = value.trim();
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  const date = /GMT$/i.test(raw) ? Date.parse(raw) : NaN;
  if (Number.isFinite(date)) return Math.max(0, date - now);
}

/** Keep only one window of histories in memory. Emit in listing order, including isolated failures. */
export async function* pollRooms<T, R>(rooms: readonly T[], read: (room: T) => Promise<R>) {
  const width = 4;
  for (let i = 0; i < rooms.length; i += width) {
    yield* await Promise.allSettled(rooms.slice(i, i + width).map(read));
  }
}

/** Share provider cooldowns across history requests for the same account. */
export class HistoryRequests {
  private readonly pauses = new Map<string, Promise<void>>();
  private readonly deferred = new Map<string, number>();

  async read(account: string, fetchPage: () => Promise<Response>): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      while (this.pauses.has(account)) await this.pauses.get(account);
      if ((this.deferred.get(account) ?? 0) > Date.now()) throw new Error("History rate limited");
      this.deferred.delete(account);
      const response = await fetchPage();
      if (response.status !== 429) return response;
      const wait = retryAfterMs(response.headers.get("retry-after")) ?? 1000 * 2 ** attempt;
      if (wait > 30_000) {
        this.deferred.set(account, Math.max(this.deferred.get(account) ?? 0, Date.now() + wait));
      } else {
        const timer = new Promise<void>(resolve => setTimeout(resolve, wait));
        const pause = Promise.all([this.pauses.get(account), timer]).then(() => {
          if (this.pauses.get(account) === pause) this.pauses.delete(account);
        });
        this.pauses.set(account, pause);
      }
      await response.body?.cancel();
      if (attempt >= 2 || wait > 30_000) throw new Error("History rate limited");
    }
  }
}
