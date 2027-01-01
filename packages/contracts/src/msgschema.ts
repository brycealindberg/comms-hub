import type { FormattedMessage } from "./messageFormat/types.ts";

export const MSGSCHEMA_VERSION = "msgschema/2" as const;

export const BUILTIN_CHANNELS = [
  "whatsapp",
  "slack",
  "gmail",
  "imessage",
  "upwork",
  "instagram",
  "linkedin",
  "calls",
  "instantly",
  "telegram",
  "gchat",
  "chatwoot",
] as const;

export type BuiltinChannelId = (typeof BUILTIN_CHANNELS)[number];
export type ChannelId = BuiltinChannelId | (string & {});

export type TranscriptStatus =
  | "ok"
  | "off"
  | "pending"
  | "unavailable"
  | "not_read_here"
  | "none";

export interface CommsAttachment {
  readonly id: string;
  readonly externalId?: string | null;
  readonly name?: string | null;
  readonly mime?: string | null;
  readonly size?: number | null;
  readonly transcript?: string | null;
  readonly transcriptStatus: TranscriptStatus;
  readonly url?: string | null;
}

export interface CommsReaction {
  readonly emoji?: string;
  readonly ts?: number;
  readonly key: string;
  readonly sender: string;
  readonly senderId?: string | null;
  /** The channel's own id for this reaction, needed to take it back. */
  readonly externalId?: string | null;
}

export interface CommsReplyRef {
  readonly id: string | null;
  readonly text?: string | null;
  readonly deleted?: boolean;
  readonly incomplete?: boolean;
}

export interface CommsMessageEdit {
  readonly ts: number | null;
  readonly text: string;
}

export interface CommsMessage {
  readonly id: string;
  readonly externalId: string;
  readonly threadId: string;
  readonly channel: ChannelId;
  readonly sender: string;
  readonly senderId?: string | null;
  readonly isFromMe: boolean;
  readonly ts: number;
  readonly text: string;
  readonly subject?: string | null;
  readonly replyTo?: CommsReplyRef | null;
  readonly edits: readonly CommsMessageEdit[];
  readonly deleted: boolean;
  readonly reactions: readonly CommsReaction[];
  readonly attachments: readonly CommsAttachment[];
  readonly truncated: boolean;
  readonly more?: string | null;
  readonly extra?: Readonly<Record<string, unknown>>;
  readonly formatted?: FormattedMessage | null;
}

export const CONTACT_ROLES = [
  "client",
  "client_staff",
  "staff",
  "partner",
  "personal",
  "vendor",
] as const;

export type ContactRole = (typeof CONTACT_ROLES)[number];

export const NOISE_KINDS = [
  "promo",
  "newsletter",
  "automated",
  "otp",
  "shortcode",
  "calendar_rsvp",
  "receipt",
  "security_notice",
  "bot",
  "muted_rule",
] as const;

export type NoiseKind = (typeof NOISE_KINDS)[number];

export const DECISION_ACTIONS = [
  "needs_owner_now",
  "needs_owner_today",
  "delegate_or_agent",
  "waiting_on_other",
  "defer_snooze",
  "fyi_keep",
  "archive_noise",
] as const;

export type DecisionAction = (typeof DECISION_ACTIONS)[number];
export type DecisionTier = "deterministic" | "fast_model" | "deep_model";
export const DECISION_OWNERS = ["owner", "agent", "team", "other", "none"] as const;
export type DecisionOwner = (typeof DECISION_OWNERS)[number];

export type DecisionActionInput = DecisionAction | "needs_bryce_now" | "needs_bryce_today";
export type DecisionOwnerInput = DecisionOwner | "bryce";

export function normalizeDecisionAction(value: DecisionActionInput): DecisionAction;
export function normalizeDecisionAction(value: unknown): DecisionAction | undefined;
export function normalizeDecisionAction(value: unknown): DecisionAction | undefined {
  if (value === "needs_bryce_now") return "needs_owner_now";
  if (value === "needs_bryce_today") return "needs_owner_today";
  return DECISION_ACTIONS.find(action => action === value);
}

export function normalizeDecisionOwner(value: DecisionOwnerInput): DecisionOwner;
export function normalizeDecisionOwner(value: unknown): DecisionOwner | undefined;
export function normalizeDecisionOwner(value: unknown): DecisionOwner | undefined {
  if (value === "bryce") return "owner";
  return DECISION_OWNERS.find(owner => owner === value);
}

export interface ThreadDecision {
  readonly threadId: string;
  readonly evaluatedMessageId: string;
  readonly policyVersion: string;
  readonly tier: DecisionTier;
  readonly action: DecisionAction;
  readonly priority: 0 | 1 | 2 | 3;
  readonly confidence: number;
  readonly owner: DecisionOwner;
  readonly reason: string;
  readonly signals: readonly string[];
  readonly suggestedReplyIntent?: string | null;
  readonly followUpAt?: number | null;
  readonly modelId?: string | null;
  readonly latencyMs: number;
  readonly createdAt: number;
  readonly updatedAt?: number;
}

export interface ContactIdentity {
  readonly channel: ChannelId;
  readonly handle: string;
  readonly accountId?: string | null;
  readonly displayName?: string | null;
}

export interface CommsContact {
  readonly id: string;
  readonly displayName: string;
  readonly clientId?: string | null;
  readonly clientIds?: readonly string[];
  readonly role?: ContactRole | null;
  readonly roleTitle?: string | null;
  readonly doNotContact: boolean;
  readonly vipHold: boolean;
  readonly identities: readonly ContactIdentity[];
  readonly updatedAt: number;
}

export interface ClientRoute {
  readonly id: string;
  readonly name: string;
  readonly slug?: string | null;
  readonly repoPath?: string | null;
}

/** Repeat automated alerts from one sender, shown as one row in Needs me. */
export interface ThreadAlertGroup {
  readonly kind: "billing";
  /** Opaque. Equal keys mean the same biller. */
  readonly key: string;
  readonly name: string;
  /** Billing threads from this biller up to and including this one. On the newest thread, that is all of them. */
  readonly count: number;
}

export interface CommsThread {
  readonly id: string;
  readonly channel: ChannelId;
  readonly accountId: string;
  readonly externalId: string;
  readonly clientId: string;
  readonly clientName?: string | null;
  readonly title: string;
  readonly isGroup: boolean;
  readonly participantHandles: readonly string[];
  readonly lastMessageAt: number;
  readonly lastMessagePreview: string;
  readonly lastMessageSender: string;
  readonly lastMessageFromMe: boolean;
  readonly needsReply: boolean;
  readonly unreadCount: number;
  readonly snoozedUntil: number | null;
  readonly muted: boolean;
  readonly pendingOutboxCount: number;
  readonly labels?: readonly string[];
  readonly noiseKind?: NoiseKind | null;
  readonly contactRole?: ContactRole | null;
  readonly contactRoleTitle?: string | null;
  readonly decision?: ThreadDecision | null;
  readonly alertGroup?: ThreadAlertGroup | null;
}

export interface FullReadEnvelope {
  readonly schema: typeof MSGSCHEMA_VERSION;
  readonly channel: ChannelId;
  readonly thread: {
    readonly externalId: string;
    readonly title: string;
    readonly isGroup: boolean;
    readonly accountId?: string;
    readonly participantHandles?: readonly string[];
  };
  readonly messages: readonly CommsMessage[];
  readonly count: number;
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly more: string | null;
}

export function validateEnvelope(envelope: FullReadEnvelope): string[] {
  const problems: string[] = [];
  if (envelope.schema !== MSGSCHEMA_VERSION) {
    problems.push(`schema is ${String(envelope.schema)}`);
  }
  if (!Array.isArray(envelope.messages)) {
    problems.push("messages is not an array");
    return problems;
  }
  if (envelope.count !== envelope.messages.length) {
    problems.push(`count ${envelope.count} does not match messages.length ${envelope.messages.length}`);
  }
  if (envelope.truncated && !envelope.more) {
    problems.push("truncated envelope without a more cursor");
  }
  for (const m of envelope.messages) {
    if (!m.id) problems.push("message missing id");
    if (!m.externalId) problems.push(`message ${m.id || "?"} missing externalId`);
    if (!m.threadId) problems.push(`message ${m.id || "?"} missing threadId`);
    if (!m.channel) problems.push(`message ${m.id || "?"} missing channel`);
    if (typeof m.text !== "string") problems.push(`message ${m.id || "?"} missing text`);
    if (m.truncated && !m.more) {
      problems.push(`message ${m.id} truncated without a more cursor`);
    }
  }
  return problems;
}
