import type { IncomingMessage, ServerResponse } from "node:http";
import type { AdapterHealth } from "@comms-hub/contracts";
import {
  GoogleCredentialStore,
  GoogleOAuthManager,
  renderGoogleAuthPage,
  resolveGoogleCredsFile,
  type ConfiguredGoogleAccount,
  type GoogleOAuthClient,
  type HotReloadableGmailAdapter,
} from "../auth/googleOAuth.ts";
import type { CommsHubConfig } from "../config.ts";
import { HubError } from "../errors.ts";
import type { CommsHub } from "../supervisor/hub.ts";

export const GOOGLE_CALLBACK_PATH = "/api/auth/google/callback";

type Env = Readonly<Record<string, string | undefined>>;

export type ChannelSetupKind = "oauth-google" | "matrix" | "token" | "mac-edge" | "bridge";

export interface ChannelCatalogEntry {
  readonly id: string;
  readonly displayName: string;
  readonly category: "email" | "chat" | "work" | "connector";
  readonly enabled: boolean;
  readonly connected: boolean;
  readonly setupKind: ChannelSetupKind;
  readonly setup: string;
  /** Configured channels this entry covers. A connector such as `matrix` can carry several. */
  readonly channels: readonly string[];
}

export interface ChannelCatalogResponse {
  readonly channels: readonly ChannelCatalogEntry[];
}

type CatalogDefinition = Pick<
  ChannelCatalogEntry,
  "id" | "displayName" | "category" | "setupKind" | "setup"
>;

const BUILT_IN_CHANNELS: readonly CatalogDefinition[] = [
  {
    id: "gmail",
    displayName: "Gmail",
    category: "email",
    setupKind: "oauth-google",
    setup:
      'Set channels.gmail.enabled to true and list your address in channels.gmail.accounts, e.g. [{ "email": "you@example.com" }]. Restart the hub, then connect Google here or run "comms-hub auth google".',
  },
  {
    id: "whatsapp",
    displayName: "WhatsApp",
    category: "chat",
    setupKind: "matrix",
    setup:
      'Run a mautrix-whatsapp bridge and link your phone to it. Set channels.whatsapp.mode to "matrix" with homeserverUrl, accessTokenEnv and managementRoomEnv, then set enabled to true.',
  },
  {
    id: "slack",
    displayName: "Slack",
    category: "chat",
    setupKind: "bridge",
    setup:
      "Run the Slack session bridge. Set channels.slack.bridgeBaseUrl and apiKeyEnv, then set enabled to true.",
  },
  {
    id: "imessage",
    displayName: "iMessage",
    category: "chat",
    setupKind: "mac-edge",
    setup:
      'Set channels.imessage.enabled to true, then run "npm run edge:mac" on a Mac signed in to Messages, using the hub URL and COMMS_HUB_EDGE_TOKEN.',
  },
  {
    id: "upwork",
    displayName: "Upwork",
    category: "work",
    setupKind: "bridge",
    setup:
      "Set channels.upwork.bridgeCommand (or httpBaseUrl and apiKeyEnv) to your Upwork bridge, then set enabled to true.",
  },
];

const EXTRA_CHANNELS: readonly CatalogDefinition[] = [
  {
    id: "calls", displayName: "Calls", category: "work", setupKind: "bridge",
    setup: "Set channels.calls.jsonlPath or feedUrl, or use webhook mode. Calls are read-only.",
  },
  {
    id: "instantly", displayName: "Instantly", category: "email", setupKind: "token",
    setup: "Set INSTANTLY_API_KEY for one workspace and enable channels.instantly.",
  },
  {
    id: "telegram", displayName: "Telegram (experimental)", category: "chat", setupKind: "token",
    setup: "Set TELEGRAM_BOT_TOKEN for the Bot API or configure an HTTP bridge. Live use is unverified.",
  },
  {
    id: "gchat", displayName: "Google Chat", category: "chat", setupKind: "token",
    setup: "Set GCHAT_ACCESS_TOKEN and channels.gchat.selfUser to your Google Chat user resource name.",
  },
  {
    id: "chatwoot", displayName: "Chatwoot", category: "work", setupKind: "token",
    setup: "Set CHATWOOT_TOKEN and configure baseUrl and accountId under channels.chatwoot.",
  },
];

/** Generic connection modes. Any other channel id can use one through its `mode`. */
const CONNECTORS: readonly CatalogDefinition[] = [
  {
    id: "matrix",
    displayName: "Matrix bridge",
    category: "connector",
    setupKind: "matrix",
    setup:
      'For Instagram, Telegram, Signal and anything else a Matrix bridge supports. Add a channel with mode "matrix", homeserverUrl, accessTokenEnv and managementRoomEnv.',
  },
  {
    id: "http-bridge",
    displayName: "HTTP bridge",
    category: "connector",
    setupKind: "bridge",
    setup:
      'Wrap any messaging API in a small web service. Add a channel with mode "http-bridge", baseUrl and apiKeyEnv.',
  },
  {
    id: "webhook",
    displayName: "Webhook",
    category: "connector",
    setupKind: "token",
    setup:
      'For services that only push events to you. Add a channel with mode "webhook", set COMMS_HUB_WEBHOOK_SECRET, and POST events to /api/webhooks/<channel>.',
  },
  {
    id: "plugin",
    displayName: "JS/TS plugin",
    category: "connector",
    setupKind: "bridge",
    setup:
      'Write one module that exports createAdapter(). Add a channel with mode "plugin" and module set to its path.',
  },
];

export function buildChannelCatalog(
  config: CommsHubConfig,
  health: readonly Pick<AdapterHealth, "channel" | "status">[],
): ChannelCatalogResponse {
  const connected = new Set(
    health.filter((h) => h.status === "connected").map((h) => String(h.channel)),
  );
  const builtInIds = new Set(BUILT_IN_CHANNELS.map((def) => def.id));
  const toEntry = (def: CatalogDefinition, channels: readonly string[]): ChannelCatalogEntry => {
    const enabled = channels.filter((id) => config.channels[id]?.enabled);
    return {
      ...def,
      enabled: enabled.length > 0,
      connected: enabled.some((id) => connected.has(id)),
      channels,
    };
  };
  return {
    channels: [
      ...BUILT_IN_CHANNELS.map((def) => toEntry(def, config.channels[def.id] ? [def.id] : [])),
      ...EXTRA_CHANNELS.map((def) => toEntry(def, [def.id])),
      ...CONNECTORS.map((def) =>
        toEntry(
          def,
          Object.keys(config.channels).filter(
            // Instagram always connects through Matrix, even when its config sets no mode.
            (id) =>
              !builtInIds.has(id) &&
              (id === "instagram" ? "matrix" : config.channels[id]?.mode) === def.id,
          ),
        ),
      ),
    ],
  };
}

interface RawGmailAccount {
  readonly email: string;
  readonly accountId?: unknown;
  readonly clientId?: unknown;
  readonly clientIdEnv?: unknown;
  readonly clientSecret?: unknown;
  readonly clientSecretEnv?: unknown;
}

function configGmailAccounts(config: CommsHubConfig): RawGmailAccount[] {
  const raw = config.channels.gmail?.accounts;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is RawGmailAccount =>
      Boolean(item) && typeof item === "object" && typeof (item as RawGmailAccount).email === "string",
  );
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function resolveClient(config: CommsHubConfig, env: Env): GoogleOAuthClient | undefined {
  const envId = text(env.COMMS_HUB_GOOGLE_CLIENT_ID);
  if (envId) return { clientId: envId, clientSecret: text(env.COMMS_HUB_GOOGLE_CLIENT_SECRET) };
  const fromEnv = (name: unknown) => (typeof name === "string" ? text(env[name]) : undefined);
  for (const account of configGmailAccounts(config)) {
    const clientId = text(account.clientId) ?? fromEnv(account.clientIdEnv);
    if (clientId) {
      return { clientId, clientSecret: text(account.clientSecret) ?? fromEnv(account.clientSecretEnv) };
    }
  }
  return undefined;
}

function hotReloadableAdapter(hub: CommsHub): HotReloadableGmailAdapter | undefined {
  const adapter = hub.getAdapter("gmail") as unknown as Partial<HotReloadableGmailAdapter> | undefined;
  return typeof adapter?.upsertAccount === "function" && typeof adapter.removeAccount === "function"
    ? (adapter as HotReloadableGmailAdapter)
    : undefined;
}

export interface AuthRoutesOptions {
  readonly env?: Env;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

export interface AuthRoutes {
  readonly google: GoogleOAuthManager;
  readonly redirectUri?: string;
}

/** Builds the Google OAuth manager for a hub and loads saved accounts into its Gmail adapter. */
export function createAuthRoutes(hub: CommsHub, opts: AuthRoutesOptions = {}): AuthRoutes {
  const env = opts.env ?? process.env;
  const store = new GoogleCredentialStore(resolveGoogleCredsFile(env, hub.config.server.dbPath));
  const configAccounts: ConfiguredGoogleAccount[] = configGmailAccounts(hub.config).map((a) => ({
    accountId: text(a.accountId) ?? a.email.trim().toLowerCase(),
    email: a.email,
  }));
  const google = new GoogleOAuthManager({
    store,
    configAccounts,
    defaultClient: resolveClient(hub.config, env),
    getAdapter: () => hotReloadableAdapter(hub),
    onAccountLoaded: () => {
      // A failed first sync shows up in channel health, and polling retries it.
      if (hub.config.channels.gmail?.enabled) void hub.syncChannel("gmail").catch(() => undefined);
    },
    fetchImpl: opts.fetchImpl,
    now: opts.now,
  });
  try {
    const loaded = google.loadManagedAccounts();
    if (loaded.length > 0) {
      hub.store.setSelfHandles([
        ...(hub.config.selfHandles ?? []),
        ...configAccounts.map((a) => a.email),
        ...loaded,
      ]);
    }
  } catch (err) {
    // Other channels must still start. GET /api/auth/google/status reports the same problem.
    console.error(
      `comms-hub: managed Google accounts were not loaded: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return { google, redirectUri: text(env.COMMS_HUB_GOOGLE_REDIRECT_URI) };
}

export interface AuthRouteContext {
  readonly routes: AuthRoutes;
  readonly hub: CommsHub;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly url: URL;
  readonly authorize: () => Promise<boolean>;
  readonly readJson: () => Promise<unknown>;
  readonly sendJson: (status: number, payload: unknown) => void;
}

function optionalString(body: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new HubError(400, "invalid_request", `${key} must be a string`);
  return value;
}

function resolveRedirectUri(ctx: AuthRouteContext, requested: string | undefined): string {
  if (requested) {
    // The code must come back to this route, never to an address a caller made up.
    if (!URL.canParse(requested) || !new URL(requested).pathname.endsWith(GOOGLE_CALLBACK_PATH)) {
      throw new HubError(400, "invalid_redirect_uri", `redirectUri must end with ${GOOGLE_CALLBACK_PATH}`);
    }
    return requested;
  }
  if (ctx.routes.redirectUri) return ctx.routes.redirectUri;
  const forwarded = ctx.req.headers["x-forwarded-proto"];
  const proto = String(forwarded ?? "").split(",")[0]?.trim() === "https" ? "https" : "http";
  return `${proto}://${ctx.req.headers.host ?? "127.0.0.1"}${GOOGLE_CALLBACK_PATH}`;
}

async function startGoogleAuth(ctx: AuthRouteContext): Promise<void> {
  const raw = await ctx.readJson();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HubError(400, "invalid_request", "Request body must be a JSON object");
  }
  const body = raw as Readonly<Record<string, unknown>>;
  const { scopes } = body;
  if (
    scopes !== undefined &&
    !(Array.isArray(scopes) && scopes.every((scope): scope is string => typeof scope === "string"))
  ) {
    throw new HubError(400, "invalid_request", "scopes must be an array of strings");
  }
  ctx.sendJson(
    200,
    ctx.routes.google.startAuth({
      preset: optionalString(body, "preset"),
      scopes,
      emailHint: optionalString(body, "emailHint"),
      clientId: optionalString(body, "clientId"),
      clientSecret: optionalString(body, "clientSecret"),
      redirectUri: resolveRedirectUri(ctx, optionalString(body, "redirectUri")),
    }),
  );
}

async function finishGoogleAuth(ctx: AuthRouteContext): Promise<void> {
  const params = ctx.url.searchParams;
  let status = 200;
  let page;
  try {
    const account = await ctx.routes.google.completeCallback({
      code: params.get("code"),
      state: params.get("state"),
      error: params.get("error"),
    });
    page = renderGoogleAuthPage({
      ok: true,
      email: account.email,
      note: account.hotReloaded
        ? undefined
        : "Gmail is not running on this hub yet. Enable channels.gmail and restart the hub to start syncing.",
    });
  } catch (err) {
    status = err instanceof HubError ? err.status : 500;
    page = renderGoogleAuthPage({
      ok: false,
      message: err instanceof HubError ? err.message : "The account could not be saved. Check the hub's credentials folder and try again.",
    });
  }
  ctx.res.writeHead(status, page.headers);
  ctx.res.end(page.html);
}

/**
 * Serves `/api/auth/google/*` and `/api/channels/catalog`. Returns false for any other path.
 * Only the callback skips hub auth: Google's redirect cannot carry a token, so its single-use
 * `state` is the credential.
 */
export async function handleAuthAndCatalogRoutes(ctx: AuthRouteContext): Promise<boolean> {
  const { method } = ctx;
  const path = ctx.url.pathname;
  if (path !== "/api/channels/catalog" && !path.startsWith("/api/auth/")) return false;

  if (method === "GET" && path === GOOGLE_CALLBACK_PATH) {
    await finishGoogleAuth(ctx);
    return true;
  }
  if (!(await ctx.authorize())) {
    ctx.sendJson(401, { code: "unauthorized", message: "Authentication required" });
    return true;
  }
  if (method === "GET" && path === "/api/channels/catalog") {
    ctx.sendJson(200, buildChannelCatalog(ctx.hub.config, (await ctx.hub.health()).channels));
    return true;
  }
  if (method === "GET" && path === "/api/auth/google/status") {
    ctx.sendJson(200, ctx.routes.google.listStatus());
    return true;
  }
  if (method === "POST" && path === "/api/auth/google/start") {
    await startGoogleAuth(ctx);
    return true;
  }
  const account = path.match(/^\/api\/auth\/google\/accounts\/([^/]+)$/);
  if (method === "DELETE" && account) {
    let id: string;
    try {
      id = decodeURIComponent(account[1]!);
    } catch {
      throw new HubError(400, "invalid_path_param", "Malformed URL path parameter");
    }
    ctx.sendJson(200, { ok: true, ...ctx.routes.google.disconnectAccount(id) });
    return true;
  }
  ctx.sendJson(404, { code: "not_found", message: `Unknown route ${method} ${path}` });
  return true;
}
