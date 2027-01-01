import type { ClaimThreadRequest, ListClaimsQuery, ReleaseThreadClaimRequest, ThreadClaim } from "./queue.ts";
import type {
  ReactMessageRequest, ReactMessageResponse, EditMessageRequest, EditMessageResponse,
  DeleteMessageResponse, SyncNowRequest, SyncNowResponse,
  AttachmentUploadRequest, AttachmentUploadResponse,
  CommsHubEvent,
  ContactLatestThreadResponse,
  ContactsResponse,
  CreateWebhookRequest,
  CreateWebhookResponse,
  DecisionFeedbackRequest,
  MarkReadRequest,
  MarkReadResponse,
  DecisionFeedbackResponse,
  DecisionStatsResponse,
  DeleteWebhookResponse,
  DigestQuery,
  DigestResponse,
  ExecuteActionBatchRequest,
  ExecuteActionBatchResponse,
  ExecuteActionRequest,
  ExecuteActionResponse,
  SignActionsRequest,
  SignActionsResponse,
  HubHealthResponse,
  ListProfilesResponse,
  ListWebhooksResponse,
  OpenApiDocument,
  ReceiptQuery,
  ReceiptsResponse,
  RecomputeDecisionsRequest,
  RecomputeDecisionsResponse,
  RewriteMessageRequest,
  RewriteMessageResponse,
  ThreadActionRequest,
  ThreadActionResponse,
  ListThreadsQuery,
  ListThreadsResponse,
  OrganizeRequest,
  OrganizeResponse,
  OrganizeSettings,
  SearchQuery,
  SearchResponse,
  ReplayWebhookResponse,
  TestWebhookResponse,
  ThreadMessagesResponse,
  UpdateThreadStateRequest,
  UpdateWebhookRequest,
  UpsertContactRequest,
  WebhookDeliveriesResponse,
  WebhookOptions,
  WebhookResponse,
} from "./api.ts";
import type {
  ContractorPersonResponse,
  CreateContractorRequest,
  ListContractorsResponse,
  ListContractorThreadOptionsQuery,
  ListContractorThreadOptionsResponse,
  UpdateContractorGrantsRequest,
  UpdateContractorRequest,
} from "./contractor.ts";
import type { CommsThread } from "./msgschema.ts";
import type {
  ApproveContractorDraftRequest,
  ApproveContractorDraftResponse,
  ContractorDraftState,
  ListContractorDraftsResponse,
  NewChatOptionsResponse,
  NewChatTarget,
  PrepareMessageRequest,
  PrepareMessageResponse,
  PrepareNewChatRequest,
  PrepareNewChatResponse,
  RejectContractorDraftRequest,
  RejectContractorDraftResponse,
  SendMessageRequest,
  SendMessageResponse,
} from "./policy.ts";

export interface DownloadedAttachment {
  readonly bytes: Uint8Array;
  readonly mime: string;
}

export interface CommsHubClientOptions {
  readonly baseUrl: string;
  readonly token?: string;
  readonly apiPrefix?: string;
  readonly fetchImpl?: typeof fetch;
}

export class CommsHubApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "CommsHubApiError";
    this.status = status;
    this.code = code;
  }
}

export class CommsHubClient {
  private readonly baseUrl: string;
  private readonly apiPrefix: string;
  private readonly token?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: CommsHubClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiPrefix = (opts.apiPrefix ?? "/api").replace(/\/+$/, "");
    this.token = opts.token;
    const customFetch = opts.fetchImpl;
    this.fetchImpl = customFetch
      ? (input, init) => customFetch.call(globalThis, input, init)
      : (input, init) => globalThis.fetch(input, init);
  }

  private url(path: string, query?: Record<string, string | number | boolean | undefined>): string {
    const clean = path.startsWith("/") ? path : `/${path}`;
    const full = `${this.baseUrl}${this.apiPrefix}${clean}`;
    if (!query) return full;
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== "") params.set(k, String(v));
    }
    const qs = params.toString();
    return qs ? `${full}?${qs}` : full;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { accept: "application/json", ...extra };
    if (this.token) h.authorization = `Bearer ${this.token}`;
    return h;
  }

  private async requestJson<T>(
    method: string,
    path: string,
    opts?: {
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    const headers = this.headers(
      opts?.body !== undefined ? { "content-type": "application/json" } : undefined,
    );
    const res = await this.fetchImpl(this.url(path, opts?.query), {
      method,
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts?.signal,
    });
    return await this.readJson(res) as T;
  }

  /** The parsed body. Throws the hub's own error when the request failed. */
  private async readJson(res: Response): Promise<unknown> {
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text };
      }
    }
    if (!res.ok) {
      const errObj = (parsed ?? {}) as { code?: string; error?: string; message?: string };
      throw new CommsHubApiError(
        res.status,
        errObj.code ?? errObj.error ?? `http_${res.status}`,
        errObj.message ?? errObj.error ?? `Request failed (${res.status})`,
      );
    }
    return parsed;
  }

  reactMessage(messageId: string, req: ReactMessageRequest, signal?: AbortSignal): Promise<ReactMessageResponse> {
    return this.requestJson("POST", `/messages/${encodeURIComponent(messageId)}/reactions`, { body: req, signal });
  }

  editMessage(messageId: string, req: EditMessageRequest, signal?: AbortSignal): Promise<EditMessageResponse> {
    return this.requestJson("PATCH", `/messages/${encodeURIComponent(messageId)}`, { body: req, signal });
  }

  deleteMessage(messageId: string, signal?: AbortSignal): Promise<DeleteMessageResponse> {
    return this.requestJson("DELETE", `/messages/${encodeURIComponent(messageId)}`, { signal });
  }

  uploadAttachment(req: AttachmentUploadRequest, signal?: AbortSignal): Promise<AttachmentUploadResponse> {
    return this.requestJson("POST", "/attachments", { body: req, signal });
  }

  syncNow(req: SyncNowRequest = {}, signal?: AbortSignal): Promise<SyncNowResponse> {
    return this.requestJson("POST", "/sync", { body: req, signal });
  }

  health(signal?: AbortSignal): Promise<HubHealthResponse> {
    return this.requestJson("GET", "/health", { signal });
  }

  digest(query: DigestQuery = {}, signal?: AbortSignal): Promise<DigestResponse> {
    return this.requestJson("GET", "/digest", { query: { ...query }, signal });
  }

  listThreads(query: ListThreadsQuery = {}, signal?: AbortSignal): Promise<ListThreadsResponse> {
    return this.requestJson("GET", "/threads", {
      query: {
        channel: query.channel,
        clientId: query.clientId,
        needsReply: query.needsReply,
        needsYou: query.needsYou,
        decisionAction: query.decisionAction,
        unreadOnly: query.unreadOnly,
        includeSnoozed: query.includeSnoozed,
        excludeNoise: query.excludeNoise,
        cursor: query.cursor,
        limit: query.limit,
      },
      signal,
    });
  }

  claimThread(
    threadId: string, req: ClaimThreadRequest, signal?: AbortSignal,
  ): Promise<{ readonly claim: ThreadClaim }> {
    return this.requestJson("POST", `/threads/${encodeURIComponent(threadId)}/claim`, { body: req, signal });
  }

  releaseThreadClaim(
    threadId: string, req: ReleaseThreadClaimRequest = {}, signal?: AbortSignal,
  ): Promise<{ readonly released: boolean }> {
    return this.requestJson("DELETE", `/threads/${encodeURIComponent(threadId)}/claim`, { body: req, signal });
  }

  listClaims(query: ListClaimsQuery = {}, signal?: AbortSignal): Promise<{ readonly claims: readonly ThreadClaim[] }> {
    return this.requestJson("GET", "/claims", { query: { ...query }, signal });
  }

  getThreadMessages(
    threadId: string,
    opts?: { limit?: number; before?: string },
    signal?: AbortSignal,
  ): Promise<ThreadMessagesResponse> {
    return this.requestJson("GET", `/threads/${encodeURIComponent(threadId)}/messages`, {
      query: { limit: opts?.limit, before: opts?.before },
      signal,
    });
  }

  updateThread(
    threadId: string,
    patch: UpdateThreadStateRequest,
    signal?: AbortSignal,
  ): Promise<{ thread: CommsThread }> {
    return this.requestJson("PATCH", `/threads/${encodeURIComponent(threadId)}`, {
      body: patch,
      signal,
    });
  }

  markRead(threadId: string, signal?: AbortSignal): Promise<{ thread: CommsThread }> {
    return this.requestJson("POST", `/threads/${encodeURIComponent(threadId)}/read`, {
      body: {},
      signal,
    });
  }

  /** Marks a thread read because a person looked at it, up to this message. The other side may see that. */
  markSeen(threadId: string, seenMessageId: string, signal?: AbortSignal): Promise<MarkReadResponse> {
    return this.requestJson("POST", `/threads/${encodeURIComponent(threadId)}/read`, {
      body: { seenMessageId } satisfies MarkReadRequest,
      signal,
    });
  }

  listProfiles(signal?: AbortSignal): Promise<ListProfilesResponse> {
    return this.requestJson("GET", "/profiles", { signal });
  }

  rewriteMessage(req: RewriteMessageRequest, signal?: AbortSignal): Promise<RewriteMessageResponse> {
    return this.requestJson("POST", "/messages/rewrite", { body: req, signal });
  }

  signActions(req: SignActionsRequest, signal?: AbortSignal): Promise<SignActionsResponse> {
    return this.requestJson("POST", "/actions/sign", { body: req, signal });
  }

  executeAction(req: ExecuteActionRequest, signal?: AbortSignal): Promise<ExecuteActionResponse> {
    return this.requestJson("POST", "/actions", { body: req, signal });
  }

  executeActionBatch(
    req: ExecuteActionBatchRequest,
    signal?: AbortSignal,
  ): Promise<ExecuteActionBatchResponse> {
    return this.requestJson("POST", "/actions/batch", { body: req, signal });
  }

  performThreadAction(
    threadId: string,
    req: ThreadActionRequest,
    signal?: AbortSignal,
  ): Promise<ThreadActionResponse> {
    return this.requestJson("POST", `/threads/${encodeURIComponent(threadId)}/actions`, {
      body: req, signal,
    });
  }

  prepareMessage(
    req: PrepareMessageRequest,
    signal?: AbortSignal,
  ): Promise<PrepareMessageResponse> {
    return this.requestJson("POST", "/messages/prepare", { body: req, signal });
  }

  listNewChatOptions(target: NewChatTarget, signal?: AbortSignal): Promise<NewChatOptionsResponse> {
    return this.requestJson("GET", "/new-chat/options", {
      query: { contactId: target.contactId, address: target.address }, signal,
    });
  }

  prepareNewChat(req: PrepareNewChatRequest, signal?: AbortSignal): Promise<PrepareNewChatResponse> {
    return this.requestJson("POST", "/new-chat/prepare", { body: req, signal });
  }

  sendMessage(req: SendMessageRequest, signal?: AbortSignal): Promise<SendMessageResponse> {
    return this.requestJson("POST", "/messages/send", { body: req, signal });
  }

  listContractorDrafts(
    query: { readonly state?: ContractorDraftState } = {}, signal?: AbortSignal,
  ): Promise<ListContractorDraftsResponse> {
    return this.requestJson("GET", "/contractor-drafts", { query: { ...query }, signal });
  }

  approveContractorDraft(
    draftId: string, req: ApproveContractorDraftRequest, signal?: AbortSignal,
  ): Promise<ApproveContractorDraftResponse> {
    return this.requestJson("POST", `/contractor-drafts/${encodeURIComponent(draftId)}/approve`, { body: req, signal });
  }

  rejectContractorDraft(
    draftId: string, req: RejectContractorDraftRequest = {}, signal?: AbortSignal,
  ): Promise<RejectContractorDraftResponse> {
    return this.requestJson("POST", `/contractor-drafts/${encodeURIComponent(draftId)}/reject`, { body: req, signal });
  }

  listContractors(signal?: AbortSignal): Promise<ListContractorsResponse> {
    return this.requestJson("GET", "/contractors", { signal });
  }

  listContractorThreadOptions(
    query: ListContractorThreadOptionsQuery = {}, signal?: AbortSignal,
  ): Promise<ListContractorThreadOptionsResponse> {
    return this.requestJson("GET", "/contractor-threads", { query: { ...query }, signal });
  }

  createContractor(req: CreateContractorRequest, signal?: AbortSignal): Promise<ContractorPersonResponse> {
    return this.requestJson("POST", "/contractors", { body: req, signal });
  }

  updateContractor(
    personId: string, req: UpdateContractorRequest, signal?: AbortSignal,
  ): Promise<ContractorPersonResponse> {
    return this.requestJson("PATCH", `/contractors/${encodeURIComponent(personId)}`, { body: req, signal });
  }

  removeContractor(personId: string, signal?: AbortSignal): Promise<{ readonly ok: true }> {
    return this.requestJson("DELETE", `/contractors/${encodeURIComponent(personId)}`, { signal });
  }

  updateContractorGrants(
    personId: string, req: UpdateContractorGrantsRequest, signal?: AbortSignal,
  ): Promise<ContractorPersonResponse> {
    return this.requestJson("PUT", `/contractors/${encodeURIComponent(personId)}/grants`, { body: req, signal });
  }

  search(query: SearchQuery, signal?: AbortSignal): Promise<SearchResponse> {
    return this.requestJson("GET", "/search", {
      query: {
        q: query.q,
        channel: query.channel,
        clientId: query.clientId,
        limit: query.limit,
      },
      signal,
    });
  }

  listContacts(signal?: AbortSignal): Promise<ContactsResponse> {
    return this.requestJson("GET", "/contacts", { signal });
  }

  /** The newest one-to-one chat with a contact, matched by address or number. */
  getContactLatestThread(
    contactId: string,
    channel?: string,
    signal?: AbortSignal,
  ): Promise<ContactLatestThreadResponse> {
    return this.requestJson("GET", `/contacts/${encodeURIComponent(contactId)}/latest-thread`, {
      query: { channel }, signal,
    });
  }

  upsertContact(
    contact: UpsertContactRequest,
    signal?: AbortSignal,
  ): Promise<{ ok: true }> {
    return this.requestJson("POST", "/contacts", { body: contact, signal });
  }

  getOrganizeSettings(signal?: AbortSignal): Promise<OrganizeSettings> {
    return this.requestJson("GET", "/organize", { signal });
  }

  organize(
    req?: OrganizeRequest,
    signal?: AbortSignal,
  ): Promise<OrganizeResponse> {
    return this.requestJson("POST", "/organize", { body: req ?? {}, signal });
  }

  submitDecisionFeedback(
    threadId: string,
    req: DecisionFeedbackRequest,
    signal?: AbortSignal,
  ): Promise<DecisionFeedbackResponse> {
    return this.requestJson("POST", `/threads/${encodeURIComponent(threadId)}/decision/feedback`, {
      body: req,
      signal,
    });
  }

  recomputeDecisions(
    req: RecomputeDecisionsRequest = {},
    signal?: AbortSignal,
  ): Promise<RecomputeDecisionsResponse> {
    return this.requestJson("POST", "/decisions/recompute", { body: req, signal });
  }

  getDecisionStats(signal?: AbortSignal): Promise<DecisionStatsResponse> {
    return this.requestJson("GET", "/decisions/stats", { signal });
  }

  listReceipts(query: ReceiptQuery = {}, signal?: AbortSignal): Promise<ReceiptsResponse> {
    return this.requestJson("GET", "/receipts", { query: { ...query }, signal });
  }

  listWebhooks(signal?: AbortSignal): Promise<ListWebhooksResponse> {
    return this.requestJson("GET", "/webhooks", { signal });
  }

  // Older hubs silently ignore new request fields and would send unrestricted full events.
  private async checkWebhookOptions(options: WebhookOptions, signal?: AbortSignal): Promise<void> {
    if ((options.filters !== undefined || options.payloadMode === "metadata") &&
        (await this.listWebhooks(signal)).supportsFilters !== true) {
      throw new CommsHubApiError(409, "unsupported_webhook_options", "Update the hub to use filters or metadata.");
    }
  }

  async createWebhook(req: CreateWebhookRequest, signal?: AbortSignal): Promise<CreateWebhookResponse> {
    await this.checkWebhookOptions(req, signal);
    return this.requestJson("POST", "/webhooks", { body: req, signal });
  }

  async updateWebhook(webhookId: string, patch: UpdateWebhookRequest, signal?: AbortSignal): Promise<WebhookResponse> {
    await this.checkWebhookOptions(patch, signal);
    return this.requestJson("PATCH", `/webhooks/${encodeURIComponent(webhookId)}`, { body: patch, signal });
  }

  deleteWebhook(webhookId: string, signal?: AbortSignal): Promise<DeleteWebhookResponse> {
    return this.requestJson("DELETE", `/webhooks/${encodeURIComponent(webhookId)}`, { signal });
  }

  testWebhook(webhookId: string, signal?: AbortSignal): Promise<TestWebhookResponse> {
    return this.requestJson("POST", `/webhooks/${encodeURIComponent(webhookId)}/test`, { body: {}, signal });
  }

  replayWebhookDelivery(webhookId: string, deliveryId: string, signal?: AbortSignal): Promise<ReplayWebhookResponse> {
    return this.requestJson("POST", `/webhooks/${encodeURIComponent(webhookId)}/deliveries/${encodeURIComponent(deliveryId)}/replay`,
      { body: {}, signal });
  }

  listWebhookDeliveries(
    webhookId: string,
    opts?: { limit?: number },
    signal?: AbortSignal,
  ): Promise<WebhookDeliveriesResponse> {
    return this.requestJson("GET", `/webhooks/${encodeURIComponent(webhookId)}/deliveries`, {
      query: { limit: opts?.limit }, signal,
    });
  }

  getOpenApi(signal?: AbortSignal): Promise<OpenApiDocument> {
    return this.requestJson("GET", "/openapi.json", { signal });
  }

  attachmentUrl(attachmentId: string): string {
    return this.url(`/attachments/${encodeURIComponent(attachmentId)}`);
  }

  async downloadAttachment(attachmentId: string, signal?: AbortSignal): Promise<DownloadedAttachment> {
    const res = await this.fetchImpl(this.attachmentUrl(attachmentId), { headers: this.headers({ accept: "*/*" }), signal });
    if (!res.ok) await this.readJson(res);
    return {
      bytes: new Uint8Array(await res.arrayBuffer()), mime: res.headers.get("content-type") ?? "application/octet-stream",
    };
  }

  async *subscribeEvents(opts?: {
    since?: number;
    signal?: AbortSignal;
  }): AsyncIterable<CommsHubEvent> {
    const res = await this.fetchImpl(this.url("/events", { since: opts?.since }), {
      method: "GET",
      headers: this.headers({ accept: "text/event-stream" }),
      signal: opts?.signal,
    });
    if (!res.ok || !res.body) {
      throw new CommsHubApiError(res.status, "sse_failed", `Event stream failed (${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let splitAt = buffer.indexOf("\n\n");
        while (splitAt !== -1) {
          const frame = buffer.slice(0, splitAt);
          buffer = buffer.slice(splitAt + 2);
          const dataLines: string[] = [];
          for (const line of frame.split("\n")) {
            if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
          if (dataLines.length > 0) {
            const raw = dataLines.join("\n");
            if (raw) {
              yield JSON.parse(raw) as CommsHubEvent;
            }
          }
          splitAt = buffer.indexOf("\n\n");
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}
