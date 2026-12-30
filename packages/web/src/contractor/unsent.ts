/**
 * Text that was typed and not saved yet, by conversation. It is in localStorage, so a reload or an ended login does not
 * lose it. The request id belongs to one exact text: a retry of that text can only save it once.
 */
export interface Unsent {
  readonly text: string;
  readonly attempt?: { readonly text: string; readonly requestId: string };
  readonly saving?: boolean;
  readonly error?: string;
}

const PREFIX = "comms-hub-contractor-text:";
const EMPTY: Unsent = { text: "" };
const cache = new Map<string, Unsent>();
const listeners = new Set<() => void>();

function readStored(threadId: string): Unsent {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage.getItem(PREFIX + threadId) ?? "null");
    if (!stored || typeof stored !== "object" || !("text" in stored) || typeof stored.text !== "string") return EMPTY;
    const { text, attempt } = stored as Unsent;
    return typeof attempt?.text === "string" && typeof attempt.requestId === "string" ? { text, attempt } : { text };
  } catch {
    return EMPTY;
  }
}

export function getUnsent(threadId: string): Unsent {
  let value = cache.get(threadId);
  if (!value) {
    value = readStored(threadId);
    cache.set(threadId, value);
  }
  return value;
}

export function setUnsent(threadId: string, next: Unsent): void {
  cache.set(threadId, next);
  try {
    const { text, attempt } = next;
    if (text) globalThis.localStorage.setItem(PREFIX + threadId, JSON.stringify({ text, attempt }));
    else globalThis.localStorage.removeItem(PREFIX + threadId);
  } catch {
    // Storage can be off or full. The text still stays until the page is closed.
  }
  for (const listener of listeners) listener();
}

export function subscribeUnsent(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Puts a draft back for editing, before anything that was typed since. */
export function restoreText(threadId: string, text: string): void {
  const current = getUnsent(threadId);
  setUnsent(threadId, { text: current.text.trim() ? `${text}\n\n${current.text}` : text });
}

/** Marks the text as being saved and returns the request to send, or null when there is nothing to save. */
export function beginSave(threadId: string): { readonly text: string; readonly clientRequestId: string } | null {
  const { text, attempt, saving } = getUnsent(threadId);
  if (saving || !text.trim()) return null;
  const requestId = attempt?.text === text ? attempt.requestId : crypto.randomUUID();
  setUnsent(threadId, { text, attempt: { text, requestId }, saving: true });
  return { text, clientRequestId: requestId };
}

/** Clears the text that was saved. Anything typed meanwhile stays. */
export function endSave(threadId: string, savedText: string): void {
  const { text } = getUnsent(threadId);
  setUnsent(threadId, text === savedText ? EMPTY : { text });
}

export function failSave(threadId: string, error: string, keepRequestId: boolean): void {
  const { text, attempt } = getUnsent(threadId);
  setUnsent(threadId, { text, error, ...(keepRequestId ? { attempt } : {}) });
}
