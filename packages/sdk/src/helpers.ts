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

  constructor(cursor: string | null) {
    const state = cursor ? JSON.parse(cursor) : 0;
    this.baseline = typeof state === "number" ? state : state.baseline;
    if (!Number.isFinite(this.baseline) || this.baseline < 0) throw new Error("Invalid room sync cursor");
    if (typeof state === "number") return;
    for (const [key, ts] of Object.entries(state.rooms)) {
      if (typeof ts !== "number" || !Number.isFinite(ts) || ts < 0) throw new Error("Invalid room checkpoint");
      this.rooms.set(key, ts);
    }
  }

  since(room: string): number {
    return this.rooms.get(room) ?? this.baseline;
  }

  advance(room: string, ts: number): void {
    if (ts > this.since(room)) this.rooms.set(room, ts);
  }

  serialize(): string {
    return JSON.stringify({ baseline: this.baseline, rooms: Object.fromEntries(this.rooms) });
  }
}
