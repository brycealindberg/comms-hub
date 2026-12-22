import type { CommsMessage, InboundThreadUpsert } from "@comms-hub/contracts";
import { normalizeEmail } from "@comms-hub/adapter-sdk";
import { decodeBase64Url, parseAddressEmails } from "./mime.ts";

export const DEFAULT_GMAIL_TRIAGE_QUERY =
  "in:inbox -category:promotions -category:social -from:notifications@github.com -from:noreply@github.com";

export const HUMAN_GMAIL_BACKFILL_QUERY =
  "-category:promotions -category:social -category:updates -category:forums -in:spam -in:trash -from:noreply -from:no-reply -from:donotreply -from:mailer-daemon";

const CALENDAR_RSVP_SUBJECT_RE = /^(?:accepted|declined|tentative)\s*:/i;
const CALENDAR_RSVP_BODY_RE =
  /^\s*$|has (?:accepted|declined|tentatively accepted) this invitation/i;

const AUTOMATED_LOCAL_PART_RE =
  /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|mailer[-_.]?daemon|postmaster|bounce[s]?|notifications?|alerts?|newsletters?|digest|weekly|editorial|automated|auto[-_.]?confirm|campaign[s]?|marketing|promo|promotions|deals|updates|receipts?|statements?|invoices?|invoice\+statements|billing[-_.]?noreply|security[-_.]?noreply|calendar[-_.]?notification|drive[-_.]?shares[-_.]?dm[-_.]?noreply|comments[-_.]?noreply|messages[-_.]?noreply|invitations|verify|verification|donotreply)(?:[+._-]|$)/i;

const AUTOMATED_DOMAIN_RE =
  /@(?:(?:emails?|news|info\.ms|em|updates|mail|mailer|notify|notifications|mg|campaigns?|send|bounce|bounces|accounts)\.[a-z0-9.-]+|email\.apple\.com|insideapple\.apple\.com|email\.claude\.com|creator\.patreon\.com|substack\.com|facebookmail\.com|linkedin\.com|notifications\.github\.com|docusign\.net|calendly\.com|mailchimp\.com|sendgrid\.net|amazonses\.com|constantcontact\.com|hubspotemail\.net|mktomail\.com|exacttarget\.com)$/i;

const NON_HUMAN_CONTENT_RE =
  /\b(unsubscribe|view (?:this email )?in (?:your )?browser|manage (?:your )?(?:email |subscription )?preferences|you(?:'re| are) receiving this email because|opt[- ]out of (?:future )?emails|verification code|one[- ]time password|\botp\b|temporary code|your code (?:for|is)|code to log in|security alert|login from a new device|new sign[- ]?in|new login to your|login attempt blocked|your (?:on board )?receipt from|^receipt from\b|payment (?:was )?successful|confirmed:\s*your payment|statement is now available|delivery status notification \(failure\)|promotional offer|limited time offer|\d+%\s*off)\b/i;

const NON_HUMAN_GMAIL_LABELS = new Set([
  "CATEGORY_PROMOTIONS",
  "CATEGORY_SOCIAL",
  "CATEGORY_FORUMS",
  "CATEGORY_UPDATES",
  "SPAM",
  "TRASH",
]);

function readExtraString(extra: Readonly<Record<string, unknown>> | undefined, key: string): string {
  const val = extra?.[key];
  return typeof val === "string" ? val.trim() : "";
}

function readExtraStrings(extra: Readonly<Record<string, unknown>> | undefined, key: string): string[] {
  const val = extra?.[key];
  return Array.isArray(val) ? val.filter((v): v is string => typeof v === "string") : [];
}

export interface RealPersonEmailFilterOptions {
  readonly knownHumanEmails?: ReadonlySet<string>;
  readonly selfEmail?: string;
}

/**
 * Determines whether a Gmail thread represents real human correspondence
 * rather than marketing, newsletters, receipts, OTPs, calendar auto-RSVPs,
 * or automated system mail.
 */
export function isRealPersonEmailThread(
  threadUpsert: InboundThreadUpsert,
  messages: readonly Omit<CommsMessage, "id" | "threadId">[],
  opts: RealPersonEmailFilterOptions = {},
): boolean {
  if (messages.length === 0) return false;

  const subject = (messages[0]?.subject ?? threadUpsert.title ?? "").trim();
  const allCalendarRsvps = messages.every(
    (m) =>
      CALENDAR_RSVP_SUBJECT_RE.test((m.subject ?? subject).trim()) &&
      CALENDAR_RSVP_BODY_RE.test(m.text.trim().slice(0, 300)),
  );
  if (allCalendarRsvps) return false;

  // Any thread where the mailbox owner actually sent or replied is real human mail.
  if (messages.some((m) => m.isFromMe)) {
    return true;
  }

  const selfEmail = opts.selfEmail ? normalizeEmail(opts.selfEmail) : "";
  const known = opts.knownHumanEmails;
  if (known && known.size > 0) {
    for (const handle of threadUpsert.participantHandles) {
      const normalized = normalizeEmail(handle);
      if (normalized && normalized !== selfEmail && known.has(normalized)) {
        return true;
      }
    }
    for (const msg of messages) {
      const senderEmail = msg.senderId ? normalizeEmail(msg.senderId) : "";
      if (senderEmail && senderEmail !== selfEmail && known.has(senderEmail)) {
        return true;
      }
    }
  }

  for (const msg of messages) {
    const extra = msg.extra;
    const listUnsubscribe = readExtraString(extra, "listUnsubscribe");
    const listId = readExtraString(extra, "listId");
    const precedence = readExtraString(extra, "precedence").toLowerCase();
    const autoSubmitted = readExtraString(extra, "autoSubmitted").toLowerCase();
    const xAutoResponseSuppress = readExtraString(extra, "xAutoResponseSuppress");

    if (listUnsubscribe || listId || xAutoResponseSuppress) {
      return false;
    }
    if (precedence === "bulk" || precedence === "list" || precedence === "junk" || precedence === "auto_reply") {
      return false;
    }
    if (autoSubmitted && autoSubmitted !== "no") {
      return false;
    }

    const labels = readExtraStrings(extra, "labelIds").map((l) => l.toUpperCase());
    if (labels.some((label) => NON_HUMAN_GMAIL_LABELS.has(label))) {
      return false;
    }

    const senderEmail = msg.senderId ? normalizeEmail(msg.senderId) : "";
    if (senderEmail) {
      const localPart = senderEmail.split("@")[0] ?? "";
      if (AUTOMATED_LOCAL_PART_RE.test(localPart) || AUTOMATED_DOMAIN_RE.test(senderEmail)) {
        return false;
      }
    }

    const textSample = `${msg.subject ?? subject}\n${msg.text.slice(0, 4000)}`;
    if (NON_HUMAN_CONTENT_RE.test(textSample)) {
      return false;
    }
  }

  return true;
}

export interface ReplyAllRecipientInput {
  readonly selfEmail: string;
  readonly from?: string | null;
  readonly replyTo?: string | null;
  readonly to?: string | null;
  readonly cc?: string | null;
  readonly extraCc?: readonly string[];
  readonly exclude?: readonly string[];
}

export interface ReplyAllRecipients {
  readonly to: string[];
  readonly cc: string[];
}

export function assembleReplyAllRecipients(input: ReplyAllRecipientInput): ReplyAllRecipients {
  const self = normalizeEmail(input.selfEmail);
  const blocked = new Set<string>([self]);
  for (const addr of input.exclude ?? []) {
    const email = normalizeEmail(addr);
    if (email) blocked.add(email);
  }

  const fromEmails = parseAddressEmails(input.from);
  const replyToEmails = parseAddressEmails(input.replyTo);
  const toEmails = parseAddressEmails(input.to);
  const ccEmails = parseAddressEmails(input.cc);

  let primary: string[];
  let secondary: string[];
  if (fromEmails.includes(self)) {
    primary = toEmails;
    secondary = ccEmails;
  } else {
    primary = replyToEmails.length > 0 ? replyToEmails : fromEmails;
    secondary = [...toEmails, ...ccEmails];
  }
  secondary = [...secondary, ...(input.extraCc ?? []).map((addr) => normalizeEmail(addr))];

  const seen = new Set<string>(blocked);
  const to: string[] = [];
  for (const addr of primary) {
    if (addr && !seen.has(addr)) {
      seen.add(addr);
      to.push(addr);
    }
  }
  const cc: string[] = [];
  for (const addr of secondary) {
    if (addr && !seen.has(addr)) {
      seen.add(addr);
      cc.push(addr);
    }
  }
  if (to.length === 0 && cc.length > 0) {
    to.push(cc.shift()!);
  }
  return { to, cc };
}

export function ensureForwardSubject(subject: string | null | undefined): string {
  const trimmed = (subject ?? "").trim();
  if (!trimmed) return "Fwd: (no subject)";
  return /^(?:fwd?)\s*:/i.test(trimmed) ? trimmed : `Fwd: ${trimmed}`;
}

export interface ForwardedTextInput {
  readonly note?: string | null;
  readonly from?: string | null;
  readonly date?: string | null;
  readonly subject?: string | null;
  readonly to?: string | null;
  readonly cc?: string | null;
  readonly body: string;
  readonly omittedAttachments?: readonly string[];
}

export function buildForwardedText(input: ForwardedTextInput): string {
  const lines: string[] = [];
  const note = (input.note ?? "").trim();
  if (note) {
    lines.push(note, "");
  }
  lines.push("---------- Forwarded message ---------");
  lines.push(`From: ${input.from?.trim() || "(unknown sender)"}`);
  if (input.date?.trim()) lines.push(`Date: ${input.date.trim()}`);
  lines.push(`Subject: ${input.subject?.trim() || "(no subject)"}`);
  if (input.to?.trim()) lines.push(`To: ${input.to.trim()}`);
  if (input.cc?.trim()) lines.push(`Cc: ${input.cc.trim()}`);
  lines.push("", input.body.trim() || "(empty message body)");
  if (input.omittedAttachments && input.omittedAttachments.length > 0) {
    lines.push("", `[Attachments not included: ${input.omittedAttachments.join(", ")}]`);
  }
  return lines.join("\n");
}

export interface GmailPushNotification {
  readonly emailAddress: string;
  readonly historyId: string | null;
  readonly messageId: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function decodePubSubPush(body: unknown): GmailPushNotification | null {
  let parsed: unknown = body;
  try {
    if (parsed instanceof Uint8Array) {
      parsed = new TextDecoder().decode(parsed);
    }
    if (typeof parsed === "string") {
      parsed = JSON.parse(parsed);
    }
  } catch {
    return null;
  }

  const message = asRecord(asRecord(parsed)?.message);
  if (!message || typeof message.data !== "string" || !message.data.trim()) {
    return null;
  }

  let payload: Record<string, unknown> | null;
  try {
    payload = asRecord(JSON.parse(decodeBase64Url(message.data.trim()).toString("utf8")));
  } catch {
    return null;
  }
  if (!payload || typeof payload.emailAddress !== "string" || !payload.emailAddress.trim()) {
    return null;
  }

  const rawHistory = payload.historyId;
  const historyId =
    typeof rawHistory === "string" && /^\d+$/.test(rawHistory)
      ? rawHistory
      : typeof rawHistory === "number" && Number.isSafeInteger(rawHistory) && rawHistory >= 0
        ? String(rawHistory)
        : null;
  const rawMessageId = message.messageId ?? message.message_id;

  return {
    emailAddress: payload.emailAddress.trim(),
    historyId,
    messageId: typeof rawMessageId === "string" ? rawMessageId : null,
  };
}
