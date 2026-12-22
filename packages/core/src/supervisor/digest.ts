import type { DigestItem, DigestQuery, DigestResponse } from "@comms-hub/contracts";
import { formatMessagePreview } from "@comms-hub/contracts";
import type { CommsHubConfig } from "../config.ts";
import { HubError } from "../errors.ts";
import { hasWholeWord, MONEY_RE } from "../policy/gate.ts";
import { normalizeHandleForMatch, phoneLookupKeys, type SqliteStore } from "../store/sqliteStore.ts";

const commercial = new RegExp(MONEY_RE.source, "i");
const automatedSender = /\b(?:no[._ -]?reply|do[._ -]?not[._ -]?reply|noreplies|mailer[ -]daemon|notifications?|automated|billing|calendar-notification|system(?: event)?|slackbot)\b/i;
const automatedText = /\b(?:payment (?:(?:to|for) [^.\n]{1,40} )?(?:has |was )?(?:failed|declined|unsuccessful)|failed payment|card (?:was )?declined|past due (?:payment|invoice)|automatic payment|invoice (?:is )?(?:available|ready)|action required:[^.\n]{0,60}\bexpir(?:es|ing)\b|api key\b[^.\n]{0,40}\bexpir(?:es|ing)\b|verification code|security code|one[- ]time (?:code|password|passcode)|otp|authentication code|sign[- ]in code|login code|do not reply|automated (?:message|notification))\b/i;
const SUPPRESSED_NOISE_KINDS = new Set([
  "promo",
  "newsletter",
  "calendar_rsvp",
  "receipt",
  "muted_rule",
  "bot",
]);
const lowSignalAutomated = /^(?:\[[^\]]+\/[^\]]+\]|app store connect:|.*\bfor ios is now available\b|new job alert:|receipt from\b|your \w+ (?:morning|afternoon|evening|night) trip with uber\b|whatsapp status broadcast$)/i;
const invitation = /^(?:(?:updated|cancelled|canceled) )?(?:invitation|invite|accepted|declined|tentative|canceled event|updated event)[: ]|(?:invited you to (?:join|access|collaborate)|hetzner.*invit|invit.*hetzner)/i;
const upworkEvent = /(?:\bsystem event:|\b(?:rescheduled|scheduled|canceled|cancelled) (?:a |the )?(?:meeting|call)|\b(?:ended|started) (?:a |the )?contract\b)/i;
const directAsk = /\b(?:(?:can|could|would|will) you (?:please )?|please (?:send|check|review|confirm|approve|reply|share))\b/i;

function literalAlternatives(values: readonly string[] = []): string {
  return values.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
}

function mentionNamesExtra(raw: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { mentionNames: parsed } : undefined;
  } catch {
    return undefined;
  }
}

const DIGEST_TEXT_MAX = 180;

function digestText(rawText: string, collapsed: string, channel: string, mentionNames: unknown): string {
  const extra = mentionNamesExtra(mentionNames);
  const formatted = formatMessagePreview(rawText, channel, {
    maxLength: Number.MAX_SAFE_INTEGER,
    ...(extra ? { extra } : {}),
  });
  const chars = Array.from(formatted.length > 0 ? formatted : collapsed);
  if (chars.length <= DIGEST_TEXT_MAX) return chars.join("");
  return `${chars.slice(0, DIGEST_TEXT_MAX - 1).join("").trimEnd()}\u2026`;
}

function accountNames(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap(x => {
    const name = typeof x === "string" ? x : x?.email ?? x?.name ?? x?.accountId;
    return typeof name === "string" ? [name] : [];
  }) : [];
}

function dncMatcher(store: SqliteStore, config: CommsHubConfig) {
  const handles = store.dncHandles();
  const names: string[] = [];
  for (const entry of config.policy.doNotContact) {
    if (typeof entry === "string") {
      names.push(entry);
      handles.push(entry);
    } else {
      names.push(entry.name, ...entry.aliases ?? []);
      handles.push(...entry.handles ?? []);
    }
  }
  const normalized = new Set(handles.flatMap(h => [normalizeHandleForMatch(h), ...phoneLookupKeys(h)]));
  return (channel: string, label: string, target: string, senderId: string, participants: string) => {
    if (names.some(name => hasWholeWord(name, label))) return true;
    if (!normalized.size) return false;
    return [target, senderId, ...JSON.parse(participants) as string[]].some(h =>
      normalized.has(normalizeHandleForMatch(h, channel)) || phoneLookupKeys(h).some(k => normalized.has(k)));
  };
}

export function buildDigest(store: SqliteStore, config: CommsHubConfig, now: number, query: DigestQuery): DigestResponse {
  const { hours = 24, limit = 100, since = 0 } = query;
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 1000 ||
      !Number.isSafeInteger(since) || since < 0) {
    throw new HubError(400, "invalid_request", "Expected positive hours (up to 8760), limit 1–1000 and a nonnegative millisecond cursor");
  }
  const filter = query.channels?.split(",").map(s => s.trim()).filter(Boolean);
  const selected = Object.keys(config.channels).filter(k => config.channels[k]?.enabled && (!filter?.length || filter.includes(k)));
  const result: DigestResponse = {
    generatedAt: now, windowHours: hours, channels: {}, items: [], alerts: [], groups: [],
    groupCount: 0, skipped: { automated: 0, quiet_rooms: 0 },
  };
  const health = new Map(store.listChannelHealth().map(h => [h.channel, h]));
  for (const channel of selected) {
    const h = health.get(channel);
    const status = h?.status === "connected" || h?.status === "degraded" ? h.status :
      h?.lastError ? "error" : "disconnected";
    const accounts = accountNames(h?.details?.accounts ?? h?.details?.workspaces ?? config.channels[channel]?.accounts);
    const lastSyncAt = h?.lastSyncAt ?? null;
    result.channels[channel] = {
      status, lastSyncAt, checked: 0, stale: status !== "connected" || !lastSyncAt || now - lastSyncAt > 600_000,
      error: h?.lastError ? (h.lastError.startsWith("No joined portals") ? "No joined portals. Check bridge login" : "Channel sync failed") : null,
      accounts,
    };
  }
  const dnc = dncMatcher(store, config);
  const names = literalAlternatives(config.ownerNames);
  const handles = literalAlternatives(config.mentionHandles);
  const addressed = names ? new RegExp(String.raw`(?<![\p{L}\p{N}_@])(?:hey |hi )?(?:${names})[,!? ]`, "iu") : null;
  const mentioned = handles ? new RegExp(String.raw`(?:^|[\s(])@(?:${handles})(?![\p{L}\p{N}_])`, "iu") : null;
  const slackOwners = selected.includes("slack") ? store.slackOwners() : new Map<string, string>();
  const gmail = new Map<string, string>();
  const accounts = config.channels.gmail?.accounts;
  if (Array.isArray(accounts)) for (const a of accounts) if (a?.accountId && a.email) gmail.set(a.accountId, a.email);
  const after = Math.max(since, now - hours * 3600000);
  for (const row of store.digestRows(selected, after)) {
    const channel = String(row.channel);
    const summary = result.channels[channel]!;
    summary.checked++;
    if (row.deleted || row.muted || Number(row.snoozed_until) > now) {
      result.skipped.quiet_rooms++;
      continue;
    }
    const answered = Boolean(row.last_message_from_me);
    const needsReply = Boolean(row.needs_reply);
    const noiseKind = row.noise_kind ? String(row.noise_kind) : null;
    const label = String(row.title);
    const suppressedNoise = !answered && !row.alert && noiseKind !== null && (
      SUPPRESSED_NOISE_KINDS.has(noiseKind) ||
      (noiseKind === "automated" && lowSignalAutomated.test(label))
    );
    if (suppressedNoise) {
      result.skipped.automated++;
      continue;
    }
    const hasNoiseAlert = !answered && noiseKind !== null;
    if (!needsReply && !hasNoiseAlert && !query.includeAnswered) continue;
    const target = String(row.external_id);
    const sender = String(row.last_message_sender);
    const senderId = String(row.sender_id ?? "");
    const rawText = String(row.body || row.snippet || "");
    const text = rawText.replace(/\s+/g, " ").trim();
    const accountId = String(row.account_id);
    const clientId = String(row.client_id);
    const isGroup = Boolean(row.is_group);
    const slack = channel === "slack";
    const subchannel = channel === "gmail" ? "email" : channel === "upwork" ? "room" :
      slack && (row.thread_ts || target.split(":").length >= 3) ? "thread" :
      isGroup ? (slack ? "channel" : "group") : "dm";
    const owner = slackOwners.get(accountId);
    const isMention = Boolean(row.mention) || mentioned?.test(text) ||
      (slack && [...text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]+)?>/g)].some(m => !owner || m[1] === owner));
    const alert = Boolean(row.alert) || hasNoiseAlert || automatedSender.test(sender + " " + senderId) ||
      automatedText.test(label + " " + text) || invitation.test(label) || invitation.test(text) ||
      (channel === "upwork" && upworkEvent.test(text)) ||
      (channel === "whatsapp" && /\b(?:alerts?|notifications?|announcements?)\b/i.test(label)) ||
      (channel === "imessage" && /^\d{3,6}$/.test(senderId || sender));
    const chatter = isGroup && !isMention && !directAsk.test(text) && !addressed?.test(text) &&
      subchannel !== "email" && subchannel !== "room" && (clientId === "unsorted" || subchannel === "channel");
    const category = alert ? "alert" : chatter ? "group" : "direct";
    if (category === "group") {
      result.groupCount++;
      if (!query.includeGroups) continue;
    }
    const bucket = category === "alert" ? result.alerts : category === "group" ? result.groups : result.items;
    if (bucket.length >= limit) {
      if (alert) result.skipped.automated++;
      continue;
    }
    const item: DigestItem = {
      hubThreadId: String(row.id), channel, subchannel, workspace: slack ? accountId : null,
      account: channel === "gmail" ? gmail.get(accountId) ?? accountId : null, target, label, sender,
      clientId, project: clientId === "unsorted" ? null : String(row.slug || clientId),
      ts: Number(row.last_message_at) / 1000, text: digestText(rawText, text, channel, row.mention_names),
      unreadCount: Number(row.unread_count), isGroup, isMention, category,
      needsReply: category === "direct" && needsReply, money: commercial.test(label + " " + text),
      dnc: dnc(channel, label, target, senderId, String(row.participant_handles_json)),
    };
    bucket.push(item);
  }
  const allItems = [...result.items, ...result.alerts, ...result.groups];
  const decisions = store.getThreadDecisionsByIds(allItems.map((i) => i.hubThreadId));
  for (const item of allItems) {
    const decision = decisions.get(item.hubThreadId);
    if (decision) {
      item.decision = decision;
    }
  }
  result.items.sort((a, b) => {
    const pa = a.decision?.priority ?? 2;
    const pb = b.decision?.priority ?? 2;
    if (pa !== pb) return pa - pb;
    return b.ts - a.ts;
  });
  return result;
}
