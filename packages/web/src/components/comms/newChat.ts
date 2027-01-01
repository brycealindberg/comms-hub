import type { NewChatOption, PrepareNewChatRequest, PrepareNewChatResponse } from "@comms-hub/contracts";

export function newChatRequest(
  option: NewChatOption, text: string, subject: string, needsSubject: boolean, contactId?: string,
): PrepareNewChatRequest {
  if (!option.available || !option.accountId || !option.address) {
    throw new Error(option.reason || "Choose an available account.");
  }
  if (!text.trim()) throw new Error("Write a message first.");
  if (needsSubject && !subject.trim()) throw new Error("Enter an email subject.");
  return {
    channel: option.channel, accountId: option.accountId, address: option.address, contactId, text,
    ...(needsSubject && { subject: subject.trim() }),
  };
}

export function checkChatTarget(option: NewChatOption, draft: PrepareNewChatResponse) {
  if (!draft.address || draft.address !== option.address || draft.accountId !== option.accountId ||
      draft.channel !== option.channel || (option.threadId && draft.threadId !== option.threadId) ||
      draft.newChat !== !option.threadId) {
    throw new Error("The conversation changed. Look up the recipient again before sending.");
  }
  const address = draft.verdict.findings.find(f => f.confirmation === "newChatTo")?.details?.address;
  if ((address !== undefined && address !== draft.address) ||
      (!draft.newChat && draft.verdict.requiredConfirmations.includes("newChatTo"))) {
    throw new Error("The confirmation address could not be verified. Look up the recipient again.");
  }
}

export function matchesRecipient(address: unknown, answer: unknown) {
  return typeof address === "string" && !!address.trim() && answer === address;
}
