import type { AttachmentFailure, ChannelId, EdgeAttachmentRequest } from "@comms-hub/contracts";
import { HubError } from "../errors.ts";

const FAILURES: Record<AttachmentFailure, readonly [status: number, message: string]> = {
  not_on_device: [404, "This file is not on the Mac. Messages keeps it in iCloud until the Mac downloads it."],
  too_large: [413, "This file is too large to fetch from the Mac"],
  unreadable: [502, "The Mac could not read this file"],
};

export function edgeFileError(failure: AttachmentFailure): HubError {
  const [status, message] = FAILURES[failure];
  return new HubError(status, `attachment_${failure}`, message);
}

interface OpenRequest {
  readonly request: EdgeAttachmentRequest;
  readonly answer: Promise<void>;
  readonly settle: (error?: HubError) => void;
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
}

/** Files someone opened that only the Mac worker can read. Everyone who opens the same file shares one request. */
export class EdgeFileRequests {
  private readonly open = new Map<string, OpenRequest>();
  private readonly waitMs: number;
  private readonly keepMs: number;
  private readonly keepFailureMs: number;

  constructor(opts: { waitMs?: number; keepMs?: number; keepFailureMs?: number } = {}) {
    this.waitMs = opts.waitMs ?? 25_000;
    this.keepMs = opts.keepMs ?? 10 * 60_000;
    this.keepFailureMs = opts.keepFailureMs ?? 60_000;
  }

  private forgetIn(ms: number, id: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.open.delete(id), ms);
    timer.unref();
    return timer;
  }

  /** Resolves when the file has arrived. A slow file may still arrive after this gives up, for the next try. */
  async fetch(request: EdgeAttachmentRequest): Promise<void> {
    let entry = this.open.get(request.id);
    if (!entry) {
      let settle: OpenRequest["settle"] = () => {};
      const answer = new Promise<void>((resolve, reject) => {
        settle = (error) => (error ? reject(error) : resolve());
      });
      answer.catch(() => {});
      entry = { request, answer, settle, settled: false, timer: this.forgetIn(this.keepMs, request.id) };
      this.open.set(request.id, entry);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new HubError(504, "attachment_slow", "The Mac is still fetching this file. Try again in a moment.")),
        this.waitMs,
      );
    });
    try {
      await Promise.race([entry.answer, slow]);
    } finally {
      clearTimeout(timer);
    }
  }

  waiting(channels: readonly ChannelId[] | undefined, limit = 4): EdgeAttachmentRequest[] {
    return [...this.open.values()]
      .filter((entry) => !entry.settled && (!channels?.length || channels.includes(entry.request.channel)))
      .slice(0, limit)
      .map((entry) => entry.request);
  }

  has(id: string): boolean {
    return this.open.get(id)?.settled === false;
  }

  /** A failure is kept for a while, so a list full of missing photos does not ask the Mac again and again. */
  settle(id: string, error?: HubError): void {
    const entry = this.open.get(id);
    if (!entry || entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    if (error) entry.timer = this.forgetIn(this.keepFailureMs, id);
    else this.open.delete(id);
    entry.settle(error);
  }

  close(): void {
    for (const [id, entry] of this.open) {
      this.settle(id, new HubError(503, "shutting_down", "The hub is restarting"));
      clearTimeout(entry.timer);
    }
    this.open.clear();
  }
}
