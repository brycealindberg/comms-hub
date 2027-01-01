import type {
  ApproveContractorDraftRequest,
  ApproveContractorDraftResponse,
  CommsThread,
  ContractorDraft,
  ContractorDraftState,
  GateApprovals,
  GateVerdict,
  ListContractorDraftsResponse,
  RejectContractorDraftRequest,
  RejectContractorDraftResponse,
} from "@comms-hub/contracts";
import { HubError } from "../errors.ts";
import { CONTRACTOR_DRAFT_NOT_SENT, type ContractorDraftRecord } from "../store/sqliteStore.ts";
import { UUID_RE, type CommsHub } from "../supervisor/hub.ts";
import { mailRecipient, type MailRecipient } from "./recipient.ts";

const STATES: readonly string[] = ["pending", "approved", "rejected", "withdrawn"] satisfies ContractorDraftState[];
const MAX_REASON_CHARS = 1000;
/** The outbox `source` of a reply that its contractor sent, from the page or with their AI tool. */
export const SENT_BY_CONTRACTOR = "contractor-direct";
export const SENT_BY_AI_TOOL = "contractor-ai";
export type ContractorSendSource = typeof SENT_BY_CONTRACTOR | typeof SENT_BY_AI_TOOL;
/** Matches no message id, so the race check asks when the thread has any message. */
const SAW_NO_MESSAGE = "none";

export const isSentByContractor = (source: string | null | undefined): boolean =>
  source === SENT_BY_CONTRACTOR || source === SENT_BY_AI_TOOL;

function requireDraft(hub: CommsHub, id: string): ContractorDraftRecord {
  const draft = hub.store.getContractorDraft(id);
  if (!draft) throw new HubError(404, "draft_not_found", "Contractor draft not found");
  return draft;
}

export function requireEnabled(hub: CommsHub): void {
  if (!hub.config.contractorAccess.enabled) {
    throw new HubError(409, "contractor_access_off", "Contractor access is turned off");
  }
}

export function requireObject<T>(body: unknown): Partial<Record<keyof T, unknown>> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HubError(400, "invalid_request", "Expected a JSON object");
  return body as Partial<Record<keyof T, unknown>>;
}

function alreadyDecided(draft: ContractorDraftRecord): HubError {
  return new HubError(409, "draft_already_decided", `This draft was already ${draft.state}`);
}

function threadChanged(): HubError {
  return new HubError(409, "draft_thread_changed", "This draft now belongs to another conversation. Check it again");
}

function toPublic(hub: CommsHub, draft: ContractorDraftRecord): ContractorDraft {
  const thread = hub.store.getThread(draft.threadId);
  const attempt = draft.outboxDraftId ? hub.store.getOutboxByDraftId(draft.outboxDraftId) : null;
  const delivered = draft.reported ?? attempt?.state;
  const recipient = thread?.channel === "gmail" && draft.state === "pending" ? mailRecipient(hub.store, thread) : null;
  return {
    id: draft.id,
    ...(draft.state === "pending" && hub.queue.draftFreshness(draft)),
    personId: draft.personId,
    personName: draft.personName,
    threadId: draft.threadId,
    threadTitle: thread?.title ?? "",
    channel: thread?.channel ?? "",
    text: draft.text,
    files: draft.files.map(({ attachmentId, name, size }) => ({ id: attachmentId, name, size })),
    state: draft.state,
    sentText: draft.sentText,
    sentByContractor: draft.state === "approved" && isSentByContractor(attempt?.source),
    sentByAiTool: draft.state === "approved" && attempt?.source === SENT_BY_AI_TOOL,
    recipient: recipient && { name: recipient.name, address: recipient.address },
    delivery: attempt && (draft.state === "approved" || attempt.state === "failed_before_send")
      ? { state: delivered!, error: attempt.state === delivered ? attempt.error : null } : null,
    reason: draft.reason,
    createdAt: draft.createdAt,
    decidedAt: draft.decidedAt,
  };
}

export function listContractorDrafts(hub: CommsHub, state: string | null): ListContractorDraftsResponse {
  if (state !== null && !STATES.includes(state)) {
    throw new HubError(400, "invalid_request", `state must be one of ${STATES.join(", ")}`);
  }
  hub.store.releaseFailedContractorDrafts();
  const drafts = hub.store.listContractorDrafts({ state: (state ?? undefined) as ContractorDraftState | undefined });
  return { enabled: hub.config.contractorAccess.enabled, drafts: drafts.map((draft) => toPublic(hub, draft)) };
}

/** The outcome of an earlier approval with the same request id and text. */
function firstResult(
  hub: CommsHub, draft: ContractorDraftRecord, clientRequestId: string, text: string,
): ApproveContractorDraftResponse | null {
  const attempt = draft.outboxDraftId ? hub.store.getOutboxByDraftId(draft.outboxDraftId) : null;
  return attempt?.clientRequestId === clientRequestId && attempt.text === text
    ? { draft: toPublic(hub, draft), prepared: null } : null;
}

/** Each approval prepares its own message. Without this, one that was not sent could still be sent on its own. */
function retirePrepared(hub: CommsHub, outboxDraftId: string): void {
  if (hub.store.getOutboxByDraftId(outboxDraftId)?.state !== "prepared") return;
  const outbox = hub.store.updateOutbox(outboxDraftId, {
    state: "denied", error: CONTRACTOR_DRAFT_NOT_SENT, now: hub.nowFn(),
  });
  if (outbox) hub.broker.publish({ kind: "outbox.updated", outbox });
}

/** WARNING: The reply answers the email this returns. Whoever approves must have seen the address that email is answered at. */
function approvedRecipient(hub: CommsHub, threadId: string, approved: unknown): MailRecipient | null {
  const thread = hub.store.getThread(threadId);
  if (thread?.channel !== "gmail") return null;
  if (typeof approved !== "string" || !approved) {
    throw new HubError(400, "invalid_request", "recipient is required for email. Send the address that was shown");
  }
  const current = mailRecipient(hub.store, thread);
  if (current?.address !== approved.trim().toLowerCase()) {
    throw new HubError(409, "draft_recipient_changed", current
      ? `This reply now goes to ${current.address}. Check it again`
      : "This conversation no longer has an email from one person to answer. Check it again");
  }
  return current;
}

/** Client A's file must not end up with client B. Conversations without a client share nothing. */
export const isSameClient = (a: CommsThread, b: CommsThread): boolean =>
  a.id === b.id || (a.clientId !== "unsorted" && a.clientId === b.clientId);

/** The message a file came from can be deleted, or either conversation can move to another client, while the draft waits. */
function requireFilesStillFit(hub: CommsHub, { threadId, files }: ContractorDraftRecord): void {
  const thread = hub.store.getThread(threadId);
  for (const { id, attachmentId, name } of files) {
    if (id === attachmentId) continue; // An upload, which belongs to this conversation.
    const messageId = hub.store.getAttachment(attachmentId)?.messageId;
    const message = messageId ? hub.store.getMessageById(messageId) : null;
    const from = message && !message.deleted ? hub.store.getThread(message.threadId) : null;
    if (!thread || !from || !isSameClient(thread, from)) {
      throw new HubError(409, "draft_files_changed", `"${name}" was deleted or belongs to another client now. Not sent`);
    }
  }
}

/**
 * `source` is not part of the request, so no caller of the API can set it. `requireStillAllowed` throws when the contractor
 * who sends lost their access while the files were loaded.
 */
export async function approveContractorDraft(
  hub: CommsHub, id: string, body: unknown, source: "contractor" | ContractorSendSource = "contractor",
  requireStillAllowed?: () => void,
): Promise<ApproveContractorDraftResponse> {
  requireEnabled(hub);
  const { threadId, text, recipient, clientRequestId, confirmations, overrideStyleReason } =
    requireObject<ApproveContractorDraftRequest>(body);
  if (typeof threadId !== "string" || !threadId) throw new HubError(400, "invalid_request", "threadId is required");
  if (typeof text !== "string") throw new HubError(400, "invalid_request", "text is required");
  if (typeof clientRequestId !== "string" || !UUID_RE.test(clientRequestId)) {
    throw new HubError(400, "invalid_client_request_id", "clientRequestId must be a valid UUID");
  }

  hub.store.releaseFailedContractorDrafts();
  const draft = requireDraft(hub, id);
  if (!text.trim() && draft.files.length === 0) throw new HubError(400, "invalid_request", "text is required");
  const repeated = firstResult(hub, draft, clientRequestId, text);
  if (repeated) return repeated;
  if (draft.state !== "pending") throw alreadyDecided(draft);
  // The approval is for what was on the screen. After a merge the draft would go to a conversation nobody saw.
  if (draft.threadId !== threadId) throw threadChanged();
  const answered = approvedRecipient(hub, threadId, recipient);

  const isUnchanged = hub.store.threadHeadSeq(draft.threadId) === draft.threadHead;
  const prepared = await hub.prepareMessage({
    threadId: draft.threadId, text, sinceMessageId: (isUnchanged && draft.sinceMessageId) || SAW_NO_MESSAGE, source,
    attachmentIds: draft.files.map(({ attachmentId }) => attachmentId),
    ...(answered && { replyToId: answered.messageId, replyMode: "reply" as const }),
  }, id, answered?.address);
  if (prepared.verdict.hardBlocked) return { draft: toPublic(hub, draft), prepared };
  // In report mode the policy sends without asking. A message the contractor had not seen needs a yes there too, and so does
  // everything in a reply that the owner did not read.
  const given = confirmations as GateApprovals | undefined;
  const mustAsk = prepared.verdict.requiredConfirmations.some((check) =>
    (check === "raceOk" || isSentByContractor(source)) && !given?.[check]);
  if (mustAsk) {
    retirePrepared(hub, prepared.draftId);
    return { draft: toPublic(hub, draft), prepared };
  }

  let claimed = false;
  try {
    // WARNING: Loading the files took time. Nothing may wait between these checks and the claim.
    requireStillAllowed?.();
    requireFilesStillFit(hub, draft);
    claimed = hub.store.claimContractorDraft(id, threadId, text, prepared.draftId, hub.nowFn());
  } finally {
    if (!claimed) retirePrepared(hub, prepared.draftId);
  }
  if (!claimed) {
    const current = requireDraft(hub, id);
    const first = firstResult(hub, current, clientRequestId, text);
    if (first) return first;
    throw current.state === "pending" ? threadChanged() : alreadyDecided(current);
  }
  try {
    await hub.sendMessage({
      draftId: prepared.draftId,
      textHash: prepared.textHash,
      clientRequestId,
      confirmations: confirmations as ApproveContractorDraftRequest["confirmations"],
      overrideStyleReason: overrideStyleReason as string | undefined,
    });
  } catch (err) {
    const state = hub.store.getOutboxByDraftId(prepared.draftId)?.state;
    if (state === "prepared" || state === "denied") {
      hub.store.releaseContractorDraft(id, prepared.draftId);
      retirePrepared(hub, prepared.draftId);
      if (err instanceof HubError && err.code === "gate_denied") {
        const verdict = (err.details as { readonly verdict: GateVerdict }).verdict;
        return { draft: toPublic(hub, requireDraft(hub, id)), prepared: { ...prepared, verdict } };
      }
    }
    if (state !== "failed_before_send") throw err;
  }
  const thread = answered && hub.store.getThread(threadId);
  if (thread && hub.store.getOutboxByDraftId(prepared.draftId)?.state === "failed_before_send") {
    // Gmail can know something about the answered email that the hub does not, and the next approval must show who is next.
    // WARNING: Hidden first, because the read can fail and the email can be in the trash.
    hub.store.forgetCurrentMail(thread);
    for (const { error } of await hub.refreshEmails([thread])) {
      console.error("comms-hub: could not read an email conversation again after a reply was not sent:", error);
    }
  }
  hub.store.releaseFailedContractorDrafts();
  return { draft: toPublic(hub, requireDraft(hub, id)), prepared: null };
}

export function rejectContractorDraft(hub: CommsHub, id: string, body: unknown): RejectContractorDraftResponse {
  requireEnabled(hub);
  const { reason } = requireObject<RejectContractorDraftRequest>(body);
  if (reason !== undefined && (typeof reason !== "string" || reason.length > MAX_REASON_CHARS)) {
    throw new HubError(400, "invalid_request", `reason must be text of at most ${MAX_REASON_CHARS} characters`);
  }
  hub.store.releaseFailedContractorDrafts();
  if (!hub.store.rejectContractorDraft(id, reason?.trim() || null, hub.nowFn())) {
    throw alreadyDecided(requireDraft(hub, id));
  }
  return { draft: toPublic(hub, requireDraft(hub, id)) };
}
