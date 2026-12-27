import { normalizeEmail } from "@comms-hub/adapter-sdk";
import type { CommsContact, CommsMessage } from "@comms-hub/contracts";

const BILLING_ALERT_RE =
  /\b(card declined|not enough credit|payment\b[^.\n]{0,40}\b(unsuccessful|failed|declined|could not be processed)|unable to renew|nonsufficient funds|\bnsf\b|account balance is getting low|low account balance|spending cutoff|avoid account closure|payment failed|past due)\b/i;

/** Trouble that is urgent whatever the bill says. A bare "Action required:" is left out: many bills open with it. */
const SERVICE_ALERT_RE =
  /\b(?:outage|logged out|(?:site|server|service|production) (?:is |are )?(?:currently )?down|(?:api key|token|certificate|credentials?|domain)\b[^\n]{0,40}\b(?:expir(?:es|ed|ing)|revoked)|account (?:(?:has been|is|was) )?(?:now |temporarily )?(?:suspended|locked|compromised))\b/i;

/** Raise this when a change to `automatedBiller` must also apply to stored mail. The next open then judges it again. */
export const BILLING_RULE_VERSION = 2;

export const URGENT_BILLING_REASON = "Billing or payment failure alert needs immediate attention";
export const AUTOMATED_BILLING_REASON = "Automated billing alert: payment needs fixing, not an emergency";

export interface AutomatedBiller {
  readonly key: string;
  readonly name: string;
  readonly sender: string;
}

export function isBillingAlertText(text: string): boolean {
  return BILLING_ALERT_RE.test(text);
}

/** Processors that mail for many merchants, so the domain alone does not say who is billing. */
const SHARED_PROCESSORS = [
  "stripe.com", "paddle.com", "paddle.net", "paypal.com", "squareup.com", "chargebee.com", "recurly.com",
  "lemonsqueezy.com", "lemonsqueezy-mail.com", "fastspring.com", "gumroad.com", "polar.sh", "2checkout.com",
  "gocardless.com", "mollie.com", "razorpay.com", "braintreegateway.com", "bill.com", "intuit.com", "xero.com",
  "freshbooks.com", "waveapps.com", "shopifyemail.com",
];

const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com",
  "aol.com", "proton.me", "protonmail.com",
]);

const HUMAN_ROLES = new Set(["client", "client_staff", "staff", "partner", "personal"]);
/** Client ids that file mail rather than name someone. */
const FILING_CLIENT_IDS = new Set(["unsorted", "notifications", "self_notes"]);

/** Addresses nobody writes from. */
const MACHINE_LOCAL_RE =
  /(?:^|[-_.])(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|automated|alerts?|failed[-_.]?payments?|payment[-_.]?failed|dunning)(?:$|[-_.\d])/i;
const NOTIFICATION_LOCAL_RE = /^notifications?$/i;
const NOTIFICATION_HOST_RE = /^(?:notifications?|alerts?)\./;
/** Shared mailboxes. A person may answer from one, so these need bulk-mail evidence too. */
const BILLING_LOCAL_RE =
  /^(?:billing|invoices?|invoicing|receipts?|payments?|statements?|subscriptions?|autopay)$/i;
/** Comment and ticket relays carry a person's words from a machine address. */
const RELAY_LOCAL_RE = /^(?:comments?|mentions?|reply|replies)(?:$|[-_.\d])/i;
const RELAY_NAME_RE = /\bvia\b|\((?:jira|confluence|asana|linear|figma|google (?:docs|sheets|slides|drive))\)/i;

const MAIL_SUBDOMAIN_RE =
  /^(?:e?mails?|e|em|mg|mailer|send|notify|notifications?|alerts?|billing|payments?|invoices?|info|news|updates?|intl|post|messaging)$/;

function textExtra(message: CommsMessage, key: string): string {
  const value = message.extra?.[key];
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function parseAddress(raw: string | null | undefined): { local: string; tag: string; domain: string } | null {
  const match = /([^\s<>@"]+)@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i.exec(raw ?? "");
  if (!match) return null;
  const [local = "", ...tags] = match[1]!.toLowerCase().split("+");
  return { local, tag: tags.join("+"), domain: match[2]!.toLowerCase() };
}

function processorOf(domain: string): string | null {
  return SHARED_PROCESSORS.find((p) => domain === p || domain.endsWith(`.${p}`)) ?? null;
}

/** Drops mail-only subdomains, so `mail.acme.com` and `acme.com` are one biller. */
function billerDomain(domain: string): string {
  const labels = domain.split(".");
  while (labels.length > 2 && MAIL_SUBDOMAIN_RE.test(labels[0]!)) {
    // Never reduce `mail.co.uk` to a public suffix.
    if (labels.length === 3 && labels[1]!.length <= 3 && labels[2]!.length === 2) break;
    labels.shift();
  }
  return labels.join(".");
}

function hasBulkEvidence(message: CommsMessage): boolean {
  const labels = Array.isArray(message.extra?.labelIds) ? (message.extra.labelIds as unknown[]) : [];
  return Boolean(textExtra(message, "listUnsubscribe") || textExtra(message, "xAutoResponseSuppress")) ||
    ["bulk", "list", "junk"].includes(textExtra(message, "precedence")) ||
    labels.includes("CATEGORY_UPDATES") || labels.includes("CATEGORY_PROMOTIONS");
}

export function isPersonContact(contact: CommsContact): boolean {
  return contact.vipHold || Boolean(contact.role && HUMAN_ROLES.has(contact.role)) ||
    [contact.clientId, ...(contact.clientIds ?? [])].some((id) => Boolean(id) && !FILING_CLIENT_IDS.has(id!));
}

/** A processor's mail signed only "Billing" or "Payments Team" does not say which merchant it is for. */
const GENERIC_NAME_RE =
  /^(?:[^\p{L}\p{N}]*(?:the|your|our|and|billing|payments?|invoices?|invoicing|receipts?|statements?|subscriptions?|accounts?|receivables?|payables?|finance|support|customer|service|care|team|department|dept|office|admin|notifications?|alerts?|updates?|info|hello|no|reply|noreply|do|not)(?![\p{L}\p{N}]))+[^\p{L}\p{N}]*$/u;

function readableName(display: string): string {
  return display.replace(/\s+(?:billing|payments?|invoices?|notifications?|alerts?|no-?reply)$/i, "").trim() || display;
}

/**
 * Who sent an automated billing email, or null when a person may have written it. Doubt means a person: demoting
 * someone's message costs more than leaving a machine's alert urgent.
 */
export function automatedBiller(
  text: string,
  message: CommsMessage,
  contacts: readonly CommsContact[],
): AutomatedBiller | null {
  if (message.channel !== "gmail" && message.channel !== "email") return null;
  if (message.isFromMe || !isBillingAlertText(text) || SERVICE_ALERT_RE.test(text)) return null;
  const rawAddress = message.senderId?.includes("@") ? message.senderId : message.sender;
  const address = parseAddress(rawAddress);
  if (!address || FREE_MAIL.has(address.domain)) return null;
  const { local, tag, domain } = address;
  const sender = `${local}${tag ? `+${tag}` : ""}@${domain}`;
  if (contacts.some((c) => isPersonContact(c) && c.identities.some((i) => normalizeEmail(i.handle) === sender))) {
    return null;
  }

  const display = message.sender.includes("@") || message.sender.trim().toLowerCase() === "unknown"
    ? "" : message.sender.replace(/["']/g, "").replace(/\s+/g, " ").trim();
  if (RELAY_LOCAL_RE.test(local) || RELAY_NAME_RE.test(display)) return null;

  const processor = processorOf(domain);
  // `acme@notification.acme.com`: the company itself, on a host that only sends.
  const companyNotice = NOTIFICATION_HOST_RE.test(domain) && local === billerDomain(domain).split(".")[0];
  const automated =
    textExtra(message, "autoSubmitted").startsWith("auto-generated") ||
    MACHINE_LOCAL_RE.test(local) ||
    // GitHub, GitLab and forums relay people from notifications@, always with a List-Id.
    ((NOTIFICATION_LOCAL_RE.test(local) || companyNotice) && !textExtra(message, "listId")) ||
    (BILLING_LOCAL_RE.test(local) && (processor !== null || hasBulkEvidence(message))) ||
    (processor !== null && (local === "service" || (/^(?:help|support)$/.test(local) && hasBulkEvidence(message))));
  if (!automated) return null;

  if (!processor) {
    const biller = billerDomain(domain);
    const labels = biller.split(".");
    const fallback = labels[0]!.charAt(0).toUpperCase() + labels[0]!.slice(1);
    return { key: biller, name: display ? readableName(display) : fallback, sender };
  }

  const brand = processor.split(".")[0]!;
  const merchant = display.normalize("NFKC").toLowerCase();
  const named = Boolean(merchant) && !merchant.startsWith(brand) && !merchant.startsWith("quickbooks") &&
    !GENERIC_NAME_RE.test(merchant);
  const name = display && !GENERIC_NAME_RE.test(merchant) ? display : brand.charAt(0).toUpperCase() + brand.slice(1);
  // The account tag is the only sure sign of one merchant. With neither a tag nor a name, the thread stays on its own.
  const account = /(?:^|\+)(acct_\w+)(?:\+|$)/.exec(tag)?.[1] ?? (named ? merchant : message.threadId);
  return { key: `${processor}|${account}`, name, sender };
}
