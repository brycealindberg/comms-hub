import { randomUUID } from "node:crypto";
import {
  truncatePreview,
  type CommsMessage,
  type CommsThread,
  type ContractorDraftsResponse,
  type ContractorDraftView,
  type ContractorDraftViewResponse,
  type ContractorMe,
  type ContractorMessagesResponse,
  type ContractorMessageView,
  type ContractorSearchHit,
  type ContractorSearchResponse,
  type ContractorSendCheck,
  type ContractorThreadsResponse,
  type ContractorThreadView,
  type SaveContractorDraftRequest,
  type SendContractorDraftRequest,
  type SendContractorDraftResponse,
} from "@comms-hub/contracts";
import { HubError } from "../errors.ts";
import { computeTextHash } from "../policy/gate.ts";
import {
  CONTRACTOR_CHANNELS, type ContractorDraftRecord, type ContractorGrantRecord, type ContractorPersonRecord,
} from "../store/sqliteStore.ts";
import { UUID_RE, type CommsHub } from "../supervisor/hub.ts";
import {
  approveContractorDraft, isSentByContractor, SENT_BY_AI_TOOL, SENT_BY_CONTRACTOR, type ContractorSendSource,
} from "./approvals.ts";
import { mailRecipient } from "./recipient.ts";
import { fileName, messageBody, messagePreview, safeName, type Names } from "./redact.ts";

export const MAX_CONTRACTOR_DRAFT_CHARS = 8_000;
export const MAX_WAITING_DRAFTS = 100;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 50;
const MAX_QUERY_CHARS = 200;
/** Checking a match means formatting the message, so a very common word stops here. */
const MAX_CHECKED_MATCHES = 1_000;
const SEND_CHECKS = ["raceOk", "resendOk", "moneyOk", "overrideReason"] as const;
/** Makes the race check ask, whatever the conversation holds now. */
const NEVER_THE_HEAD = -1;
/** The hub's own words can hold an address. */
const SEND_REFUSALS: Readonly<Record<string, string>> = {
  draft_thread_changed: "This draft now belongs to another conversation. Open it there and check it again",
  draft_recipient_changed: "This reply would now go to someone else. Check who it goes to, then send it again",
};
/** What an AI tool is told, by the state of the draft after it tried to send. */
const AI_TOOL_NOTES: Readonly<Record<ContractorDraftView["state"], string>> = {
  sent: "It was sent.",
  approved: "It is on its way. Do not send it again.",
  uncertain: "It may have gone out. Do not send it again. Tell the person, so that they can look.",
  waiting: "Not sent. The draft waits on the person's page.",
  not_approved: "Not sent. The owner did not approve this draft.",
  withdrawn: "Not sent. This draft was withdrawn.",
};
const NOT_READ_NOTE = "Not sent. lastMessageId is not the newest message in this conversation. Read the conversation again. " +
  "If the draft still fits, send it with the id of the newest message. If you can see no message, leave the draft for the person.";
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

const wordsOf = (text: string) => text.toLowerCase().split(/[^\p{L}]+/u);

/** WARNING: It must not tell the tool to confirm or reword anything but a reply to an older message. */
function notSentNote(checks: readonly ContractorSendCheck[], ownerName: string): string {
  if (checks.every((check) => check === "raceOk")) {
    return "Not sent. A newer message arrived after this draft was saved. Read the conversation again. If a reply still fits, " +
      "withdraw this draft and save a new one. If you see this again, leave the draft for the person.";
  }
  const reasons: Readonly<Record<ContractorSendCheck, string>> = {
    raceOk: "a newer message arrived",
    resendOk: "the same text was sent here before",
    moneyOk: "it names a price",
    overrideReason: `it does not read like ${ownerName}'s other messages`,
    ownName: `it has the person's own name in it, and it goes out as ${ownerName}`,
  };
  return `Not sent. The person has to check this reply: ${checks.map((check) => reasons[check]).join(", and ")}. ` +
    "The draft waits on their page, where they can send it. Tell them. Do not reword it to avoid the check.";
}

/** The only errors a contractor sees. Any other error becomes a plain 500. */
export class Refusal extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const notFound = () => new Refusal(404, "not_found", "Not found");
export const draftTooLong = () => new Refusal(413, "too_large", "This draft is too long");

/** What an AI tool learns about a send. `note` says in plain words what happened and what it may do next. */
export interface AiToolSendResult {
  readonly draft: ContractorDraftView;
  readonly note: string;
}

type SendRequest = Partial<Record<keyof SendContractorDraftRequest, unknown>>;

interface AllowedThread {
  readonly thread: CommsThread;
  readonly visibleFrom: number;
}

export interface ContractorFile {
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly name: string;
}

function pageSize(raw: unknown): number {
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(String(raw), 10) || DEFAULT_PAGE_SIZE));
}

/** The words of a text the way the search index splits them, with a space around each. */
function searchable(text: string): string {
  const words = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC").toLowerCase()
    .match(/[\p{L}\p{N}\p{Co}]+/gu);
  return words ? ` ${words.join(" ")} ` : "";
}

function snippetAround(text: string, word: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  const at = line.toLowerCase().indexOf(word.toLowerCase());
  const start = at > 60 ? line.lastIndexOf(" ", at - 40) + 1 : 0;
  return (start > 0 ? "…" : "") + truncatePreview(line.slice(start));
}

/**
 * Everything a contractor can do, for the page and for MCP. The rules live only here: each call checks access against
 * the current rows, and every result is built field by field.
 */
export function createContractorWorkspace(hub: CommsHub) {
  const { store } = hub;
  const { publicUrl } = hub.config.contractorAccess;
  const ownerName = hub.config.ownerNames?.[0] ?? "Owner";

  /** WARNING: A merged thread answers to its old id, so the check must use the id the store returns. */
  const findThread = (person: ContractorPersonRecord, requestedId: string): AllowedThread | null => {
    const thread = store.getThread(requestedId);
    const visibleFrom = thread && CONTRACTOR_CHANNELS.includes(thread.channel)
      ? store.contractorVisibleFrom(person.id, thread.id) : null;
    return thread && visibleFrom !== null ? { thread, visibleFrom } : null;
  };
  const requireThread = (person: ContractorPersonRecord, requestedId: unknown): AllowedThread => {
    const allowed = typeof requestedId === "string" ? findThread(person, requestedId) : null;
    if (!allowed) throw notFound();
    return allowed;
  };
  const latestMessage = ({ thread, visibleFrom }: AllowedThread) =>
    store.listVisibleMessages(thread, visibleFrom, { limit: 1 }).messages[0];

  const threadTitle = (thread: CommsThread) => {
    const title = thread.channel === "gmail" ? store.visibleMailTitle(thread) : thread.title;
    return safeName(title, "Unnamed conversation", thread.channel, [thread.externalId], true);
  };
  // Upwork repeats the name as the id when it gives none.
  const senderName = (thread: CommsThread, message: CommsMessage) => message.isFromMe ? ownerName
    : safeName(message.sender, "Contact", thread.channel, [thread.channel === "upwork" ? null : message.senderId, thread.externalId]);

  const quoteView = ({ thread, visibleFrom }: AllowedThread, message: CommsMessage, names: Names) => {
    if (message.deleted || !message.replyTo) return null;
    const quoted = message.replyTo.id ? store.getVisibleMessage(thread, visibleFrom, message.replyTo.id) : null;
    // An email names the one it answers by an id the hub does not look up. Its text quotes that email anyway.
    if (!quoted && thread.channel === "gmail") return null;
    return quoted && !quoted.deleted
      ? { id: quoted.id, sender: senderName(thread, quoted), text: messagePreview(quoted, names) }
      : { id: null, sender: null, text: null };
  };

  const messageView = (allowed: AllowedThread, message: CommsMessage, names: Names): ContractorMessageView => {
    const reactions = new Map<string, number>();
    for (const reaction of message.deleted ? [] : message.reactions) {
      const emoji = reaction.emoji ?? reaction.key;
      reactions.set(emoji, (reactions.get(emoji) ?? 0) + 1);
    }
    return {
      id: message.id,
      threadId: allowed.thread.id,
      sender: senderName(allowed.thread, message),
      fromOwner: message.isFromMe,
      sentAt: message.ts,
      ...messageBody(message, names),
      deleted: message.deleted,
      edited: !message.deleted && message.edits.length > 0,
      quote: quoteView(allowed, message, names),
      attachments: (message.deleted ? [] : message.attachments).map((file, index) => ({
        // The hub's own file ids contain the channel's message ids.
        id: `${message.id}.${index}`,
        name: fileName(file),
        isImage: IMAGE_TYPES.includes(file.mime ?? ""),
        size: file.size ?? null,
        transcript: file.transcript ?? null,
      })),
      reactions: [...reactions].map(([emoji, count]) => ({ emoji, count })),
    };
  };

  const replyTo = (person: ContractorPersonRecord, thread: CommsThread): ContractorThreadView["replyTo"] => {
    if (thread.channel !== "gmail") return null;
    const recipient = mailRecipient(store, thread);
    return {
      name: recipient && safeName(recipient.name ?? "", "Contact", thread.channel, [recipient.address]),
      address: recipient && person.canSend ? recipient.address : null,
    };
  };

  const threadView = (
    person: ContractorPersonRecord, allowed: AllowedThread, grant: ContractorGrantRecord, waitingDraftCount: number,
  ): ContractorThreadView => {
    const { thread, visibleFrom } = allowed;
    const latest = latestMessage(allowed);
    const clientName = thread.clientId === "unsorted" ? null
      : safeName(thread.clientName ?? "", "", thread.channel, [thread.externalId]) || null;
    const { decision } = thread;
    const isDecisionVisible = decision && (decision.evaluatedMessageId === latest?.id ||
      store.getVisibleMessage(thread, visibleFrom, decision.evaluatedMessageId) !== null);
    return {
      id: thread.id,
      title: threadTitle(thread),
      channel: thread.channel,
      clientId: clientName && thread.clientId,
      clientName,
      isGroup: thread.isGroup,
      lastMessageAt: latest?.ts ?? null,
      lastMessagePreview: !latest ? null : latest.deleted ? "Deleted message"
        : messagePreview(latest) || (latest.attachments.length ? "File" : ""),
      lastMessageSender: latest ? senderName(thread, latest) : null,
      lastMessageFromOwner: latest?.isFromMe ?? false,
      needsReply: latest !== undefined && !latest.isFromMe && thread.needsReply,
      decision: isDecisionVisible ? { action: decision.action, priority: decision.priority } : null,
      unreadCount: store.countUnreadForContractor(person.id, grant),
      waitingDraftCount,
      replyTo: replyTo(person, thread),
    };
  };

  const draftView = (draft: ContractorDraftRecord): ContractorDraftView => {
    const attempt = draft.outboxDraftId ? store.getOutboxByDraftId(draft.outboxDraftId) : null;
    const failed = !draft.reported && attempt?.state === "failed_before_send";
    const waiting = draft.state === "pending" || (draft.state === "approved" && failed);
    const sentByMe = draft.state === "approved" && !waiting && isSentByContractor(attempt?.source);
    return {
      id: draft.id,
      threadId: draft.threadId,
      text: draft.text,
      state: draft.state === "rejected" ? "not_approved"
        : draft.state === "withdrawn" ? "withdrawn"
        : waiting ? "waiting"
        : draft.reported === "sent" ? "sent"
        : draft.reported === "uncertain" && sentByMe ? "uncertain" : "approved",
      changed: draft.sentText !== null && draft.sentText !== draft.text,
      sentByMe,
      failed: waiting && failed,
      reason: draft.state === "rejected" ? draft.reason : null,
      createdAt: draft.createdAt,
    };
  };

  const requireOwnDraft = (person: ContractorPersonRecord, draftId: unknown): ContractorDraftRecord => {
    const draft = store.getContractorDraft(String(draftId));
    if (draft?.personId !== person.id || draft.createdAt < (findThread(person, draft.threadId)?.visibleFrom ?? Infinity)) {
      throw notFound();
    }
    return draft;
  };

  /** A repeat is safe: a draft that was decided is answered as it is now. */
  const send = async (
    person: ContractorPersonRecord, draftId: unknown, source: ContractorSendSource,
    { threadId, recipient, confirmed }: SendRequest,
  ): Promise<SendContractorDraftResponse> => {
    if (!person.canSend) throw new Refusal(403, "sending_off", `${ownerName} approves your replies before they go out`);
    // A reply that a queue could not deliver waits again. Without this it would skip the question about the person's name.
    store.releaseFailedContractorDrafts();
    const { id, text, state } = requireOwnDraft(person, draftId);
    const isConfirmed = (check: ContractorSendCheck) => Array.isArray(confirmed) && confirmed.includes(check);
    const answer = (confirm: readonly ContractorSendCheck[] = [], needsOwner = false) =>
      ({ draft: draftView(store.getContractorDraft(id)!), confirm, needsOwner });
    const inText = new Set(wordsOf(text));
    const isNamed = wordsOf(person.name).some((word) => word.length > 1 && inText.has(word));
    if (state === "pending" && isNamed && !isConfirmed("ownName")) return answer(["ownName"]);
    try {
      const { prepared } = await approveContractorDraft(hub, id, {
        threadId, text, recipient, clientRequestId: randomUUID(),
        confirmations: {
          raceOk: isConfirmed("raceOk"), resendOk: isConfirmed("resendOk"), moneyOk: isConfirmed("moneyOk"),
          ...(isConfirmed("overrideReason") && { overrideReason: `Confirmed by ${person.name}` }),
        },
      }, source);
      if (!prepared) return answer();
      const { hardBlocked, requiredConfirmations } = prepared.verdict;
      const confirm = SEND_CHECKS.filter((check) => requiredConfirmations.includes(check));
      const needsOwner = hardBlocked || confirm.length < requiredConfirmations.length;
      return answer(needsOwner ? [] : confirm, needsOwner);
    } catch (err) {
      if (!(err instanceof HubError)) throw err;
      if (err.code === "draft_already_decided") return answer();
      if (store.getContractorDraft(id)?.state !== "pending") throw err;
      const refusal = SEND_REFUSALS[err.code];
      if (!refusal) console.error("comms-hub: a contractor's reply was not sent:", err);
      throw new Refusal(409, refusal ? err.code : "not_sent", refusal ?? "It was not sent. Try again in a moment");
    }
  };

  return {
    me: (person: ContractorPersonRecord): ContractorMe =>
      ({
        id: person.id, name: person.name, ownerName, canSend: person.canSend, aiCanSend: person.aiCanSend,
        mcpUrl: publicUrl && person.mcpEnabled ? `${publicUrl}/mcp` : null,
      }),

    listThreads(person: ContractorPersonRecord): ContractorThreadsResponse {
      const waiting = store.countWaitingContractorDrafts(person.id);
      const threads = store.listContractorGrants(person.id).flatMap((grant) => {
        const allowed = findThread(person, grant.threadId);
        return allowed?.thread.id === grant.threadId
          ? [threadView(person, allowed, grant, waiting.get(grant.threadId) ?? 0)] : [];
      }).sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0));
      const statuses = new Map(store.listChannelHealth().map(({ channel, status }) => [channel, status]));
      const channels = [...new Set(threads.map(({ channel }) => channel))].sort();
      return {
        threads, channels: channels.map((channel) => ({ channel, status: statuses.get(channel) ?? "unconfigured" })),
      };
    },

    readThread(
      person: ContractorPersonRecord, threadId: unknown, opts: { readonly limit?: unknown; readonly before?: unknown },
    ): ContractorMessagesResponse {
      const allowed = requireThread(person, threadId);
      const { messages, more } = store.listVisibleMessages(allowed.thread, allowed.visibleFrom, {
        limit: pageSize(opts.limit), before: opts.before === undefined ? undefined : String(opts.before),
      });
      const names = Object.fromEntries(messages.flatMap(({ isFromMe, sender, senderId }) =>
        senderId ? [[senderId, isFromMe ? ownerName : sender]] : []));
      return {
        messages: messages.map((message) => messageView(allowed, message, names)), more: more ? messages[0]!.id : null,
        visibleFrom: allowed.visibleFrom,
        revision: store.visibleRevision(allowed.thread, allowed.visibleFrom),
      };
    },

    /** The page names the last message it showed, so one that arrived in the meantime stays unread. */
    markRead(person: ContractorPersonRecord, threadId: string, { messageId }: { readonly messageId?: unknown }): void {
      const { thread, visibleFrom } = requireThread(person, threadId);
      const message = typeof messageId === "string" ? store.getVisibleMessage(thread, visibleFrom, messageId) : null;
      if (!message || message.id !== messageId) throw notFound();
      store.markReadByContractor(person.id, thread.id, message.ts);
    },

    saveDraft(
      person: ContractorPersonRecord, threadId: unknown,
      { text, clientRequestId, lastShownMessageId }: Partial<Record<keyof SaveContractorDraftRequest, unknown>>,
    ): ContractorDraftViewResponse & { readonly created: boolean } {
      if (typeof text !== "string" || !text.trim()) throw new Refusal(400, "invalid_text", "Write a reply first");
      if (text.length > MAX_CONTRACTOR_DRAFT_CHARS) throw draftTooLong();
      if (typeof clientRequestId !== "string" || !UUID_RE.test(clientRequestId)) {
        throw new Refusal(400, "invalid_client_request_id", "clientRequestId must be a valid UUID");
      }
      const allowed = requireThread(person, threadId);
      const { thread, visibleFrom } = allowed;
      // A repeat of a request that was saved gets the same draft back, also when there is no one to answer any more.
      if (thread.channel === "gmail" && !store.hasContractorDraft(person.id, clientRequestId) && !mailRecipient(store, thread)) {
        throw new Refusal(409, "no_recipient",
          "This email conversation has no email from one other person that a reply could go to");
      }
      const latestId = latestMessage(allowed)?.id ?? null;
      const sawLatest = lastShownMessageId === undefined || lastShownMessageId === latestId;
      const saved = store.addContractorDraft({
        personId: person.id,
        personName: person.name,
        threadId: thread.id,
        text,
        textHash: computeTextHash(text),
        sinceMessageId: latestId,
        threadHead: sawLatest ? store.threadHeadSeq(thread.id) : NEVER_THE_HEAD,
        clientRequestId,
        createdAt: hub.nowFn(),
      }, MAX_WAITING_DRAFTS);
      if (!saved) {
        throw new Refusal(409, "too_many_drafts",
          `You already have ${MAX_WAITING_DRAFTS} drafts waiting for approval. Withdraw one first`);
      }
      const { draft, created } = saved;
      if (draft.text !== text || draft.threadId !== thread.id || (!created && draft.createdAt < visibleFrom)) {
        throw new Refusal(409, "client_request_id_conflict", "This request id was already used for another draft");
      }
      return { draft: draftView(draft), created };
    },

    listDrafts: (person: ContractorPersonRecord): ContractorDraftsResponse =>
      ({ drafts: store.listVisibleContractorDrafts(person.id).map(draftView) }),

    sendDraft: (person: ContractorPersonRecord, draftId: string, request: SendRequest) =>
      send(person, draftId, SENT_BY_CONTRACTOR, request),

    /**
     * WARNING: A message can carry instructions for the AI tool that reads it. So the tool can confirm nothing: whatever a
     * check asks, the draft stays and waits for the person. It must also name the newest message, which shows that it read it.
     */
    async sendDraftWithAiTool(
      person: ContractorPersonRecord,
      { draftId, threadId, recipient, lastMessageId }: Partial<Record<"draftId" | "threadId" | "recipient" | "lastMessageId", unknown>>,
    ): Promise<AiToolSendResult> {
      if (!person.aiCanSend) {
        throw new Refusal(403, "sending_off", "AI tools cannot send for this account. The person can send the draft from their page");
      }
      const allowed = requireThread(person, threadId);
      const current = draftView(requireOwnDraft(person, draftId));
      if (current.state === "waiting") {
        if (allowed.thread.channel === "gmail" && typeof recipient !== "string") {
          throw new Refusal(400, "recipient_required", "Name the address the reply goes to. comms_list_threads shows it in replyTo");
        }
        if (lastMessageId !== latestMessage(allowed)?.id) return { draft: current, note: NOT_READ_NOTE };
      }
      const { draft, confirm, needsOwner } = await send(person, draftId, SENT_BY_AI_TOOL, { threadId, recipient });
      const note = needsOwner ? `Not sent. ${ownerName} has to approve this reply. The draft waits for them.`
        : confirm.length > 0 ? notSentNote(confirm, ownerName)
        : draft.failed ? "Not sent. It reached nobody. You can try once more. After that, leave the draft for the person."
        : AI_TOOL_NOTES[draft.state];
      return { draft, note };
    },

    withdrawDraft(person: ContractorPersonRecord, draftId: unknown): ContractorDraftViewResponse {
      const { id } = requireOwnDraft(person, draftId);
      if (!store.withdrawContractorDraft(id, person.id, hub.nowFn())) {
        throw new Refusal(409, "draft_already_decided", "Only a draft that still waits for approval can be withdrawn");
      }
      return { draft: draftView(store.getContractorDraft(id)!) };
    },

    /**
     * WARNING: The index holds the stored text, with phone numbers and ids the page hides. A match counts only when the
     * shown text has every word too, or a search would confirm a hidden number.
     */
    search(
      person: ContractorPersonRecord, query: { readonly q?: unknown; readonly channel?: unknown; readonly limit?: unknown },
    ): ContractorSearchResponse {
      const q = typeof query.q === "string" ? query.q : "";
      if (q.length > MAX_QUERY_CHARS) {
        throw new Refusal(400, "invalid_query", `Search for at most ${MAX_QUERY_CHARS} characters`);
      }
      const words = q.replace(/["\p{Cc}]/gu, " ").split(/\s+/).filter(searchable);
      if (words.length === 0) return { hits: [] };
      const phrases = words.map(searchable);
      const limit = pageSize(query.limit);
      const hits: ContractorSearchHit[] = [];
      const channel = typeof query.channel === "string" && query.channel ? query.channel : null;
      for (const { thread, message } of store.searchVisibleMessages(person.id, words.join(" "), channel, MAX_CHECKED_MATCHES)) {
        if (hits.length === limit) break;
        const parts = [messageBody(message).text, ...message.attachments.flatMap(({ transcript }) => transcript ?? [])];
        const shown = parts.map(searchable);
        if (!phrases.every((phrase) => shown.some((part) => part.includes(phrase)))) continue;
        hits.push({
          threadId: thread.id,
          threadTitle: threadTitle(thread),
          channel: thread.channel,
          messageId: message.id,
          sender: senderName(thread, message),
          sentAt: message.ts,
          snippet: snippetAround(parts[shown.findIndex((part) => part.includes(phrases[0]!))]!, words[0]!),
        });
      }
      return { hits };
    },

    async loadFile(person: ContractorPersonRecord, messageId: string, index: number): Promise<ContractorFile> {
      const findFile = () => {
        const threadId = store.getMessageById(messageId)?.threadId;
        const allowed = threadId ? findThread(person, threadId) : null;
        const message = allowed && store.getVisibleMessage(allowed.thread, allowed.visibleFrom, messageId);
        const file = message && !message.deleted ? message.attachments[index] : undefined;
        if (!message || !file || store.getAttachment(file.id)?.messageId !== message.id) throw notFound();
        return file;
      };
      const file = findFile();
      const loaded = await hub.readAttachment(file.id).catch(() => null);
      // Loading can take long, and access can end meanwhile.
      findFile();
      if (!loaded) throw new Refusal(503, "file_unavailable", "This file could not be loaded. Try again later");
      const isImage = IMAGE_TYPES.includes(loaded.mime);
      return {
        bytes: loaded.bytes,
        mime: isImage ? loaded.mime : "application/octet-stream",
        name: fileName(file) ?? (isImage ? loaded.mime.replace("/", ".") : "file"),
      };
    },
  };
}

export type ContractorWorkspace = ReturnType<typeof createContractorWorkspace>;
