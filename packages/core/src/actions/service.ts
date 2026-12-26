import { createHash } from "node:crypto";
import type {
  CardAction,
  CommsThread,
  ExecuteActionBatchResponse,
  ExecuteActionBatchResult,
  ExecuteActionResponse,
  SignActionsResponse,
  SignedActionDescriptor,
} from "@comms-hub/contracts";
import { HubError } from "../errors.ts";
import type { ActionLedgerRecord, SqliteStore } from "../store/sqliteStore.ts";
import {
  DEFAULT_ACTION_TTL_SECONDS,
  MAX_ACTION_TTL_SECONDS,
  createActionDescriptor,
  isSignableAction,
  verifyActionDescriptor,
  type ActionDescriptorPayload,
} from "./descriptor.ts";

export const MAX_SIGN_ITEMS = 100;
export const MAX_BATCH_ITEMS = 50;
const MAX_SNOOZE_MS = 366 * 24 * 60 * 60 * 1000;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,200}$/;

export interface ActionServiceDeps {
  readonly store: SqliteStore;
  readonly secret: () => Buffer | null;
  readonly nowFn: () => number;
  readonly onThreadUpdated: (thread: CommsThread, action: CardAction) => void;
}

type Executed = {
  readonly response: Omit<ExecuteActionResponse, "idempotent">;
  readonly thread: CommsThread | null;
};

function badRequest(code: string, message: string): HubError {
  return new HubError(400, code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function optionalId(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > 512) {
    throw badRequest("invalid_request", `${field} must be a non-empty string`);
  }
  return value;
}

/** Signed zero-token actions: sign, verify, replay-guard, persist. Never sends outbound. */
export class ActionService {
  private readonly deps: ActionServiceDeps;

  constructor(deps: ActionServiceDeps) {
    this.deps = deps;
  }

  private requireSecret(): Buffer {
    const secret = this.deps.secret();
    if (!secret) {
      throw new HubError(503, "action_secret_unconfigured",
        "Set COMMS_HUB_ACTION_SECRET or COMMS_HUB_TOKEN to enable signed actions");
    }
    return secret;
  }

  sign(body: unknown): SignActionsResponse {
    const secret = this.requireSecret();
    if (!isRecord(body)) throw badRequest("invalid_request", "body must be an object");
    const cardId = optionalId(body.cardId, "cardId");
    if (!cardId) throw badRequest("invalid_request", "cardId is required");
    let ttlSeconds = DEFAULT_ACTION_TTL_SECONDS;
    if (body.ttlSeconds !== undefined) {
      if (typeof body.ttlSeconds !== "number" || !Number.isInteger(body.ttlSeconds) ||
        body.ttlSeconds < 1 || body.ttlSeconds > MAX_ACTION_TTL_SECONDS) {
        throw badRequest("invalid_request", `ttlSeconds must be an integer between 1 and ${MAX_ACTION_TTL_SECONDS}`);
      }
      ttlSeconds = body.ttlSeconds;
    }
    if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > MAX_SIGN_ITEMS) {
      throw badRequest("invalid_request", `items must be an array of 1-${MAX_SIGN_ITEMS} entries`);
    }
    const now = this.deps.nowFn();
    const descriptors: SignedActionDescriptor[] = body.items.map((item: unknown, index: number) => {
      if (!isRecord(item)) throw badRequest("invalid_request", `items[${index}] must be an object`);
      if (!isSignableAction(item.action)) {
        throw badRequest("action_not_allowed", `items[${index}].action "${String(item.action)}" is not in the allowlist`);
      }
      const receiptId = optionalId(item.receiptId, `items[${index}].receiptId`);
      if (!receiptId) throw badRequest("invalid_request", `items[${index}].receiptId is required`);
      const threadId = optionalId(item.threadId, `items[${index}].threadId`) ?? null;
      if (threadId && !this.deps.store.getThread(threadId)) {
        throw new HubError(404, "thread_not_found", `Thread "${threadId}" not found`);
      }
      const { descriptor, payload } = createActionDescriptor(
        { act: item.action, rid: receiptId, tid: threadId, cid: cardId, ttlSeconds }, secret, now,
      );
      return {
        action: payload.act, receiptId, threadId, cardId, actionId: payload.aid,
        expiresAt: payload.exp, descriptor,
      };
    });
    return { ok: true, descriptors };
  }

  execute(body: unknown): ExecuteActionResponse {
    const secret = this.requireSecret();
    if (!isRecord(body)) throw badRequest("invalid_request", "body must be an object");
    if (typeof body.action !== "string" || !body.action) {
      throw badRequest("invalid_request", "action is required");
    }
    const payload = verifyActionDescriptor(body.descriptor, secret, this.deps.nowFn());

    if (body.action === "send" || payload.act === "send") {
      throw new HubError(403, "send_forbidden",
        "Outbound sends never execute via direct action; use /api/messages/prepare then /api/messages/send");
    }
    if (body.action !== payload.act) {
      throw new HubError(403, "action_mismatch", `descriptor authorizes "${payload.act}", not "${body.action}"`);
    }
    const cardId = optionalId(body.cardId, "cardId");
    if (cardId !== undefined && cardId !== payload.cid) {
      throw new HubError(403, "card_mismatch", "descriptor was issued for a different card");
    }
    let idempotencyKey: string | null = null;
    if (body.idempotencyKey !== undefined && body.idempotencyKey !== null) {
      if (typeof body.idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(body.idempotencyKey)) {
        throw badRequest("invalid_request", "idempotencyKey must be 1-200 chars of [A-Za-z0-9._:-]");
      }
      idempotencyKey = body.idempotencyKey;
    }

    const payloadSha256 = createHash("sha256")
      .update(String(body.descriptor).split(".")[1] ?? "", "utf8").digest("hex");
    const { store } = this.deps;

    const cached = this.findReplay(payload, payloadSha256, idempotencyKey);
    if (cached) return { ...(cached.result as unknown as ExecuteActionResponse), idempotent: true };

    const executed = store.inTransaction((): Executed => {
      const out = this.apply(payload, body);
      store.insertActionRecord({
        aid: payload.aid, nonce: payload.n, idempotencyKey, payloadSha256, action: payload.act,
        receiptId: payload.rid, threadId: payload.tid, cardId: payload.cid,
        result: out.response as unknown as Record<string, unknown>,
      });
      return out;
    });
    if (executed.thread) this.deps.onThreadUpdated(executed.thread, executed.response.action);
    return { ...executed.response, idempotent: false };
  }

  executeBatch(body: unknown): ExecuteActionBatchResponse {
    this.requireSecret();
    if (!isRecord(body) || !Array.isArray(body.items) || body.items.length === 0 ||
      body.items.length > MAX_BATCH_ITEMS) {
      throw badRequest("invalid_request", `items must be an array of 1-${MAX_BATCH_ITEMS} entries`);
    }
    const results: ExecuteActionBatchResult[] = body.items.map((item: unknown, index: number) => {
      try {
        return { index, ...this.execute(item) };
      } catch (err) {
        if (err instanceof HubError) {
          return { index, ok: false as const, status: err.status, code: err.code, message: err.message };
        }
        return {
          index, ok: false as const, status: 500, code: "internal_error",
          message: err instanceof Error ? err.message : "Internal error",
        };
      }
    });
    return { ok: true, results };
  }

  /**
   * Same aid -> cached result. Same nonce under another aid -> rejected.
   * Same idempotencyKey -> cached only when it targets the same action/receipt/thread/card.
   */
  private findReplay(
    payload: ActionDescriptorPayload,
    payloadSha256: string,
    idempotencyKey: string | null,
  ): ActionLedgerRecord | null {
    const { store } = this.deps;
    const byAid = store.getActionRecord({ aid: payload.aid });
    if (byAid) {
      if (byAid.payloadSha256 !== payloadSha256) {
        throw new HubError(409, "replay_rejected", "action id was already used with a different payload");
      }
      return byAid;
    }
    if (store.getActionRecord({ nonce: payload.n })) {
      throw new HubError(409, "nonce_replayed", "descriptor nonce was already used by another action");
    }
    if (idempotencyKey) {
      const byKey = store.getActionRecord({ idempotencyKey });
      if (byKey) {
        const same = byKey.action === payload.act && byKey.receiptId === payload.rid &&
          byKey.threadId === payload.tid && byKey.cardId === payload.cid;
        if (!same) {
          throw new HubError(409, "idempotency_key_conflict", "idempotencyKey was already used for a different action");
        }
        return byKey;
      }
    }
    return null;
  }

  private requireThread(payload: ActionDescriptorPayload): CommsThread {
    if (!payload.tid) {
      throw new HubError(422, "thread_required", `action "${payload.act}" requires a descriptor bound to a thread`);
    }
    const thread = this.deps.store.getThread(payload.tid);
    if (!thread) throw new HubError(404, "thread_not_found", `Thread "${payload.tid}" not found`);
    return thread;
  }

  private parseSnoozeUntil(raw: unknown): number {
    let ms: number;
    if (typeof raw === "number" && Number.isSafeInteger(raw)) ms = raw;
    else if (typeof raw === "string" && raw.trim()) ms = Date.parse(raw);
    else throw badRequest("invalid_snooze", "snoozeUntil (epoch ms or ISO-8601) is required for snooze");
    const now = this.deps.nowFn();
    if (!Number.isFinite(ms) || ms <= now || ms > now + MAX_SNOOZE_MS) {
      throw badRequest("invalid_snooze", "snoozeUntil must be in the future and within 366 days");
    }
    return ms;
  }

  private apply(payload: ActionDescriptorPayload, body: Record<string, unknown>): Executed {
    const { store } = this.deps;
    const base = {
      ok: true as const, action: payload.act as CardAction, receiptId: payload.rid, threadId: payload.tid,
    };
    switch (payload.act) {
      case "skip":
        return { response: base, thread: null };
      case "mark_handled": {
        this.requireThread(payload);
        return { response: base, thread: store.markThreadHandled(payload.tid!) };
      }
      case "snooze": {
        this.requireThread(payload);
        const snoozedUntil = this.parseSnoozeUntil(body.snoozeUntil);
        return {
          response: { ...base, snoozedUntil },
          thread: store.updateThreadState(payload.tid!, { snoozedUntil }),
        };
      }
      case "mute_sender": {
        const thread = this.requireThread(payload);
        const handle = store.latestInboundSenderHandle(thread.id);
        if (!handle) throw new HubError(422, "sender_unknown", "thread has no inbound sender to mute");
        store.addMutedSender(handle, { threadId: thread.id, actionId: payload.aid });
        const updated = store.updateThreadState(thread.id, { muted: true });
        const { descriptor: undoDescriptor } = createActionDescriptor(
          { act: "unmute_sender", rid: payload.rid, tid: payload.tid, cid: payload.cid },
          this.requireSecret(), this.deps.nowFn(),
        );
        return { response: { ...base, mutedHandle: handle.toLowerCase(), undoDescriptor }, thread: updated };
      }
      case "unmute_sender": {
        const thread = this.requireThread(payload);
        const handle = store.latestInboundSenderHandle(thread.id);
        store.removeMutedSender(handle, thread.id);
        return {
          response: { ...base, ...(handle ? { mutedHandle: handle.toLowerCase() } : {}) },
          thread: store.unmuteThread(thread.id),
        };
      }
      case "draft_reply":
      case "check_calendar":
        throw new HubError(422, "action_requires_agent",
          `action "${payload.act}" needs an agent client and is not executed by /api/actions`);
      case "send":
        throw new HubError(403, "send_forbidden", "Outbound sends never execute via direct action");
    }
  }
}
