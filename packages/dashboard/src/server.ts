import { lstat, readFile, realpath } from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export interface DashboardServerOptions {
  /** Base URL of the upstream comms-hub server (e.g. http://127.0.0.1:4740). Omit to disable /api/* proxying. */
  readonly hubUrl?: string | null;
  /** Server-side bearer token injected into proxied /api/* requests. Never exposed to the browser. */
  readonly hubToken?: string | null;
  /** Directory serving static assets (defaults to packages/dashboard/public). */
  readonly publicDir?: string;
  /** Fall back to index.html for extensionless non-/api/* GET/HEAD routes (for SPA frontends). Defaults to false. */
  readonly spaFallback?: boolean;
  /** Default bind host for listen(). */
  readonly host?: string;
  /** Default bind port for listen(). */
  readonly port?: number;
  /** Maximum request body size forwarded to upstream (bytes). Defaults to 40 MiB. */
  readonly maxBodyBytes?: number;
  /** Upstream timeout for non-SSE requests (ms). Defaults to 120_000. */
  readonly proxyTimeoutMs?: number;
  /** Optional public LiveKit WebSocket URL to permit in CSP connect-src (auto-discovered from hub when omitted). */
  readonly livekitPublicUrl?: string | null;
}

export interface DashboardListenInfo {
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
}

export interface DashboardServerHandle {
  readonly server: Server;
  listen(port?: number, host?: string): Promise<DashboardListenInfo>;
  close(): Promise<void>;
}

const DEFAULT_PUBLIC_DIR = fileURLToPath(new URL("../public", import.meta.url));
/** The hub takes 25 MB of files, and base64 makes them a third larger. */
const DEFAULT_MAX_BODY_BYTES = 40 * 1024 * 1024;
/** A message with large files goes out while the page waits. */
const DEFAULT_PROXY_TIMEOUT_MS = 120_000;

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".avif": "image/avif",
  ".webmanifest": "application/manifest+json",
};

const FORWARDED_REQUEST_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "cache-control",
  "content-length",
  "content-type",
  "if-modified-since",
  "if-none-match",
  "last-event-id",
  "range",
  "x-attachment-name",
  "x-message-id",
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  "authorization",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export function extractConnectOrigins(rawUrl: string | null | undefined): readonly string[] {
  if (!rawUrl || !rawUrl.trim()) return [];
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return [];
  }
  if (parsed.username || parsed.password || !parsed.host) return [];
  if (parsed.protocol === "wss:" || parsed.protocol === "https:") {
    return [`wss://${parsed.host}`, `https://${parsed.host}`];
  }
  if (parsed.protocol === "ws:" || parsed.protocol === "http:") {
    return [`ws://${parsed.host}`, `http://${parsed.host}`];
  }
  return [];
}

function buildStaticSecurityHeaders(connectOrigins: readonly string[]): Readonly<Record<string, string>> {
  const connectSrc = connectOrigins.length > 0 ? `'self' ${connectOrigins.join(" ")}` : "'self'";
  return {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "content-security-policy":
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; media-src 'self' blob:; connect-src ${connectSrc}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`,
  };
}

const STATIC_SECURITY_HEADERS: Readonly<Record<string, string>> = buildStaticSecurityHeaders([]);

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function getHeaderString(headers: IncomingHttpHeaders, name: string): string | undefined {
  const raw = headers[name.toLowerCase()];
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw) && raw.length > 0) return raw.join(", ");
  return undefined;
}

/**
 * Safely maps a raw URL pathname onto a file strictly within `publicDir`.
 * Returns `{ status, reason }` when the path is invalid or attempts traversal.
 */
export function resolveStaticFilePath(
  publicDir: string,
  rawPathname: string,
): { readonly ok: true; readonly filePath: string } | { readonly ok: false; readonly status: 400 | 403 } {
  if (rawPathname.includes("\0")) {
    return { ok: false, status: 400 };
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return { ok: false, status: 400 };
  }

  if (decoded.includes("\0") || decoded.includes("\\")) {
    return { ok: false, status: 400 };
  }

  const segments = decoded.split("/");
  for (const segment of segments) {
    if (segment === ".." || segment === ".") {
      return { ok: false, status: 403 };
    }
  }

  const normalizedRel = decoded === "/" || decoded === "" ? "index.html" : decoded.replace(/^\/+/, "");
  const root = resolve(publicDir);
  const candidate = resolve(root, normalizedRel);

  if (candidate !== root && !candidate.startsWith(root + sep)) {
    return { ok: false, status: 403 };
  }

  return { ok: true, filePath: candidate };
}

function buildUpstreamUrl(hubBaseUrl: URL, reqPathAndQuery: string): URL {
  const basePath = hubBaseUrl.pathname.replace(/\/+$/, "");
  return new URL(`${basePath}${reqPathAndQuery}`, hubBaseUrl.origin);
}

function collectSafeProxyHeaders(
  req: IncomingMessage,
  hubToken: string | null,
  isSse: boolean,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (!FORWARDED_REQUEST_HEADERS.has(lower)) continue;
    if (typeof value === "string") {
      out[lower] = value;
    } else if (Array.isArray(value) && value.length > 0) {
      out[lower] = value.join(", ");
    }
  }
  if (isSse) {
    out.accept = "text/event-stream";
    delete out["accept-encoding"];
  }
  if (hubToken) {
    out.authorization = `Bearer ${hubToken}`;
  }
  return out;
}

function isAllowedBrowserProxyOrigin(req: IncomingMessage, method: string, pathname: string): boolean {
  if (method === "GET" && pathname === "/api/auth/google/callback") {
    return true;
  }
  const secFetchSite = getHeaderString(req.headers, "sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    return false;
  }
  const originHeader = getHeaderString(req.headers, "origin")?.trim();
  if (!originHeader) {
    return true;
  }
  if (originHeader.toLowerCase() === "null") {
    return false;
  }
  const hostHeader = getHeaderString(req.headers, "host")?.trim().toLowerCase();
  if (!hostHeader) {
    return false;
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }
  return parsedOrigin.host.toLowerCase() === hostHeader;
}

function copySafeResponseHeaders(
  upstreamHeaders: IncomingHttpHeaders,
  isSse: boolean,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {
    "x-content-type-options": "nosniff",
  };
  for (const [key, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
    out[lower] = value;
  }
  if (isSse) {
    out["content-type"] = "text/event-stream; charset=utf-8";
    out["cache-control"] = "no-cache, no-transform";
    out.connection = "keep-alive";
    out["x-accel-buffering"] = "no";
  } else if (!out["cache-control"]) {
    out["cache-control"] = "no-store";
  }
  return out;
}

export function createDashboardServer(opts: DashboardServerOptions = {}): DashboardServerHandle {
  const publicDir = resolve(opts.publicDir ?? DEFAULT_PUBLIC_DIR);
  const spaFallback = opts.spaFallback ?? false;
  const defaultHost = opts.host ?? "127.0.0.1";
  const defaultPort = opts.port ?? 4741;
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const proxyTimeoutMs = opts.proxyTimeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  const hubToken = opts.hubToken?.trim() ? opts.hubToken.trim() : null;

  let hubBaseUrl: URL | null = null;
  if (opts.hubUrl && opts.hubUrl.trim()) {
    hubBaseUrl = new URL(opts.hubUrl.trim());
    if (hubBaseUrl.protocol !== "http:" && hubBaseUrl.protocol !== "https:") {
      throw new Error(`Unsupported hubUrl protocol: ${hubBaseUrl.protocol}`);
    }
  }

  const activeUpstreams = new Set<ClientRequest>();
  const activeResponses = new Set<ServerResponse>();
  let resolvedPublicRealpath: string | null = null;
  const explicitConnectOrigins = extractConnectOrigins(opts.livekitPublicUrl);
  let discoveredConnectOrigins: readonly string[] = [];
  let discoveredConnectExpiresAt = 0;
  let discoverConnectInFlight: Promise<readonly string[]> | null = null;

  const resolveConnectOrigins = async (): Promise<readonly string[]> => {
    if (explicitConnectOrigins.length > 0) return explicitConnectOrigins;
    if (!hubBaseUrl) return [];
    const now = Date.now();
    if (now < discoveredConnectExpiresAt) return discoveredConnectOrigins;
    if (discoverConnectInFlight) return discoverConnectInFlight;

    discoverConnectInFlight = (async () => {
      try {
        const target = buildUpstreamUrl(hubBaseUrl, "/api/calls/setup-status");
        const headers: Record<string, string> = { accept: "application/json" };
        if (hubToken) headers.authorization = `Bearer ${hubToken}`;
        const response = await fetch(target, {
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(500),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          discoveredConnectOrigins = [];
          discoveredConnectExpiresAt = Date.now() + 15_000;
          return discoveredConnectOrigins;
        }
        const data = (await response.json().catch(() => null)) as { livekitPublicUrl?: unknown } | null;
        discoveredConnectOrigins =
          typeof data?.livekitPublicUrl === "string" ? extractConnectOrigins(data.livekitPublicUrl) : [];
        discoveredConnectExpiresAt = Date.now() + 60_000;
        return discoveredConnectOrigins;
      } catch {
        discoveredConnectOrigins = [];
        discoveredConnectExpiresAt = Date.now() + 15_000;
        return discoveredConnectOrigins;
      } finally {
        discoverConnectInFlight = null;
      }
    })();

    return discoverConnectInFlight;
  };

  const ensurePublicRealpath = async (): Promise<string> => {
    if (!resolvedPublicRealpath) {
      resolvedPublicRealpath = await realpath(publicDir);
    }
    return resolvedPublicRealpath;
  };

  const serveStatic = async (
    req: IncomingMessage,
    res: ServerResponse,
    rawPathname: string,
  ): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { code: "method_not_allowed", message: "Only GET and HEAD are supported for static assets" });
      return;
    }

    const resolved = resolveStaticFilePath(publicDir, rawPathname);
    if (!resolved.ok) {
      sendJson(res, resolved.status, {
        code: resolved.status === 403 ? "forbidden_path" : "invalid_path",
        message: "Invalid static asset path",
      });
      return;
    }

    const serveFileIfValid = async (
      filePath: string,
    ): Promise<"served" | "not_found" | "forbidden"> => {
      let fileStat;
      try {
        fileStat = await lstat(filePath);
      } catch {
        return "not_found";
      }

      if (fileStat.isSymbolicLink()) {
        let realRoot: string;
        let realCandidate: string;
        try {
          realRoot = await ensurePublicRealpath();
          realCandidate = await realpath(filePath);
        } catch {
          return "not_found";
        }
        if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) {
          return "forbidden";
        }
        return "not_found";
      }

      if (!fileStat.isFile()) {
        return "not_found";
      }

      let realRoot: string;
      let realCandidate: string;
      try {
        realRoot = await ensurePublicRealpath();
        realCandidate = await realpath(filePath);
      } catch {
        return "not_found";
      }

      if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) {
        return "forbidden";
      }

      const body = await readFile(realCandidate);
      const ext = extname(realCandidate).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
      const securityHeaders =
        ext === ".html"
          ? buildStaticSecurityHeaders(await resolveConnectOrigins())
          : explicitConnectOrigins.length > 0
            ? buildStaticSecurityHeaders(explicitConnectOrigins)
            : STATIC_SECURITY_HEADERS;

      res.writeHead(200, {
        ...securityHeaders,
        "content-type": contentType,
        "content-length": body.byteLength,
        "cache-control": ext === ".html" ? "no-cache" : "public, max-age=60",
      });

      if (method === "HEAD") {
        res.end();
        return "served";
      }
      res.end(body);
      return "served";
    };

    const directResult = await serveFileIfValid(resolved.filePath);
    if (directResult === "served") {
      return;
    }
    if (directResult === "forbidden") {
      sendJson(res, 403, { code: "forbidden_path", message: "Path escapes public root" });
      return;
    }

    if (spaFallback && extname(resolved.filePath) === "") {
      const fallbackResult = await serveFileIfValid(resolve(publicDir, "index.html"));
      if (fallbackResult === "served") {
        return;
      }
      if (fallbackResult === "forbidden") {
        sendJson(res, 403, { code: "forbidden_path", message: "Path escapes public root" });
        return;
      }
    }

    sendJson(res, 404, { code: "not_found", message: "Asset not found" });
  };

  const proxyApiRequest = (
    req: IncomingMessage,
    res: ServerResponse,
    rawUrl: string,
    pathname: string,
  ): void => {
    if (pathname === "/api/edge" || pathname.startsWith("/api/edge/")) {
      sendJson(res, 403, {
        code: "edge_route_forbidden",
        message: "Edge routes are not exposed through the dashboard proxy",
      });
      return;
    }

    if (!hubBaseUrl) {
      sendJson(res, 503, {
        code: "proxy_disabled",
        message: "Dashboard API proxy is disabled (no COMMS_HUB_URL configured)",
      });
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (!isAllowedBrowserProxyOrigin(req, method, pathname)) {
      sendJson(res, 403, {
        code: "cross_origin_forbidden",
        message: "Cross-origin requests to the dashboard API proxy are blocked",
      });
      return;
    }

    const acceptHeader = getHeaderString(req.headers, "accept") ?? "";
    const isSse = pathname === "/api/events" || acceptHeader.includes("text/event-stream");
    const targetUrl = buildUpstreamUrl(hubBaseUrl, rawUrl);
    const requestFn = targetUrl.protocol === "https:" ? httpsRequest : httpRequest;

    const declaredLen = Number.parseInt(getHeaderString(req.headers, "content-length") ?? "", 10);
    if (Number.isFinite(declaredLen) && declaredLen > maxBodyBytes) {
      sendJson(res, 413, { code: "payload_too_large", message: "Request body exceeds proxy limit" });
      return;
    }

    const headers = collectSafeProxyHeaders(req, hubToken, isSse);

    let finished = false;
    const upstreamReq = requestFn(
      targetUrl,
      {
        method,
        headers,
      },
      (upstreamRes) => {
        const upstreamCt = getHeaderString(upstreamRes.headers, "content-type") ?? "";
        const streamMode = isSse || upstreamCt.includes("text/event-stream");
        const status = upstreamRes.statusCode ?? 502;
        const responseHeaders = copySafeResponseHeaders(upstreamRes.headers, streamMode);

        if (res.writableEnded) {
          upstreamRes.resume();
          return;
        }

        res.writeHead(status, responseHeaders);
        if (streamMode) {
          res.flushHeaders();
        }

        upstreamRes.on("data", (chunk: Buffer) => {
          if (!res.writableEnded) {
            res.write(chunk);
          }
        });
        upstreamRes.on("end", () => {
          finished = true;
          activeUpstreams.delete(upstreamReq);
          activeResponses.delete(res);
          if (!res.writableEnded) {
            res.end();
          }
        });
        upstreamRes.on("error", () => {
          finished = true;
          activeUpstreams.delete(upstreamReq);
          activeResponses.delete(res);
          if (!res.writableEnded) {
            res.end();
          }
        });
      },
    );

    activeUpstreams.add(upstreamReq);
    activeResponses.add(res);

    if (!isSse && proxyTimeoutMs > 0) {
      upstreamReq.setTimeout(proxyTimeoutMs, () => {
        upstreamReq.destroy(new Error("Upstream request timed out"));
      });
    }

    upstreamReq.on("error", () => {
      activeUpstreams.delete(upstreamReq);
      activeResponses.delete(res);
      if (finished) return;
      finished = true;
      if (!res.headersSent) {
        sendJson(res, 502, {
          code: "hub_unreachable",
          message: "Unable to reach comms-hub upstream",
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    const cleanupOnClientClose = (): void => {
      if (!finished) {
        finished = true;
        activeUpstreams.delete(upstreamReq);
        activeResponses.delete(res);
        upstreamReq.destroy();
      }
    };
    req.on("aborted", cleanupOnClientClose);
    res.on("close", cleanupOnClientClose);

    if (method === "GET" || method === "HEAD") {
      upstreamReq.end();
      return;
    }

    let receivedBytes = 0;
    req.on("data", (chunk: Buffer) => {
      receivedBytes += chunk.byteLength;
      if (receivedBytes > maxBodyBytes) {
        finished = true;
        activeUpstreams.delete(upstreamReq);
        activeResponses.delete(res);
        upstreamReq.destroy();
        if (!res.headersSent) {
          sendJson(res, 413, { code: "payload_too_large", message: "Request body exceeds proxy limit" });
        }
        req.resume();
        return;
      }
      if (!upstreamReq.destroyed) {
        upstreamReq.write(chunk);
      }
    });
    req.on("end", () => {
      if (!finished && !upstreamReq.destroyed) {
        upstreamReq.end();
      }
    });
    req.on("error", () => {
      cleanupOnClientClose();
    });
  };

  const server = createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { code: "invalid_url", message: "Malformed request URL" });
      return;
    }

    const rawPathname = rawUrl.split("?")[0] ?? "/";
    if (parsedUrl.pathname === "/api" || parsedUrl.pathname.startsWith("/api/")) {
      proxyApiRequest(req, res, rawUrl, parsedUrl.pathname);
      return;
    }

    void serveStatic(req, res, rawPathname).catch((err: unknown) => {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      sendJson(res, 500, {
        code: "internal_error",
        message: err instanceof Error ? err.message : "Failed to serve static asset",
      });
    });
  });

  return {
    server,
    listen(port = defaultPort, host = defaultHost) {
      return new Promise((resolveListen, rejectListen) => {
        const onError = (err: Error) => {
          server.off("listening", onListening);
          rejectListen(err);
        };
        const onListening = () => {
          server.off("error", onError);
          const addr = server.address() as AddressInfo;
          const resolvedHost = addr.address === "::" ? "127.0.0.1" : addr.address;
          resolveListen({
            host: resolvedHost,
            port: addr.port,
            baseUrl: `http://${resolvedHost}:${addr.port}`,
          });
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
    },
    async close() {
      for (const upstream of [...activeUpstreams]) {
        upstream.destroy();
      }
      activeUpstreams.clear();
      for (const res of [...activeResponses]) {
        if (!res.writableEnded) {
          res.end();
        }
      }
      activeResponses.clear();
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) rejectClose(err);
          else resolveClose();
        });
      });
    },
  };
}
