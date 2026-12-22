import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { HubError } from "../errors.ts";

// The CLI loads this module directly, so keep it to Node stdlib and `errors.ts`.

export const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const GMAIL_PROFILE_ENDPOINT = "https://gmail.googleapis.com/gmail/v1/users/me/profile";
export const GOOGLE_CREDS_FILE_ENV = "COMMS_HUB_GOOGLE_CREDS_FILE";
export const GOOGLE_CREDS_FILE_NAME = "google-credentials.json";
export const PENDING_AUTH_TTL_MS = 10 * 60_000;

const MAX_PENDING_AUTHS = 100;
const REQUEST_TIMEOUT_MS = 20_000;
const SCOPE_PREFIX = "https://www.googleapis.com/auth/";

const GMAIL_SCOPES = [
  `${SCOPE_PREFIX}gmail.modify`,
  `${SCOPE_PREFIX}gmail.settings.basic`,
] as const;
const GMAIL_CALENDAR_SCOPES = [...GMAIL_SCOPES, `${SCOPE_PREFIX}calendar`] as const;

/** Any one of these lets the hub read full messages, which every sync needs. */
const MAILBOX_READ_SCOPES: readonly string[] = [
  `${SCOPE_PREFIX}gmail.modify`,
  `${SCOPE_PREFIX}gmail.readonly`,
  "https://mail.google.com/",
];

export type GoogleScopePresetId = "gmail-only" | "gmail-calendar" | "workspace-full" | "custom";

export interface GoogleScopePreset {
  readonly id: GoogleScopePresetId;
  readonly label: string;
  readonly scopes: readonly string[];
  readonly recommended: boolean;
  readonly note?: string;
}

export const DEFAULT_GOOGLE_PRESET: GoogleScopePresetId = "gmail-calendar";

export const GOOGLE_SCOPE_PRESETS: readonly GoogleScopePreset[] = [
  {
    id: "gmail-only",
    label: "Gmail only (read, send, archive, labels)",
    scopes: GMAIL_SCOPES,
    recommended: false,
  },
  {
    id: "gmail-calendar",
    label: "Gmail + Calendar (recommended; avoids Workspace RAPT re-auth expiry)",
    scopes: GMAIL_CALENDAR_SCOPES,
    recommended: true,
  },
  {
    id: "workspace-full",
    label: "Gmail, Calendar, Tasks and read-only Drive, Docs, Sheets and Slides",
    scopes: [
      ...GMAIL_CALENDAR_SCOPES,
      `${SCOPE_PREFIX}drive.readonly`,
      `${SCOPE_PREFIX}documents.readonly`,
      `${SCOPE_PREFIX}spreadsheets.readonly`,
      `${SCOPE_PREFIX}presentations.readonly`,
      `${SCOPE_PREFIX}tasks`,
    ],
    recommended: false,
    note: "Google Workspace admins with a reauthentication (RAPT) policy may make you sign in again periodically.",
  },
  {
    id: "custom",
    label: "Custom scope list",
    scopes: [],
    recommended: false,
    note: "Must include gmail.modify, gmail.readonly or https://mail.google.com/.",
  },
];

export interface GoogleOAuthClient {
  readonly clientId: string;
  readonly clientSecret?: string;
}

/** A row of the managed credentials file. Holds secrets: never put one in an API response. */
export interface ManagedGoogleAccount extends GoogleOAuthClient {
  readonly accountId: string;
  readonly email: string;
  readonly refreshToken: string;
  readonly scopes: readonly string[];
  readonly preset: GoogleScopePresetId;
  readonly updatedAt: number;
}

/** A Gmail account declared in the hub config file. */
export interface ConfiguredGoogleAccount {
  readonly accountId: string;
  readonly email: string;
}

export interface GmailAccountRuntimeStatus {
  readonly status: string;
  readonly lastError: string | null;
}

/** The part of `GmailAdapter` used for hot reload. Core never imports the adapter package. */
export interface HotReloadableGmailAdapter {
  upsertAccount(cfg: {
    readonly accountId: string;
    readonly email: string;
    readonly clientId: string;
    readonly clientSecret?: string;
    readonly refreshToken: string;
  }): unknown;
  removeAccount(accountIdOrEmail: string): boolean;
  getAccountStatus?(accountIdOrEmail: string): GmailAccountRuntimeStatus | null;
}

export interface StartGoogleAuthInput {
  readonly preset?: string;
  readonly scopes?: readonly string[];
  readonly emailHint?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly redirectUri: string;
}

export interface StartGoogleAuthResult {
  readonly authUrl: string;
  readonly state: string;
  readonly redirectUri: string;
  readonly preset: GoogleScopePresetId;
  readonly scopes: readonly string[];
  readonly expiresAt: number;
}

export interface GoogleCallbackInput {
  readonly code?: string | null;
  readonly state?: string | null;
  readonly error?: string | null;
}

export interface ConnectedGoogleAccount {
  readonly accountId: string;
  readonly email: string;
  readonly scopes: readonly string[];
  readonly preset: GoogleScopePresetId;
  readonly updatedAt: number;
  /** False when no Gmail adapter is running here, so the account only loads on the next hub start. */
  readonly hotReloaded: boolean;
}

export interface GoogleAccountStatus {
  readonly accountId: string;
  readonly email: string;
  /** Adapter state such as `connected` or `degraded`, or `not_loaded` when no adapter runs it. */
  readonly status: string;
  readonly lastError: string | null;
  readonly scopes: readonly string[];
  readonly preset: GoogleScopePresetId | null;
  readonly updatedAt: number | null;
  readonly source: "managed" | "config";
}

export interface GoogleAuthStatus {
  readonly configuredClient: boolean;
  readonly defaultPreset: GoogleScopePresetId;
  readonly presets: readonly GoogleScopePreset[];
  readonly accounts: readonly GoogleAccountStatus[];
  /** Set when the managed credentials file exists but cannot be read. */
  readonly credentialsError: string | null;
}

export interface DisconnectGoogleAccountResult {
  readonly accountId: string;
  readonly email: string;
  readonly hotRemoved: boolean;
  /** True when the config file also declares the mailbox, so it comes back on the next start. */
  readonly remainsInConfig: boolean;
}

interface PendingAuth {
  readonly codeVerifier: string;
  readonly client: GoogleOAuthClient;
  readonly redirectUri: string;
  readonly preset: GoogleScopePresetId;
  readonly scopes: readonly string[];
  readonly expiresAt: number;
}

interface GoogleTokenResponse {
  readonly access_token?: string;
  readonly refresh_token?: string;
  readonly scope?: string;
}

function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Replaces `target` in one step with owner-only permissions, following an existing symlink. */
export function writePrivateFile(target: string, content: string): void {
  const path = existsSync(target) ? realpathSync(target) : target;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function isManagedAccount(value: unknown): value is ManagedGoogleAccount {
  if (!value || typeof value !== "object") return false;
  const rec = value as Readonly<Record<string, unknown>>;
  return (
    ["accountId", "email", "clientId", "refreshToken"].every(
      (key) => typeof rec[key] === "string" && rec[key] !== "",
    ) &&
    (rec.clientSecret === undefined || typeof rec.clientSecret === "string") &&
    Array.isArray(rec.scopes) &&
    rec.scopes.every((scope) => typeof scope === "string") &&
    GOOGLE_SCOPE_PRESETS.some((preset) => preset.id === rec.preset) &&
    typeof rec.updatedAt === "number"
  );
}

/**
 * Where managed Google credentials live: the env override, else next to the hub database.
 * Null for an in-memory hub, which keeps credentials in memory too.
 */
export function resolveGoogleCredsFile(
  env: Readonly<Record<string, string | undefined>>,
  dbPath: string,
): string | null {
  const explicit = env[GOOGLE_CREDS_FILE_ENV]?.trim();
  if (explicit) return explicit;
  return dbPath === ":memory:" ? null : join(dirname(dbPath), GOOGLE_CREDS_FILE_NAME);
}

export class GoogleCredentialStore {
  readonly filePath: string | null;
  private memory: readonly ManagedGoogleAccount[] = [];

  constructor(filePath: string | null) {
    this.filePath = filePath;
  }

  /** Throws on a damaged file, so a later write can never silently drop accounts. */
  list(): readonly ManagedGoogleAccount[] {
    if (this.filePath === null) return this.memory;
    if (!existsSync(this.filePath)) return [];
    let accounts: unknown;
    try {
      accounts = (JSON.parse(readFileSync(this.filePath, "utf8")) as { accounts?: unknown } | null)
        ?.accounts;
    } catch {
      accounts = undefined;
    }
    if (!Array.isArray(accounts) || !accounts.every(isManagedAccount)) {
      throw new HubError(
        500,
        "google_credentials_unreadable",
        "The managed Google credentials file cannot be read. Fix or remove it, then connect again.",
      );
    }
    return accounts;
  }

  upsert(account: ManagedGoogleAccount): void {
    this.save([...this.list().filter((a) => a.email !== account.email), account]);
  }

  remove(email: string): void {
    this.save(this.list().filter((a) => a.email !== email));
  }

  private save(accounts: readonly ManagedGoogleAccount[]): void {
    if (this.filePath === null) {
      this.memory = accounts;
      return;
    }
    writePrivateFile(this.filePath, `${JSON.stringify({ version: 1, accounts }, null, 2)}\n`);
  }
}

function badRequest(code: string, message: string): HubError {
  return new HubError(400, code, message);
}

function normalizeScopes(raw: readonly string[]): string[] {
  const scopes = raw
    .map((scope) => scope.trim())
    .filter(Boolean)
    .map((scope) =>
      scope.includes("/") || ["openid", "email", "profile"].includes(scope)
        ? scope
        : `${SCOPE_PREFIX}${scope}`,
    );
  for (const scope of scopes) {
    if (!/^(?:openid|email|profile|https:\/\/[a-z0-9.-]+\/[\w./-]*)$/i.test(scope)) {
      throw badRequest("invalid_scopes", `Not a Google OAuth scope: ${scope.slice(0, 120)}`);
    }
  }
  return [...new Set(scopes)];
}

function canReadMailbox(scopes: readonly string[]): boolean {
  return scopes.some((scope) => MAILBOX_READ_SCOPES.includes(scope));
}

export function resolveGoogleScopes(
  presetId?: string,
  requested: readonly string[] = [],
): { readonly preset: GoogleScopePresetId; readonly scopes: readonly string[] } {
  const custom = normalizeScopes(requested);
  const id = presetId?.trim() || (custom.length > 0 ? "custom" : DEFAULT_GOOGLE_PRESET);
  const preset = GOOGLE_SCOPE_PRESETS.find((item) => item.id === id);
  if (!preset) {
    throw badRequest(
      "invalid_preset",
      `Unknown preset "${id.slice(0, 60)}". Use one of: ${GOOGLE_SCOPE_PRESETS.map((p) => p.id).join(", ")}`,
    );
  }
  if (preset.id !== "custom") {
    const same =
      custom.length === preset.scopes.length && custom.every((s) => preset.scopes.includes(s));
    if (custom.length > 0 && !same) {
      throw badRequest("invalid_scopes", `Preset "${preset.id}" has fixed scopes. Use preset "custom" to choose your own.`);
    }
    return { preset: preset.id, scopes: preset.scopes };
  }
  if (!canReadMailbox(custom)) {
    throw badRequest(
      "invalid_scopes",
      "Custom scopes must include gmail.modify, gmail.readonly or https://mail.google.com/ so the hub can read the mailbox",
    );
  }
  return { preset: "custom", scopes: custom };
}

function validateRedirectUri(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw badRequest("invalid_redirect_uri", "redirectUri must be an absolute URL");
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw badRequest(
      "invalid_redirect_uri",
      "Google only redirects to https:// or loopback http:// addresses. Set COMMS_HUB_GOOGLE_REDIRECT_URI to the hub's public https callback URL.",
    );
  }
  if (url.username || url.password || url.hash) {
    throw badRequest("invalid_redirect_uri", "redirectUri must not contain credentials or a fragment");
  }
  return raw;
}

/** Google's `error` codes are safe to show. Anything else could carry arbitrary text. */
function safeErrorCode(raw: unknown): string {
  return typeof raw === "string" && /^[a-z0-9_]{1,64}$/i.test(raw) ? raw : "unknown_error";
}

export interface GoogleOAuthManagerOptions {
  readonly store: GoogleCredentialStore;
  /** Used when `startAuth` gets no client of its own. */
  readonly defaultClient?: GoogleOAuthClient;
  readonly configAccounts?: readonly ConfiguredGoogleAccount[];
  readonly getAdapter?: () => HotReloadableGmailAdapter | undefined;
  /** Runs after the live adapter took new credentials, e.g. to sync right away. */
  readonly onAccountLoaded?: () => void;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

export class GoogleOAuthManager {
  private readonly store: GoogleCredentialStore;
  private readonly defaultClient?: GoogleOAuthClient;
  private readonly configAccounts: readonly ConfiguredGoogleAccount[];
  private readonly getAdapter: () => HotReloadableGmailAdapter | undefined;
  private readonly onAccountLoaded?: () => void;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingAuth>();

  constructor(opts: GoogleOAuthManagerOptions) {
    this.store = opts.store;
    this.defaultClient = opts.defaultClient;
    this.configAccounts = (opts.configAccounts ?? []).map((a) => ({
      accountId: a.accountId,
      email: normalizeEmail(a.email),
    }));
    this.getAdapter = opts.getAdapter ?? (() => undefined);
    this.onAccountLoaded = opts.onAccountLoaded;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  startAuth(input: StartGoogleAuthInput): StartGoogleAuthResult {
    const { preset, scopes } = resolveGoogleScopes(input.preset, input.scopes);
    const redirectUri = validateRedirectUri(input.redirectUri);
    const clientId = input.clientId?.trim();
    // Never pair a caller's client id with the default client's secret.
    const client: GoogleOAuthClient | undefined = clientId
      ? { clientId, clientSecret: input.clientSecret?.trim() || undefined }
      : this.defaultClient;
    if (!client) {
      throw badRequest(
        "google_client_missing",
        "No Google OAuth client is set. Pass a client id and secret, or set COMMS_HUB_GOOGLE_CLIENT_ID and COMMS_HUB_GOOGLE_CLIENT_SECRET.",
      );
    }

    const nowMs = this.now();
    for (const [key, item] of this.pending) {
      if (item.expiresAt <= nowMs || this.pending.size >= MAX_PENDING_AUTHS) this.pending.delete(key);
    }

    const state = randomBytes(32).toString("base64url");
    const codeVerifier = randomBytes(48).toString("base64url");
    const expiresAt = nowMs + PENDING_AUTH_TTL_MS;
    this.pending.set(state, { codeVerifier, client, redirectUri, preset, scopes, expiresAt });

    const url = new URL(GOOGLE_AUTH_ENDPOINT);
    url.search = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: scopes.join(" "),
      state,
      code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      ...(input.emailHint?.trim() ? { login_hint: input.emailHint.trim() } : {}),
    }).toString();

    return { authUrl: url.toString(), state, redirectUri, preset, scopes, expiresAt };
  }

  async completeCallback(input: GoogleCallbackInput): Promise<ConnectedGoogleAccount> {
    const pending = input.state ? this.pending.get(input.state) : undefined;
    if (input.state) this.pending.delete(input.state);
    if (!pending || pending.expiresAt <= this.now()) {
      throw badRequest(
        "invalid_state",
        "This sign-in link is unknown, expired or already used. Start again.",
      );
    }
    if (input.error) {
      const code = safeErrorCode(input.error);
      throw badRequest(
        "google_auth_denied",
        code === "access_denied" ? "Google access was not granted" : `Google returned an error: ${code}`,
      );
    }
    if (!input.code) {
      throw badRequest("missing_code", "Google did not return an authorization code");
    }

    const { client } = pending;
    const token = await this.requestToken(client, {
      grant_type: "authorization_code",
      code: input.code,
      code_verifier: pending.codeVerifier,
      redirect_uri: pending.redirectUri,
    });
    const scopes = token.scope ? token.scope.split(/\s+/).filter(Boolean) : pending.scopes;
    if (!canReadMailbox(scopes)) {
      throw badRequest(
        "gmail_scope_missing",
        "Gmail access was left unticked on the Google consent screen. Start again and allow it.",
      );
    }
    if (!token.refresh_token) {
      throw new HubError(
        502,
        "google_refresh_token_missing",
        "Google did not return a refresh token. Remove the app at myaccount.google.com/permissions, then start again.",
      );
    }

    const email = await this.fetchProfileEmail(token.access_token);
    await this.requestToken(client, {
      grant_type: "refresh_token",
      refresh_token: token.refresh_token,
    });

    const accountId = this.managedAccounts().find((a) => a.email === email)?.accountId ?? email;
    const account = this.withConfigAccountId({
      accountId,
      email,
      ...client,
      refreshToken: token.refresh_token,
      scopes,
      preset: pending.preset,
      updatedAt: this.now(),
    });
    this.store.upsert(account);

    const hotReloaded = this.loadIntoAdapter(account);
    if (hotReloaded) this.onAccountLoaded?.();
    return {
      accountId: account.accountId,
      email,
      scopes,
      preset: account.preset,
      updatedAt: account.updatedAt,
      hotReloaded,
    };
  }

  /** Hands every managed account to the running adapter. Call once at hub start. */
  loadManagedAccounts(): readonly string[] {
    return this.managedAccounts()
      .filter((account) => this.loadIntoAdapter(account))
      .map((account) => account.email);
  }

  listStatus(): GoogleAuthStatus {
    let managed: readonly ManagedGoogleAccount[] = [];
    let credentialsError: string | null = null;
    try {
      managed = this.managedAccounts();
    } catch (err) {
      credentialsError = err instanceof HubError ? err.message : "Managed Google credentials cannot be read";
    }
    const adapter = this.getAdapter();
    const runtime = (accountId: string) => {
      const live = adapter?.getAccountStatus?.(accountId);
      return { status: live?.status ?? "not_loaded", lastError: live?.lastError ?? null };
    };
    const accounts: GoogleAccountStatus[] = managed.map((a) => ({
      accountId: a.accountId,
      email: a.email,
      ...runtime(a.accountId),
      scopes: a.scopes,
      preset: a.preset,
      updatedAt: a.updatedAt,
      source: "managed",
    }));
    for (const a of this.configAccounts) {
      if (managed.some((m) => m.email === a.email)) continue;
      accounts.push({
        accountId: a.accountId,
        email: a.email,
        ...runtime(a.accountId),
        scopes: [],
        preset: null,
        updatedAt: null,
        source: "config",
      });
    }
    return {
      configuredClient: this.defaultClient !== undefined,
      defaultPreset: DEFAULT_GOOGLE_PRESET,
      presets: GOOGLE_SCOPE_PRESETS,
      accounts,
      credentialsError,
    };
  }

  disconnectAccount(emailOrAccountId: string): DisconnectGoogleAccountResult {
    const accounts = this.managedAccounts();
    const account =
      accounts.find((a) => a.accountId === emailOrAccountId) ??
      accounts.find((a) => a.email === normalizeEmail(emailOrAccountId));
    const inConfig = this.configAccounts.some(
      (a) => a.accountId === emailOrAccountId || a.email === normalizeEmail(account?.email ?? emailOrAccountId),
    );
    if (!account) {
      throw inConfig
        ? new HubError(
            409,
            "google_account_in_config",
            "This account comes from the hub config file. Remove it from channels.gmail.accounts and restart the hub.",
          )
        : new HubError(404, "google_account_not_found", "No connected Google account matches");
    }
    this.store.remove(account.email);
    const hotRemoved = this.getAdapter()?.removeAccount(account.accountId) ?? false;
    return { accountId: account.accountId, email: account.email, hotRemoved, remainsInConfig: inConfig };
  }

  private managedAccounts(): readonly ManagedGoogleAccount[] {
    return this.store.list().map((account) => this.withConfigAccountId(account));
  }

  /**
   * Stored threads point at an accountId, so a mailbox the config file names keeps that id
   * even when the CLI, which does not read the config's accounts, saved the credentials.
   */
  private withConfigAccountId(account: ManagedGoogleAccount): ManagedGoogleAccount {
    const configured = this.configAccounts.find((a) => a.email === account.email);
    return configured ? { ...account, accountId: configured.accountId } : account;
  }

  private loadIntoAdapter(account: ManagedGoogleAccount): boolean {
    const adapter = this.getAdapter();
    if (!adapter) return false;
    adapter.upsertAccount({
      accountId: account.accountId,
      email: account.email,
      clientId: account.clientId,
      clientSecret: account.clientSecret,
      refreshToken: account.refreshToken,
    });
    return true;
  }

  private async request(url: string, init: RequestInit): Promise<{ res: Response; body: Readonly<Record<string, unknown>> }> {
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      text = await res.text();
    } catch {
      throw new HubError(502, "google_unreachable", "Could not reach Google. Try again.");
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object") return { res, body: parsed as Record<string, unknown> };
    } catch {
      // A non-JSON body is handled by the callers' status and field checks.
    }
    return { res, body: {} };
  }

  private async requestToken(
    client: GoogleOAuthClient,
    params: Readonly<Record<string, string>>,
  ): Promise<GoogleTokenResponse & { readonly access_token: string }> {
    const { res, body } = await this.request(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        ...params,
        client_id: client.clientId,
        ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
      }).toString(),
    });
    const token = body as GoogleTokenResponse;
    if (!res.ok || typeof token.access_token !== "string" || !token.access_token) {
      const step = params.grant_type === "refresh_token" ? "refresh token check" : "code exchange";
      throw new HubError(
        502,
        "google_token_failed",
        `Google rejected the ${step} (HTTP ${res.status}, ${safeErrorCode(body.error)})`,
      );
    }
    return { ...token, access_token: token.access_token };
  }

  private async fetchProfileEmail(accessToken: string): Promise<string> {
    const { res, body } = await this.request(GMAIL_PROFILE_ENDPOINT, {
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
    });
    const email = typeof body.emailAddress === "string" ? normalizeEmail(body.emailAddress) : "";
    if (!res.ok || !email) {
      throw new HubError(
        502,
        "gmail_profile_failed",
        `Gmail rejected the new sign-in (HTTP ${res.status}). Check that the Gmail API is enabled in your Google Cloud project.`,
      );
    }
    return email;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

export interface GoogleAuthPage {
  readonly html: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Self-contained result page. Tells the window that opened it (the dashboard) how it went. */
export function renderGoogleAuthPage(
  result: { readonly ok: true; readonly email: string; readonly note?: string } | { readonly ok: false; readonly message: string },
): GoogleAuthPage {
  const nonce = randomBytes(16).toString("base64");
  const payload = result.ok
    ? { type: "comms-hub:google-auth", ok: true, email: result.email }
    : { type: "comms-hub:google-auth", ok: false, error: result.message };
  const title = result.ok ? "Google account connected" : "Google sign-in failed";
  const detail = result.ok
    ? `${result.email} is connected. ${result.note ?? ""} You can close this window.`.replace(/\s+/g, " ")
    : result.message;
  const script =
    `window.opener?.postMessage(${JSON.stringify(payload).replace(/</g, "\\u003c")}, "*");` +
    (result.ok ? "if (window.opener) setTimeout(() => window.close(), 1500);" : "");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style nonce="${nonce}">
:root { color-scheme: light dark; }
body { font: 16px/1.5 system-ui, sans-serif; display: grid; place-items: center; min-height: 100vh; margin: 0; }
main { max-width: 26rem; padding: 2rem; }
h1 { font-size: 1.25rem; margin: 0 0 .5rem; }
p { margin: 0; overflow-wrap: anywhere; }
</style>
</head>
<body>
<main><h1>${title}</h1><p>${escapeHtml(detail)}</p></main>
<script nonce="${nonce}">${script}</script>
</body>
</html>
`;
  return {
    html,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-length": String(Buffer.byteLength(html)),
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  };
}
