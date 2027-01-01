import type {
  ChannelId,
  CommsContact,
  ContactRole,
  NoiseKind,
} from "@comms-hub/contracts";
import type { ClassificationConfig } from "../config.ts";

export interface ThreadClassificationInput {
  readonly channel: ChannelId;
  readonly accountId: string;
  readonly externalId: string;
  readonly title: string;
  readonly isGroup: boolean;
  readonly clientId: string;
  readonly participantHandles: readonly string[];
  readonly lastMessageSender: string;
  readonly lastMessagePreview: string;
  readonly lastMessageFromMe: boolean;
  readonly latestExtra?: Readonly<Record<string, unknown>> | null;
  readonly latestSubject?: string | null;
  readonly contacts: readonly CommsContact[];
  readonly senderContact?: CommsContact | null;
  readonly multiClientAmbiguous?: boolean;
  readonly classification?: ClassificationConfig;
  readonly latestSenderId?: string | null;
  readonly mutedHandles?: ReadonlySet<string>;
}

export interface ThreadClassificationResult {
  readonly noiseKind: NoiseKind | null;
  readonly labels: readonly string[];
  readonly contactRole: ContactRole | null;
  readonly contactRoleTitle: string | null;
}

const NON_CLIENT_IDS = new Set([
  "unsorted",
  "self_notes",
  "notifications",
  "personal",
  "team",
]);

const ROLE_LABELS: Record<ContactRole, string> = {
  client: "Client",
  client_staff: "Client Staff",
  staff: "Team",
  partner: "Partner",
  personal: "Personal",
  vendor: "Vendor",
};

const NOISE_LABELS: Record<NoiseKind, string> = {
  promo: "Promo",
  newsletter: "Newsletter",
  automated: "Automated",
  otp: "OTP",
  shortcode: "Shortcode",
  calendar_rsvp: "Calendar RSVP",
  receipt: "Receipt",
  security_notice: "Security",
  bot: "Automated",
  muted_rule: "Filtered",
};

const BILLING_ALERT_RE =
  /\b(card declined|not enough credit|payment\b[^.\n]{0,40}\b(unsuccessful|failed|declined|could not be processed)|unable to renew|nonsufficient funds|\bnsf\b|account balance is getting low|low account balance|spending cutoff|avoid account closure|payment failed|past due)\b/i;

const ACTIONABLE_CLIENT_ALERT_RE =
  /\b(project invitation from|outbound \(marketing\) alert|whatsapp alerts number was logged out|sent you a message|spreadsheet shared with you|shared a folder with you|invited you to (join|edit|collaborate)|action required:|api key\b[^.\n]{0,40}\b(?:expir(?:es|ing)|revok)|(?:token|certificate|credential|domain)\b[^.\n]{0,30}\bexpir(?:es|ing)\b|account (?:suspended|locked|compromised))\b/i;

const CALENDAR_RSVP_SUBJECT_RE = /^(?:accepted|declined|tentative)\s*:/i;
const CALENDAR_RSVP_BODY_RE =
  /^\s*$|has (?:accepted|declined|tentatively accepted) this invitation/i;

const OTP_RE =
  /\b(verification code|one[- ]time password|\botp\b|temporary code|your code (?:for|is)|never share your .{0,30}code|is your .{0,30}code|your intuit code|code to log in)\b/i;

const APP_STORE_NOISE_SENDER_RE =
  /(?:^|<)(?:no_reply|testflight_no_reply)@email\.apple\.com(?:>|$)/i;

const SECURITY_NOTICE_RE =
  /\b(security alert|login from a new device|new sign[- ]?in|new login to your|did you sign in from a new device|review your google account settings|lastpass security notification|mobile access limits notification|login attempt blocked)\b/i;

const RECEIPT_RE =
  /\b(your (?:on board )?receipt from|^receipt from\b|your \w+ (?:morning|afternoon|evening|night) trip with uber\b|payment (?:was )?successful|confirmed:\s*your payment|statement is now available|delivery status notification \(failure\)|^\[invoice\s)/i;

const PROMO_DOMAIN_RE =
  /@(?:(?:emails?|news|info\.ms|em|updates|mail)\.[a-z0-9.-]+|creator\.patreon\.com|substack\.com|s\d+\.csa\d+\.acemsa\d+\.com|insideapple\.apple\.com)$/i;

const PROMO_SUBJECT_OR_PREVIEW_RE =
  /\b(unsubscribe|view in browser|manage (?:email )?preferences|promotional offer|limited time offer|\d+%\s*off|last day of free|holiday sale is live|christmas feast|new releases are ready|what.?s new in|getting started with|need help getting started|marketing alerts|frequency varies|reply stop|we are polling|check in online|you.?ve been tagged in a post|this week at|free workflow|preorders close)\b/i;

const NEWSLETTER_SENDER_RE =
  /(^|[._+<\s-])(newsletter|newsletters|digest|weekly|editorial|substack)(@|\b)/i;

const AUTOMATED_SENDER_RE =
  /(^|[._+<\s-])(no[-_]?reply|do[-_]?not[-_]?reply|donotreply|mailer[-_]?daemon|notifications?|alerts?|invoice\+statements|automated|bounce|campaign|marketing|promo|promotions|deals|updates)(@|\b|$)/i;

const SHORTCODE_RE = /^\d{3,6}$/;
const RCS_BOT_RE = /@rbm\.goog$/i;
const TOLL_FREE_RE = /^\+?1?(?:800|833|844|855|866|877|888)\d{7}$/;
const TOLL_FREE_AUTOMATED_PREVIEW_RE =
  /\b(alert|reminder|sale|off|code|otp|verify|appointment|payment|stop to|unsubscribe|promo|offer|account)\b/i;

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function readHeader(extra: Readonly<Record<string, unknown>> | null | undefined, key: string): string {
  if (!extra) return "";
  const raw = extra[key];
  return typeof raw === "string" ? raw.trim() : "";
}

function addUniqueLabel(labels: string[], label: string | null | undefined): void {
  const clean = label?.trim();
  if (!clean) return;
  if (!labels.some((existing) => existing.toLowerCase() === clean.toLowerCase())) {
    labels.push(clean);
  }
}

function hasHumanRole(contacts: readonly CommsContact[]): boolean {
  return contacts.some(
    (c) =>
      c.role === "client" ||
      c.role === "client_staff" ||
      c.role === "staff" ||
      c.role === "partner" ||
      c.role === "personal",
  );
}

function pickPrimaryContact(
  input: ThreadClassificationInput,
): { role: ContactRole | null; roleTitle: string | null } {
  if (input.senderContact?.role) {
    return {
      role: input.senderContact.role,
      roleTitle: input.senderContact.roleTitle ?? null,
    };
  }
  const priority: Record<ContactRole, number> = {
    client_staff: 1,
    client: 2,
    staff: 3,
    partner: 4,
    personal: 5,
    vendor: 6,
  };
  let best: CommsContact | null = null;
  for (const contact of input.contacts) {
    if (!contact.role) continue;
    if (!best || priority[contact.role] < priority[best.role!]) {
      best = contact;
    }
  }
  if (best?.role) {
    return { role: best.role, roleTitle: best.roleTitle ?? null };
  }
  return { role: null, roleTitle: null };
}

function detectNoiseKind(input: ThreadClassificationInput): {
  noiseKind: NoiseKind | null;
  isBillingAlert: boolean;
  isActionableAlert: boolean;
} {
  const subject = (input.latestSubject ?? input.title ?? "").trim();
  const preview = (input.lastMessagePreview ?? "").trim();
  const combined = `${subject}\n${preview}`;
  const sender = (input.lastMessageSender ?? "").trim();
  const handles = input.participantHandles.map((h) => h.trim()).filter(Boolean);
  const allHandles = [...handles, input.externalId.trim(), sender].filter(Boolean);

  if (input.mutedHandles && input.mutedHandles.size > 0) {
    for (const h of allHandles) {
      if (input.mutedHandles.has(h.toLowerCase())) {
        return { noiseKind: "muted_rule", isBillingAlert: false, isActionableAlert: false };
      }
    }
  }

  // WhatsApp Status Broadcast feed is never a conversational reply thread.
  if (
    input.channel === "whatsapp" &&
    (handles.some((h) => h.toLowerCase() === "status@broadcast") ||
      input.title.trim().toLowerCase() === "whatsapp status broadcast")
  ) {
    return { noiseKind: "automated", isBillingAlert: false, isActionableAlert: false };
  }

  // Calendar auto-RSVPs (Accepted/Declined/Tentative) are always low-signal noise even from clients.
  if (
    (input.channel === "gmail" || input.channel === "email") &&
    CALENDAR_RSVP_SUBJECT_RE.test(subject) &&
    CALENDAR_RSVP_BODY_RE.test(preview)
  ) {
    return { noiseKind: "calendar_rsvp", isBillingAlert: false, isActionableAlert: false };
  }

  // Never hide a thread where the owner sent the last message.
  if (input.lastMessageFromMe) {
    return { noiseKind: null, isBillingAlert: false, isActionableAlert: false };
  }

  // Preserve high-signal billing/account alerts as visible with a dedicated tag.
  if (BILLING_ALERT_RE.test(combined)) {
    return { noiseKind: null, isBillingAlert: true, isActionableAlert: false };
  }

  // Preserve actionable client/system alerts (project invites, client alerts, Upwork notices, shared sheets, expiring credentials).
  if (ACTIONABLE_CLIENT_ALERT_RE.test(combined)) {
    const isAlert =
      /\balert\b|\blogged out\b|\baction required\b|\bexpir(?:es|ing)\b|\baccount (?:suspended|locked|compromised)\b/i.test(
        combined,
      );
    return { noiseKind: null, isBillingAlert: false, isActionableAlert: isAlert };
  }

  // Never hide known human contacts (clients, client staff, internal team, partners, personal/family).
  if (hasHumanRole(input.contacts) || Boolean(input.senderContact?.role)) {
    return { noiseKind: null, isBillingAlert: false, isActionableAlert: false };
  }

  // SMS / iMessage noise: shortcodes, RCS business bots, OTPs, toll-free automated blasts, spam promos.
  if (input.channel === "imessage" || input.channel === "sms") {
    if (handles.some((h) => RCS_BOT_RE.test(h)) || RCS_BOT_RE.test(input.externalId)) {
      return { noiseKind: "bot", isBillingAlert: false, isActionableAlert: false };
    }
    if (
      !input.isGroup &&
      (handles.some((h) => SHORTCODE_RE.test(h)) || SHORTCODE_RE.test(input.title.trim()))
    ) {
      if (OTP_RE.test(combined)) {
        return { noiseKind: "otp", isBillingAlert: false, isActionableAlert: false };
      }
      return { noiseKind: "shortcode", isBillingAlert: false, isActionableAlert: false };
    }
    if (OTP_RE.test(combined)) {
      return { noiseKind: "otp", isBillingAlert: false, isActionableAlert: false };
    }
    if (
      !input.isGroup &&
      handles.some((h) => TOLL_FREE_RE.test(h.replace(/[\s().-]/g, ""))) &&
      (TOLL_FREE_AUTOMATED_PREVIEW_RE.test(preview) || PROMO_SUBJECT_OR_PREVIEW_RE.test(preview))
    ) {
      return {
        noiseKind: PROMO_SUBJECT_OR_PREVIEW_RE.test(preview) ? "promo" : "automated",
        isBillingAlert: false,
        isActionableAlert: false,
      };
    }
    if (!input.isGroup && PROMO_SUBJECT_OR_PREVIEW_RE.test(preview)) {
      return { noiseKind: "promo", isBillingAlert: false, isActionableAlert: false };
    }
    return { noiseKind: null, isBillingAlert: false, isActionableAlert: false };
  }

  // Email / Gmail noise classification.
  if (input.channel === "gmail" || input.channel === "email") {
    const rules = input.classification;
    const addresses = [...handles, sender, input.latestSenderId ?? ""]
      .map(value => /^(?:[^<>]*<)?([^\s<>@]+@[^\s<>@]+)>?$/.exec(value.trim())?.[1]?.toLowerCase())
      .filter((value): value is string => Boolean(value));
    const labelIds = readStringArray(input.latestExtra?.labelIds).map((l) => l.toUpperCase());
    const listUnsubscribe = readHeader(input.latestExtra, "listUnsubscribe");
    const precedence = readHeader(input.latestExtra, "precedence").toLowerCase();
    const autoSubmitted = readHeader(input.latestExtra, "autoSubmitted").toLowerCase();

    if (handles.some((h) => APP_STORE_NOISE_SENDER_RE.test(h)) || APP_STORE_NOISE_SENDER_RE.test(sender)) {
      return { noiseKind: "automated", isBillingAlert: false, isActionableAlert: false };
    }
    if (OTP_RE.test(combined)) {
      return { noiseKind: "otp", isBillingAlert: false, isActionableAlert: false };
    }
    if (SECURITY_NOTICE_RE.test(combined)) {
      return { noiseKind: "security_notice", isBillingAlert: false, isActionableAlert: false };
    }
    if (RECEIPT_RE.test(combined)) {
      return { noiseKind: "receipt", isBillingAlert: false, isActionableAlert: false };
    }
    if (
      labelIds.includes("CATEGORY_PROMOTIONS") ||
      labelIds.includes("CATEGORY_SOCIAL") ||
      labelIds.includes("CATEGORY_FORUMS")
    ) {
      return { noiseKind: "promo", isBillingAlert: false, isActionableAlert: false };
    }
    if (
      handles.some((h) => NEWSLETTER_SENDER_RE.test(h)) ||
      NEWSLETTER_SENDER_RE.test(sender)
    ) {
      return { noiseKind: "newsletter", isBillingAlert: false, isActionableAlert: false };
    }
    if (
      addresses.some(address => PROMO_DOMAIN_RE.test(address)) ||
      rules?.promoDomains?.some(domain => addresses.some(address => address.endsWith(`@${domain.toLowerCase()}`))) ||
      PROMO_SUBJECT_OR_PREVIEW_RE.test(combined)
    ) {
      return { noiseKind: "promo", isBillingAlert: false, isActionableAlert: false };
    }
    if (listUnsubscribe || precedence === "bulk" || precedence === "list") {
      return { noiseKind: "newsletter", isBillingAlert: false, isActionableAlert: false };
    }
    if (
      (autoSubmitted && autoSubmitted !== "no") ||
      handles.some((h) => AUTOMATED_SENDER_RE.test(h)) ||
      AUTOMATED_SENDER_RE.test(sender) ||
      rules?.automatedSenders?.some(address => addresses.includes(address.toLowerCase()))
    ) {
      return { noiseKind: "automated", isBillingAlert: false, isActionableAlert: false };
    }
  }

  return { noiseKind: null, isBillingAlert: false, isActionableAlert: false };
}

export function classifyThread(input: ThreadClassificationInput): ThreadClassificationResult {
  const { noiseKind, isBillingAlert, isActionableAlert } = detectNoiseKind(input);
  const primary = pickPrimaryContact(input);
  const labels: string[] = [];
  const isPartner = input.classification?.partnerClientIds?.includes(input.clientId);

  // Role labels from matched contacts.
  const roles = new Set<ContactRole>();
  if (input.senderContact?.role) roles.add(input.senderContact.role);
  for (const contact of input.contacts) {
    if (contact.role) roles.add(contact.role);
  }
  for (const role of ["client", "client_staff", "staff", "partner", "personal", "vendor"] as const) {
    if (roles.has(role)) {
      addUniqueLabel(labels, ROLE_LABELS[role]);
    }
  }

  // Fallback category labels from clientId when no explicit contact role matched.
  if (roles.size === 0) {
    if (input.clientId === "team") {
      addUniqueLabel(labels, "Team");
    } else if (input.clientId === "personal") {
      addUniqueLabel(labels, "Personal");
    } else if (isPartner) {
      addUniqueLabel(labels, "Partner");
    } else if (!NON_CLIENT_IDS.has(input.clientId) && noiseKind === null) {
      addUniqueLabel(labels, "Client");
    }
  }

  if (input.multiClientAmbiguous && input.clientId === "unsorted") {
    addUniqueLabel(labels, "Multi-Client");
  }
  if (isBillingAlert) {
    addUniqueLabel(labels, "Billing Alert");
  }
  if (isActionableAlert) {
    addUniqueLabel(labels, "Alert");
  }
  if (noiseKind) {
    addUniqueLabel(labels, NOISE_LABELS[noiseKind]);
  }

  let contactRole = primary.role;
  const contactRoleTitle = primary.roleTitle;
  if (!contactRole) {
    if (input.clientId === "team") {
      contactRole = "staff";
    } else if (input.clientId === "personal") {
      contactRole = "personal";
    } else if (isPartner) {
      contactRole = "partner";
    }
  }

  return {
    noiseKind,
    labels,
    contactRole,
    contactRoleTitle,
  };
}
