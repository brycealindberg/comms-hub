import {
  webhookFilterError, WEBHOOK_FILTER_LISTS,
  type CommsHubEvent, type CommsMessage, type CommsThread, type WebhookFilters,
} from "@comms-hub/contracts";
import { HubError } from "../errors.ts";
import type { SqliteStore } from "../store/sqliteStore.ts";

export function parseFilters(raw: unknown): WebhookFilters {
  const error = webhookFilterError(raw);
  if (error) throw new HubError(400, "invalid_webhook_filters", error);
  const filters = { ...raw as WebhookFilters };
  for (const key of WEBHOOK_FILTER_LISTS) {
    const values = filters[key];
    if (values) filters[key] = [...new Set(values.map(value => value.trim()))];
  }
  return filters;
}

export function parsePayloadMode(raw: unknown): "full" | "metadata" {
  if (raw !== "full" && raw !== "metadata") {
    throw new HubError(400, "invalid_payload_mode", "payloadMode must be full or metadata");
  }
  return raw;
}

interface Context {
  readonly channel?: string;
  readonly threadId?: string;
  readonly thread?: CommsThread | null;
  readonly message?: CommsMessage;
}

export function eventContext(ev: CommsHubEvent, store: SqliteStore): Context {
  const message = "message" in ev ? ev.message : undefined;
  if (ev.kind === "channel.health") return { channel: ev.health.channel };
  const threadId = "thread" in ev ? ev.thread.id : "threadId" in ev ? ev.threadId :
    ev.kind === "outbox.updated" ? ev.outbox.threadId : undefined;
  const thread = "thread" in ev ? ev.thread : threadId ? store.getThread(threadId) : undefined;
  const channel = thread?.channel ?? message?.channel ?? (ev.kind === "outbox.updated" ? ev.outbox.channel : undefined);
  return { channel, threadId, thread, message };
}

// Explicit allowlist. Even thread previews, attachment names and adapter extras can contain message content.
export function metadata({ channel, threadId, message }: Context): Record<string, unknown> {
  return { channel, threadId, messageId: message?.id };
}

function includes(allow: readonly string[] | undefined, value: string | null | undefined): boolean {
  return allow === undefined || (value != null && allow.includes(value));
}

export function matches(filters: WebhookFilters, { channel, threadId, thread, message }: Context): boolean {
  if (!includes(filters.channels, channel) || !includes(filters.threadIds, threadId) ||
      !includes(filters.accountIds, thread?.accountId) || !includes(filters.clientIds, thread?.clientId) ||
      !includes(filters.senderIds, message?.senderId)) return false;
  if (filters.isGroup !== undefined && thread?.isGroup !== filters.isGroup) return false;
  if (filters.hasAttachments !== undefined && (!message || (message.attachments.length > 0) !== filters.hasAttachments)) {
    return false;
  }
  if (!filters.keywords) return true;
  if (!message || message.deleted) return false;
  const subject = message.subject?.toLowerCase();
  const body = message.text.toLowerCase();
  return filters.keywords.some(keyword => body.includes(keyword.toLowerCase()) || subject?.includes(keyword.toLowerCase()));
}
