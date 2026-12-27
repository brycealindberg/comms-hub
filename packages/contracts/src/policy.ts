import type { ChannelId } from "./msgschema.ts";

export type GateMode = "enforce" | "report";

export type GateStage =
  | "markup_and_secrets"
  | "dnc_and_holds"
  | "race_guard"
  | "dev_guard"
  | "draft_style"
  | "money_lock"
  | "duplicate_send"
  | "kill_switch"
  | "gate_error";

export type GateSeverity = "hard_block" | "confirm_required" | "advisory" | "error";

export type RequiredConfirmation =
  | "moneyOk"
  | "devOk"
  | "resendOk"
  | "raceOk"
  | "overrideReason"
  | "typedYes";

export interface GateFinding {
  readonly stage: GateStage;
  readonly severity: GateSeverity;
  readonly code: string;
  readonly message: string;
  readonly confirmation?: RequiredConfirmation;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface GateApprovals {
  readonly moneyOk?: boolean;
  readonly devOk?: boolean;
  readonly resendOk?: boolean;
  readonly raceOk?: boolean;
  readonly overrideReason?: string;
  readonly typedYes?: string;
}

export interface GateVerdict {
  readonly mode: GateMode;
  readonly allow: boolean;
  readonly wouldAllow: boolean;
  readonly hardBlocked: boolean;
  readonly requiredConfirmations: readonly RequiredConfirmation[];
  readonly findings: readonly GateFinding[];
}

export type OutboxState =
  | "prepared"
  | "queued"
  | "dispatching"
  | "sent"
  | "uncertain"
  | "failed_before_send"
  | "denied";

export interface StyleFinding {
  readonly code: string;
  readonly severity: "block" | "note";
  readonly message: string;
  readonly bubbleIndex?: number;
}

export type ReplyMode = "reply" | "reply_all" | "forward_draft";

export interface PrepareMessageRequest {
  readonly kind?: "text" | "voice";
  readonly voicePreset?: string;
  readonly expressive?: boolean;
  readonly profileId?: string;
  readonly replyMode?: ReplyMode;
  readonly excludeRecipients?: string[];
  readonly threadId: string;
  readonly text: string;
  readonly subject?: string | null;
  readonly cc?: readonly string[];
  readonly replyToId?: string | null;
  readonly attachmentIds?: readonly string[];
  readonly sinceMessageId?: string | null;
  readonly voiceClone?: boolean;
  readonly source?: string;
}

export interface PrepareMessageResponse {
  readonly kind?: "text" | "voice";
  readonly audioAttachmentId?: string;
  readonly audioSha256?: string;
  readonly audioMimeType?: string;
  readonly durationMs?: number;
  readonly waveform?: number[];
  readonly threadHeadSeq?: number;
  readonly profileId?: string;
  readonly styleFindings?: StyleFinding[];
  readonly draftId: string;
  readonly threadId: string;
  readonly channel: ChannelId;
  readonly textHash: string;
  readonly expiresAt: number;
  readonly verdict: GateVerdict;
  readonly previewAttachmentId?: string | null;
}

export interface SendMessageRequest {
  readonly audioSha256?: string;
  readonly threadHeadSeq?: number;
  readonly overrideStyleReason?: string;
  readonly draftId: string;
  readonly clientRequestId: string;
  readonly textHash: string;
  readonly confirmations?: GateApprovals;
}

export type OutboxTargetHost = "cloud" | "mac-edge" | "upwork-edge" | (string & {});

export interface OutboxRecord {
  readonly draftId: string;
  readonly clientRequestId: string | null;
  readonly threadId: string;
  readonly channel: ChannelId;
  readonly targetHost: OutboxTargetHost;
  readonly state: OutboxState;
  readonly text: string;
  readonly textHash: string;
  readonly externalMessageId: string | null;
  readonly error: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** The rest of what would go out, so a client can show all of a draft before it approves one. */
  readonly kind?: "text" | "voice";
  readonly subject?: string | null;
  readonly cc?: readonly string[];
  readonly attachmentIds?: readonly string[];
  readonly replyMode?: ReplyMode;
  readonly source?: string | null;
  readonly verdict?: GateVerdict;
  readonly expiresAt?: number;
}

export interface SendMessageResponse {
  readonly outbox: OutboxRecord;
  readonly deduplicated: boolean;
}
