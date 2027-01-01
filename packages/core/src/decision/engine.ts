import type {
  CommsThread,
  DecisionAction,
  DecisionFeedbackRequest,
  DecisionFeedbackResponse,
  RecomputeDecisionsRequest,
  RecomputeDecisionsResponse,
  ThreadDecision,
} from "@comms-hub/contracts";
import type { CommsHubConfig } from "../config.ts";
import { HubError } from "../errors.ts";
import type { EventBroker } from "../events/broker.ts";
import type { SqliteStore } from "../store/sqliteStore.ts";
import { HttpDecisionModelProvider, type DecisionModelProvider } from "./classifierModel.ts";
import {
  actionOwner,
  actionPriority,
  evaluateDeterministicDecision,
  type DeterministicDecisionResult,
} from "./deterministic.ts";

export interface DecisionEngineOptions {
  readonly config: CommsHubConfig;
  readonly store: SqliteStore;
  readonly broker: EventBroker;
  readonly provider?: DecisionModelProvider;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly nowFn?: () => number;
}

const IMPLICIT_NEGATIVE_ACTIONS = new Set<DecisionAction>([
  "fyi_keep",
  "archive_noise",
  "defer_snooze",
]);

export class DecisionEngine {
  private readonly config: CommsHubConfig;
  private readonly store: SqliteStore;
  private readonly broker: EventBroker;
  private readonly provider: DecisionModelProvider;
  private readonly nowFn: () => number;
  private readonly policyVersion: string;
  private readonly concurrency: number;
  private readonly maxMessagesContext: number;

  private readonly queuedKeys = new Set<string>();
  private readonly queue: Array<{ readonly threadId: string; readonly key: string; readonly det: DeterministicDecisionResult }> = [];
  private activeWorkers = 0;
  private readonly inflightPromises = new Set<Promise<void>>();

  constructor(opts: DecisionEngineOptions) {
    this.config = opts.config;
    this.store = opts.store;
    this.broker = opts.broker;
    this.provider =
      opts.provider ??
      new HttpDecisionModelProvider(opts.config.decision, opts.env ?? process.env, opts.fetchImpl);
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.policyVersion = opts.config.decision?.policyVersion ?? "v1";
    this.concurrency = Math.max(1, Math.min(8, opts.config.decision?.concurrency ?? 4));
    this.maxMessagesContext = Math.max(1, Math.min(8, opts.config.decision?.maxMessagesContext ?? 5));
  }

  get modelEnabled(): boolean {
    return this.provider.enabled;
  }

  private evaluateDeterministicForThread(thread: CommsThread): DeterministicDecisionResult {
    const recent = this.store.getRecentMessages(thread.id, this.maxMessagesContext);
    const latest = recent[recent.length - 1] ?? null;
    const contacts = this.store.findContactsForThread(thread);
    this.store.refreshAlertGroup(thread.id);
    return evaluateDeterministicDecision({
      thread,
      latestMessage: latest,
      recentMessages: recent,
      contacts,
      ownerNames: this.config.ownerNames,
      mentionHandles: this.config.mentionHandles,
      policyVersion: this.policyVersion,
      now: this.nowFn(),
    });
  }

  evaluateThreadOnEvent(
    thread: CommsThread,
    opts: { readonly enqueueModel?: boolean; readonly previousDecision?: ThreadDecision | null } = {},
  ): ThreadDecision {
    const existing = opts.previousDecision !== undefined
      ? opts.previousDecision
      : this.store.getThreadDecision(thread.id);

    if (
      thread.lastMessageFromMe &&
      existing &&
      IMPLICIT_NEGATIVE_ACTIONS.has(existing.action)
    ) {
      this.store.insertDecisionFeedback({
        threadId: thread.id,
        messageId: existing.evaluatedMessageId,
        predictedAction: existing.action,
        actualAction: "needs_owner_today",
        source: "implicit_reply",
        note: "Owner replied to thread previously predicted as non-reply",
        now: this.nowFn(),
      });
    }

    const det = this.evaluateDeterministicForThread(thread);

    // Idempotent: if already evaluated for this exact message & policy version, keep existing decision.
    if (
      existing &&
      existing.evaluatedMessageId === det.decision.evaluatedMessageId &&
      existing.policyVersion === this.policyVersion &&
      (existing.tier !== "deterministic" || !det.needsModel)
    ) {
      return existing;
    }
    return this.saveDeterministic(thread.id, det, opts.enqueueModel ?? true);
  }

  /** Judges a chat again although no message arrived, because what hid it (mute, noise, snooze) was lifted. */
  retriage(thread: CommsThread): ThreadDecision {
    return this.saveDeterministic(thread.id, this.evaluateDeterministicForThread(thread), true);
  }

  private saveDeterministic(
    threadId: string,
    det: DeterministicDecisionResult,
    enqueueModel: boolean,
  ): ThreadDecision {
    const saved = this.store.upsertThreadDecision(det.decision);
    this.broker.publish({ kind: "decision.updated", threadId, decision: saved });
    if (enqueueModel && det.needsModel && this.provider.enabled) {
      this.enqueueModelEvaluation(threadId, det);
    }
    return saved;
  }

  private enqueueModelEvaluation(threadId: string, det: DeterministicDecisionResult): void {
    const key = `${threadId}:${det.decision.evaluatedMessageId}:${this.policyVersion}`;
    if (this.queuedKeys.has(key)) return;
    this.queuedKeys.add(key);
    this.queue.push({ threadId, key, det });
    this.pumpQueue();
  }

  private pumpQueue(): void {
    while (this.activeWorkers < this.concurrency && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.activeWorkers += 1;
      const p: Promise<void> = this.runModelJob(job.threadId, job.det)
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          this.queuedKeys.delete(job.key);
          this.activeWorkers -= 1;
          this.inflightPromises.delete(p);
          this.pumpQueue();
        });
      this.inflightPromises.add(p);
    }
  }

  private async runModelJob(
    threadId: string,
    det: DeterministicDecisionResult,
  ): Promise<ThreadDecision | null> {
    const thread = this.store.getThread(threadId);
    if (!thread) return null;
    const recent = this.store.getRecentMessages(threadId, this.maxMessagesContext);
    const now = this.nowFn();
    const hoursSinceLastMessage = Math.max(0, (now - thread.lastMessageAt) / 3_600_000);

    const out = await this.provider.classify({
      thread,
      recentMessages: recent,
      signals: det.decision.signals,
      hoursSinceLastMessage,
      allowNoiseDowngrade: det.allowNoiseDowngrade,
      floorAction: det.floorAction,
      automatedBilling: det.automatedBilling,
    });

    // Skip stale write if a newer message arrived while the model was running.
    const latestId = this.store.getLatestMessageIdForThread(threadId);
    if (latestId && det.decision.evaluatedMessageId !== latestId) {
      return null;
    }

    const updated: ThreadDecision = {
      threadId,
      evaluatedMessageId: det.decision.evaluatedMessageId,
      policyVersion: this.policyVersion,
      tier: "fast_model",
      action: out.action,
      priority: out.priority,
      confidence: out.confidence,
      owner: out.owner,
      reason: out.reason,
      signals: det.decision.signals,
      suggestedReplyIntent: out.suggestedReplyIntent,
      followUpAt: out.followUpHours ? now + Math.round(out.followUpHours * 3_600_000) : null,
      modelId: out.modelId,
      latencyMs: out.latencyMs,
      createdAt: now,
      updatedAt: now,
    };

    const saved = this.store.upsertThreadDecision(updated);
    this.broker.publish({ kind: "decision.updated", threadId, decision: saved });
    return saved;
  }

  async drain(): Promise<void> {
    while (this.queue.length > 0 || this.inflightPromises.size > 0) {
      await Promise.allSettled([...this.inflightPromises]);
    }
  }

  recordFeedback(
    threadId: string,
    req: DecisionFeedbackRequest,
  ): DecisionFeedbackResponse {
    const thread = this.store.getThread(threadId);
    if (!thread) {
      throw new HubError(404, "thread_not_found", `Thread "${threadId}" not found`);
    }
    const now = this.nowFn();
    const existing = this.store.getThreadDecision(threadId);
    const latestMessageId =
      existing?.evaluatedMessageId ??
      this.store.getLatestMessageIdForThread(threadId) ??
      `thread:${thread.id}:${thread.lastMessageAt}`;

    const feedback = this.store.insertDecisionFeedback({
      threadId,
      messageId: latestMessageId,
      predictedAction: existing?.action ?? null,
      actualAction: req.actualAction,
      source: req.source?.trim() || "user_override",
      note: req.note ?? null,
      now,
    });

    const reasonMap: Record<DecisionAction, string> = {
      needs_owner_now: "Marked Urgent (P0) by you",
      needs_owner_today: "Marked Needs You (P1) by you",
      delegate_or_agent: "Marked Delegatable (P2) by you",
      waiting_on_other: "Marked Waiting by you",
      defer_snooze: "Snoozed for later by you",
      fyi_keep: "Marked FYI / Done by you",
      archive_noise: "Marked Noise by you",
    };

    const followUpAt =
      feedback.actualAction === "defer_snooze"
        ? (req.snoozeUntil ?? now + 18 * 3_600_000)
        : existing?.followUpAt ?? null;

    const overridden: ThreadDecision = {
      threadId,
      evaluatedMessageId: this.store.getLatestMessageIdForThread(threadId) ?? latestMessageId,
      policyVersion: this.policyVersion,
      tier: "deterministic",
      action: feedback.actualAction,
      priority: actionPriority(feedback.actualAction),
      confidence: 1,
      owner: actionOwner(feedback.actualAction),
      reason: req.note?.trim() || reasonMap[feedback.actualAction],
      signals: [...new Set([...(existing?.signals ?? []), "user_override"])],
      suggestedReplyIntent: existing?.suggestedReplyIntent ?? null,
      followUpAt,
      modelId: null,
      latencyMs: 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    const decision = this.store.upsertThreadDecision(overridden);
    this.broker.publish({ kind: "decision.updated", threadId, decision });

    let updatedThread = thread;
    if (req.applyToThread !== false) {
      if (feedback.actualAction === "archive_noise") {
        updatedThread =
          this.store.updateThreadState(threadId, { noiseKind: "muted_rule", unreadCount: 0 }) ??
          thread;
      } else if (feedback.actualAction === "defer_snooze") {
        updatedThread =
          this.store.updateThreadState(threadId, { snoozedUntil: followUpAt }) ?? thread;
      } else if (feedback.actualAction === "fyi_keep") {
        updatedThread =
          this.store.updateThreadState(threadId, { unreadCount: 0, snoozedUntil: null }) ?? thread;
        this.store.setThreadNeedsReply(threadId, false);
        updatedThread = this.store.getThread(threadId) ?? updatedThread;
      } else if (
        feedback.actualAction === "needs_owner_now" ||
        feedback.actualAction === "needs_owner_today" ||
        feedback.actualAction === "delegate_or_agent"
      ) {
        updatedThread =
          this.store.updateThreadState(threadId, { noiseKind: null, snoozedUntil: null }) ?? thread;
        this.store.setThreadNeedsReply(threadId, true);
        updatedThread = this.store.getThread(threadId) ?? updatedThread;
      }
      this.broker.publish({ kind: "thread.updated", thread: updatedThread });
    }

    return {
      ok: true,
      feedback,
      decision,
      thread: { ...updatedThread, decision },
    };
  }

  async recompute(req: RecomputeDecisionsRequest = {}): Promise<RecomputeDecisionsResponse> {
    const limit = Math.max(1, Math.min(2_000, Math.floor(req.limit ?? 200)));
    const runModel = (req.runModel ?? true) && this.provider.enabled;
    const onlyUnscored = req.onlyUnscored ?? false;
    const includeNoise = req.includeNoise ?? false;

    const listed = this.store.listThreads({
      channel: req.channel,
      includeSnoozed: true,
      excludeNoise: !includeNoise,
      limit,
    });

    let evaluated = 0;
    let modelScored = 0;
    let deterministicOnly = 0;
    let errors = 0;
    const byAction: Record<string, number> = {};

    const candidates: Array<{ readonly thread: CommsThread; readonly det: DeterministicDecisionResult }> = [];
    for (const thread of listed.threads) {
      const existing = thread.decision ?? this.store.getThreadDecision(thread.id);
      if (onlyUnscored && existing && existing.policyVersion === this.policyVersion) {
        continue;
      }
      const det = this.evaluateDeterministicForThread(thread);
      const saved = this.store.upsertThreadDecision(det.decision);
      evaluated += 1;
      if (runModel && det.needsModel) {
        candidates.push({ thread, det });
      } else {
        deterministicOnly += 1;
        byAction[saved.action] = (byAction[saved.action] ?? 0) + 1;
      }
    }

    for (let i = 0; i < candidates.length; i += this.concurrency) {
      const slice = candidates.slice(i, i + this.concurrency);
      await Promise.all(
        slice.map(async ({ thread, det }) => {
          try {
            const scored = await this.runModelJob(thread.id, det);
            if (scored) {
              modelScored += 1;
              byAction[scored.action] = (byAction[scored.action] ?? 0) + 1;
            } else {
              deterministicOnly += 1;
              byAction[det.decision.action] = (byAction[det.decision.action] ?? 0) + 1;
            }
          } catch {
            errors += 1;
            deterministicOnly += 1;
            byAction[det.decision.action] = (byAction[det.decision.action] ?? 0) + 1;
          }
        }),
      );
    }

    return {
      ok: true,
      evaluated,
      modelScored,
      deterministicOnly,
      errors,
      byAction,
    };
  }
}
