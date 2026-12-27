import type { CommsContact, CommsMessage } from "@comms-hub/contracts";

const BILLING_ALERT_RE =
  /\b(card declined|not enough credit|payment\b[^.\n]{0,40}\b(unsuccessful|failed|declined|could not be processed)|unable to renew|nonsufficient funds|\bnsf\b|account balance is getting low|low account balance|spending cutoff|avoid account closure|payment failed|past due)\b/i;

export const AUTOMATED_BILLING_REASON = "Automated billing alert: payment needs fixing, not an emergency";

export interface AutomatedBiller {
  readonly key: string;
  readonly name: string;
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

/** Addresses nobody writes from. */
const MACHINE_LOCAL_RE =
  /(?:^|[-_.])(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|automated|alerts?|failed[-_.]?payments?|payment[-_.]?failed|dunning)(?:$|[-_.\d])/i;
const NOTIFICATION_LOCAL_RE = /^notifications?$/i;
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

function isPersonContact(address: string, contacts: readonly CommsContact[]): boolean {
  return contacts.some((c) =>
    (c.vipHold || Boolean(c.role && HUMAN_ROLES.has(c.role))) &&
    c.identities.some((i) => i.handle.trim().toLowerCase() === address));
}

function readableName(display: string): string {
  return display.replace(/\s+(?:billing|payments?|invoices?|notifications?|alerts?|no-?reply)$/i, "").trim() || display;
}

/**
 * Who sent an automated billing email, or null when a person may have written it. Doubt means a person: demoting
 * someone's message costs more than leaving a machine's alert urgent.
 */
export function automatedBiller(
  message: CommsMessage,
  contacts: readonly CommsContact[],
): AutomatedBiller | null {
  if (message.channel !== "gmail" && message.channel !== "email") return null;
  if (message.isFromMe) return null;
  const rawAddress = message.senderId?.includes("@") ? message.senderId : message.sender;
  const address = parseAddress(rawAddress);
  if (!address || FREE_MAIL.has(address.domain)) return null;
  const { local, tag, domain } = address;
  const full = `${local}${tag ? `+${tag}` : ""}@${domain}`;
  if (isPersonContact(full, contacts)) return null;

  const display = message.sender.includes("@") || message.sender.trim().toLowerCase() === "unknown"
    ? "" : message.sender.replace(/["']/g, "").replace(/\s+/g, " ").trim();
  if (RELAY_LOCAL_RE.test(local) || RELAY_NAME_RE.test(display)) return null;

  const processor = processorOf(domain);
  const automated =
    textExtra(message, "autoSubmitted").startsWith("auto-generated") ||
    MACHINE_LOCAL_RE.test(local) ||
    // GitHub, GitLab and forums relay people from notifications@, always with a List-Id.
    (NOTIFICATION_LOCAL_RE.test(local) && !textExtra(message, "listId")) ||
    (BILLING_LOCAL_RE.test(local) && (processor !== null || hasBulkEvidence(message))) ||
    (processor !== null && (local === "service" || (/^(?:help|support)$/.test(local) && hasBulkEvidence(message))));
  if (!automated) return null;

  if (!processor) {
    const biller = billerDomain(domain);
    const labels = biller.split(".");
    const fallback = labels[0]!.charAt(0).toUpperCase() + labels[0]!.slice(1);
    return { key: biller, name: display ? readableName(display) : fallback };
  }

  const brand = processor.split(".")[0]!;
  const merchant = display.normalize("NFKC").toLowerCase();
  if (merchant && !merchant.startsWith(brand) && !merchant.startsWith("quickbooks")) {
    return { key: `${processor}|${merchant}`, name: display };
  }
  // The processor signed with its own name. Only the account tag or the conversation still tells merchants apart.
  const account = /^acct_\w+$/.test(tag) ? tag : message.threadId;
  return { key: `${processor}|${account}`, name: display || brand.charAt(0).toUpperCase() + brand.slice(1) };
}
