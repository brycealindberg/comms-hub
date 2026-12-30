/**
 * Text that was typed and not saved yet, by person and conversation. It is in localStorage, so a reload or an ended login
 * does not lose it. The request id belongs to one exact text: a retry of that text can only save it once.
 */
export interface Unsent {
  readonly text: string;
  readonly attempt?: { readonly text: string; readonly requestId: string };
  readonly saving?: boolean;
  readonly error?: string;
}

const PREFIX = "comms-hub-contractor-text:";

/** Where one person's text for one conversation is kept. Someone else who signs in on the same computer has another key. */
export const unsentKey = (personId: string, threadId: string): string => JSON.stringify([personId, threadId]);

const EMPTY: Unsent = { text: "" };
const cache = new Map<string, Unsent>();
const listeners = new Set<() => void>();

function readStored(key: string): Unsent {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage.getItem(PREFIX + key) ?? "null");
    if (!stored || typeof stored !== "object" || !("text" in stored) || typeof stored.text !== "string") return EMPTY;
    const { text, attempt } = stored as Unsent;
    return typeof attempt?.text === "string" && typeof attempt.requestId === "string" ? { text, attempt } : { text };
  } catch {
    return EMPTY;
  }
}

export function getUnsent(key: string): Unsent {
  let value = cache.get(key);
  if (!value) {
    value = readStored(key);
    cache.set(key, value);
  }
  return value;
}

export function setUnsent(key: string, next: Unsent): void {
  cache.set(key, next);
  try {
    const { text, attempt } = next;
    if (text) globalThis.localStorage.setItem(PREFIX + key, JSON.stringify({ text, attempt }));
    else globalThis.localStorage.removeItem(PREFIX + key);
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
export function restoreText(key: string, text: string): void {
  const current = getUnsent(key);
  setUnsent(key, { text: current.text.trim() ? `${text}\n\n${current.text}` : text });
}

/** Marks the text as being saved and returns the request to send, or null when there is nothing to save. */
export function beginSave(key: string): { readonly text: string; readonly clientRequestId: string } | null {
  const { text, attempt, saving } = getUnsent(key);
  if (saving || !text.trim()) return null;
  const requestId = attempt?.text === text ? attempt.requestId : crypto.randomUUID();
  setUnsent(key, { text, attempt: { text, requestId }, saving: true });
  return { text, clientRequestId: requestId };
}

/** Clears the text that was saved. Anything typed meanwhile stays. */
export function endSave(key: string, savedText: string): void {
  const { text } = getUnsent(key);
  setUnsent(key, text === savedText ? EMPTY : { text });
}

export function failSave(key: string, error: string, keepRequestId: boolean): void {
  const { text, attempt } = getUnsent(key);
  setUnsent(key, { text, error, ...(keepRequestId ? { attempt } : {}) });
}
