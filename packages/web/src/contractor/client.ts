import type {
  ChannelId,
  ContractorDraftFile,
  ContractorDraftView,
  ContractorDraftViewResponse,
  ContractorDraftsResponse,
  ContractorFileResponse,
  ContractorMeResponse,
  ContractorMessagesResponse,
  ContractorSearchResponse,
  ContractorThreadsResponse,
  MarkContractorReadRequest,
  SaveContractorDraftRequest,
  SendContractorDraftRequest,
  SendContractorDraftResponse,
} from "@comms-hub/contracts";

export interface ContractorSearchQuery {
  readonly q: string;
  readonly channel?: ChannelId;
  readonly limit?: number;
}

/** The contractor's API, so the live client and the demo can be swapped. */
export interface ContractorClient {
  me(): Promise<ContractorMeResponse>;
  threads(): Promise<ContractorThreadsResponse>;
  messages(threadId: string, before?: string): Promise<ContractorMessagesResponse>;
  /** Marks everything up to this message as read. */
  markRead(threadId: string, messageId: string): Promise<void>;
  drafts(): Promise<ContractorDraftsResponse>;
  /** Puts a file on the hub for a reply in this conversation. It sends nothing. */
  uploadFile(threadId: string, file: File): Promise<ContractorDraftFile>;
  saveDraft(threadId: string, request: SaveContractorDraftRequest): Promise<ContractorDraftView>;
  withdrawDraft(draftId: string): Promise<ContractorDraftView>;
  /** Safe to repeat: one draft goes out once. */
  sendDraft(draftId: string, request: SendContractorDraftRequest): Promise<SendContractorDraftResponse>;
  search(query: ContractorSearchQuery): Promise<ContractorSearchResponse>;
  attachmentUrl(attachmentId: string): string;
}

/** `offline`: no usable answer. `login`: the login ended. `refused`: the hub said no, and `message` says why. */
export type ContractorErrorKind = "offline" | "login" | "refused";

export class ContractorApiError extends Error {
  readonly kind: ContractorErrorKind;
  readonly status: number;

  constructor(kind: ContractorErrorKind, message: string, status = 0) {
    super(message);
    this.name = "ContractorApiError";
    this.kind = kind;
    this.status = status;
  }
}

export function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

const TIMEOUT_MS = 30_000;
/** A reply with large files goes out while the page waits. */
const SEND_TIMEOUT_MS = 150_000;
const UPLOAD_TIMEOUT_MS = 5 * 60_000;

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    // An ended login is answered with a redirect to the sign-in site, which a page may not follow in the background.
    response = await fetch(path, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), ...init });
  } catch {
    throw new ContractorApiError("offline", "The connection failed. Check your internet and try again.");
  }
  if (response.type === "opaqueredirect" || response.status === 401) {
    throw new ContractorApiError("login", "Your login ended", 401);
  }
  const body = (await response.json().catch(() => null)) as (T & { readonly message?: unknown }) | null;
  if (response.ok && body) return body;
  if (response.ok || response.status >= 500) {
    throw new ContractorApiError("offline", "The hub did not answer. Try again in a moment.", response.status);
  }
  if (response.status === 404) {
    throw new ContractorApiError("refused", "This is not shared with you any more.", 404);
  }
  const message = typeof body?.message === "string" ? body.message : "Something went wrong. Try again.";
  throw new ContractorApiError("refused", message, response.status);
}

const at = (id: string) => encodeURIComponent(id);
const postJson = (body: object): RequestInit =>
  ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export class HttpContractorClient implements ContractorClient {
  me() {
    return request<ContractorMeResponse>("/api/me");
  }

  threads() {
    return request<ContractorThreadsResponse>("/api/threads");
  }

  messages(threadId: string, before?: string) {
    const query = before ? `?${new URLSearchParams({ before })}` : "";
    return request<ContractorMessagesResponse>(`/api/threads/${at(threadId)}/messages${query}`);
  }

  async markRead(threadId: string, messageId: string) {
    const body: MarkContractorReadRequest = { messageId };
    await request(`/api/threads/${at(threadId)}/read`, postJson(body));
  }

  drafts() {
    return request<ContractorDraftsResponse>("/api/drafts");
  }

  async uploadFile(threadId: string, file: File) {
    const { file: uploaded } = await request<ContractorFileResponse>(`/api/threads/${at(threadId)}/files`, {
      method: "POST",
      headers: {
        "content-type": file.type || "application/octet-stream",
        "x-file-name": encodeURIComponent(file.name),
      },
      body: file,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    return uploaded;
  }

  async saveDraft(threadId: string, body: SaveContractorDraftRequest) {
    const { draft } = await request<ContractorDraftViewResponse>(`/api/threads/${at(threadId)}/drafts`, postJson(body));
    return draft;
  }

  async withdrawDraft(draftId: string) {
    const { draft } = await request<ContractorDraftViewResponse>(`/api/drafts/${at(draftId)}`, { method: "DELETE" });
    return draft;
  }

  sendDraft(draftId: string, body: SendContractorDraftRequest) {
    return request<SendContractorDraftResponse>(`/api/drafts/${at(draftId)}/send`, {
      ...postJson(body), signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  }

  search({ q, channel, limit }: ContractorSearchQuery) {
    const query = new URLSearchParams({ q });
    if (channel) query.set("channel", channel);
    if (limit) query.set("limit", String(limit));
    return request<ContractorSearchResponse>(`/api/search?${query}`);
  }

  attachmentUrl(attachmentId: string) {
    return `/api/attachments/${at(attachmentId)}`;
  }
}
