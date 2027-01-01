import {
  formatMessagePlainText,
  type CommsContact,
  type CommsMessage,
  type CommsThread,
  normalizeDecisionAction,
  type DecisionActionInput,
  type DecisionAction,
  type DecisionOwner,
  type NoiseKind,
  type ThreadDecision,
} from "@comms-hub/contracts";
import { MONEY_RE } from "../policy/gate.ts";
import { AUTOMATED_BILLING_REASON, automatedBiller, isBillingAlertText, URGENT_BILLING_REASON } from "./billing.ts";

export interface DeterministicDecisionInput {
  readonly thread: CommsThread;
  readonly latestMessage: CommsMessage | null;
  readonly recentMessages: readonly CommsMessage[];
  readonly contacts: readonly CommsContact[];
  readonly ownerNames?: readonly string[];
  readonly mentionHandles?: readonly string[];
  readonly policyVersion: string;
  readonly now: number;
}

export interface DeterministicDecisionResult {
  readonly decision: ThreadDecision;
  readonly needsModel: boolean;
  readonly allowNoiseDowngrade: boolean;
  readonly floorAction: DecisionAction | null;
  /** An automated billing alert. The model may not make it more urgent. */
  readonly automatedBilling?: boolean;
}

const ACTIONABLE_URGENT_ALERT_RE =
  /\b(whatsapp alerts number was logged out|action required:|api key\b[^.\n]{0,40}\b(?:expir(?:es|ing)|revok)|(?:token|certificate|credential|domain)\b[^.\n]{0,30}\bexpir(?:es|ing)\b|account (?:suspended|locked|compromised)|production (?:down|outage)|site is down|server is down)\b/i;

const DIRECT_ASK_RE =
  /\?|\b(?:(?:can|could|would|will) you|need you|please (?:send|check|review|confirm|approve|reply|share|let me know|call)|let me know|thoughts\?|eta\?|waiting on you|ready for your|do you have|are you free)\b/i;

const DELEGATABLE_HINT_RE =
  /\b(?:pull request|\bpr\b|bug|ticket|staging|deploy|deployment|ci failed|merge|lint|test suite|repo|branch|figma|css|endpoint|migration|refactor)\b/i;

const URGENT_TIME_RE =
  /\b(?:urgent|asap|right now|immediately|emergency|today before|in \d+ min|on a call|blocked|can'?t log in|cannot log in|down right now)\b/i;

const COMMERCIAL_RE = new RegExp(MONEY_RE.source, "i");

const NOISE_REASON_BY_KIND: Record<NoiseKind, string> = {
  promo: "Promotional or marketing message",
  newsletter: "Newsletter or bulk mailing",
  automated: "Automated system notification",
  otp: "One-time verification code",
  shortcode: "Automated SMS shortcode",
  calendar_rsvp: "Automated calendar RSVP",
  receipt: "Automated receipt or statement",
  security_notice: "Automated security notice",
  bot: "Automated bot message",
  muted_rule: "Filtered by muted rule",
};

const HUMAN_ROLES = new Set(["client", "client_staff", "staff", "partner", "personal"]);

function literalAlternatives(values: readonly string[] = []): string {
  return values.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
}

export function actionPriority(action: DecisionActionInput): 0 | 1 | 2 | 3 {
  switch (normalizeDecisionAction(action)) {
    case "needs_owner_now":
      return 0;
    case "needs_owner_today":
      return 1;
    case "delegate_or_agent":
      return 2;
    case "waiting_on_other":
    case "defer_snooze":
    case "fyi_keep":
    case "archive_noise":
      return 3;
  }
}

export function actionOwner(action: DecisionActionInput): DecisionOwner {
  switch (normalizeDecisionAction(action)) {
    case "needs_owner_now":
    case "needs_owner_today":
    case "defer_snooze":
      return "owner";
    case "delegate_or_agent":
      return "agent";
    case "waiting_on_other":
      return "other";
    case "fyi_keep":
    case "archive_noise":
      return "none";
  }
}

export function evaluateDeterministicDecision(
  input: DeterministicDecisionInput,
): DeterministicDecisionResult {
  const started = performance.now();
  const { thread, latestMessage, contacts, policyVersion, now } = input;
  const evaluatedMessageId = latestMessage?.id ?? `thread:${thread.id}:${thread.lastMessageAt}`;
  const rawText = latestMessage
    ? formatMessagePlainText({
        text: latestMessage.text,
        channel: thread.channel,
        extra: latestMessage.extra,
      })
    : thread.lastMessagePreview;
  const combined = `${thread.title}\n${rawText}`.trim();

  const signals: string[] = [];
  const hasVip = contacts.some((c) => c.vipHold);
  const hasDnc = contacts.some((c) => c.doNotContact);
  const role = thread.contactRole ?? contacts.find((c) => c.role)?.role ?? null;
  const isClient =
    role === "client" ||
    role === "client_staff" ||
    (thread.clientId !== "unsorted" &&
      thread.clientId !== "personal" &&
      thread.clientId !== "team" &&
      thread.clientId !== "notifications" &&
      thread.clientId !== "self_notes");
  const isHumanContact = Boolean(role && HUMAN_ROLES.has(role));

  if (hasVip) signals.push("vip_hold");
  if (hasDnc) signals.push("do_not_contact");
  if (role) signals.push(`role:${role}`);
  if (isClient) signals.push("client_thread");
  if (thread.isGroup) signals.push("group_thread");

  const isMentionExtra = Boolean(latestMessage?.extra?.isMention);
  const ownerAlt = literalAlternatives(input.ownerNames);
  const handleAlt = literalAlternatives(input.mentionHandles);
  const ownerAddressed = ownerAlt
    ? new RegExp(String.raw`(?<![\p{L}\p{N}_@])(?:hey |hi )?(?:${ownerAlt})[,!?: ]`, "iu").test(rawText)
    : false;
  const handleMentioned = handleAlt
    ? new RegExp(String.raw`(?:^|[\s(])@(?:${handleAlt})(?![\p{L}\p{N}_])`, "iu").test(rawText)
    : false;
  const mentioned = isMentionExtra || ownerAddressed || handleMentioned;
  const directAsk = DIRECT_ASK_RE.test(rawText);
  const hasMoney = COMMERCIAL_RE.test(combined);
  const hasUrgentCue = URGENT_TIME_RE.test(combined);
  const hasDelegatableCue = DELEGATABLE_HINT_RE.test(combined);

  if (mentioned) signals.push("owner_mentioned");
  if (directAsk) signals.push("direct_ask");
  if (hasMoney) signals.push("money_term");
  if (hasUrgentCue) signals.push("urgent_cue");
  if (hasDelegatableCue) signals.push("delegatable_cue");

  const makeDecision = (
    action: DecisionAction,
    confidence: number,
    reason: string,
    extra: {
      readonly priority?: 0 | 1 | 2 | 3;
      readonly owner?: DecisionOwner;
      readonly followUpAt?: number | null;
      readonly suggestedReplyIntent?: string | null;
    } = {},
  ): ThreadDecision => ({
    threadId: thread.id,
    evaluatedMessageId,
    policyVersion,
    tier: "deterministic",
    action,
    priority: extra.priority ?? actionPriority(action),
    confidence,
    owner: extra.owner ?? actionOwner(action),
    reason,
    signals,
    suggestedReplyIntent: extra.suggestedReplyIntent ?? null,
    followUpAt: extra.followUpAt ?? null,
    modelId: null,
    latencyMs: Math.max(0, Math.round(performance.now() - started)),
    createdAt: now,
    updatedAt: now,
  });

  if (thread.muted) {
    signals.push("muted");
    return {
      decision: makeDecision("archive_noise", 0.99, "Thread is muted"),
      needsModel: false,
      allowNoiseDowngrade: true,
      floorAction: null,
    };
  }

  if (thread.noiseKind !== null && thread.noiseKind !== undefined) {
    signals.push(`noise:${thread.noiseKind}`);
    return {
      decision: makeDecision("archive_noise", 0.98, NOISE_REASON_BY_KIND[thread.noiseKind]),
      needsModel: false,
      allowNoiseDowngrade: true,
      floorAction: null,
    };
  }

  if (thread.lastMessageFromMe) {
    signals.push("owner_sent_last");
    const followUpAt = isClient ? thread.lastMessageAt + 48 * 3_600_000 : null;
    return {
      decision: makeDecision(
        "waiting_on_other",
        0.97,
        "You sent the last message — waiting for their reply",
        { priority: isClient ? 2 : 3, followUpAt },
      ),
      needsModel: false,
      allowNoiseDowngrade: false,
      floorAction: null,
    };
  }

  if (!latestMessage && thread.lastMessageAt === 0 && !thread.needsReply) {
    signals.push("no_delivered_messages");
    return {
      decision: makeDecision("fyi_keep", 0.96, "No delivered messages yet"),
      needsModel: false,
      allowNoiseDowngrade: false,
      floorAction: null,
    };
  }

  if (isBillingAlertText(combined)) {
    signals.push("billing_alert");
    if (latestMessage && automatedBiller(combined, latestMessage, contacts)) {
      return {
        decision: makeDecision("needs_owner_today", 0.96, AUTOMATED_BILLING_REASON, {
          priority: 2,
          suggestedReplyIntent: "Check billing account and resolve payment issue",
        }),
        needsModel: false,
        allowNoiseDowngrade: false,
        floorAction: "needs_owner_today",
        automatedBilling: true,
      };
    }
    return {
      decision: makeDecision(
        "needs_owner_now",
        0.96,
        URGENT_BILLING_REASON,
        { suggestedReplyIntent: "Check billing account and resolve payment issue" },
      ),
      needsModel: false,
      allowNoiseDowngrade: false,
      floorAction: "needs_owner_now",
    };
  }

  if (ACTIONABLE_URGENT_ALERT_RE.test(combined)) {
    signals.push("actionable_alert");
    return {
      decision: makeDecision(
        "needs_owner_now",
        0.94,
        "Urgent account or service alert requires immediate action",
        { suggestedReplyIntent: "Investigate alert and restore service or credentials" },
      ),
      needsModel: false,
      allowNoiseDowngrade: false,
      floorAction: "needs_owner_now",
    };
  }

  if (thread.snoozedUntil && thread.snoozedUntil > now) {
    signals.push("snoozed");
    return {
      decision: makeDecision("defer_snooze", 0.95, "Thread is snoozed until later", {
        followUpAt: thread.snoozedUntil,
      }),
      needsModel: false,
      allowNoiseDowngrade: false,
      floorAction: null,
    };
  }

  if (
    thread.isGroup &&
    !mentioned &&
    !directAsk &&
    !hasUrgentCue &&
    !hasVip &&
    thread.channel !== "gmail" &&
    thread.channel !== "upwork"
  ) {
    signals.push("unmentioned_group_chatter");
    return {
      decision: makeDecision(
        "fyi_keep",
        0.88,
        "Group conversation without a direct mention or ask",
      ),
      needsModel: false,
      allowNoiseDowngrade: false,
      floorAction: null,
    };
  }

  const protectedHuman = hasVip || isClient || isHumanContact || directAsk;

  if (hasVip && !thread.isGroup) {
    return {
      decision: makeDecision(
        "needs_owner_now",
        0.82,
        `Direct message from VIP contact ${thread.title}`,
      ),
      needsModel: true,
      allowNoiseDowngrade: false,
      floorAction: "needs_owner_now",
    };
  }

  if (isClient && (hasUrgentCue || (hasMoney && directAsk))) {
    return {
      decision: makeDecision(
        "needs_owner_now",
        0.78,
        `Urgent client message from ${thread.title}`,
      ),
      needsModel: true,
      allowNoiseDowngrade: false,
      floorAction: "needs_owner_today",
    };
  }

  if (hasDelegatableCue && !hasVip && !hasMoney && !hasUrgentCue && (role === "staff" || thread.channel === "slack")) {
    return {
      decision: makeDecision(
        "delegate_or_agent",
        0.72,
        `Technical or team update in ${thread.title} looks delegatable`,
      ),
      needsModel: true,
      allowNoiseDowngrade: false,
      floorAction: null,
    };
  }

  const fallbackReason = isClient
    ? `Client message from ${thread.title} awaiting review`
    : directAsk
      ? `${thread.lastMessageSender || thread.title} asked a question awaiting reply`
      : `Inbound message from ${thread.lastMessageSender || thread.title} to review`;

  return {
    decision: makeDecision("needs_owner_today", 0.65, fallbackReason),
    needsModel: true,
    allowNoiseDowngrade: !protectedHuman,
    floorAction: hasVip || (isClient && directAsk) ? "needs_owner_today" : null,
  };
}
