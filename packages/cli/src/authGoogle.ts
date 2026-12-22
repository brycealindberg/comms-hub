import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CommsHubApiError } from "@comms-hub/contracts";
import {
  GOOGLE_CREDS_FILE_NAME,
  GoogleCredentialStore,
  GoogleOAuthManager,
  PENDING_AUTH_TTL_MS,
  renderGoogleAuthPage,
  resolveGoogleCredsFile,
  writePrivateFile,
  type ConnectedGoogleAccount,
  type GoogleAccountStatus,
  type GoogleAuthStatus,
  type ManagedGoogleAccount,
  type StartGoogleAuthInput,
  type StartGoogleAuthResult,
} from "../../core/src/auth/googleOAuth.ts";

const LOOPBACK_HOST = "127.0.0.1";
const LOOPBACK_PATH = "/oauth2callback";

type Env = Readonly<Record<string, string | undefined>>;
type AuthRequest = Omit<StartGoogleAuthInput, "redirectUri">;

export interface HubTarget {
  readonly baseUrl: string;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
}

export async function hubRequest<T>(
  target: HubTarget,
  method: string,
  path: string,
  opts: { readonly body?: unknown; readonly signal?: AbortSignal } = {},
): Promise<T> {
  const res = await (target.fetchImpl ?? fetch)(`${target.baseUrl.replace(/\/+$/, "")}${path}`, {
    method,
    headers: {
      accept: "application/json",
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(target.token ? { authorization: `Bearer ${target.token}` } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CommsHubApiError(res.status, "invalid_response", `The hub did not return JSON for ${path}`);
  }
  if (!res.ok) {
    const err = (parsed ?? {}) as { readonly code?: string; readonly message?: string };
    throw new CommsHubApiError(
      res.status,
      err.code ?? `http_${res.status}`,
      err.message ?? `Request failed (${res.status})`,
    );
  }
  return parsed as T;
}

/** Best effort: the link is always printed too, so a missing browser is not an error. */
export function openInBrowser(url: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]] as const
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]] as const
        : ["xdg-open", [url]] as const;
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => undefined);
  child.unref();
}

/** Same file the hub on this machine reads, found through its config when there is one. */
export function resolveCliCredsFile(env: Env): string {
  const configPath = env.COMMS_HUB_CONFIG?.trim() || "./comms.config.json";
  let dbPath = ":memory:";
  if (existsSync(configPath)) {
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      readonly server?: { readonly dbPath?: unknown };
    } | null;
    if (typeof config?.server?.dbPath === "string") dbPath = config.server.dbPath;
  }
  return resolve(
    resolveGoogleCredsFile(env, dbPath) ??
      join(homedir(), ".config", "comms-hub", GOOGLE_CREDS_FILE_NAME),
  );
}

/** Sets the account's keys in an env file, keeping every other line. Returns the key names. */
export function updateGoogleEnvFile(path: string, account: ManagedGoogleAccount): readonly string[] {
  const suffix = account.email.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const values = new Map<string, string>([
    ["COMMS_HUB_GOOGLE_CLIENT_ID", account.clientId],
    ...(account.clientSecret
      ? [["COMMS_HUB_GOOGLE_CLIENT_SECRET", account.clientSecret] as const]
      : []),
    [`COMMS_HUB_GOOGLE_REFRESH_TOKEN_${suffix}`, account.refreshToken],
  ]);
  for (const [key, value] of values) {
    // Shells, systemd and Docker disagree on quoting, so accept only values that need none.
    if (!/^[\w./~+=:-]+$/.test(value)) throw new Error(`${key} has characters an env file cannot hold safely`);
  }
  const keyOf = (line: string) => /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/.exec(line)?.[1];
  const existing = existsSync(path) ? readFileSync(path, "utf8").replace(/\n$/, "") : "";
  const kept = existing ? existing.split("\n").filter((line) => !values.has(keyOf(line) ?? "")) : [];
  const added = [...values].map(([key, value]) => `${key}=${value}`);
  writePrivateFile(path, `${[...kept, ...added].join("\n")}\n`);
  return [...values.keys()];
}

export interface GoogleAuthCliOptions {
  readonly request: AuthRequest;
  readonly env: Env;
  readonly onAuthUrl: (url: string) => void;
  readonly port?: number;
  readonly envFile?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

export interface GoogleAuthCliResult {
  readonly accountId: string;
  readonly email: string;
  readonly scopes: readonly string[];
  readonly preset: string;
  readonly credentialsFile: string;
  readonly envFile: string | null;
  readonly envKeys: readonly string[];
}

/** Signs in through a one-shot loopback server and saves the account. Never returns a secret. */
export async function runGoogleAuth(opts: GoogleAuthCliOptions): Promise<GoogleAuthCliResult> {
  const credentialsFile = resolveCliCredsFile(opts.env);
  const store = new GoogleCredentialStore(credentialsFile);
  store.list(); // Fail on a damaged file before asking anyone to sign in.
  const manager = new GoogleOAuthManager({ store, fetchImpl: opts.fetchImpl, now: opts.now });

  const account = await waitForLoopbackCallback(manager, opts);

  let envKeys: readonly string[] = [];
  if (opts.envFile) {
    const saved = store.list().find((a) => a.email === account.email);
    if (!saved) throw new Error(`Saved credentials for ${account.email} are missing from ${credentialsFile}`);
    envKeys = updateGoogleEnvFile(opts.envFile, saved);
  }
  return {
    accountId: account.accountId,
    email: account.email,
    scopes: account.scopes,
    preset: account.preset,
    credentialsFile,
    envFile: opts.envFile ? resolve(opts.envFile) : null,
    envKeys,
  };
}

async function waitForLoopbackCallback(
  manager: GoogleOAuthManager,
  opts: GoogleAuthCliOptions,
): Promise<ConnectedGoogleAccount> {
  let resolveFinished!: (account: ConnectedGoogleAccount) => void;
  let rejectFinished!: (err: unknown) => void;
  const finished = new Promise<ConnectedGoogleAccount>((ok, fail) => {
    resolveFinished = ok;
    rejectFinished = fail;
  });
  // Startup can fail before anything awaits this.
  finished.catch(() => undefined);

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${LOOPBACK_HOST}`);
    if (req.method !== "GET" || url.pathname !== LOOPBACK_PATH) {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    const reply = (status: number, page: ReturnType<typeof renderGoogleAuthPage>, done: () => void) => {
      res.on("close", done);
      res.writeHead(status, { ...page.headers, connection: "close" }).end(page.html);
    };
    void manager
      .completeCallback({
        code: url.searchParams.get("code"),
        state: url.searchParams.get("state"),
        error: url.searchParams.get("error"),
      })
      .then(
        (account) =>
          reply(200, renderGoogleAuthPage({ ok: true, email: account.email }), () => resolveFinished(account)),
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          // Another local process can hit this port. Without our state it must not end the sign-in.
          const stray = (err as { readonly code?: unknown } | null)?.code === "invalid_state";
          reply(400, renderGoogleAuthPage({ ok: false, message }), () => {
            if (!stray) rejectFinished(err);
          });
        },
      );
  });

  const onAbort = (): void => rejectFinished(new Error("Sign-in cancelled"));
  const timer = setTimeout(
    () => rejectFinished(new Error("Timed out waiting for Google sign-in. Run the command again.")),
    PENDING_AUTH_TTL_MS,
  );
  try {
    await new Promise<void>((ready, fail) => {
      server.once("error", fail);
      server.listen(opts.port ?? 0, LOOPBACK_HOST, ready);
    });
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const { port } = server.address() as AddressInfo;
    const started = manager.startAuth({
      ...opts.request,
      redirectUri: `http://${LOOPBACK_HOST}:${port}${LOOPBACK_PATH}`,
    });
    opts.onAuthUrl(started.authUrl);
    return await finished;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    server.close();
    server.closeAllConnections();
  }
}

export interface HubGoogleAuthOptions {
  readonly target: HubTarget;
  readonly request: AuthRequest;
  readonly onAuthUrl: (url: string) => void;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly pollIntervalMs?: number;
}

/** Signs in through the hub's own callback, then waits for the account to appear in its status. */
export async function runHubGoogleAuth(opts: HubGoogleAuthOptions): Promise<GoogleAccountStatus> {
  const now = opts.now ?? Date.now;
  const readStatus = () =>
    hubRequest<GoogleAuthStatus>(opts.target, "GET", "/api/auth/google/status", { signal: opts.signal });

  // Compare against the hub's own timestamps, so clock differences do not matter.
  const before = new Map((await readStatus()).accounts.map((a) => [a.email, a.updatedAt]));
  const started = await hubRequest<StartGoogleAuthResult>(opts.target, "POST", "/api/auth/google/start", {
    body: opts.request,
    signal: opts.signal,
  });
  opts.onAuthUrl(started.authUrl);

  const deadline = now() + PENDING_AUTH_TTL_MS;
  while (now() < deadline) {
    await new Promise((next) => setTimeout(next, opts.pollIntervalMs ?? 2_000));
    if (opts.signal?.aborted) throw new Error("Sign-in cancelled");
    const connected = (await readStatus()).accounts.find(
      (a) => a.source === "managed" && a.updatedAt !== (before.get(a.email) ?? null),
    );
    if (connected) return connected;
  }
  throw new Error("Timed out waiting for Google sign-in. Check the browser window for an error, then run the command again.");
}
