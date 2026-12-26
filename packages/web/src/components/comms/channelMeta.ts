import type {
  AdapterCapabilities,
  AdapterHealth,
  AdapterStatus,
  AdapterTransport,
} from "@comms-hub/contracts";

const KNOWN_LABELS: Readonly<Record<string, string>> = {
  whatsapp: "WhatsApp",
  imessage: "iMessage",
  gmail: "Gmail",
  slack: "Slack",
  upwork: "Upwork",
  instagram: "Instagram",
  linkedin: "LinkedIn",
  telegram: "Telegram",
  discord: "Discord",
  signal: "Signal",
  sms: "SMS",
  email: "Email",
  calls: "Calls",
  zendesk: "Zendesk",
  teams: "Teams",
  messenger: "Messenger",
};

const KNOWN_SHORT: Readonly<Record<string, string>> = {
  whatsapp: "WA",
  imessage: "iM",
  gmail: "GM",
  slack: "SL",
  upwork: "UW",
  instagram: "IG",
  linkedin: "LI",
  telegram: "TG",
  discord: "DC",
  signal: "SG",
  sms: "SMS",
  calls: "CL",
};

const TRANSPORT_LABELS: Readonly<Record<AdapterTransport, string>> = {
  "official-api": "Official API",
  "matrix-bridge": "Matrix",
  "http-bridge": "HTTP Bridge",
  "unofficial-bridge": "Bridge",
  webhook: "Webhook",
  edge: "Edge",
  plugin: "Plugin",
};

const CAPABILITY_LABELS: ReadonlyArray<readonly [keyof AdapterCapabilities, string]> = [
  ["reply", "Reply"],
  ["react", "React"],
  ["edit", "Edit"],
  ["delete", "Delete"],
  ["attachments", "Attachments"],
  ["voiceNotes", "Voice"],
  ["threads", "Threads"],
  ["markRead", "Mark Read"],
  ["readReceipts", "Read Receipts"],
  ["archive", "Archive"],
  ["trash", "Trash"],
  ["labels", "Labels"],
  ["replyAll", "Reply All"],
  ["forwardToDraft", "Forward Draft"],
  ["nativeDrafts", "Native Drafts"],
  ["realtime", "Realtime"],
  ["groupSend", "Group Send"],
];

function titleCase(slug: string): string {
  return slug
    .split(/[-_.\s:/]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function formatChannelLabel(channelId: string, health?: AdapterHealth): string {
  const fromHealth = health?.displayMeta?.label ?? health?.displayName;
  if (fromHealth) return fromHealth;
  const key = channelId.toLowerCase();
  return KNOWN_LABELS[key] ?? (titleCase(channelId) || "Channel");
}

export function formatChannelShort(channelId: string, health?: AdapterHealth): string {
  const fromHealth = health?.displayMeta?.shortLabel;
  if (fromHealth) return fromHealth;
  const key = channelId.toLowerCase();
  const known = KNOWN_SHORT[key];
  if (known) return known;
  const words = channelId.split(/[-_.\s:/]+/).filter(Boolean);
  if (words.length > 1) {
    return words
      .slice(0, 3)
      .map((w) => w.charAt(0))
      .join("")
      .toUpperCase();
  }
  return channelId.slice(0, 3).toUpperCase() || "CH";
}

export function formatTransportLabel(transport?: AdapterTransport): string {
  if (!transport) return "Built-in";
  return TRANSPORT_LABELS[transport] ?? titleCase(transport);
}

export function formatRelativeTime(ts: number | null | undefined, now: number = Date.now()): string {
  if (ts === null || ts === undefined || !Number.isFinite(ts) || ts <= 0) return "—";
  const ms = ts < 1e12 ? ts * 1000 : ts;
  const diff = Math.max(0, now - ms);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return "now";
  if (diff < hour) return `${Math.floor(diff / minute)}m`;
  if (diff < day) return `${Math.floor(diff / hour)}h`;
  if (diff < 7 * day) return `${Math.floor(diff / day)}d`;
  const date = new Date(ms);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "2-digit" }),
  });
}

export function getInitials(name: string): string {
  const cleaned = name.replace(/[^\p{L}\p{N}\s]/gu, " ").trim();
  if (!cleaned) return "?";
  const parts = cleaned.split(/\s+/).filter(Boolean);
  const first = parts[0] ?? "";
  if (parts.length === 1) return first.slice(0, 2).toUpperCase();
  const last = parts[parts.length - 1] ?? "";
  return `${first.charAt(0)}${last.charAt(0)}`.toUpperCase();
}

export function listActiveCapabilities(
  caps: AdapterCapabilities,
): Array<{ key: string; label: string }> {
  return CAPABILITY_LABELS.filter(([key]) => caps[key] === true).map(([key, label]) => ({
    key,
    label,
  }));
}

export type StatusTone = "success" | "warning" | "danger" | "muted";

export function getStatusTone(status: AdapterStatus): StatusTone {
  switch (status) {
    case "connected":
      return "success";
    case "degraded":
    case "paused":
      return "warning";
    case "offline":
      return "danger";
    default:
      return "muted";
  }
}

export function formatStatusLabel(status: string): string {
  return titleCase(status) || "Unknown";
}

export function toneBadgeVariant(tone: StatusTone): "success" | "warning" | "danger" | "secondary" {
  return tone === "muted" ? "secondary" : tone;
}

export function toneDotClass(tone: StatusTone): string {
  switch (tone) {
    case "success":
      return "bg-status-success-foreground";
    case "warning":
      return "bg-status-warning-foreground";
    case "danger":
      return "bg-status-danger-foreground";
    default:
      return "bg-muted-foreground";
  }
}

export function healthByChannel(
  channels: readonly AdapterHealth[],
): ReadonlyMap<string, AdapterHealth> {
  return new Map(channels.map((ch) => [ch.channel, ch]));
}
