import type { ThreadActionRequest } from "./api.ts";
import type { ReplyMode } from "./policy.ts";
import type {
  ChannelId,
  CommsAttachment,
  CommsMessage,
  CommsReaction,
  FullReadEnvelope,
} from "./msgschema.ts";

export type HostAffinity = "cloud" | "mac";

export type AdapterTransport =
  | "official-api"
  | "unofficial-bridge"
  | "matrix-bridge"
  | "http-bridge"
  | "webhook"
  | "edge"
  | "plugin";

export interface AdapterDisplayMeta {
  readonly label?: string;
  readonly shortLabel?: string;
  readonly accentHex?: string;
  readonly icon?: string;
}

export type AdapterStatus = "connected" | "degraded" | "offline" | "paused" | "unconfigured";

export interface AdapterCapabilities {
  readonly reply: boolean;
  readonly react: boolean;
  readonly edit: boolean;
  readonly delete: boolean;
  readonly markRead: boolean;
  readonly attachments: boolean;
  readonly voiceNotes: boolean;
  readonly subject: boolean;
  readonly threads: boolean;
  readonly realtime: boolean;
  readonly groupSend: boolean;
  readonly privateNotes?: boolean;
  readonly conversationStatus?: boolean;
  readonly replyAll?: boolean;
  readonly forwardToDraft?: boolean;
  readonly archive?: boolean;
  readonly trash?: boolean;
  readonly labels?: boolean;
  readonly nativeDrafts?: boolean;
  readonly pushWatch?: boolean;
  /** The channel can tell the other side that a message was seen, such as WhatsApp's blue ticks. */
  readonly readReceipts?: boolean;
  /**
   * `send` accepts an address (`+` and digits, or an email) as `externalThreadId` and opens the chat.
   * Health `details` must then name the sending account: `accountId`, or `accounts: [{ accountId, email? }]`.
   */
  readonly startChats?: boolean;
}

export interface AdapterManifest {
  readonly id: ChannelId;
  readonly displayName: string;
  readonly hostAffinity: HostAffinity;
  readonly capabilities: AdapterCapabilities;
  readonly version: string;
  readonly transport?: AdapterTransport;
  readonly displayMeta?: AdapterDisplayMeta;
}

export interface AdapterHealth {
  readonly channel: ChannelId;
  readonly hostAffinity: HostAffinity;
  readonly status: AdapterStatus;
  readonly allowSends: boolean;
  readonly allowGroupSends: boolean;
  readonly lastSyncAt: number | null;
  readonly lastError: string | null;
  readonly queueDepth: number;
  readonly capabilities: AdapterCapabilities;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly displayName?: string;
  readonly transport?: AdapterTransport;
  readonly displayMeta?: AdapterDisplayMeta;
}

export interface InboundThreadUpsert {
  readonly externalId: string;
  readonly accountId: string;
  readonly title: string;
  readonly isGroup: boolean;
  readonly participantHandles: readonly string[];
  readonly lastMessageAt?: number;
  readonly unreadCount?: number;
}

export type InboundEvent =
  | {
      readonly kind: "message.upserted";
      readonly channel: ChannelId;
      readonly accountId: string;
      readonly thread: InboundThreadUpsert;
      readonly message: Omit<CommsMessage, "id" | "threadId">;
      /** The id `send` returned for this message, from a channel that lists it under another one. */
      readonly sentExternalId?: string;
      /** Reactions, edits and deletes arrive as their own events, so a repeat of this one keeps the stored ones. */
      readonly partial?: boolean;
      readonly cursor?: string | null;
    }
  | {
      readonly kind: "message.edited";
      readonly channel: ChannelId;
      readonly accountId: string;
      readonly externalThreadId: string;
      readonly externalMessageId: string;
      readonly text: string;
      readonly ts: number;
      readonly cursor?: string | null;
    }
  | {
      readonly kind: "message.reaction";
      readonly channel: ChannelId;
      readonly accountId: string;
      readonly externalThreadId: string;
      readonly externalMessageId: string;
      readonly reaction: CommsReaction;
      readonly removed?: boolean;
      readonly cursor?: string | null;
    }
  | {
      /** Every reaction the message has now, from a channel that reports the whole list instead of each change. */
      readonly kind: "message.reactions";
      readonly channel: ChannelId;
      readonly accountId: string;
      readonly externalThreadId: string;
      readonly externalMessageId: string;
      readonly reactions: readonly CommsReaction[];
      readonly cursor?: string | null;
    }
  | {
      /** Labels the message gained or lost after it was stored. A message the hub does not have is left alone. */
      readonly kind: "message.labels";
      readonly channel: ChannelId;
      readonly accountId: string;
      readonly externalThreadId: string;
      readonly externalMessageId: string;
      readonly added?: readonly string[];
      readonly removed?: readonly string[];
      readonly cursor?: string | null;
    }
  | {
      /** The id may also be a reaction's `externalId`; then that reaction goes. */
      readonly kind: "message.deleted";
      readonly channel: ChannelId;
      readonly accountId: string;
      readonly externalThreadId: string;
      readonly externalMessageId: string;
      readonly cursor?: string | null;
    }
  | {
      /** The channel confirmed that it delivered a message sent from here. A copy of the message in the chat is no such proof. */
      readonly kind: "message.delivered";
      readonly channel: ChannelId;
      readonly accountId: string;
      readonly externalThreadId: string;
      readonly externalMessageId: string;
      readonly cursor?: string | null;
    }
  | {
      readonly kind: "thread.read";
      readonly channel: ChannelId;
      readonly accountId: string;
      readonly externalThreadId: string;
      readonly unreadCount: number;
      readonly cursor?: string | null;
    }
  | {
      /** The channel cannot say everything that changed before this moment, so a label the hub holds can be out of date. It can come more than once in a sync. */
      readonly kind: "history.lost";
      readonly channel: ChannelId;
      readonly accountId: string;
      readonly cursor?: string | null;
    };

export interface HistoryOptions {
  readonly limit?: number;
  readonly before?: string | null;
  readonly accountId?: string;
}

export interface BackfillProgress {
  readonly channel: ChannelId;
  readonly threadsProcessed: number;
  readonly threadsSkipped: number;
  readonly messagesEmitted: number;
  readonly detail?: string;
}

export interface BackfillOptions {
  readonly maxThreads?: number;
  readonly maxPagesPerThread?: number;
  readonly pageSize?: number;
  readonly concurrency?: number;
  readonly humanOnly?: boolean;
  readonly knownHumanHandles?: ReadonlySet<string>;
  readonly query?: string;
  readonly accountIds?: readonly string[];
  /** Skip the first N threads (in the adapter's listing order) to resume an interrupted backfill. */
  readonly skipThreads?: number;
  readonly onProgress?: (progress: BackfillProgress) => void;
}

export interface AdapterSendRequest {
  readonly kind?: "text" | "voice";
  readonly audioAttachmentId?: string;
  readonly audioBytes?: Uint8Array;
  readonly audioMimeType?: string;
  readonly durationMs?: number;
  readonly waveform?: number[];
  readonly expressive?: boolean;
  readonly replyMode?: ReplyMode;
  readonly excludeRecipients?: string[];
  readonly clientRequestId: string;
  readonly accountId: string;
  readonly externalThreadId: string;
  readonly text: string;
  readonly subject?: string | null;
  readonly cc?: readonly string[];
  readonly replyToExternalId?: string | null;
  /**
   * The one address the owner approved. When it is set, the adapter must send to that address alone, with no copies, and
   * return `failed_before_send` when the reply would go anywhere else.
   */
  readonly expectedRecipient?: string;
  readonly attachments?: readonly {
    readonly id: string;
    readonly name: string;
    readonly mime: string;
    readonly localPath?: string;
    readonly bytesBase64?: string;
  }[];
  readonly isGroup: boolean;
  readonly voiceNote?: boolean;
}

/** What an uncertain send becomes once a `message.delivered` event has come for every id in `unconfirmedIds`. */
export interface PendingDelivery extends Pick<AdapterSendResult, "externalThreadId" | "recipientIds"> {
  readonly unconfirmedIds: readonly string[];
  readonly externalMessageId: string;
}

export interface AdapterSendResult {
  readonly outcome: "sent" | "uncertain" | "failed_before_send";
  readonly externalMessageId?: string | null;
  /** The provider's id for the chat, when a send to an address opened one. */
  readonly externalThreadId?: string | null;
  /**
   * Every id the channel uses for the person a first message went to, when the channel confirmed that they are theirs.
   * The hub cannot tell whose a hidden id is without this.
   */
  readonly recipientIds?: readonly string[];
  readonly ts?: number;
  readonly error?: string | null;
  /**
   * Only with `uncertain`, and only when every part of the message has an id. The hub keeps it to itself, because clients
   * take a message id on a send as proof that it was sent.
   */
  readonly pendingDelivery?: PendingDelivery;
}

export interface AttachmentDownloadResult {
  readonly mime: string;
  readonly name: string;
  readonly bytes: Uint8Array;
}

/** The message a file belongs to, for channels that can only find a file through its message. */
export interface AttachmentDownloadContext {
  readonly externalThreadId: string;
  readonly externalMessageId: string;
  readonly ts: number;
  readonly maxBytes: number;
}

/** Why a file cannot be fetched. An adapter throws an error with one of these as its `code`. */
export const ATTACHMENT_FAILURES = ["not_on_device", "too_large", "unreadable"] as const;
export type AttachmentFailure = (typeof ATTACHMENT_FAILURES)[number];

export interface AdapterThreadActionRequest extends ThreadActionRequest {
  readonly accountId: string;
  readonly externalThreadId: string;
  readonly replyToExternalId?: string;
}

export interface AdapterThreadActionResult {
  readonly ok: boolean;
  readonly externalDraftId?: string;
  readonly applied?: Record<string, unknown>;
}

export interface AdapterWebhookRequest {
  readonly channel: ChannelId;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface AdapterReactionResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly externalReactionId?: string;
}

/** The most one message can carry, all its files together. Gmail takes no more. */
export const MAX_MESSAGE_FILE_BYTES = 25 * 1024 * 1024;
/** The most files in one message. */
export const MAX_MESSAGE_FILES = 20;

/** The files a message would carry, before anything is sent. */
export interface OutgoingFiles {
  readonly externalThreadId: string;
  readonly replyToExternalId?: string | null;
  readonly files: readonly { readonly name: string; readonly size: number }[];
  /** The message has words too. */
  readonly hasText?: boolean;
}

export interface ChannelAdapter {
  /** Why this conversation cannot take these files, or null when it can. Without files it answers for any file. */
  refuseFiles?(message: OutgoingFiles): string | null;
  /** One spelling for an emoji the channel knows by several, such as Slack's "+1" and "thumbsup". */
  canonicalEmoji?(emoji: string): string;
  react?(externalThreadId: string, externalMessageId: string, emoji: string,
    opts?: { readonly remove?: boolean; readonly accountId?: string; readonly externalReactionId?: string }): Promise<AdapterReactionResult>;
  editMessage?(externalThreadId: string, externalMessageId: string, text: string,
    opts?: { readonly accountId?: string }): Promise<{ readonly ok: boolean; readonly error?: string }>;
  deleteMessage?(externalThreadId: string, externalMessageId: string,
    opts?: { readonly accountId?: string }): Promise<{ readonly ok: boolean; readonly error?: string }>;
  readonly syncCursor?: string;
  performThreadAction?(req: AdapterThreadActionRequest): Promise<AdapterThreadActionResult>;
  handleWebhook?(req: AdapterWebhookRequest): Promise<InboundEvent[]>;
  readonly manifest: AdapterManifest;
  health(): Promise<AdapterHealth>;
  syncSince(cursor: string | null): AsyncIterable<InboundEvent>;
  backfill?(opts?: BackfillOptions): AsyncIterable<InboundEvent>;
  fetchThreadHistory(externalThreadId: string, opts?: HistoryOptions): Promise<FullReadEnvelope>;
  send(req: AdapterSendRequest): Promise<AdapterSendResult>;
  markRead?(externalThreadId: string, accountId: string): Promise<void>;
  /** Tells the other side that everything up to this message was seen. Resolves false when it may not or cannot. */
  sendReadReceipt?(externalThreadId: string, externalMessageId: string, accountId: string): Promise<boolean>;
  downloadAttachment?(
    attachment: Pick<CommsAttachment, "id" | "externalId" | "name" | "mime">,
    accountId: string,
    message?: AttachmentDownloadContext,
  ): Promise<AttachmentDownloadResult>;
}
