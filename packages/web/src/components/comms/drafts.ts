import type { AdapterHealth, CommsAttachment, CommsMessage, CommsThread } from "@comms-hub/contracts";

export interface Draft {
  text: string;
  subject: string;
  cc: string;
  all: boolean;
  files: CommsAttachment[];
  sinceMessageId: string;
}

export const emptyDraft: Draft = { text: "", subject: "", cc: "", all: false, files: [], sinceMessageId: "" };
const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();

export function subscribeDrafts(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function readDraft(key: string): Draft {
  const cached = drafts.get(key);
  if (cached) return cached;
  try {
    const draft = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (draft && ["text", "subject", "cc", "sinceMessageId"].every(k => typeof draft[k] === "string")
      && typeof draft.all === "boolean" && Array.isArray(draft.files)
      && draft.files.every((file: CommsAttachment) => typeof file?.id === "string")) {
      drafts.set(key, draft);
      return draft;
    }
  } catch {
    // Storage can be disabled or contain a draft from an older client.
  }
  return emptyDraft;
}

export function saveDraft(key: string, patch: Partial<Draft>, head?: string) {
  const draft = { ...readDraft(key), ...patch };
  const hasContent = draft.text || draft.subject || draft.cc || draft.all || draft.files.length;
  draft.sinceMessageId ||= head || "no-message-reviewed";
  drafts.set(key, hasContent ? draft : emptyDraft);
  try {
    if (hasContent) sessionStorage.setItem(key, JSON.stringify(draft));
    else sessionStorage.removeItem(key);
  } catch {
    // The in-memory copy still survives thread switches.
  }
  for (const listener of listeners) listener();
}

export function clearSentDraft(key: string, sent: Draft) {
  if (readDraft(key) === sent) saveDraft(key, emptyDraft);
}

export function newerMessages(messages: readonly CommsMessage[], marker: string) {
  if (!marker) return [];
  const index = messages.findIndex(m => m.id === marker);
  return messages.slice(index + 1);
}

export function composerAvailability(input: {
  thread: Pick<CommsThread, "id" | "channel" | "isGroup">;
  health?: AdapterHealth;
  replyTo?: Pick<CommsMessage, "threadId" | "deleted"> | null;
  filesCount: number;
  voice: boolean;
  canVoice: boolean;
  all: boolean;
  subject: string;
  cc: string;
}): { notice: string; invalid: string } {
  const { thread, health, replyTo, filesCount, voice, canVoice, all, subject, cc } = input;
  const c = health?.capabilities;
  const notice =
    !health || health.channel !== thread.channel
      ? "Waiting for channel permissions."
      : !health.allowSends
        ? "Read only. Sending is disabled for this channel."
        : thread.isGroup && (!health.allowGroupSends || !c?.groupSend)
          ? "Read only. Group sends are disabled."
          : "";
  const invalid =
    notice ||
    (replyTo && (replyTo.threadId !== thread.id || replyTo.deleted)
      ? "Clear the unavailable reply target."
      : replyTo && !c?.reply
        ? "This channel does not support quoted replies. Clear the reply target."
        : filesCount && !c?.attachments
          ? "Remove files to continue."
          : voice && !canVoice
            ? "Voice notes unavailable. Turn voice off."
            : all && !c?.replyAll
              ? "Reply all is unavailable. Select Reply."
              : !c?.subject && (subject || cc || all)
                ? "Email fields are no longer supported. Clear them to continue."
                : "");
  return { notice, invalid };
}
