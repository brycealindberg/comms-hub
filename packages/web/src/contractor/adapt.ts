import type {
  AdapterCapabilities,
  AdapterHealth,
  ChannelId,
  CommsMessage,
  CommsThread,
  ContractorDraftView,
  ContractorMessageView,
  ContractorMessagesResponse,
  ContractorSearchHit,
  ContractorThreadView,
  ContractorThreadsResponse,
  SearchHit,
} from "@comms-hub/contracts";

import { formatChannelLabel } from "../components/comms/channelMeta.ts";

/* The shared components take the owner's types. These functions fill them from what a contractor's API returns. */

const NO_CAPABILITIES: AdapterCapabilities = {
  reply: false,
  react: false,
  edit: false,
  delete: false,
  markRead: false,
  attachments: false,
  voiceNotes: false,
  subject: false,
  threads: false,
  realtime: false,
  groupSend: false,
};

export function toChannelHealth({ channel, status }: ContractorThreadsResponse["channels"][number]): AdapterHealth {
  return {
    channel,
    displayName: formatChannelLabel(channel),
    status,
    hostAffinity: "cloud",
    allowSends: false,
    allowGroupSends: false,
    lastSyncAt: null,
    lastError: null,
    queueDepth: 0,
    capabilities: NO_CAPABILITIES,
  };
}

export function toThread(view: ContractorThreadView): CommsThread {
  const lastMessageAt = view.lastMessageAt ?? 0;
  return {
    id: view.id,
    channel: view.channel,
    accountId: "",
    externalId: view.id,
    clientId: view.clientId ?? "unsorted",
    clientName: view.clientName,
    title: view.title,
    isGroup: view.isGroup,
    participantHandles: [],
    lastMessageAt,
    lastMessagePreview: view.lastMessagePreview ?? "",
    lastMessageSender: view.lastMessageSender ?? "",
    lastMessageFromMe: view.lastMessageFromOwner,
    needsReply: view.needsReply,
    unreadCount: view.unreadCount,
    snoozedUntil: null,
    muted: false,
    pendingOutboxCount: view.waitingDraftCount,
    decision: view.decision && {
      threadId: view.id,
      evaluatedMessageId: "",
      policyVersion: "",
      tier: "deterministic",
      action: view.decision.action,
      priority: Math.min(3, Math.max(0, Math.round(view.decision.priority))) as 0 | 1 | 2 | 3,
      confidence: 1,
      owner: "none",
      reason: "",
      signals: [],
      latencyMs: 0,
      createdAt: lastMessageAt,
    },
  };
}

/** The view a visit starts on. An empty "Needs a reply" list next to an open conversation looks broken. */
export function firstView(threads: readonly CommsThread[]): "needs-reply" | "all" {
  return threads.some((thread) => thread.needsReply) ? "needs-reply" : "all";
}

/** The header shows labels as chips. The triage band and the participant count need data a contractor does not get. */
export function toHeaderThread(thread: CommsThread): CommsThread {
  const labels = [thread.clientName, thread.isGroup ? "Group" : null].filter((label) => label != null);
  return { ...thread, labels, isGroup: false, unreadCount: 0, decision: null };
}

export function toMessage(view: ContractorMessageView, channel: ChannelId): CommsMessage {
  return {
    id: view.id,
    externalId: view.id,
    threadId: view.threadId,
    channel,
    sender: view.sender,
    isFromMe: view.fromOwner,
    ts: view.sentAt,
    text: view.text,
    formatted: view.formatted,
    replyTo: view.quote && { id: view.quote.id, text: view.quote.text },
    edits: view.edited ? [{ ts: null, text: "" }] : [],
    deleted: view.deleted,
    reactions: view.reactions.flatMap(({ emoji, count }) =>
      Array.from({ length: count }, () => ({ key: emoji, emoji, sender: "" }))),
    attachments: view.attachments.map((file) => ({
      id: file.id,
      name: file.name ?? (file.isImage ? "Image" : file.transcript ? "Voice note" : "File"),
      mime: file.isImage ? "image/*" : null,
      size: file.size,
      url: file.canOpen ? undefined : null,
      transcript: file.transcript,
      transcriptStatus: file.transcript ? "ok" : "none",
    })),
    truncated: false,
  };
}

/** Marks each place where the words that were searched for are, so the shared list can highlight them. */
function markMatches(snippet: string, query: string): string {
  const words = query.split(/\s+/).filter(Boolean).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return words.length ? snippet.replace(new RegExp(words.join("|"), "gi"), "<mark>$&</mark>") : snippet;
}

export function toSearchHit(hit: ContractorSearchHit, query: string): SearchHit {
  return {
    threadTitle: hit.threadTitle,
    clientId: "",
    snippet: markMatches(hit.snippet, query),
    message: {
      id: hit.messageId,
      externalId: hit.messageId,
      threadId: hit.threadId,
      channel: hit.channel,
      sender: hit.sender,
      isFromMe: false,
      ts: hit.sentAt,
      text: hit.snippet,
      edits: [],
      deleted: false,
      reactions: [],
      attachments: [],
      truncated: false,
    },
  };
}

const fitTogether = (a: ContractorMessagesResponse, b: ContractorMessagesResponse) =>
  a.visibleFrom === b.visibleFrom && a.revision === b.revision;

/**
 * Puts the newest page after the earlier messages that were already loaded. A page without more before it is everything
 * this person can see. After a change of their start date, or when a message was taken away, the earlier ones can be hidden
 * now, so they are dropped.
 */
export function mergeLatest(
  current: ContractorMessagesResponse | undefined,
  page: ContractorMessagesResponse,
): ContractorMessagesResponse {
  const first = page.messages[0];
  if (!current || !first || page.more === null || !fitTogether(current, page)) return page;
  const inPage = new Set(page.messages.map(({ id }) => id));
  // Without a shared message there is a gap, and joining the two would hide the messages in between.
  if (!current.messages.some(({ id }) => inPage.has(id))) return page;
  const start = current.messages.findIndex(({ id }) => id === first.id);
  const earlier = (start >= 0 ? current.messages.slice(0, start) : current.messages.filter((m) => m.sentAt < first.sentAt))
    .filter(({ id }) => !inPage.has(id));
  return earlier.length ? { ...page, messages: [...earlier, ...page.messages], more: current.more } : page;
}

/** Puts the page from before `before` in front. It is dropped when the messages changed in the meantime and it no longer fits. */
export function mergeEarlier(
  current: ContractorMessagesResponse,
  page: ContractorMessagesResponse,
  before: string,
): ContractorMessagesResponse {
  if (current.more !== before || !fitTogether(current, page)) return current;
  const known = new Set(current.messages.map(({ id }) => id));
  return { ...page, messages: [...page.messages.filter(({ id }) => !known.has(id)), ...current.messages] };
}

/** Keeps the old value when nothing changed, so polling does not redraw or scroll. */
export function keepIfSame<T>(old: T, next: T): T {
  return JSON.stringify(old) === JSON.stringify(next) ? old : next;
}

const OUTCOME_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The drafts that belong at the end of a conversation, oldest first. A sent one is a message by then. A draft that was
 * not approved stays until the next draft. That one, and one that may not have gone out, stay for a week at most.
 */
export function draftsInConversation(
  drafts: readonly ContractorDraftView[],
  threadId: string,
  now: number,
): ContractorDraftView[] {
  const own = drafts
    .filter((draft) => draft.threadId === threadId && draft.state !== "withdrawn")
    .sort((a, b) => a.createdAt - b.createdAt);
  return own.filter((draft, i) =>
    draft.state === "waiting" || draft.state === "approved" ||
    (now - draft.createdAt < OUTCOME_SHOWN_MS &&
      (draft.state === "uncertain" || (draft.state === "not_approved" && i === own.length - 1))));
}
