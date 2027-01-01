import type { DraftFreshness } from "./queue.ts";
import type { ContractorDraftFile } from "./contractor.ts";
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
  | "first_message"
  | "gate_error";

export type GateSeverity = "hard_block" | "confirm_required" | "advisory" | "error";

export type RequiredConfirmation =
  | "moneyOk"
  | "devOk"
  | "resendOk"
  | "raceOk"
  | "overrideReason"
  | "typedYes"
  | "newChatTo";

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
  /** The exact address a first message goes to, as shown to the person who approves it. */
  readonly newChatTo?: string;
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

export type ReplyMode = "reply" | "reply_all" | "forward_draft" | "private_note";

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

/** One way to write to a contact or address, or the reason there is none. */
export interface NewChatOption {
  readonly channel: ChannelId;
  readonly available: boolean;
  /** Why this way is closed, in plain words. Null when it is open. */
  readonly reason: string | null;
  readonly address: string | null;
  /** The account that would send. */
  readonly accountId: string | null;
  readonly accountLabel?: string;
  /** The chat that already exists. When this way is open, a draft goes there and is a normal reply. */
  readonly threadId?: string;
}

/** Exactly one of `contactId` and `address`. */
export type NewChatTarget =
  | { readonly contactId: string; readonly address?: undefined }
  | { readonly address: string; readonly contactId?: undefined };

export interface NewChatOptionsResponse {
  readonly options: readonly NewChatOption[];
}

export interface PrepareNewChatRequest {
  readonly channel: ChannelId;
  /** With `address`, the address must be one the contact has on this channel. */
  readonly contactId?: string;
  readonly address?: string;
  /** Needed when more than one account could send. */
  readonly accountId?: string;
  readonly text: string;
  /** Required for a new email. */
  readonly subject?: string | null;
  readonly attachmentIds?: readonly string[];
  /** Latest reviewed message ID when replying to an existing thread through prepareNewChat. */
  readonly sinceMessageId?: string;
  readonly profileId?: string;
  readonly source?: string;
}

export interface PrepareNewChatResponse extends PrepareMessageResponse {
  readonly address: string;
  readonly accountId: string;
  /** False when the draft was prepared in a chat that already has messages. */
  readonly newChat: boolean;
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

export interface OutboxRecord extends DraftFreshness {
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
  /** Set when the draft was prepared as the first message to this address. */
  readonly newChatTo?: string;
}

export interface SendMessageResponse {
  readonly outbox: OutboxRecord;
  readonly deduplicated: boolean;
}

export type ContractorDraftState = "pending" | "approved" | "rejected" | "withdrawn";

/** The one person an email reply goes to, taken from the email's Reply-To, or else its From. */
export interface ContractorDraftRecipient {
  readonly name: string | null;
  readonly address: string;
}

/** A reply written by a contractor. It waits for the owner's approval, or for the contractor to send it if they may. */
export interface ContractorDraft extends DraftFreshness {
  readonly id: string;
  readonly personId: string;
  readonly personName: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly channel: ChannelId;
  readonly text: string;
  /** Each id opens the file at `/api/attachments/:id`. */
  readonly files: readonly ContractorDraftFile[];
  readonly state: ContractorDraftState;
  /** The text that was approved, which can differ from `text`. */
  readonly sentText: string | null;
  /** The contractor sent it without the owner's approval. */
  readonly sentByContractor: boolean;
  /** The contractor's AI tool sent it. Then `sentByContractor` is true too. */
  readonly sentByAiTool: boolean;
  /**
   * Who a pending email reply goes to right now. A newer email can change it. Null on other channels, after the decision,
   * and while the conversation has nobody to answer.
   */
  readonly recipient: ContractorDraftRecipient | null;
  /** The latest attempt to send it, if there was one. */
  readonly delivery: { readonly state: OutboxState; readonly error: string | null } | null;
  readonly reason: string | null;
  readonly createdAt: number;
  readonly decidedAt: number | null;
}

export interface ListContractorDraftsResponse {
  /** False when the hub has no contractor access configured. */
  readonly enabled: boolean;
  readonly drafts: readonly ContractorDraft[];
}

export interface ApproveContractorDraftRequest {
  /** The conversation the owner saw. A draft that has moved to another one is not sent. */
  readonly threadId: string;
  /** The exact text the owner saw or edited. Its files always go with it, so with files it can be blank. */
  readonly text: string;
  /** The address the owner saw. Email needs it, and a reply that would now go to another one is not sent. */
  readonly recipient?: string;
  readonly clientRequestId: string;
  readonly confirmations?: GateApprovals;
  readonly overrideStyleReason?: string;
}

export interface ApproveContractorDraftResponse {
  readonly draft: ContractorDraft;
  /** Set when the policy stopped the send. Its verdict says why, and the draft is still pending. */
  readonly prepared: PrepareMessageResponse | null;
}

export interface RejectContractorDraftRequest {
  /** Shown to the contractor. */
  readonly reason?: string;
}

export interface RejectContractorDraftResponse {
  readonly draft: ContractorDraft;
}
