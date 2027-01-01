import type { DraftFreshness } from "./queue.ts";
import type { AdapterStatus } from "./adapter.ts";
import type { FormattedMessage } from "./messageFormat/index.ts";
import type { ChannelId, DecisionAction } from "./msgschema.ts";
import type { RequiredConfirmation } from "./policy.ts";

/**
 * One conversation a contractor may open. Messages dated at or before `visibleFrom` do not exist for them. An email
 * conversation is shared whole, so there it is always 0.
 */
export interface ContractorGrant {
  readonly threadId: string;
  readonly visibleFrom: number;
}

export interface ContractorPerson {
  readonly id: string;
  readonly name: string;
  /** The email they sign in with. */
  readonly email: string;
  /** While this is false the hub refuses every request from this person. */
  readonly enabled: boolean;
  /** Lets the person connect their own AI tools over MCP. They read what the page shows and save drafts. */
  readonly mcpEnabled: boolean;
  /** Lets the person send their replies from the page without the owner's approval. */
  readonly canSend: boolean;
  /** Lets the person's AI tools send too. Only true while `mcpEnabled` and `canSend` are. */
  readonly aiCanSend: boolean;
  readonly createdAt: number;
  readonly lastSeenAt: number | null;
  readonly grants: readonly ContractorGrant[];
}

/** Why a conversation cannot be shared. `missing` also covers one that was merged into another conversation. */
export type ContractorThreadBlock = "unsupported_channel" | "missing";

/** A conversation as the owner sees it when choosing what to share. */
export interface ContractorThreadOption {
  readonly id: string;
  readonly title: string;
  readonly channel: ChannelId;
  readonly clientId: string;
  readonly clientName: string | null;
  readonly isGroup: boolean;
  readonly lastMessageAt: number;
  readonly lastMessagePreview: string;
  readonly lastMessageSender: string;
  readonly blocked: ContractorThreadBlock | null;
}

export type ContractorChangeKind =
  | "person_added"
  | "person_updated"
  | "person_removed"
  | "access_on"
  | "access_off"
  | "mcp_on"
  | "mcp_off"
  | "send_on"
  | "send_off"
  | "ai_send_on"
  | "ai_send_off"
  | "thread_added"
  | "thread_removed"
  | "thread_date_changed";

/** One line in the access history. Names are stored as they were at the time. */
export interface ContractorChange {
  readonly id: string;
  readonly at: number;
  readonly personId: string;
  readonly personName: string;
  readonly kind: ContractorChangeKind;
  readonly threadId: string | null;
  readonly threadTitle: string | null;
  /** The new start date of a conversation that was added or changed. */
  readonly visibleFrom: number | null;
}

export interface ListContractorsResponse {
  /** False when the hub has no contractor access configured. */
  readonly enabled: boolean;
  /** Where contractors sign in, or null when `contractorAccess.publicUrl` is not set. */
  readonly pageUrl: string | null;
  readonly people: readonly ContractorPerson[];
  /** Every conversation that is shared with anyone. */
  readonly threads: readonly ContractorThreadOption[];
  /** The newest changes first, at most 100. */
  readonly changes: readonly ContractorChange[];
}

export interface CreateContractorRequest {
  readonly name: string;
  readonly email: string;
}

export interface UpdateContractorRequest {
  readonly name?: string;
  readonly email?: string;
  readonly enabled?: boolean;
  readonly mcpEnabled?: boolean;
  /** Turning this or `mcpEnabled` off also turns `aiCanSend` off. */
  readonly canSend?: boolean;
  readonly aiCanSend?: boolean;
}

export interface ContractorGrantChange {
  readonly threadId: string;
  /** `now` is the hub's own time when it stores the change. */
  readonly visibleFrom: number | "now";
  /** The start this change was based on, or null for a conversation that was not shared. If it is another one, nothing is stored. */
  readonly expected?: number | null;
}

/** Adds or changes the conversations in `set` and takes away the ones in `remove`, all or nothing. */
export interface UpdateContractorGrantsRequest {
  readonly set?: readonly ContractorGrantChange[];
  readonly remove?: readonly string[];
}

export interface ContractorPersonResponse {
  readonly person: ContractorPerson;
}

export interface ListContractorThreadOptionsQuery {
  /** Matches the title, the client name and the people in the conversation. */
  readonly q?: string;
  readonly clientId?: string;
  readonly channel?: ChannelId;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface ListContractorThreadOptionsResponse {
  readonly threads: readonly ContractorThreadOption[];
  readonly nextCursor: string | null;
}

/* What a contractor's own page and tools receive. Apart from `replyTo.address`, no field may hold a channel id, address or
 * owner note. */

export interface ContractorMe {
  /** The same for every login of this person, so the page can keep one person's unsaved text from another. */
  readonly id: string;
  readonly name: string;
  readonly ownerName: string;
  /** The address for MCP clients, or null when this person may not use it. */
  readonly mcpUrl: string | null;
  /** This person's replies go out without the owner's approval. */
  readonly canSend: boolean;
  /** Their AI tools can send too. */
  readonly aiCanSend: boolean;
}

export interface ContractorMeResponse extends ContractorMe {
  /** Changes with each build of the page, so an open tab can tell that it is outdated. */
  readonly pageVersion: string;
}

export interface ContractorThreadView {
  readonly id: string;
  readonly title: string;
  readonly channel: ChannelId;
  readonly clientId: string | null;
  readonly clientName: string | null;
  readonly isGroup: boolean;
  readonly lastMessageAt: number | null;
  readonly lastMessagePreview: string | null;
  readonly lastMessageSender: string | null;
  readonly lastMessageFromOwner: boolean;
  readonly needsReply: boolean;
  /** The hub's own triage. It is null when it was based on a message this person cannot see. */
  readonly decision: { readonly action: DecisionAction; readonly priority: number } | null;
  /** Unread by this person, not by the owner. */
  readonly unreadCount: number;
  readonly waitingDraftCount: number;
  /**
   * Who a reply goes to in an email conversation. The name is null while there is nobody to answer. Null for chats. Only a
   * person who can send gets the address, because nobody else checks it.
   */
  readonly replyTo: { readonly name: string | null; readonly address: string | null } | null;
  /** Why a reply here cannot carry files, or null when it can. */
  readonly filesRefused: string | null;
}

export interface ContractorThreadsResponse {
  readonly threads: readonly ContractorThreadView[];
  /** Only the channels of `threads`. */
  readonly channels: readonly { readonly channel: ChannelId; readonly status: AdapterStatus }[];
}

export interface ContractorAttachmentView {
  readonly id: string;
  readonly name: string | null;
  readonly isImage: boolean;
  /** False for a file that only the channel's own website has. */
  readonly canOpen: boolean;
  readonly size: number | null;
  readonly transcript: string | null;
}

export interface ContractorMessageView {
  readonly id: string;
  readonly threadId: string;
  readonly sender: string;
  readonly fromOwner: boolean;
  readonly sentAt: number;
  readonly text: string;
  /** The same text with its formatting and web links. */
  readonly formatted: FormattedMessage | null;
  readonly deleted: boolean;
  readonly edited: boolean;
  /** The message this one answers. All fields are null when this person cannot see it. */
  readonly quote: { readonly id: string | null; readonly sender: string | null; readonly text: string | null } | null;
  readonly attachments: readonly ContractorAttachmentView[];
  readonly reactions: readonly { readonly emoji: string; readonly count: number }[];
}

export interface ContractorMessagesResponse {
  readonly messages: readonly ContractorMessageView[];
  readonly more: string | null;
  /** The start of what this person can see. Pages with different starts do not belong together. */
  readonly visibleFrom: number;
  /** Changes when a message is taken away or comes back. Pages with different ones do not belong together either. */
  readonly revision: string;
}

/** Marks everything up to this message as read. */
export interface MarkContractorReadRequest {
  readonly messageId: string;
}

/** A file in a reply. */
export interface ContractorDraftFile {
  readonly id: string;
  readonly name: string;
  readonly size: number;
}

/** What the person uploaded for one conversation and has not put in a reply yet. */
export interface ContractorFilesResponse {
  readonly files: readonly ContractorDraftFile[];
}

export interface ContractorFileResponse {
  readonly file: ContractorDraftFile;
}

/** `uncertain`: the person sent it, and nobody knows whether it went out. */
export type ContractorDraftViewState = "waiting" | "approved" | "sent" | "uncertain" | "not_approved" | "withdrawn";

export interface ContractorDraftView extends DraftFreshness {
  readonly id: string;
  readonly threadId: string;
  /** The contractor's own words. The chat shows what was sent. */
  readonly text: string;
  readonly files: readonly ContractorDraftFile[];
  readonly state: ContractorDraftViewState;
  /** The owner approved other wording. */
  readonly changed: boolean;
  /** The person sent it without the owner's approval. */
  readonly sentByMe: boolean;
  /** The last try to send it reached nobody, so it still waits. */
  readonly failed: boolean;
  readonly reason: string | null;
  readonly createdAt: number;
}

export interface ContractorDraftsResponse {
  readonly drafts: readonly ContractorDraftView[];
}

export interface SaveContractorDraftRequest {
  /** Can be blank when there are files. */
  readonly text: string;
  /**
   * Files the person uploaded for this conversation, and files in messages they can see. A file from another conversation
   * needs the same client.
   */
  readonly fileIds?: readonly string[];
  readonly clientRequestId: string;
  /** The newest message on the screen, or null when there was none. A newer one makes the race check ask. */
  readonly lastShownMessageId?: string | null;
}

export interface ContractorDraftViewResponse {
  readonly draft: ContractorDraftView;
}

/**
 * What a contractor can confirm. Every other send check needs the owner. `ownName`: their own name is in the text, which goes
 * out as the owner.
 */
export type ContractorSendCheck =
  | Extract<RequiredConfirmation, "raceOk" | "resendOk" | "moneyOk" | "overrideReason">
  | "ownName";

export interface SendContractorDraftRequest {
  /** The conversation the page showed. A draft that has moved to another one is not sent. */
  readonly threadId: string;
  /** The address the page showed. Email needs it, and a reply that would now go to another one is not sent. */
  readonly recipient?: string;
  readonly confirmed?: readonly ContractorSendCheck[];
}

export interface SendContractorDraftResponse {
  readonly draft: ContractorDraftView;
  /** What to confirm before it can go out. */
  readonly confirm: readonly ContractorSendCheck[];
  /** Only the owner can send this one. It waits for them. */
  readonly needsOwner: boolean;
}

export interface ContractorSearchHit {
  readonly threadId: string;
  readonly threadTitle: string;
  readonly channel: ChannelId;
  readonly messageId: string;
  readonly sender: string;
  readonly sentAt: number;
  /** Plain text around the match. */
  readonly snippet: string;
}

export interface ContractorSearchResponse {
  readonly hits: readonly ContractorSearchHit[];
}
