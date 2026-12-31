import type { ContractorDraftFile } from "@comms-hub/contracts";

/**
 * What was typed and attached and is not saved yet, by person and conversation. It is in localStorage, so a reload or an
 * ended login does not lose it. The files themselves are on the hub. The request id belongs to one exact content: a retry of
 * that content can only save it once.
 */
export interface Unsent {
  readonly text: string;
  readonly files: readonly ContractorDraftFile[];
  /** Names of the files that are on their way to the hub. */
  readonly uploading: readonly string[];
  readonly attempt?: Content & { readonly requestId: string };
  readonly saving?: boolean;
  readonly error?: string;
}

interface Content {
  readonly text: string;
  /** Missing in what an earlier version of the page stored. */
  readonly fileIds?: readonly string[];
}

const PREFIX = "comms-hub-contractor-text:";

/** Where one person's text for one conversation is kept. Someone else who signs in on the same computer has another key. */
export const unsentKey = (personId: string, threadId: string): string => JSON.stringify([personId, threadId]);

const EMPTY: Unsent = { text: "", files: [], uploading: [] };
const cache = new Map<string, Unsent>();
const listeners = new Set<() => void>();

const idsOf = (files: readonly ContractorDraftFile[]) => files.map(({ id }) => id);
const isFile = (file: unknown): file is ContractorDraftFile =>
  typeof (file as ContractorDraftFile | null)?.id === "string" && typeof (file as ContractorDraftFile).name === "string";

function readStored(key: string): Unsent {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage.getItem(PREFIX + key) ?? "null");
    if (!stored || typeof stored !== "object" || !("text" in stored) || typeof stored.text !== "string") return EMPTY;
    const { text, files, attempt } = stored as Partial<Unsent> & { text: string };
    return {
      ...EMPTY, text, files: Array.isArray(files) ? files.filter(isFile) : [],
      ...(typeof attempt?.text === "string" && typeof attempt.requestId === "string" && { attempt }),
    };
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

export function changeUnsent(key: string, change: Partial<Unsent>): void {
  const next = { ...getUnsent(key), ...change };
  cache.set(key, next);
  try {
    const { text, files, attempt } = next;
    if (text || files.length > 0) globalThis.localStorage.setItem(PREFIX + key, JSON.stringify({ text, files, attempt }));
    else globalThis.localStorage.removeItem(PREFIX + key);
  } catch {
    // Storage can be off or full. The text still stays until the page is closed.
  }
  for (const listener of listeners) listener();
}

/** True while a file is on its way to the hub, in any conversation. */
export const isUploading = (): boolean => [...cache.values()].some(({ uploading }) => uploading.length > 0);

export function subscribeUnsent(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Uploads the files one after another. Each one shows as on its way, also after the person opened another conversation. */
export async function addFiles<F extends { readonly name: string }>(
  key: string, files: readonly F[], upload: (file: F) => Promise<ContractorDraftFile>,
): Promise<void> {
  changeUnsent(key, { uploading: [...getUnsent(key).uploading, ...files.map(({ name }) => name)], error: undefined });
  for (const file of files) {
    let result: Partial<Unsent>;
    try {
      const uploaded = await upload(file);
      result = { files: [...getUnsent(key).files, uploaded] };
    } catch (err) {
      result = { error: `"${file.name}" was not attached. ${err instanceof Error ? err.message : String(err)}` };
    }
    const { uploading } = getUnsent(key);
    changeUnsent(key, { ...result, uploading: uploading.toSpliced(uploading.indexOf(file.name), 1) });
  }
}

/** Puts a draft back for editing, before anything that was typed since. */
export function restoreDraft(key: string, draft: Pick<Unsent, "text" | "files">): void {
  const { text, files } = getUnsent(key);
  const restored = new Set(idsOf(draft.files));
  changeUnsent(key, {
    text: [draft.text, text].filter((part) => part.trim()).join("\n\n"),
    files: [...draft.files, ...files.filter(({ id }) => !restored.has(id))],
    attempt: undefined, error: undefined,
  });
}

export interface SaveRequest {
  readonly text: string;
  readonly fileIds: readonly string[];
  readonly clientRequestId: string;
}

/** Marks the reply as being saved and returns the request to send, or null when there is nothing to save. */
export function beginSave(key: string): SaveRequest | null {
  const { text, files, uploading, attempt, saving } = getUnsent(key);
  if (saving || uploading.length > 0 || (!text.trim() && files.length === 0)) return null;
  const fileIds = idsOf(files);
  const isRetry = attempt?.text === text && (attempt.fileIds ?? []).join() === fileIds.join();
  const requestId = isRetry ? attempt.requestId : crypto.randomUUID();
  changeUnsent(key, { attempt: { text, fileIds, requestId }, saving: true, error: undefined });
  return { text, fileIds, clientRequestId: requestId };
}

/** Clears what was saved. Anything typed meanwhile stays. */
export function endSave(key: string, saved: SaveRequest): void {
  const { text, files } = getUnsent(key);
  changeUnsent(key, {
    text: text === saved.text ? "" : text, files: files.filter(({ id }) => !saved.fileIds.includes(id)),
    attempt: undefined, saving: false,
  });
}

export function failSave(key: string, error: string, keepRequestId: boolean): void {
  changeUnsent(key, { error, saving: false, ...(!keepRequestId && { attempt: undefined }) });
}
