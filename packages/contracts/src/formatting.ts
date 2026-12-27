import type { ChannelId, ClientRoute, CommsThread } from "./msgschema.ts";

export interface ChannelDisplayMeta {
  readonly id: ChannelId;
  readonly label: string;
  readonly shortLabel: string;
  readonly accentHex: string;
  readonly sfSymbol: string;
}

const CHANNEL_META: Readonly<Record<string, ChannelDisplayMeta>> = {
  whatsapp: {
    id: "whatsapp",
    label: "WhatsApp",
    shortLabel: "WA",
    accentHex: "#25D366",
    sfSymbol: "message.fill",
  },
  slack: {
    id: "slack",
    label: "Slack",
    shortLabel: "SL",
    accentHex: "#4A154B",
    sfSymbol: "number",
  },
  gmail: {
    id: "gmail",
    label: "Gmail",
    shortLabel: "GM",
    accentHex: "#EA4335",
    sfSymbol: "envelope.fill",
  },
  imessage: {
    id: "imessage",
    label: "iMessage",
    shortLabel: "iM",
    accentHex: "#007AFF",
    sfSymbol: "bubble.left.fill",
  },
  upwork: {
    id: "upwork",
    label: "Upwork",
    shortLabel: "UW",
    accentHex: "#14A800",
    sfSymbol: "briefcase.fill",
  },
  instagram: {
    id: "instagram",
    label: "Instagram",
    shortLabel: "IG",
    accentHex: "#E1306C",
    sfSymbol: "camera.fill",
  },
  linkedin: {
    id: "linkedin",
    label: "LinkedIn",
    shortLabel: "LI",
    accentHex: "#0A66C2",
    sfSymbol: "person.2.fill",
  },
  calls: {
    id: "calls",
    label: "Calls",
    shortLabel: "CL",
    accentHex: "#FF9500",
    sfSymbol: "phone.fill",
  },
};

export function getChannelMeta(channel: ChannelId): ChannelDisplayMeta {
  const known = CHANNEL_META[channel];
  if (known) return known;
  const upper = String(channel).slice(0, 2).toUpperCase() || "CH";
  return {
    id: channel,
    label: String(channel),
    shortLabel: upper,
    accentHex: "#64748B",
    sfSymbol: "tray.fill",
  };
}

export function isThreadSnoozed(thread: Pick<CommsThread, "snoozedUntil">, nowMs: number): boolean {
  return thread.snoozedUntil !== null && thread.snoozedUntil > nowMs;
}

/** Keeps only the newest thread of each alert group. Pass every loaded thread, so a handled newest one still counts. */
export function newestOfAlertGroups(
  threads: readonly CommsThread[],
  all: readonly CommsThread[] = threads,
): CommsThread[] {
  const newest = new Map<string, CommsThread>();
  for (const t of all) {
    if (!t.alertGroup) continue;
    const seen = newest.get(t.alertGroup.key);
    if (!seen || t.lastMessageAt > seen.lastMessageAt || (t.lastMessageAt === seen.lastMessageAt && t.id > seen.id)) {
      newest.set(t.alertGroup.key, t);
    }
  }
  return threads.filter((t) => !t.alertGroup || newest.get(t.alertGroup.key)?.id === t.id);
}

export function filterNeedsYou(
  threads: readonly CommsThread[],
  nowMs: number = Date.now(),
): CommsThread[] {
  return newestOfAlertGroups(threads)
    .filter((t) => !t.muted && !isThreadSnoozed(t, nowMs) && (t.needsReply || t.unreadCount > 0))
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt);
}

export interface ClientThreadGroup {
  readonly clientId: string;
  readonly clientName: string;
  readonly unreadCount: number;
  readonly needsReplyCount: number;
  readonly lastMessageAt: number;
  readonly threads: readonly CommsThread[];
}

export function groupThreadsByClient(
  threads: readonly CommsThread[],
  clients: readonly ClientRoute[] = [],
  nowMs: number = Date.now(),
): ClientThreadGroup[] {
  const clientNames = new Map<string, string>();
  for (const c of clients) {
    clientNames.set(c.id, c.name);
  }
  const buckets = new Map<string, CommsThread[]>();
  for (const thread of threads) {
    const key = thread.clientId || "unsorted";
    const list = buckets.get(key);
    if (list) list.push(thread);
    else buckets.set(key, [thread]);
  }
  const groups: ClientThreadGroup[] = [];
  for (const [clientId, items] of buckets.entries()) {
    const sorted = [...items].sort((a, b) => b.lastMessageAt - a.lastMessageAt);
    let unreadCount = 0;
    let needsReplyCount = 0;
    for (const t of sorted) {
      if (!t.muted && !isThreadSnoozed(t, nowMs)) {
        unreadCount += t.unreadCount;
        if (t.needsReply) needsReplyCount += 1;
      }
    }
    const first = sorted[0];
    groups.push({
      clientId,
      clientName:
        first?.clientName ??
        clientNames.get(clientId) ??
        (clientId === "unsorted" ? "Unsorted" : clientId),
      unreadCount,
      needsReplyCount,
      lastMessageAt: first?.lastMessageAt ?? 0,
      threads: sorted,
    });
  }
  return groups.sort((a, b) => {
    if (a.needsReplyCount !== b.needsReplyCount) return b.needsReplyCount - a.needsReplyCount;
    return b.lastMessageAt - a.lastMessageAt;
  });
}

export interface UnreadSummary {
  readonly totalUnread: number;
  readonly totalNeedsReply: number;
  readonly byChannel: Readonly<Record<string, number>>;
}

export function computeUnreadSummary(
  threads: readonly CommsThread[],
  nowMs: number = Date.now(),
): UnreadSummary {
  let totalUnread = 0;
  let totalNeedsReply = 0;
  const byChannel: Record<string, number> = {};
  for (const t of threads) {
    if (t.muted || isThreadSnoozed(t, nowMs)) continue;
    totalUnread += t.unreadCount;
    if (t.needsReply) totalNeedsReply += 1;
    if (t.unreadCount > 0 || t.needsReply) {
      byChannel[t.channel] = (byChannel[t.channel] ?? 0) + Math.max(t.unreadCount, t.needsReply ? 1 : 0);
    }
  }
  return { totalUnread, totalNeedsReply, byChannel };
}

/**
 * Pure arithmetic relative age formatter — intentionally avoids `Intl.RelativeTimeFormat`
 * so it is 100% Hermes / React Native safe without polyfills.
 */
export function formatRelativeAge(tsMs: number, nowMs: number = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 45) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w`;
  const months = Math.floor(days / 30);
  return `${months}mo`;
}
