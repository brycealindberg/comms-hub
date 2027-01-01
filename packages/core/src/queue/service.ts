import {
  CLAIM_ASSIGNEE_TYPES, DEFAULT_CLAIM_TTL_MS, MAX_CLAIM_TTL_MS,
  type ClaimThreadRequest, type DraftFreshness, type ListClaimsQuery, type ReleaseThreadClaimRequest, type ThreadClaim,
} from "@comms-hub/contracts";
import { HubError } from "../errors.ts";
import type { SqliteStore } from "../store/sqliteStore.ts";

interface Draft {
  readonly threadId: string;
  readonly createdAt: number;
  readonly state?: string;
}

function requiredText(value: string, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new HubError(400, "invalid_request", `Invalid ${field}`);
  return value.trim();
}

function checkForce(force: boolean | undefined): void {
  if (force !== undefined && typeof force !== "boolean") throw new HubError(400, "invalid_request", "Invalid force flag");
}

function conflict(claim: ThreadClaim): HubError {
  return new HubError(409, "claim_conflict", `Thread already claimed by ${claim.assignee}`, { claim });
}

export class QueueService {
  private readonly store: SqliteStore;
  private readonly now: () => number;

  constructor(store: SqliteStore, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  private resolve(threadId: string): string {
    const thread = this.store.getThread(requiredText(threadId, "threadId"));
    if (!thread) throw new HubError(404, "thread_not_found", "Thread not found");
    return thread.id;
  }

  claimThread(input: ClaimThreadRequest & { readonly threadId: string }): ThreadClaim {
    const assignee = requiredText(input.assignee, "assignee");
    const { assigneeType, ttlMs = DEFAULT_CLAIM_TTL_MS, force } = input;
    checkForce(force);
    if (!CLAIM_ASSIGNEE_TYPES.includes(assigneeType) || (force && assigneeType !== "human")) {
      throw new HubError(400, "invalid_request", "Expected agent, human or contractor. Only a human can force takeover");
    }
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_CLAIM_TTL_MS) {
      throw new HubError(400, "invalid_request", `ttlMs must be an integer from 1 to ${MAX_CLAIM_TTL_MS}`);
    }
    if ((input.note !== undefined && typeof input.note !== "string") ||
        (input.issueRef !== undefined && typeof input.issueRef !== "string")) {
      throw new HubError(400, "invalid_request", "note and issueRef must be strings");
    }
    return this.store.inTransaction(() => {
      const threadId = this.resolve(input.threadId);
      const now = this.now();
      const [current] = this.store.listThreadClaims({ threadId }, now);
      const renewing = current?.assignee === assignee && current.assigneeType === assigneeType;
      if (current && !renewing && !force) throw conflict(current);
      const claim: ThreadClaim = {
        threadId, assignee, assigneeType, claimedAt: renewing ? current.claimedAt : now, expiresAt: now + ttlMs,
        note: input.note ?? (renewing ? current.note : null),
        issueRef: input.issueRef ?? (renewing ? current.issueRef : null),
      };
      this.store.saveThreadClaim(claim);
      return claim;
    });
  }

  releaseClaim(input: ReleaseThreadClaimRequest & { readonly threadId: string }): boolean {
    checkForce(input.force);
    const assignee = input.assignee === undefined ? undefined : requiredText(input.assignee, "assignee");
    return this.store.inTransaction(() => {
      const threadId = this.resolve(input.threadId);
      const [current] = this.store.listThreadClaims({ threadId }, this.now());
      if (current && !input.force && current.assignee !== assignee) throw conflict(current);
      return this.store.deleteThreadClaim(threadId);
    });
  }

  listClaims(query: ListClaimsQuery = {}): ThreadClaim[] {
    if (query.activeOnly !== undefined && typeof query.activeOnly !== "boolean") {
      throw new HubError(400, "invalid_request", "Invalid activeOnly flag");
    }
    const assignee = query.assignee === undefined ? undefined : requiredText(query.assignee, "assignee");
    const threadId = query.threadId === undefined ? undefined : this.resolve(query.threadId);
    return this.store.listThreadClaims({ ...query, assignee, threadId }, this.now());
  }

  isDraftStale(draft: Draft, contractorView = false): boolean {
    if (draft.state && draft.state !== "pending" && draft.state !== "prepared") return false;
    return this.store.hasNewerInbound(draft.threadId, draft.createdAt, contractorView);
  }

  draftFreshness(draft: Draft, contractorView = false): DraftFreshness {
    return this.isDraftStale(draft, contractorView)
      ? { stale: true, staleWarning: "A newer message arrived. Read the thread again before approving or sending this draft." }
      : {};
  }
}
