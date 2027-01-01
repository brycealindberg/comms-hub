import fs from "node:fs/promises";
import {
  MSGSCHEMA_VERSION,
  type AdapterHealth,
  type AdapterManifest,
  type AdapterSendRequest,
  type AdapterSendResult,
  type AdapterStatus,
  type AdapterThreadActionRequest,
  type AdapterThreadActionResult,
  type AdapterWebhookRequest,
  type AttachmentDownloadResult,
  type BackfillOptions,
  type ChannelAdapter,
  type CommsAttachment,
  type CommsMessage,
  type FullReadEnvelope,
  type HistoryOptions,
  type InboundEvent,
  type InboundThreadUpsert,
} from "@comms-hub/contracts";
import {
  assertAdapterCapabilities,
  createHealthSnapshot,
  normalizeEmail,
} from "@comms-hub/adapter-sdk";
import {
  buildRfc2822Message,
  buildUploadBody,
  decodeBase64Url,
  decodeGmailPayload,
  findGmailPart,
  INLINE_PART_REF,
  encodeBase64Url,
  getHeader,
  parseAddressEmails,
  parseSender,
  splitAddressList,
  type GmailMessagePart,
  type Rfc2822AttachmentInput,
} from "./mime.ts";
import {
  DEFAULT_GMAIL_TRIAGE_QUERY,
  HUMAN_GMAIL_BACKFILL_QUERY,
  assembleReplyAllRecipients,
  buildForwardedText,
  decodePubSubPush,
  ensureForwardSubject,
  isRealPersonEmailThread,
} from "./compose.ts";

export {
  DEFAULT_GMAIL_TRIAGE_QUERY,
  HUMAN_GMAIL_BACKFILL_QUERY,
  assembleReplyAllRecipients,
  buildForwardedText,
  decodePubSubPush,
  ensureForwardSubject,
  isRealPersonEmailThread,
  type ForwardedTextInput,
  type GmailPushNotification,
  type RealPersonEmailFilterOptions,
  type ReplyAllRecipientInput,
  type ReplyAllRecipients,
} from "./compose.ts";

export {
  buildRfc2822Message,
  decodeBase64Url,
  decodeGmailPayload,
  encodeBase64Url,
  encodeMimeHeader,
  encodeQuotedPrintable,
  getHeader,
  parseAddressEmails,
  parseSender,
  splitAddressList,
  stripHtmlToText,
  textToGmailHtml,
  type DecodedGmailPayload,
  type GmailMessageBody,
  type GmailMessageHeader,
  type GmailMessagePart,
  type Rfc2822AttachmentInput,
  type Rfc2822MessageInput,
} from "./mime.ts";

export const DEFAULT_GMAIL_API_BASE_URL = "https://gmail.googleapis.com/gmail/v1";

/** Google takes a message of up to 35 MB here. Its ordinary address refuses a large email. */
function uploadUrl(apiBaseUrl: string, path: string): string {
  const url = new URL(apiBaseUrl);
  return `${url.origin}/upload${url.pathname.replace(/\/$/, "")}${path}?uploadType=multipart`;
}
export const DEFAULT_GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

export const GMAIL_MANIFEST: AdapterManifest = {
  id: "gmail",
  displayName: "Gmail",
  hostAffinity: "cloud",
  version: "0.1.0",
  capabilities: {
    reply: true,
    react: false,
    edit: false,
    delete: false,
    markRead: true,
    attachments: true,
    voiceNotes: false,
    subject: true,
    threads: true,
    realtime: false,
    groupSend: true,
    replyAll: true,
    forwardToDraft: true,
    archive: true,
    trash: true,
    labels: true,
    nativeDrafts: true,
    pushWatch: true,
    startChats: true,
  },
};

export interface GmailOAuthToken {
  readonly accessToken: string;
  readonly expiresAt?: number;
}

export type GmailTokenProvider = (
  account: ResolvedGmailAccount,
) => Promise<GmailOAuthToken | string>;

export interface GmailAccountConfig {
  readonly accountId?: string;
  readonly email: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly refreshToken?: string;
  readonly accessToken?: string;
  readonly tokenEndpoint?: string;
  readonly apiBaseUrl?: string;
  readonly query?: string;
}

export interface ResolvedGmailAccount {
  readonly accountId: string;
  readonly email: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly refreshToken?: string;
  readonly accessToken?: string;
  readonly tokenEndpoint: string;
  readonly apiBaseUrl: string;
  readonly query?: string;
}

export interface GmailAdapterConfig {
  readonly accounts: readonly GmailAccountConfig[];
  readonly allowSends?: boolean;
  readonly allowGroupSends?: boolean;
  readonly watchTopicName?: string;
  readonly maxThreadsPerSync?: number;
  readonly probeOnHealth?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly tokenProvider?: GmailTokenProvider;
  readonly apiBaseUrl?: string;
  readonly tokenEndpoint?: string;
  readonly now?: () => number;
}

export class GmailApiError extends Error {
  readonly status: number;
  readonly accountId: string;
  readonly responseBody: string;

  constructor(accountId: string, status: number, message: string, responseBody = "") {
    super(message);
    this.name = "GmailApiError";
    this.accountId = accountId;
    this.status = status;
    this.responseBody = responseBody;
  }
}

export class GmailAuthError extends GmailApiError {
  constructor(accountId: string, status: number, message: string, responseBody = "") {
    super(accountId, status, message, responseBody);
    this.name = "GmailAuthError";
  }
}

interface GmailMessageResource {
  readonly id: string;
  readonly threadId: string;
  readonly labelIds?: readonly string[];
  readonly snippet?: string;
  readonly historyId?: string;
  readonly internalDate?: string;
  readonly payload?: GmailMessagePart;
}

interface GmailThreadResource {
  readonly id: string;
  readonly historyId?: string;
  readonly messages?: readonly GmailMessageResource[];
}

interface GmailThreadListResponse {
  readonly threads?: readonly { readonly id: string; readonly historyId?: string }[];
  readonly nextPageToken?: string;
}

interface GmailLabelChange {
  readonly message?: { readonly id: string; readonly threadId: string };
  readonly labelIds?: readonly string[];
}

/** Labels of an email that a contractor must never see. The hub has to hear about these as soon as they change. */
const HIDING_LABELS: readonly string[] = ["DRAFT", "TRASH", "SPAM"];

interface GmailHistoryResponse {
  readonly history?: readonly {
    readonly id?: string;
    readonly messagesAdded?: readonly { readonly message?: { readonly id: string; readonly threadId: string } }[];
    readonly messagesDeleted?: readonly { readonly message?: { readonly id: string; readonly threadId: string } }[];
    readonly labelsAdded?: readonly GmailLabelChange[];
    readonly labelsRemoved?: readonly GmailLabelChange[];
  }[];
  readonly historyId?: string;
  readonly nextPageToken?: string;
}

interface GmailProfileResponse {
  readonly emailAddress?: string;
  readonly historyId?: string;
}

interface GmailDraftResponse {
  readonly id?: string;
  readonly message?: { readonly id?: string; readonly threadId?: string };
}

interface GmailLabelResource {
  readonly id: string;
  readonly name?: string;
  readonly type?: string;
}

interface GmailLabelListResponse {
  readonly labels?: readonly GmailLabelResource[];
}

export interface GmailThreadActionResult extends AdapterThreadActionResult {
  readonly action: AdapterThreadActionRequest["action"];
  readonly threadId: string;
}

interface ThreadTarget {
  readonly account: ResolvedGmailAccount;
  readonly threadId: string;
}

interface ReplyContext {
  readonly headers: GmailMessagePart["headers"];
  readonly subject: string | null;
  readonly inReplyTo: string | null;
  readonly references: string | null;
  /** The answered email is a draft or in the trash or spam now. */
  readonly isHidden: boolean;
}

const REPLY_METADATA_QUERY =
  "format=metadata&metadataHeaders=From&metadataHeaders=Reply-To&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Subject&metadataHeaders=Message-ID&metadataHeaders=References";

interface GmailSyncCursorState {
  readonly watchExpirationMs?: Record<string, number>;
  readonly watchTopicName?: string;
  readonly v: 1;
  readonly accounts: Record<string, string>;
}

interface CachedToken {
  accessToken: string;
  expiresAt: number | null;
}

export interface AccountRuntimeState {
  status: AdapterStatus;
  lastSyncAt: number | null;
  lastError: string | null;
}

const TOKEN_REFRESH_SKEW_MS = 60_000;

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function parseCursor(raw: string | null): GmailSyncCursorState {
  const empty: GmailSyncCursorState = { v: 1, accounts: {} };
  if (!raw) return empty;
  try {
    const parsed = JSON.parse(raw) as GmailSyncCursorState;
    if (parsed?.v !== 1 || !parsed.accounts || typeof parsed.accounts !== "object") return empty;
    const accounts = Object.fromEntries(Object.entries(parsed.accounts).filter(([, v]) => typeof v === "string" && v));
    return { ...parsed, accounts };
  } catch {
    return empty;
  }
}

function compareHistoryIds(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  try {
    return BigInt(a) >= BigInt(b) ? a : b;
  } catch {
    return a >= b ? a : b;
  }
}

function stripReplyPrefixes(subject: string): string {
  return subject.replace(/^(?:\s*(?:re|fwd|fw)\s*:\s*)+/i, "").trim();
}

function ensureReplySubject(subject: string): string {
  const trimmed = subject.trim();
  if (!trimmed) return "Re: (no subject)";
  return /^re\s*:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

function parseMessageTimestamp(msg: GmailMessageResource): number {
  if (msg.internalDate) {
    const num = Number(msg.internalDate);
    if (Number.isFinite(num) && num > 0) return num;
  }
  const dateHeader = getHeader(msg.payload?.headers, "Date");
  if (dateHeader) {
    const parsed = Date.parse(dateHeader);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/** Who wrote an email and wants the answer, without the account itself. `send` and the hub's preview both use this. */
function replySenders(
  account: ResolvedGmailAccount, headers: GmailMessagePart["headers"],
): { readonly name: string | null; readonly email: string }[] {
  const selfEmail = normalizeEmail(account.email);
  const from = getHeader(headers, "From");
  const replyTo = getHeader(headers, "Reply-To");
  // A Reply-To often leaves out the name that the From has.
  const named = [replyTo, from].flatMap(splitAddressList).map(parseSender).filter(({ display, email }) => display !== email);
  return parseAddressEmails(replyTo ?? from).filter((address) => address !== selfEmail)
    .map((address) => ({ name: named.find(({ email }) => email === address)?.display ?? null, email: address }));
}

function buildThreadAndMessages(
  account: ResolvedGmailAccount,
  thread: GmailThreadResource,
): {
  readonly threadUpsert: InboundThreadUpsert;
  readonly messages: readonly Omit<CommsMessage, "id" | "threadId">[];
} {
  const selfEmail = normalizeEmail(account.email);
  const rawMessages = [...(thread.messages ?? [])].sort(
    (a, b) => parseMessageTimestamp(a) - parseMessageTimestamp(b),
  );

  const participantSet = new Set<string>();
  const otherParticipantSet = new Set<string>();
  let subjectTitle = "";
  let unreadCount = 0;
  let lastMessageAt = 0;

  const mapped: Omit<CommsMessage, "id" | "threadId">[] = [];

  for (const raw of rawMessages) {
    const labelIds = raw.labelIds ?? [];
    const draft = labelIds.includes("DRAFT");
    const headers = raw.payload?.headers;
    const fromRaw = getHeader(headers, "From");
    const toRaw = getHeader(headers, "To");
    const ccRaw = getHeader(headers, "Cc");
    const subjectRaw = getHeader(headers, "Subject");
    const inReplyTo = getHeader(headers, "In-Reply-To");
    const rfcMessageId = getHeader(headers, "Message-ID");
    const references = getHeader(headers, "References");
    const listUnsubscribe = getHeader(headers, "List-Unsubscribe");
    const listId = getHeader(headers, "List-Id");
    const autoSubmitted = getHeader(headers, "Auto-Submitted");
    const precedence = getHeader(headers, "Precedence");
    const xAutoResponseSuppress = getHeader(headers, "X-Auto-Response-Suppress");

    const senderInfo = parseSender(fromRaw);
    const toEmails = parseAddressEmails(toRaw);
    const ccEmails = parseAddressEmails(ccRaw);
    const isFromMe =
      (Boolean(senderInfo.email) && senderInfo.email === selfEmail) || labelIds.includes("SENT");
    const ts = parseMessageTimestamp(raw);
    if (!draft) {
      if (!subjectTitle && subjectRaw?.trim()) {
        subjectTitle = stripReplyPrefixes(subjectRaw) || subjectRaw.trim();
      }
      for (const addr of [senderInfo.email, ...toEmails, ...ccEmails].filter(Boolean)) {
        participantSet.add(addr);
        if (addr !== selfEmail) otherParticipantSet.add(addr);
      }
      if (labelIds.includes("UNREAD")) unreadCount++;
      lastMessageAt = Math.max(lastMessageAt, ts);
    }

    const decoded = decodeGmailPayload(raw.payload, raw.id);

    mapped.push({
      externalId: raw.id,
      channel: "gmail",
      sender: senderInfo.display,
      senderId: senderInfo.email || null,
      isFromMe,
      ts,
      text: decoded.text,
      subject: subjectRaw ?? null,
      replyTo: inReplyTo ? { id: inReplyTo } : null,
      edits: [],
      deleted: false,
      reactions: [],
      attachments: decoded.attachments,
      truncated: false,
      more: null,
      extra: {
        accountId: account.accountId,
        rfcMessageId: rfcMessageId ?? null,
        references: references ?? null,
        to: toEmails,
        cc: ccEmails,
        replyTo: replySenders(account, headers),
        labelIds: [...labelIds],
        historyId: raw.historyId ?? null,
        snippet: raw.snippet ?? null,
        ...(listUnsubscribe ? { listUnsubscribe } : {}),
        ...(listId ? { listId } : {}),
        ...(autoSubmitted ? { autoSubmitted } : {}),
        ...(precedence ? { precedence } : {}),
        ...(xAutoResponseSuppress ? { xAutoResponseSuppress } : {}),
      },
    });
  }

  const threadUpsert: InboundThreadUpsert = {
    externalId: thread.id,
    accountId: account.accountId,
    title: subjectTitle || "(no subject)",
    isGroup: otherParticipantSet.size > 1,
    participantHandles: [...participantSet],
    lastMessageAt: lastMessageAt > 0 ? lastMessageAt : undefined,
    unreadCount,
  };

  return { threadUpsert, messages: mapped };
}

export class GmailAdapter implements ChannelAdapter {
  readonly manifest: AdapterManifest = GMAIL_MANIFEST;

  /** Replaced, never mutated, so a sync already iterating keeps its own snapshot. */
  private accounts: readonly ResolvedGmailAccount[];
  private accountsById: ReadonlyMap<string, ResolvedGmailAccount>;
  private readonly defaultApiBase: string;
  private readonly defaultTokenEndpoint: string;
  private readonly allowSends: boolean;
  private readonly allowGroupSends: boolean;
  private readonly maxThreadsPerSync: number;
  private readonly probeOnHealth: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly tokenProvider?: GmailTokenProvider;
  private readonly now: () => number;

  private readonly tokenCache = new Map<string, CachedToken>();
  private readonly accountStates = new Map<string, AccountRuntimeState>();
  private readonly threadToAccount = new Map<string, string>();
  private readonly sentReceipts = new Map<string, AdapterSendResult>();
  private readonly watchTopicName?: string;
  private readonly watchExpirationMs = new Map<string, number>();
  private readonly watchFailures = new Map<string, number>();
  private readonly historyCursors = new Map<string, string>();
  private readonly webhookQueues = new Map<string, Promise<unknown>>();
  private lastSyncAt: number | null = null;
  syncCursor?: string;

  constructor(config: GmailAdapterConfig) {
    this.defaultApiBase = stripTrailingSlash(config.apiBaseUrl ?? DEFAULT_GMAIL_API_BASE_URL);
    this.defaultTokenEndpoint = config.tokenEndpoint ?? DEFAULT_GOOGLE_TOKEN_ENDPOINT;

    const resolved: ResolvedGmailAccount[] = [];
    const byId = new Map<string, ResolvedGmailAccount>();
    for (const acc of config.accounts) {
      const item = this.resolveAccountConfig(acc);
      const { accountId } = item;
      if (byId.has(accountId)) {
        throw new Error(`Duplicate Gmail accountId: ${accountId}`);
      }
      resolved.push(item);
      byId.set(accountId, item);
      this.accountStates.set(accountId, {
        status: "connected",
        lastSyncAt: null,
        lastError: null,
      });
    }

    this.accounts = resolved;
    this.accountsById = byId;
    this.allowSends = config.allowSends ?? false;
    this.allowGroupSends = config.allowGroupSends ?? false;
    this.maxThreadsPerSync = Math.max(1, config.maxThreadsPerSync ?? 50);
    this.watchTopicName = config.watchTopicName?.trim();
    this.probeOnHealth = config.probeOnHealth ?? true;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    this.tokenProvider = config.tokenProvider;
    this.now = config.now ?? (() => Date.now());
  }

  private resolveAccountConfig(acc: GmailAccountConfig): ResolvedGmailAccount {
    const email = normalizeEmail(acc.email);
    if (!email) {
      throw new Error(`Invalid Gmail account email: ${acc.email}`);
    }
    return {
      accountId: (acc.accountId ?? email).trim(),
      email,
      clientId: acc.clientId,
      clientSecret: acc.clientSecret,
      refreshToken: acc.refreshToken,
      accessToken: acc.accessToken,
      tokenEndpoint: acc.tokenEndpoint ?? this.defaultTokenEndpoint,
      apiBaseUrl: stripTrailingSlash(acc.apiBaseUrl ?? this.defaultApiBase),
      query: acc.query,
    };
  }

  private findAccount(accountIdOrEmail: string): ResolvedGmailAccount | undefined {
    return (
      this.accountsById.get(accountIdOrEmail) ??
      this.accounts.find((a) => a.email === normalizeEmail(accountIdOrEmail))
    );
  }

  private setAccounts(next: readonly ResolvedGmailAccount[]): void {
    this.accounts = next;
    this.accountsById = new Map(next.map((a) => [a.accountId, a]));
  }

  /**
   * Adds an account, or swaps the credentials of the one with the same accountId or email,
   * without a restart. An existing account keeps its accountId, query and endpoints unless
   * `cfg` sets them. The next sync picks the account up.
   */
  upsertAccount(cfg: GmailAccountConfig): { readonly accountId: string; readonly email: string } {
    const byEmail = this.accounts.find((a) => a.email === normalizeEmail(cfg.email));
    const byId = cfg.accountId ? this.accountsById.get(cfg.accountId.trim()) : undefined;
    if (byId && byId.email !== normalizeEmail(cfg.email)) {
      throw new Error(`Gmail accountId ${byId.accountId} already belongs to another mailbox`);
    }
    const existing = byId ?? byEmail;
    const item = this.resolveAccountConfig({
      ...cfg,
      accountId: cfg.accountId ?? existing?.accountId,
      tokenEndpoint: cfg.tokenEndpoint ?? existing?.tokenEndpoint,
      apiBaseUrl: cfg.apiBaseUrl ?? existing?.apiBaseUrl,
      query: cfg.query ?? existing?.query,
    });
    if (existing && existing.accountId !== item.accountId) {
      this.forgetAccountState(existing.accountId);
    }
    this.setAccounts(
      existing
        ? this.accounts.map((a) => (a === existing ? item : a))
        : [...this.accounts, item],
    );
    this.tokenCache.delete(item.accountId);
    this.accountStates.set(item.accountId, {
      status: "connected",
      lastSyncAt: this.accountStates.get(item.accountId)?.lastSyncAt ?? null,
      lastError: null,
    });
    return { accountId: item.accountId, email: item.email };
  }

  /** Stops syncing and sending for an account. Returns false when it is not loaded. */
  removeAccount(accountIdOrEmail: string): boolean {
    const existing = this.findAccount(accountIdOrEmail);
    if (!existing) return false;
    this.setAccounts(this.accounts.filter((a) => a !== existing));
    this.forgetAccountState(existing.accountId);
    return true;
  }

  /** Runtime state of one loaded account, without a network probe. */
  getAccountStatus(accountIdOrEmail: string): Readonly<AccountRuntimeState> | null {
    const account = this.findAccount(accountIdOrEmail);
    const state = account && this.accountStates.get(account.accountId);
    return state ? { ...state } : null;
  }

  private forgetAccountState(accountId: string): void {
    this.tokenCache.delete(accountId);
    this.accountStates.delete(accountId);
    this.historyCursors.delete(accountId);
    this.watchExpirationMs.delete(accountId);
    this.watchFailures.delete(accountId);
    for (const [threadId, owner] of this.threadToAccount) {
      if (owner === accountId) this.threadToAccount.delete(threadId);
    }
  }

  /** A refresh that finishes after the account was swapped or removed must not be cached. */
  private cacheToken(account: ResolvedGmailAccount, token: CachedToken): void {
    if (this.accountsById.get(account.accountId) === account) {
      this.tokenCache.set(account.accountId, token);
    }
  }

  private markAccountHealthy(accountId: string, synced = false): void {
    const state = this.accountStates.get(accountId);
    if (!state) return;
    state.status = "connected";
    state.lastError = null;
    if (synced) {
      const ts = this.now();
      state.lastSyncAt = ts;
      this.lastSyncAt = ts;
    }
  }

  private recordCursor(
    cursorAccounts: Record<string, string>,
    accountId: string,
    historyId: string,
  ): void {
    cursorAccounts[accountId] = historyId;
    this.historyCursors.set(accountId, historyId);
  }

  private markAccountDegraded(accountId: string, errorMessage: string): void {
    const state = this.accountStates.get(accountId);
    if (!state) return;
    state.status = "degraded";
    state.lastError = errorMessage;
  }

  private hasRefreshableToken(account: ResolvedGmailAccount): boolean {
    return Boolean(this.tokenProvider || (account.refreshToken && account.clientId));
  }

  private async obtainAccessToken(
    account: ResolvedGmailAccount,
    forceRefresh = false,
  ): Promise<string> {
    if (!forceRefresh) {
      const cached = this.tokenCache.get(account.accountId);
      if (
        cached &&
        (cached.expiresAt === null || cached.expiresAt - TOKEN_REFRESH_SKEW_MS > this.now())
      ) {
        return cached.accessToken;
      }
    }

    if (this.tokenProvider) {
      try {
        const provided = await this.tokenProvider(account);
        const token: CachedToken =
          typeof provided === "string"
            ? { accessToken: provided, expiresAt: null }
            : { accessToken: provided.accessToken, expiresAt: provided.expiresAt ?? null };
        if (!token.accessToken) {
          throw new GmailAuthError(
            account.accountId,
            401,
            `Gmail token provider returned empty token for ${account.accountId}`,
          );
        }
        this.cacheToken(account, token);
        return token.accessToken;
      } catch (err) {
        const authErr =
          err instanceof GmailAuthError
            ? err
            : new GmailAuthError(
                account.accountId,
                401,
                `Gmail token provider failed for ${account.accountId}: ${err instanceof Error ? err.message : String(err)}`,
              );
        this.markAccountDegraded(account.accountId, authErr.message);
        throw authErr;
      }
    }

    if (account.refreshToken && account.clientId) {
      const params = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: account.clientId,
        refresh_token: account.refreshToken,
      });
      if (account.clientSecret) {
        params.set("client_secret", account.clientSecret);
      }

      let res: Response;
      try {
        res = await this.fetchImpl(account.tokenEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: params.toString(),
        });
      } catch (err) {
        const msg = `Gmail OAuth token request failed for ${account.accountId}: ${err instanceof Error ? err.message : String(err)}`;
        this.markAccountDegraded(account.accountId, msg);
        throw new GmailAuthError(account.accountId, 401, msg);
      }

      const bodyText = await res.text();
      if (!res.ok) {
        const status = res.status === 400 ? 401 : res.status;
        const msg = `Gmail OAuth refresh failed for ${account.accountId} (HTTP ${res.status})`;
        this.tokenCache.delete(account.accountId);
        this.markAccountDegraded(account.accountId, msg);
        throw new GmailAuthError(account.accountId, status, msg, bodyText);
      }

      let parsed: { access_token?: string; expires_in?: number };
      try {
        parsed = JSON.parse(bodyText) as { access_token?: string; expires_in?: number };
      } catch {
        const msg = `Gmail OAuth refresh returned invalid JSON for ${account.accountId}`;
        this.markAccountDegraded(account.accountId, msg);
        throw new GmailAuthError(account.accountId, 401, msg, bodyText);
      }

      if (!parsed.access_token) {
        const msg = `Gmail OAuth refresh response missing access_token for ${account.accountId}`;
        this.markAccountDegraded(account.accountId, msg);
        throw new GmailAuthError(account.accountId, 401, msg, bodyText);
      }

      const expiresAt =
        typeof parsed.expires_in === "number" && parsed.expires_in > 0
          ? this.now() + parsed.expires_in * 1000
          : null;
      this.cacheToken(account, {
        accessToken: parsed.access_token,
        expiresAt,
      });
      return parsed.access_token;
    }

    if (account.accessToken) {
      this.cacheToken(account, {
        accessToken: account.accessToken,
        expiresAt: null,
      });
      return account.accessToken;
    }

    const msg = `Gmail account ${account.accountId} has no refresh token, access token, or tokenProvider configured`;
    this.markAccountDegraded(account.accountId, msg);
    throw new GmailAuthError(account.accountId, 401, msg);
  }

  private async requestJson<T>(
    account: ResolvedGmailAccount,
    path: string,
    init: { method?: string; body?: unknown; upload?: { readonly contentType: string; readonly bytes: Uint8Array<ArrayBuffer> } } = {},
    allowRefreshRetry = true,
  ): Promise<T> {
    const token = await this.obtainAccessToken(account, false);
    const url = init.upload ? uploadUrl(account.apiBaseUrl, path) : `${account.apiBaseUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    let serializedBody: string | Uint8Array<ArrayBuffer> | undefined;
    if (init.upload) {
      headers["Content-Type"] = init.upload.contentType;
      serializedBody = init.upload.bytes;
    } else if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(init.body);
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: init.method ?? "GET",
        headers,
        body: serializedBody,
      });
    } catch (err) {
      const msg = `Gmail API network error for ${account.accountId} (${path}): ${err instanceof Error ? err.message : String(err)}`;
      this.markAccountDegraded(account.accountId, msg);
      throw new GmailApiError(account.accountId, 0, msg);
    }

    if (res.status === 401 && allowRefreshRetry && this.hasRefreshableToken(account)) {
      this.tokenCache.delete(account.accountId);
      await this.obtainAccessToken(account, true);
      return this.requestJson<T>(account, path, init, false);
    }

    const text = await res.text();
    if (res.status === 401 || res.status === 403) {
      this.tokenCache.delete(account.accountId);
      const msg = `Gmail API auth error for ${account.accountId} (HTTP ${res.status})`;
      this.markAccountDegraded(account.accountId, msg);
      throw new GmailAuthError(account.accountId, res.status, msg, text);
    }

    if (!res.ok) {
      const msg = `Gmail API error for ${account.accountId} (HTTP ${res.status} on ${path})`;
      if (res.status >= 500) {
        this.markAccountDegraded(account.accountId, msg);
      }
      throw new GmailApiError(account.accountId, res.status, msg, text);
    }

    if (!text.trim()) {
      return {} as T;
    }
    return JSON.parse(text) as T;
  }

  private resolveAccount(accountId?: string): ResolvedGmailAccount {
    if (accountId) {
      const found = this.findAccount(accountId);
      if (found) return found;
      throw new Error(`Unknown Gmail accountId: ${accountId}`);
    }
    if (this.accounts.length === 1) {
      return this.accounts[0]!;
    }
    if (this.accounts.length === 0) {
      throw new Error("No Gmail accounts configured");
    }
    throw new Error("Multiple Gmail accounts configured; explicit accountId is required");
  }

  async health(): Promise<AdapterHealth> {
    if (this.accounts.length === 0) {
      return createHealthSnapshot(this.manifest, {
        status: "unconfigured",
        allowSends: this.allowSends,
        allowGroupSends: this.allowGroupSends,
        lastSyncAt: this.lastSyncAt,
        lastError: "No Gmail accounts configured",
        details: { accounts: [] },
      });
    }

    if (this.probeOnHealth) {
      for (const account of this.accounts) {
        try {
          await this.requestJson<GmailProfileResponse>(account, "/users/me/profile");
          this.markAccountHealthy(account.accountId, false);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.markAccountDegraded(account.accountId, msg);
        }
      }
    }

    const accountDetails: Record<string, unknown>[] = [];
    const errors: string[] = [];
    for (const account of this.accounts) {
      const st = this.accountStates.get(account.accountId);
      const watchFailed = this.watchFailures.has(account.accountId);
      const status = watchFailed ? "degraded" : st?.status ?? "connected";
      const lastError = st?.lastError ?? (watchFailed ? "Gmail watch renewal failed" : null);
      if (status !== "connected" || lastError) {
        errors.push(`${account.accountId}: ${lastError ?? status}`);
      }
      accountDetails.push({
        accountId: account.accountId,
        email: account.email,
        status,
        lastSyncAt: st?.lastSyncAt ?? null,
        lastError,
      });
    }

    return createHealthSnapshot(this.manifest, {
      status: errors.length > 0 ? "degraded" : "connected",
      allowSends: this.allowSends,
      allowGroupSends: this.allowGroupSends,
      lastSyncAt: this.lastSyncAt,
      lastError: errors.length > 0 ? errors.join("; ") : null,
      details: { accounts: accountDetails },
    });
  }

  private async *syncAccountInitial(
    account: ResolvedGmailAccount,
    cursorAccounts: Record<string, string>,
  ): AsyncGenerator<InboundEvent> {
    // The listing does not have every conversation, and nothing reports what changed in the others before the new cursor.
    const lost: InboundEvent = { kind: "history.lost", channel: "gmail", accountId: account.accountId };
    // Now, because the request below can fail.
    yield lost;
    // WARNING: The cursor is the history from before the listing, as in the incremental sync.
    const { historyId } = await this.requestJson<GmailProfileResponse>(account, "/users/me/profile");
    // And again, because an email that was read in the meantime can have changed before the cursor.
    yield lost;

    const queryParams = new URLSearchParams({
      maxResults: String(this.maxThreadsPerSync),
    });
    const query = account.query ?? DEFAULT_GMAIL_TRIAGE_QUERY;
    if (query.trim()) {
      queryParams.set("q", query);
    }

    const listResp = await this.requestJson<GmailThreadListResponse>(
      account,
      `/users/me/threads?${queryParams.toString()}`,
    );

    const summaries = listResp.threads ?? [];
    for (const summary of summaries) {
      let thread: GmailThreadResource;
      try {
        thread = await this.requestJson<GmailThreadResource>(
          account,
          `/users/me/threads/${encodeURIComponent(summary.id)}?format=full`,
        );
      } catch (err) {
        if (err instanceof GmailApiError && err.status === 404) {
          continue;
        }
        throw err;
      }
      this.threadToAccount.set(thread.id, account.accountId);
      const { threadUpsert, messages } = buildThreadAndMessages(account, thread);
      // WARNING: Recorded only after the last conversation. A push that fails in between must start here again.
      const serialized = this.serializeCursor(historyId ? { ...cursorAccounts, [account.accountId]: historyId } : cursorAccounts);

      for (const msg of messages) {
        yield {
          kind: "message.upserted",
          channel: "gmail",
          accountId: account.accountId,
          thread: threadUpsert,
          message: msg,
          cursor: serialized,
        };
      }
    }

    if (historyId) {
      this.recordCursor(cursorAccounts, account.accountId, historyId);
    }
    this.markAccountHealthy(account.accountId, true);
  }

  private async *syncAccountIncremental(
    account: ResolvedGmailAccount,
    startHistoryId: string,
    cursorAccounts: Record<string, string>,
  ): AsyncGenerator<InboundEvent> {
    let pageToken: string | undefined;
    let latestHistoryId: string | undefined = startHistoryId;
    const addedThreadIds = new Set<string>();
    const deletedEntries: { externalThreadId: string; externalMessageId: string }[] = [];
    const labelChanges: Extract<InboundEvent, { kind: "message.labels" }>[] = [];
    const noteLabels = (change: "added" | "removed", entries: readonly GmailLabelChange[] = []) => {
      for (const { message, labelIds } of entries) {
        const labels = labelIds?.filter((label) => HIDING_LABELS.includes(label)) ?? [];
        if (!message || labels.length === 0) continue;
        labelChanges.push({
          kind: "message.labels", channel: "gmail", accountId: account.accountId,
          externalThreadId: message.threadId, externalMessageId: message.id, [change]: labels,
        });
      }
    };

    do {
      const qs = new URLSearchParams({
        startHistoryId,
        historyTypes: "messageAdded",
      });
      qs.append("historyTypes", "messageDeleted");
      qs.append("historyTypes", "labelAdded");
      qs.append("historyTypes", "labelRemoved");
      if (pageToken) {
        qs.set("pageToken", pageToken);
      }

      let hist: GmailHistoryResponse;
      try {
        hist = await this.requestJson<GmailHistoryResponse>(
          account,
          `/users/me/history?${qs.toString()}`,
        );
      } catch (err) {
        if (err instanceof GmailApiError && err.status === 404) {
          yield* this.syncAccountInitial(account, cursorAccounts);
          return;
        }
        throw err;
      }

      latestHistoryId = compareHistoryIds(latestHistoryId, hist.historyId);
      for (const entry of hist.history ?? []) {
        latestHistoryId = compareHistoryIds(latestHistoryId, entry.id);
        for (const added of entry.messagesAdded ?? []) {
          if (added.message?.threadId) {
            addedThreadIds.add(added.message.threadId);
          }
        }
        noteLabels("added", entry.labelsAdded);
        noteLabels("removed", entry.labelsRemoved);
        for (const del of entry.messagesDeleted ?? []) {
          if (del.message?.id && del.message?.threadId) {
            deletedEntries.push({
              externalThreadId: del.message.threadId,
              externalMessageId: del.message.id,
            });
          }
        }
      }
      pageToken = hist.nextPageToken;
    } while (pageToken);

    const nextCursorFor = (historyId: string | undefined): string =>
      this.serializeCursor(
        historyId ? { ...cursorAccounts, [account.accountId]: historyId } : cursorAccounts,
      );

    // First, because an email that is read again below has the labels of this moment, which are newer than these.
    yield* labelChanges;

    for (const threadId of addedThreadIds) {
      let thread: GmailThreadResource;
      try {
        thread = await this.requestJson<GmailThreadResource>(
          account,
          `/users/me/threads/${encodeURIComponent(threadId)}?format=full`,
        );
      } catch (err) {
        if (err instanceof GmailApiError && err.status === 404) {
          continue;
        }
        throw err;
      }
      this.threadToAccount.set(thread.id, account.accountId);
      // WARNING: The cursor stays at the listed history. This thread can be newer, and a label that changed elsewhere in
      // between would never be reported again.
      const { threadUpsert, messages } = buildThreadAndMessages(account, thread);
      const nextCursor = nextCursorFor(latestHistoryId);
      for (const msg of messages) {
        yield {
          kind: "message.upserted",
          channel: "gmail",
          accountId: account.accountId,
          thread: threadUpsert,
          message: msg,
          cursor: nextCursor,
        };
      }
    }

    if (latestHistoryId) {
      this.recordCursor(cursorAccounts, account.accountId, latestHistoryId);
    }
    const serialized = this.serializeCursor(cursorAccounts);

    for (const del of deletedEntries) {
      yield {
        kind: "message.deleted",
        channel: "gmail",
        accountId: account.accountId,
        externalThreadId: del.externalThreadId,
        externalMessageId: del.externalMessageId,
        cursor: serialized,
      };
    }

    this.markAccountHealthy(account.accountId, true);
  }

  private serializeCursor(accounts: Record<string, string>): string {
    const state: GmailSyncCursorState = {
      v: 1, accounts,
      ...(this.watchTopicName && {
        watchTopicName: this.watchTopicName, watchExpirationMs: Object.fromEntries(this.watchExpirationMs),
      }),
    };
    return JSON.stringify(state);
  }

  /** For push-only hosts, call periodically even when the mailbox is quiet. Never advance history from users.watch. */
  async renewWatches(cursor: string | null): Promise<string | null> {
    if (!this.watchTopicName) return null;
    const saved = parseCursor(cursor);
    for (const account of this.accounts) {
      const id = account.accountId;
      const previous = saved.accounts[id];
      if (previous && !this.historyCursors.has(id)) this.historyCursors.set(id, previous);
      const expiry = saved.watchTopicName === this.watchTopicName ? saved.watchExpirationMs?.[id] : undefined;
      if (typeof expiry === "number" && expiry > (this.watchExpirationMs.get(id) ?? 0)) this.watchExpirationMs.set(id, expiry);
      if ((this.watchExpirationMs.get(id) ?? 0) > this.now() + 86_400_000 ||
          (this.watchFailures.get(id) ?? 0) > this.now()) continue;
      try {
        const result = await this.requestJson<{ expiration: string }>(account, "/users/me/watch", {
          method: "POST", body: { topicName: this.watchTopicName },
        });
        const expiration = Number(result.expiration);
        if (!Number.isSafeInteger(expiration) || expiration <= this.now()) throw new Error("Invalid Gmail watch expiration");
        if (this.accountsById.get(id) !== account) continue;
        this.watchExpirationMs.set(id, expiration);
        this.watchFailures.delete(id);
      } catch {
        this.watchFailures.set(id, this.now() + 60_000);
      }
    }
    return this.serializeCursor(saved.accounts);
  }

  async *syncSince(cursor: string | null): AsyncIterable<InboundEvent> {
    const cursorAccounts = parseCursor(cursor).accounts;
    for (const [accountId, historyId] of Object.entries(cursorAccounts)) {
      const known = this.historyCursors.get(accountId);
      this.historyCursors.set(accountId, compareHistoryIds(known, historyId) ?? historyId);
    }
    await this.renewWatches(cursor);
    let failure: unknown;
    for (const account of this.accounts) {
      const startHistoryId = cursorAccounts[account.accountId];
      try {
        if (startHistoryId) {
          yield* this.syncAccountIncremental(account, startHistoryId, cursorAccounts);
        } else {
          yield* this.syncAccountInitial(account, cursorAccounts);
        }
      } catch (error) {
        this.markAccountDegraded(account.accountId, "Gmail sync failed");
        failure = error;
      }
    }
    if (failure) throw failure;
    this.syncCursor = this.serializeCursor(cursorAccounts);
  }

  private async requestJsonWithRetry<T>(
    account: ResolvedGmailAccount,
    path: string,
    maxRetries = 4,
  ): Promise<T> {
    let attempt = 0;
    while (true) {
      try {
        return await this.requestJson<T>(account, path);
      } catch (err) {
        const retryable =
          err instanceof GmailApiError &&
          (err.status === 429 || err.status === 0 || err.status >= 500);
        if (!retryable || attempt >= maxRetries) {
          throw err;
        }
        attempt += 1;
        const delayMs = Math.min(15_000, 500 * 2 ** (attempt - 1));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  async *backfill(opts: BackfillOptions = {}): AsyncIterable<InboundEvent> {
    const humanOnly = opts.humanOnly !== false;
    const maxThreads =
      typeof opts.maxThreads === "number" && opts.maxThreads > 0
        ? Math.floor(opts.maxThreads)
        : 25_000;
    const pageSize = Math.max(1, Math.min(100, Math.floor(opts.pageSize ?? 100)));
    const concurrency = Math.max(1, Math.min(10, Math.floor(opts.concurrency ?? 5)));
    const allowedAccounts =
      opts.accountIds && opts.accountIds.length > 0
        ? new Set(opts.accountIds.map((id) => id.trim().toLowerCase()))
        : null;
    const knownHumanEmails = opts.knownHumanHandles
      ? new Set(
          [...opts.knownHumanHandles]
            .map((h) => normalizeEmail(h))
            .filter(Boolean),
        )
      : undefined;

    let threadsProcessed = 0;
    let threadsSkipped = 0;
    let messagesEmitted = 0;

    for (const account of this.accounts) {
      if (
        allowedAccounts &&
        !allowedAccounts.has(account.accountId.toLowerCase()) &&
        !allowedAccounts.has(account.email.toLowerCase())
      ) {
        continue;
      }

      const query =
        opts.query ?? (humanOnly ? HUMAN_GMAIL_BACKFILL_QUERY : "-in:spam -in:trash");
      let pageToken: string | undefined;
      let accountThreadsSeen = 0;

      do {
        const remaining = maxThreads - accountThreadsSeen;
        if (remaining <= 0) break;

        const qs = new URLSearchParams({
          maxResults: String(Math.min(pageSize, remaining)),
        });
        if (query.trim()) {
          qs.set("q", query);
        }
        if (pageToken) {
          qs.set("pageToken", pageToken);
        }

        const listResp = await this.requestJsonWithRetry<GmailThreadListResponse>(
          account,
          `/users/me/threads?${qs.toString()}`,
        );
        const summaries = listResp.threads ?? [];
        if (summaries.length === 0) break;

        for (let i = 0; i < summaries.length; i += concurrency) {
          const slice = summaries.slice(i, i + concurrency);
          const fetched = await Promise.all(
            slice.map(async (summary) => {
              try {
                return await this.requestJsonWithRetry<GmailThreadResource>(
                  account,
                  `/users/me/threads/${encodeURIComponent(summary.id)}?format=full`,
                );
              } catch (err) {
                if (err instanceof GmailApiError && err.status === 404) {
                  return null;
                }
                throw err;
              }
            }),
          );

          for (const thread of fetched) {
            if (!thread) continue;
            accountThreadsSeen += 1;
            this.threadToAccount.set(thread.id, account.accountId);
            const { threadUpsert, messages } = buildThreadAndMessages(account, thread);
            if (
              humanOnly &&
              !isRealPersonEmailThread(threadUpsert, messages, {
                knownHumanEmails,
                selfEmail: account.email,
              })
            ) {
              threadsSkipped += 1;
              continue;
            }
            threadsProcessed += 1;
            for (const msg of messages) {
              messagesEmitted += 1;
              yield {
                kind: "message.upserted",
                channel: "gmail",
                accountId: account.accountId,
                thread: threadUpsert,
                message: msg,
              };
            }
          }

          opts.onProgress?.({
            channel: "gmail",
            threadsProcessed,
            threadsSkipped,
            messagesEmitted,
            detail: account.accountId,
          });
        }

        pageToken = listResp.nextPageToken;
      } while (pageToken && accountThreadsSeen < maxThreads);

      this.markAccountHealthy(account.accountId, true);
    }
  }

  async fetchThreadHistory(
    externalThreadId: string,
    opts?: HistoryOptions,
  ): Promise<FullReadEnvelope> {
    const inferredAccountId = opts?.accountId ?? this.threadToAccount.get(externalThreadId);
    const account = this.resolveAccount(inferredAccountId);
    const thread = await this.requestJson<GmailThreadResource>(
      account,
      `/users/me/threads/${encodeURIComponent(externalThreadId)}?format=full`,
    );
    this.threadToAccount.set(thread.id, account.accountId);

    const { threadUpsert, messages } = buildThreadAndMessages(account, thread);
    let selected = messages.map<CommsMessage>((m) => ({
      ...m,
      id: `gmail:${account.accountId}:${m.externalId}`,
      threadId: `gmail:${account.accountId}:${thread.id}`,
    }));

    if (opts?.before) {
      const idx = selected.findIndex((m) => m.externalId === opts.before);
      if (idx >= 0) {
        selected = selected.slice(0, idx);
      }
    }

    const limit = opts?.limit && opts.limit > 0 ? opts.limit : selected.length;
    let truncated = false;
    let more: string | null = null;
    if (selected.length > limit) {
      selected = selected.slice(selected.length - limit);
      truncated = true;
      more = selected[0]?.externalId ?? null;
    }

    return {
      schema: MSGSCHEMA_VERSION,
      channel: "gmail",
      thread: {
        externalId: thread.id,
        title: threadUpsert.title,
        isGroup: threadUpsert.isGroup,
        accountId: account.accountId,
        participantHandles: threadUpsert.participantHandles,
      },
      messages: selected,
      count: selected.length,
      complete: !truncated,
      truncated,
      more,
    };
  }

  private resolveThreadTarget(accountId: string | undefined, rawThreadId: string): ThreadTarget {
    let threadId = rawThreadId.trim();
    if (!threadId) {
      throw new Error("Gmail externalThreadId is required");
    }
    const unprefixed = threadId.startsWith("gmail:") ? threadId.slice("gmail:".length) : threadId;
    const sep = unprefixed.lastIndexOf(":");
    let scoped: ResolvedGmailAccount | undefined;
    if (sep > 0 && sep < unprefixed.length - 1) {
      const prefix = unprefixed.slice(0, sep);
      scoped =
        this.accountsById.get(prefix) ?? this.accounts.find((a) => a.email === normalizeEmail(prefix));
      if (scoped) {
        threadId = unprefixed.slice(sep + 1);
      }
    }
    if (scoped) {
      if (accountId && this.resolveAccount(accountId).accountId !== scoped.accountId) {
        throw new Error(
          `Gmail thread ${rawThreadId} belongs to account ${scoped.accountId}, not ${accountId}`,
        );
      }
      return { account: scoped, threadId };
    }
    return {
      account: this.resolveAccount(accountId || this.threadToAccount.get(threadId)),
      threadId,
    };
  }

  private pickTargetMessage(
    thread: GmailThreadResource,
    replyToExternalId: string | null | undefined,
  ): GmailMessageResource | undefined {
    const msgs = [...(thread.messages ?? [])].sort(
      (a, b) => parseMessageTimestamp(a) - parseMessageTimestamp(b),
    );
    // WARNING: Never fall back to another email here. The people in it can differ from the ones the sender saw.
    return replyToExternalId ? msgs.find((m) => m.id === replyToExternalId) : msgs[msgs.length - 1];
  }

  private async loadReplyContext(
    account: ResolvedGmailAccount,
    threadId: string,
    replyToExternalId: string | null | undefined,
  ): Promise<ReplyContext | null> {
    const thread = await this.requestJson<GmailThreadResource>(
      account,
      `/users/me/threads/${encodeURIComponent(threadId)}?${REPLY_METADATA_QUERY}`,
    );
    this.threadToAccount.set(threadId, account.accountId);
    const target = this.pickTargetMessage(thread, replyToExternalId);
    if (!target) return null;
    const headers = target.payload?.headers;
    const subjHeader = getHeader(headers, "Subject");
    return {
      headers,
      subject: subjHeader ? ensureReplySubject(subjHeader) : null,
      inReplyTo: getHeader(headers, "Message-ID"),
      references: getHeader(headers, "References"),
      isHidden: (target.labelIds ?? []).some((label) => HIDING_LABELS.includes(label)),
    };
  }

  private replyRecipients(account: ResolvedGmailAccount, headers: ReplyContext["headers"]): string[] {
    const externalSenders = replySenders(account, headers).map(({ email }) => email);
    if (externalSenders.length > 0) {
      return externalSenders;
    }
    const selfEmail = normalizeEmail(account.email);
    const toRecipients = parseAddressEmails(getHeader(headers, "To")).filter(
      (addr) => addr !== selfEmail,
    );
    return toRecipients.length > 0 ? toRecipients
      : parseAddressEmails(getHeader(headers, "Reply-To") ?? getHeader(headers, "From"));
  }

  private async loadSendAttachments(
    attachments: AdapterSendRequest["attachments"],
  ): Promise<Rfc2822AttachmentInput[] | string> {
    const out: Rfc2822AttachmentInput[] = [];
    for (const att of attachments ?? []) {
      let bytesBase64 = att.bytesBase64;
      if (!bytesBase64 && att.localPath) {
        try {
          const buf = await fs.readFile(att.localPath);
          bytesBase64 = buf.toString("base64");
        } catch (err) {
          return `Failed to read attachment ${att.name}: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      if (!bytesBase64) {
        return `Attachment ${att.name} has neither bytesBase64 nor localPath`;
      }
      out.push({ name: att.name, mime: att.mime, bytesBase64 });
    }
    return out;
  }

  private async createDraft(
    account: ResolvedGmailAccount,
    rawRfc2822: string,
    threadId: string | undefined,
    hasFiles: boolean,
  ): Promise<string> {
    const draft = await this.requestJson<GmailDraftResponse>(account, "/users/me/drafts", hasFiles
      ? { method: "POST", upload: buildUploadBody({ message: { ...(threadId && { threadId }) } }, rawRfc2822) }
      : { method: "POST", body: { message: { raw: encodeBase64Url(rawRfc2822), ...(threadId && { threadId }) } } });
    if (!draft.id) {
      throw new GmailApiError(account.accountId, 200, "Gmail drafts.create returned no draft id");
    }
    if (draft.message?.threadId) {
      this.threadToAccount.set(draft.message.threadId, account.accountId);
    }
    return draft.id;
  }

  // WARNING: forwarded bodies/attachments bypass policy inspection; only drafts.create, never messages.send.
  private async stageForwardDraft(
    account: ResolvedGmailAccount,
    threadId: string,
    opts: {
      readonly to: readonly string[];
      readonly cc?: readonly string[];
      readonly note?: string | null;
      readonly subject?: string | null;
      readonly replyToExternalId?: string | null;
      readonly extraAttachments?: readonly Rfc2822AttachmentInput[];
    },
  ): Promise<string> {
    const thread = await this.requestJson<GmailThreadResource>(
      account,
      `/users/me/threads/${encodeURIComponent(threadId)}?format=full`,
    );
    this.threadToAccount.set(threadId, account.accountId);
    const target = this.pickTargetMessage(thread, opts.replyToExternalId);
    if (!target) {
      throw new Error(`Gmail thread ${threadId} has no message to forward`);
    }
    const headers = target.payload?.headers;
    const decoded = decodeGmailPayload(target.payload, target.id);

    const attachments: Rfc2822AttachmentInput[] = [];
    const omitted: string[] = [];
    for (const att of decoded.attachments) {
      if (!att.externalId) {
        omitted.push(att.name ?? "attachment");
        continue;
      }
      const downloaded = await this.downloadAttachment(att, account.accountId);
      attachments.push({
        name: downloaded.name,
        mime: downloaded.mime,
        bytesBase64: Buffer.from(downloaded.bytes).toString("base64"),
      });
    }
    attachments.push(...(opts.extraAttachments ?? []));

    const originalSubject = getHeader(headers, "Subject");
    const text = buildForwardedText({
      note: opts.note,
      from: getHeader(headers, "From"),
      date: getHeader(headers, "Date"),
      subject: originalSubject,
      to: getHeader(headers, "To"),
      cc: getHeader(headers, "Cc"),
      body: decoded.text,
      omittedAttachments: omitted,
    });
    const raw = buildRfc2822Message({
      from: account.email,
      to: opts.to,
      cc: opts.cc,
      subject: opts.subject?.trim() || ensureForwardSubject(originalSubject),
      inReplyTo: getHeader(headers, "Message-ID"),
      references: getHeader(headers, "References"),
      text,
      attachments,
      allowEmptyTo: true,
    });
    return this.createDraft(account, raw, threadId, attachments.length > 0);
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResult> {
    const cached = this.sentReceipts.get(req.clientRequestId);
    if (cached) {
      return cached;
    }

    if (!this.allowSends) {
      return {
        outcome: "failed_before_send",
        error: "gmail adapter sends are disabled (allowSends=false)",
      };
    }

    if (req.isGroup && !this.allowGroupSends) {
      return {
        outcome: "failed_before_send",
        error: "gmail adapter group sends are disabled (allowGroupSends=false)",
      };
    }

    const capErr = assertAdapterCapabilities(this.manifest.capabilities, {
      isGroup: req.isGroup,
      hasAttachments: Boolean(req.attachments && req.attachments.length > 0),
      voiceNote: req.voiceNote,
    });
    if (capErr) {
      return { outcome: "failed_before_send", error: capErr };
    }

    const mode = req.replyMode ?? "reply";
    if (mode !== "reply" && mode !== "reply_all" && mode !== "forward_draft") {
      return { outcome: "failed_before_send", error: `Unsupported Gmail replyMode: ${String(mode)}` };
    }
    if (req.excludeRecipients && req.excludeRecipients.length > 0 && mode !== "reply_all") {
      return {
        outcome: "failed_before_send",
        error: "excludeRecipients is only valid with replyMode=reply_all",
      };
    }

    const { expectedRecipient } = req;
    if (expectedRecipient !== undefined && (mode !== "reply" || req.cc?.length || !req.replyToExternalId)) {
      return {
        outcome: "failed_before_send",
        error: "A reply with an expected recipient must answer one named email, without copies",
      };
    }

    let target: ThreadTarget;
    try {
      target = this.resolveThreadTarget(req.accountId, req.externalThreadId);
    } catch (err) {
      return {
        outcome: "failed_before_send",
        error: err instanceof Error ? err.message : String(err),
      };
    }
    const { account } = target;
    const isNewConversation = target.threadId.includes("@");

    if (mode !== "reply" && isNewConversation) {
      return {
        outcome: "failed_before_send",
        error: `replyMode=${mode} requires an existing Gmail thread, got ${req.externalThreadId}`,
      };
    }

    const loaded = await this.loadSendAttachments(req.attachments);
    if (typeof loaded === "string") {
      return { outcome: "failed_before_send", error: loaded };
    }

    if (mode === "forward_draft") {
      try {
        const draftId = await this.stageForwardDraft(account, target.threadId, {
          to: [],
          cc: req.cc,
          note: req.text,
          subject: req.subject,
          replyToExternalId: req.replyToExternalId,
          extraAttachments: loaded,
        });
        const result: AdapterSendResult = {
          outcome: "sent",
          externalMessageId: draftId,
          ts: this.now(),
        };
        this.sentReceipts.set(req.clientRequestId, result);
        return result;
      } catch (err) {
        return {
          outcome: "failed_before_send",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    let toRecipients: string[] = [];
    let ccRecipients: readonly string[] | undefined = req.cc;
    let subject = req.subject ?? null;
    let inReplyTo: string | null = null;
    let references: string | null = null;
    let threadIdForSend: string | undefined;

    if (isNewConversation) {
      toRecipients = [normalizeEmail(target.threadId)];
    } else {
      threadIdForSend = target.threadId;
      try {
        const ctx = await this.loadReplyContext(account, target.threadId, req.replyToExternalId);
        if (expectedRecipient !== undefined && ctx?.isHidden) {
          return {
            outcome: "failed_before_send",
            error: "Not sent. The email this answers is a draft or in the trash or spam now",
          };
        }
        if (ctx) {
          if (mode === "reply_all") {
            const assembled = assembleReplyAllRecipients({
              selfEmail: account.email,
              from: getHeader(ctx.headers, "From"),
              replyTo: getHeader(ctx.headers, "Reply-To"),
              to: getHeader(ctx.headers, "To"),
              cc: getHeader(ctx.headers, "Cc"),
              extraCc: req.cc,
              exclude: req.excludeRecipients,
            });
            toRecipients = assembled.to;
            ccRecipients = assembled.cc;
          } else {
            toRecipients = this.replyRecipients(account, ctx.headers);
          }
          if (!subject && ctx.subject) {
            subject = ctx.subject;
          }
          inReplyTo = ctx.inReplyTo;
          references = ctx.references;
        }
      } catch (err) {
        return {
          outcome: "failed_before_send",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (toRecipients.length === 0) {
      return {
        outcome: "failed_before_send",
        error: `Could not resolve recipient for Gmail thread ${req.externalThreadId}`,
      };
    }

    // WARNING: This is the last check before the email leaves. The owner approved this one address and no other.
    if (expectedRecipient !== undefined && (isNewConversation || toRecipients.length !== 1 ||
        toRecipients[0] !== normalizeEmail(expectedRecipient))) {
      return {
        outcome: "failed_before_send",
        error: `Not sent. The reply would go to ${toRecipients.join(", ")}, and the expected recipient was ${expectedRecipient || "empty"}`,
      };
    }

    let rawRfc2822: string;
    try {
      rawRfc2822 = buildRfc2822Message({
        from: account.email,
        to: toRecipients,
        cc: ccRecipients,
        subject: subject ?? "(no subject)",
        inReplyTo,
        references,
        text: req.text,
        attachments: loaded,
      });
    } catch (err) {
      return {
        outcome: "failed_before_send",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const metadata = { ...(threadIdForSend && { threadId: threadIdForSend }) };
    try {
      const sent = await this.requestJson<{ readonly id?: string; readonly threadId?: string }>(
        account,
        "/users/me/messages/send",
        loaded.length > 0
          ? { method: "POST", upload: buildUploadBody(metadata, rawRfc2822) }
          : { method: "POST", body: { raw: encodeBase64Url(rawRfc2822), ...metadata } },
      );
      if (sent.threadId) {
        this.threadToAccount.set(sent.threadId, account.accountId);
      }
      const result: AdapterSendResult = {
        outcome: "sent",
        externalMessageId: sent.id ?? null,
        ts: this.now(),
        ...(isNewConversation && sent.threadId && {
          externalThreadId: sent.threadId, recipientIds: [...toRecipients, ...(ccRecipients ?? [])],
        }),
      };
      this.sentReceipts.set(req.clientRequestId, result);
      return result;
    } catch (err) {
      if (err instanceof GmailAuthError) {
        return { outcome: "failed_before_send", error: err.message };
      }
      if (err instanceof GmailApiError && err.status >= 400 && err.status < 500) {
        return { outcome: "failed_before_send", error: err.message };
      }
      return {
        outcome: "uncertain",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async modifyThread(
    account: ResolvedGmailAccount,
    threadId: string,
    body: { addLabelIds?: string[]; removeLabelIds?: string[] },
  ): Promise<void> {
    await this.requestJson(account, `/users/me/threads/${encodeURIComponent(threadId)}/modify`, {
      method: "POST",
      body,
    });
  }

  private async findLabel(
    account: ResolvedGmailAccount,
    label: string,
  ): Promise<GmailLabelResource | undefined> {
    const resp = await this.requestJson<GmailLabelListResponse>(account, "/users/me/labels");
    const wanted = label.toLowerCase();
    const labels = resp.labels ?? [];
    return (
      labels.find((l) => l.id === label) ??
      labels.find((l) => (l.name ?? "").toLowerCase() === wanted) ??
      labels.find((l) => l.id.toLowerCase() === wanted)
    );
  }

  async performThreadAction(req: AdapterThreadActionRequest): Promise<GmailThreadActionResult> {
    const { account, threadId } = this.resolveThreadTarget(req.accountId, req.externalThreadId);
    if (threadId.includes("@")) {
      throw new Error(`Gmail thread actions require a Gmail thread id, got ${req.externalThreadId}`);
    }
    const replyToExternalId = req.replyToExternalId ?? req.replyToId ?? null;
    const base = { action: req.action, threadId } as const;

    switch (req.action) {
      case "archive":
        await this.modifyThread(account, threadId, { removeLabelIds: ["INBOX"] });
        return { ...base, ok: true, applied: { removeLabelIds: ["INBOX"] } };

      case "trash":
        await this.requestJson(account, `/users/me/threads/${encodeURIComponent(threadId)}/trash`, {
          method: "POST",
        });
        return { ...base, ok: true, applied: { trashed: true } };

      case "mark_unread":
        await this.modifyThread(account, threadId, { addLabelIds: ["UNREAD"] });
        return { ...base, ok: true, applied: { addLabelIds: ["UNREAD"] } };

      case "add_label":
      case "remove_label": {
        const label = req.label?.trim();
        if (!label) {
          throw new Error(`Gmail ${req.action} requires a non-empty label`);
        }
        let found = await this.findLabel(account, label);
        let created = false;
        if (!found && req.action === "add_label") {
          found = await this.requestJson<GmailLabelResource>(account, "/users/me/labels", {
            method: "POST",
            body: { name: label, labelListVisibility: "labelShow", messageListVisibility: "show" },
          });
          if (!found?.id) {
            throw new GmailApiError(account.accountId, 200, `Gmail labels.create returned no id for ${label}`);
          }
          created = true;
        }
        if (!found) {
          return { ...base, ok: false, applied: { label, labelId: null, error: "label_not_found" } };
        }
        const change =
          req.action === "add_label" ? { addLabelIds: [found.id] } : { removeLabelIds: [found.id] };
        await this.modifyThread(account, threadId, change);
        return { ...base, ok: true, applied: { label, labelId: found.id, created, ...change } };
      }

      case "save_native_draft": {
        const text = req.text ?? "";
        if (!text.trim()) {
          throw new Error("Gmail save_native_draft requires non-empty text");
        }
        const ctx = await this.loadReplyContext(account, threadId, replyToExternalId);
        const to = req.to && req.to.length > 0 ? req.to : ctx ? this.replyRecipients(account, ctx.headers) : [];
        const raw = buildRfc2822Message({
          from: account.email,
          to,
          subject: req.subject?.trim() || ctx?.subject || "(no subject)",
          inReplyTo: ctx?.inReplyTo ?? null,
          references: ctx?.references ?? null,
          text,
          allowEmptyTo: true,
        });
        const externalDraftId = await this.createDraft(account, raw, threadId, false);
        return { ...base, ok: true, externalDraftId, applied: { to } };
      }

      case "forward_draft": {
        const to = req.to ?? [];
        const externalDraftId = await this.stageForwardDraft(account, threadId, {
          to,
          note: req.text,
          subject: req.subject,
          replyToExternalId,
        });
        return { ...base, ok: true, externalDraftId, applied: { to } };
      }

      case "resolve":
      case "set_status":
        throw new Error("Gmail does not support conversation status changes");
      default: {
        const unknownAction: never = req.action;
        throw new Error(`Unsupported Gmail thread action: ${String(unknownAction)}`);
      }
    }
  }

  async handleWebhook(req: AdapterWebhookRequest): Promise<InboundEvent[]> {
    if (req.channel !== "gmail") return [];
    const notification = decodePubSubPush(req.body);
    if (!notification) return [];
    const email = normalizeEmail(notification.emailAddress);
    const account = this.accounts.find((a) => a.email === email);
    if (!account) return [];

    const previous = this.webhookQueues.get(account.accountId) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(() => this.syncFromPush(account, notification.historyId));
    this.webhookQueues.set(account.accountId, run);
    try {
      return await run;
    } finally {
      if (this.webhookQueues.get(account.accountId) === run) {
        this.webhookQueues.delete(account.accountId);
      }
    }
  }

  private async syncFromPush(
    account: ResolvedGmailAccount,
    notifiedHistoryId: string | null,
  ): Promise<InboundEvent[]> {
    const stored = this.historyCursors.get(account.accountId);
    if (stored && notifiedHistoryId && compareHistoryIds(stored, notifiedHistoryId) === stored) {
      return [];
    }
    const cursorAccounts = Object.fromEntries(this.historyCursors);
    const events: InboundEvent[] = [];
    const source = stored
      ? this.syncAccountIncremental(account, stored, cursorAccounts)
      : this.syncAccountInitial(account, cursorAccounts);
    for await (const ev of source) {
      events.push(ev);
    }
    this.syncCursor = this.serializeCursor(cursorAccounts);
    return events;
  }

  async markRead(externalThreadId: string, accountId: string): Promise<void> {
    const account = this.resolveAccount(accountId);
    await this.requestJson(
      account,
      `/users/me/threads/${encodeURIComponent(externalThreadId)}/modify`,
      {
        method: "POST",
        body: { removeLabelIds: ["UNREAD"] },
      },
    );
  }

  async downloadAttachment(
    attachment: Pick<CommsAttachment, "id" | "externalId" | "name" | "mime">,
    accountId: string,
  ): Promise<AttachmentDownloadResult> {
    const account = this.resolveAccount(accountId);
    const ref = attachment.externalId ?? "";
    const colonIdx = ref.indexOf(":");
    if (colonIdx <= 0 || colonIdx === ref.length - 1) {
      throw new Error(
        `Invalid Gmail attachment externalId (expected "<messageId>:<attachmentId>"): ${ref}`,
      );
    }
    const messageId = ref.slice(0, colonIdx);
    const attachmentId = ref.slice(colonIdx + 1);
    const messagePath = `/users/me/messages/${encodeURIComponent(messageId)}`;
    const resp = attachmentId.startsWith(INLINE_PART_REF)
      ? findGmailPart(
          (await this.requestJson<GmailMessageResource>(account, `${messagePath}?format=full`)).payload,
          attachmentId.slice(INLINE_PART_REF.length),
        )?.body ?? {}
      : await this.requestJson<{ readonly data?: string }>(
          account, `${messagePath}/attachments/${encodeURIComponent(attachmentId)}`);
    if (!resp.data) {
      throw new Error(`Gmail attachment ${ref} returned empty data`);
    }
    return {
      mime: attachment.mime ?? "application/octet-stream",
      name: attachment.name ?? "attachment",
      bytes: new Uint8Array(decodeBase64Url(resp.data)),
    };
  }
}
