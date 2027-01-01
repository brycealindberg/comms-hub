export const CLAIM_ASSIGNEE_TYPES = ["agent", "human", "contractor"] as const;
export const DEFAULT_CLAIM_TTL_MS = 15 * 60_000;
export const MAX_CLAIM_TTL_MS = 4 * 60 * 60_000;

export interface ThreadClaim {
  readonly threadId: string;
  readonly assignee: string;
  readonly assigneeType: typeof CLAIM_ASSIGNEE_TYPES[number];
  readonly claimedAt: number;
  readonly expiresAt: number;
  readonly note: string | null;
  readonly issueRef: string | null;
}

export interface ClaimThreadRequest {
  readonly assignee: string;
  readonly assigneeType: ThreadClaim["assigneeType"];
  readonly ttlMs?: number;
  readonly note?: string;
  readonly issueRef?: string;
  /** A human taking over an active lease. */
  readonly force?: boolean;
}

export interface ReleaseThreadClaimRequest {
  /** Required to release an active claim unless force is true. */
  readonly assignee?: string;
  readonly force?: boolean;
}

export interface ListClaimsQuery {
  /** Defaults to true. False also includes expired leases until replaced or released. */
  readonly activeOnly?: boolean;
  readonly assignee?: string;
  readonly threadId?: string;
}

export interface DraftFreshness {
  /** Only present when a newer inbound message arrived after this pending draft was created. */
  readonly stale?: true;
  readonly staleWarning?: string;
}
