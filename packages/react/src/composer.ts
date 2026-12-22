import type {
  PrepareMessageRequest,
  PrepareMessageResponse,
  RewriteMessageRequest,
  SendMessageRequest,
  OutboxRecord,
} from "@comms-hub/contracts";
import type { CommsHubClientLike } from "./store.ts";

export type PrepareInput = Omit<PrepareMessageRequest, "threadId">;
export type RewriteInput = Omit<RewriteMessageRequest, "threadId">;
export type SendOptions = Pick<SendMessageRequest, "confirmations" | "overrideStyleReason">;
export interface ComposerSnapshot {
  prepared: PrepareMessageResponse | null;
  preparing: boolean;
  rewriting: boolean;
  sending: boolean;
  error: Error | null;
  lastOutbox: OutboxRecord | null;
}
const initial: ComposerSnapshot = {
  prepared: null,
  preparing: false,
  rewriting: false,
  sending: false,
  error: null,
  lastOutbox: null,
};
function uuid() {
  const native = globalThis.crypto?.randomUUID?.();
  if (native) return native;
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  return Array.from(
    bytes,
    (n, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + n.toString(16).padStart(2, "0"),
  ).join("");
}
export class ComposerController {
  private readonly client: CommsHubClientLike;
  private readonly threadId: string | null;
  private state = initial;
  private listeners = new Set<() => void>();
  private generation = 0;
  private requestId?: string;
  constructor(client: CommsHubClientLike, threadId: string | null) {
    this.client = client;
    this.threadId = threadId;
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getSnapshot = () => this.state;
  private set(change: Partial<ComposerSnapshot>) {
    this.state = { ...this.state, ...change };
    for (const fn of this.listeners) fn();
  }
  discard = () => {
    this.generation++;
    this.requestId = undefined;
    this.set(initial);
  };
  reset = this.discard;
  private async run<T>(
    flag: "preparing" | "sending" | "rewriting",
    work: (id: string) => Promise<T>,
    success: (value: T) => Partial<ComposerSnapshot>,
  ) {
    if (this.state.preparing || this.state.sending || this.state.rewriting)
      throw new Error("Composer busy");
    const generation = this.generation;
    this.set({ [flag]: true, error: null });
    try {
      if (!this.threadId) throw new Error("Select a thread");
      const value = await work(this.threadId);
      if (generation === this.generation) this.set({ ...success(value), [flag]: false });
      return value;
    } catch (error) {
      if (generation === this.generation)
        this.set({ [flag]: false, error: error instanceof Error ? error : new Error(String(error)) });
      throw error;
    }
  }
  prepare = (input: PrepareInput) => {
    if (!this.state.sending) this.discard();
    return this.run(
      "preparing",
      async (threadId) => {
        const draft = await this.client.prepareMessage({ ...input, threadId });
        if (draft.threadId !== threadId || !draft.draftId || !draft.textHash || !draft.verdict)
          throw new Error("Invalid prepared draft");
        if (
          (input.kind === "voice" || draft.kind === "voice") &&
          (!draft.audioSha256 || !Number.isSafeInteger(draft.threadHeadSeq))
        )
          throw new Error("Missing voice verification");
        return Object.freeze({ ...draft });
      },
      (prepared) => ({ prepared }),
    );
  };
  rewrite = (input: RewriteInput) => {
    if (!this.state.sending) this.discard();
    return this.run(
      "rewriting",
      (threadId) => this.client.rewriteMessage({ ...input, threadId }),
      () => ({}),
    );
  };
  send = (options: SendOptions = {}) =>
    this.run(
      "sending",
      async () => {
        const draft = this.state.prepared;
        if (!draft || !(draft.expiresAt > Date.now()))
          throw new Error("Prepare a current draft before sending");
        const { verdict, draftId, textHash, audioSha256, threadHeadSeq } = draft;
        if (verdict.hardBlocked !== false || (!verdict.allow && !verdict.requiredConfirmations.length))
          throw new Error("Draft blocked");
        for (const key of verdict.requiredConfirmations) {
          const value =
            key === "overrideReason"
              ? (options.overrideStyleReason ?? options.confirmations?.overrideReason)
              : options.confirmations?.[key];
          if (value !== true && !(typeof value === "string" && value.trim()))
            throw new Error("Missing confirmation: " + key);
        }
        this.requestId ??= uuid();
        return this.client.sendMessage({
          draftId,
          textHash,
          clientRequestId: this.requestId,
          confirmations: options.confirmations,
          overrideStyleReason: options.overrideStyleReason,
          ...(audioSha256 ? { audioSha256, threadHeadSeq } : {}),
        });
      },
      (result) => ({ lastOutbox: result.outbox }),
    );
}
