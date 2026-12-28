import {
  createPublicKey,
  timingSafeEqual,
  verify as cryptoVerify,
  type JsonWebKey as CryptoJsonWebKey,
} from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { constants as zlibConstants, gzip } from "node:zlib";
import {
  ATTACHMENT_FAILURES,
  DECISION_ACTIONS,
  type BackfillRequest,
  type CreateWebhookRequest,
  type ChannelId,
  type DecisionAction,
  type DecisionFeedbackRequest,
  type MarkReadRequest,
  type EdgeAckRequest,
  type EdgeContactsSyncRequest,
  type EdgeInboundBatch,
  type PrepareMessageRequest,
  type PrepareNewChatRequest,
  type RecomputeDecisionsRequest,
  type RewriteMessageRequest,
  type ThreadActionRequest,
  type SendMessageRequest,
  type UpdateThreadStateRequest,
  type UpdateWebhookRequest,
  type UpsertContactRequest,
} from "@comms-hub/contracts";
import type { ClientConfig, CloudflareAccessConfig } from "../config.ts";
import { HubError } from "../errors.ts";
import { formatSseFrame } from "../events/broker.ts";
import type { CommsHub } from "../supervisor/hub.ts";
import { createAuthRoutes, handleAuthAndCatalogRoutes, type AuthRoutesOptions } from "./authRoutes.ts";
import { createMcpHttpHandler } from "./mcpHttp.ts";
import { buildOpenApiDocument } from "./openapi.ts";

export type CloudflareJwtVerifier = (
  jwt: string,
  config: CloudflareAccessConfig,
) => Promise<boolean>;

export interface HubServerOptions {
  readonly heartbeatMs?: number;
  readonly maxJsonBytes?: number;
  readonly verifyCloudflareJwt?: CloudflareJwtVerifier;
  readonly fetchImpl?: typeof fetch;
  readonly googleAuth?: AuthRoutesOptions;
}

export interface HubServerHandle {
  readonly server: Server;
  listen(port?: number, host?: string): Promise<{ host: string; port: number; baseUrl: string }>;
  close(): Promise<void>;
}

interface JwksKey {
  readonly kid?: string;
  readonly kty?: string;
  readonly [key: string]: unknown;
}

interface JwksCacheEntry {
  readonly keys: readonly JwksKey[];
  readonly expiresAt: number;
}

const jwksCache = new Map<string, JwksCacheEntry>();

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function getHeader(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw) && raw.length > 0) return raw[0]?.trim();
  return undefined;
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const auth = getHeader(req, "authorization");
  if (!auth) return undefined;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim();
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

async function defaultVerifyCloudflareJwt(
  jwt: string,
  cfg: CloudflareAccessConfig,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  if (!cfg.teamDomain || !cfg.audience) return false;
  const parts = jwt.split(".");
  if (parts.length !== 3) return false;
  const [headerSeg, payloadSeg, sigSeg] = parts as [string, string, string];
  const header = decodeBase64UrlJson<{ kid?: string; alg?: string }>(headerSeg);
  const payload = decodeBase64UrlJson<{
    iss?: string;
    aud?: string | string[];
    exp?: number;
    nbf?: number;
  }>(payloadSeg);
  if (!header || !payload) return false;
  if (header.alg !== "RS256") return false;

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) return false;
  if (typeof payload.nbf === "number" && payload.nbf > nowSec + 30) return false;

  const expectedIss = cfg.teamDomain.startsWith("https://")
    ? cfg.teamDomain.replace(/\/+$/, "")
    : `https://${cfg.teamDomain.replace(/\/+$/, "")}`;
  if (payload.iss !== expectedIss) return false;

  const audList = Array.isArray(payload.aud)
    ? payload.aud
    : typeof payload.aud === "string"
      ? [payload.aud]
      : [];
  if (!audList.includes(cfg.audience)) return false;

  const certsUrl = `${expectedIss}/cdn-cgi/access/certs`;
  const cached = jwksCache.get(certsUrl);
  let keys: readonly JwksKey[];
  if (cached && cached.expiresAt > Date.now()) {
    keys = cached.keys;
  } else {
    const res = await fetchImpl(certsUrl);
    if (!res.ok) return false;
    const body = (await res.json()) as { keys?: JwksKey[] };
    keys = Array.isArray(body.keys) ? body.keys : [];
    jwksCache.set(certsUrl, { keys, expiresAt: Date.now() + 5 * 60_000 });
  }

  const candidateKeys = header.kid ? keys.filter((k) => k.kid === header.kid) : keys;
  const signingInput = Buffer.from(`${headerSeg}.${payloadSeg}`, "utf8");
  const signature = Buffer.from(sigSeg, "base64url");

  for (const jwk of candidateKeys) {
    try {
      const pubKey = createPublicKey({ key: jwk as CryptoJsonWebKey, format: "jwk" });
      if (cryptoVerify("RSA-SHA256", signingInput, pubKey, signature)) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

async function readBodyBytes(req: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new HubError(413, "payload_too_large", `Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  const merged = Buffer.concat(chunks, total);
  return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
}

async function readJsonBody<T>(req: IncomingMessage, maxBytes: number): Promise<T> {
  const bytes = await readBodyBytes(req, maxBytes);
  const text = Buffer.from(bytes).toString("utf8").trim();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HubError(400, "invalid_json", "Request body is not valid JSON");
  }
}

/** Header values must be Latin-1, so other names also go in the encoded `filename*` form. */
function contentDisposition(name: string): string {
  const plain = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  if (plain === name) return `attachment; filename="${name}"`;
  const encoded = encodeURIComponent(Buffer.from(name).toString("utf8"))
    .replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`;
}

const GZIP_MIN_BYTES = 1024;

function canGzip(res: ServerResponse): boolean {
  if (!res.req || res.req.method === "HEAD") return false;
  const quality = new Map<string, number>();
  for (const entry of (getHeader(res.req, "accept-encoding") ?? "").toLowerCase().split(",")) {
    const [coding = "", ...params] = entry.split(";").map((part) => part.trim());
    const q = params.find((param) => param.startsWith("q="));
    quality.set(coding, q ? Number(q.slice(2)) : 1);
  }
  return (quality.get("gzip") ?? quality.get("*") ?? 0) > 0;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  const byteLength = Buffer.byteLength(body);
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "content-length": byteLength,
    "cache-control": "no-store",
  };
  if (byteLength <= GZIP_MIN_BYTES || !canGzip(res)) {
    res.writeHead(status, headers);
    res.end(body);
    return;
  }
  gzip(body, { level: zlibConstants.Z_BEST_SPEED }, (err, compressed) => {
    if (res.destroyed || res.headersSent) return;
    if (err) {
      res.writeHead(status, headers);
      res.end(body);
      return;
    }
    res.writeHead(status, {
      ...headers,
      "content-encoding": "gzip",
      "content-length": compressed.byteLength,
      vary: "Accept-Encoding",
    });
    res.end(compressed);
  });
}

function parseBoolParam(val: string | null): boolean | undefined {
  if (val === null) return undefined;
  if (val === "true" || val === "1") return true;
  if (val === "false" || val === "0") return false;
  return undefined;
}

function parseIntParam(val: string | null): number | undefined {
  if (val === null || val === "") return undefined;
  const n = Number.parseInt(val, 10);
  return Number.isFinite(n) ? n : undefined;
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HubError(400, "invalid_path_param", "Malformed URL path parameter");
  }
}

export function createHubServer(hub: CommsHub, opts: HubServerOptions = {}): HubServerHandle {
  const heartbeatMs = opts.heartbeatMs ?? 15_000;
  const maxJsonBytes = opts.maxJsonBytes ?? 1_048_576;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const verifyCfJwt: CloudflareJwtVerifier =
    opts.verifyCloudflareJwt ??
    ((jwt, cfg) => defaultVerifyCloudflareJwt(jwt, cfg, fetchImpl));

  const authRoutes = createAuthRoutes(hub, { fetchImpl, ...opts.googleAuth });
  const activeSseCleanups = new Set<() => void>();
  const handleMcp = createMcpHttpHandler(hub);

  const authorizeStandard = async (req: IncomingMessage): Promise<boolean> => {
    const { auth, server } = hub.config;
    const hasBearer = Boolean(auth.bearerToken);
    const hasTailscale = auth.tailscaleAllowedLogins.length > 0;
    const hasCloudflare = auth.cloudflareAccess.enabled;
    const anyConfigured = hasBearer || hasTailscale || hasCloudflare;

    if (!anyConfigured) {
      return server.insecureTestMode;
    }

    if (hasBearer && auth.bearerToken) {
      const provided = extractBearerToken(req);
      if (provided && safeTokenEqual(provided, auth.bearerToken)) {
        return true;
      }
    }

    if (hasTailscale) {
      const tsLogin = getHeader(req, "tailscale-user-login")?.toLowerCase();
      if (tsLogin && auth.tailscaleAllowedLogins.includes(tsLogin)) {
        return true;
      }
    }

    if (hasCloudflare) {
      const cfJwt = getHeader(req, "cf-access-jwt-assertion");
      if (cfJwt) {
        try {
          if (await verifyCfJwt(cfJwt, auth.cloudflareAccess)) {
            return true;
          }
        } catch {
          return false;
        }
      }
    }

    return false;
  };

  const authorizeEdge = (req: IncomingMessage): boolean => {
    const { auth, server } = hub.config;
    if (!auth.edgeToken) {
      return server.insecureTestMode;
    }
    const provided = extractBearerToken(req) ?? getHeader(req, "x-comms-edge-token");
    if (!provided) return false;
    return safeTokenEqual(provided, auth.edgeToken);
  };

  const handleSse = (req: IncomingMessage, res: ServerResponse, url: URL): void => {
    const sinceParam = url.searchParams.get("since") ?? getHeader(req, "last-event-id") ?? null;
    const since = parseIntParam(sinceParam);

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });

    let closed = false;
    const writeEvent = (frame: string): void => {
      if (closed || res.writableEnded) return;
      res.write(frame);
    };

    writeEvent(formatSseFrame(hub.broker.createHelloEvent(hub.config.version)));

    const sub = hub.broker.subscribe(since, (ev) => {
      writeEvent(formatSseFrame(ev));
    });
    for (const ev of sub.replay) {
      writeEvent(formatSseFrame(ev));
    }

    const timer = setInterval(() => {
      writeEvent(formatSseFrame(hub.broker.createHeartbeatEvent()));
    }, heartbeatMs);
    timer.unref();

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      sub.unsubscribe();
      activeSseCleanups.delete(cleanup);
      if (!res.writableEnded) {
        res.end();
      }
    };

    activeSseCleanups.add(cleanup);
    req.on("close", cleanup);
    res.on("close", cleanup);
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;

    if (path.startsWith("/api/edge/")) {
      if (!authorizeEdge(req)) {
        sendJson(res, 401, { code: "unauthorized", message: "Valid edge token required" });
        return;
      }

      if (method === "POST" && path === "/api/edge/contacts") {
        const body = await readJsonBody<EdgeContactsSyncRequest>(req, maxJsonBytes);
        sendJson(res, 200, hub.syncEdgeContacts(body));
        return;
      }

      if (method === "POST" && path === "/api/edge/inbound") {
        const body = await readJsonBody<EdgeInboundBatch>(req, maxJsonBytes);
        const result = await hub.ingestEdgeBatchAsync(body);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && path === "/api/edge/pull") {
        const body = await readJsonBody<{
          edgeId?: string;
          channels?: ChannelId[];
          limit?: number;
        }>(req, maxJsonBytes);
        const result = hub.pullEdgeOutbox({
          edgeId: body.edgeId ?? "mac-edge",
          channels: body.channels,
          limit: body.limit,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/api/edge/ack") {
        const body = await readJsonBody<EdgeAckRequest>(req, maxJsonBytes);
        const result = hub.ackEdgeOutbox(body);
        sendJson(res, 200, result);
        return;
      }

      const edgeFile = path.match(/^\/api\/edge\/attachments\/([^/]+)$/);
      if (edgeFile && method === "GET") {
        const file = await hub.readMacSendAttachment(decodeSegment(edgeFile[1]!));
        if (!file) throw new HubError(404, "attachment_not_found", "This file is not part of a message being sent");
        res.writeHead(200, { "content-type": file.mime, "content-length": file.bytes.byteLength, "cache-control": "no-store" });
        res.end(file.bytes);
        return;
      }
      if (edgeFile && method === "POST") {
        const id = decodeSegment(edgeFile[1]!);
        const failure = ATTACHMENT_FAILURES.find((code) => code === url.searchParams.get("failure"));
        sendJson(res, 200, await hub.answerMacAttachment(id, failure ? { failure } : {
          bytes: await readBodyBytes(req, hub.config.media.maxAttachmentBytes),
          name: url.searchParams.get("name") ?? "attachment",
          mime: getHeader(req, "content-type") ?? "application/octet-stream",
        }));
        return;
      }

      sendJson(res, 404, { code: "not_found", message: `Unknown route ${method} ${path}` });
      return;
    }

    const webhook = path.match(/^\/api\/webhooks\/([^/]+)$/);
    if (method === "POST" && webhook) {
      const expected = hub.config.auth.webhookSecret;
      const provided = getHeader(req, "x-comms-webhook-secret") ?? getHeader(req, "x-webhook-secret") ?? extractBearerToken(req);
      if (!expected || !provided || !safeTokenEqual(provided, expected)) {
        throw new HubError(401, "unauthorized", "Valid webhook secret required");
      }
      const headers = Object.fromEntries(Object.entries(req.headers).filter(
        ([key, value]) => typeof value === "string" && !["authorization", "cookie", "x-comms-webhook-secret", "x-webhook-secret"].includes(key),
      )) as Record<string, string>;
      const ingested = await hub.handleWebhook({
        channel: decodeSegment(webhook[1]!), headers, body: await readJsonBody(req, maxJsonBytes),
      });
      sendJson(res, 200, { ok: true, ingested });
      return;
    }

    if (await handleAuthAndCatalogRoutes({
      routes: authRoutes, hub, req, res, method, url,
      authorize: () => authorizeStandard(req),
      readJson: () => readJsonBody(req, maxJsonBytes),
      sendJson: (status, payload) => sendJson(res, status, payload),
    })) {
      return;
    }

    if (!(await authorizeStandard(req))) {
      sendJson(res, 401, { code: "unauthorized", message: "Authentication required" });
      return;
    }

    if (path === "/api/mcp" || path === "/mcp") {
      req.setTimeout(0);
      res.setTimeout(0);
      const reply = await handleMcp({
        method,
        headers: req.headers,
        readText: async () => Buffer.from(await readBodyBytes(req, maxJsonBytes)).toString("utf8"),
      });
      if (reply.allow) res.setHeader("allow", reply.allow);
      if (reply.body === undefined) res.writeHead(reply.status).end();
      else sendJson(res, reply.status, reply.body);
      return;
    }

    if (method === "GET" && path === "/api/openapi.json") {
      sendJson(res, 200, buildOpenApiDocument(hub.config.version));
      return;
    }

    if (path === "/api/receipts" && method === "GET") {
      const integer = (name: string) => {
        const value = url.searchParams.get(name);
        if (value === null) return undefined;
        if (!/^[0-9]+$/.test(value)) throw new HubError(400, "invalid_request", `Invalid ${name}`);
        return Number(value);
      };
      sendJson(res, 200, hub.store.listReceipts({
        after: integer("after"), limit: integer("limit"), channel: url.searchParams.get("channel") ?? undefined,
      }));
      return;
    }
    if (path === "/api/webhooks" && method === "GET") {
      sendJson(res, 200, hub.webhooks.list());
      return;
    }
    if (path === "/api/webhooks" && method === "POST") {
      sendJson(res, 201, hub.webhooks.create(await readJsonBody<CreateWebhookRequest>(req, maxJsonBytes)));
      return;
    }
    const outboundWebhook = path.match(/^\/api\/webhooks\/([^/]+)(?:\/(test|deliveries))?$/);
    if (outboundWebhook) {
      const id = decodeSegment(outboundWebhook[1]!);
      const action = outboundWebhook[2];
      if (!action && method === "PATCH") {
        sendJson(res, 200, hub.webhooks.update(id, await readJsonBody<UpdateWebhookRequest>(req, maxJsonBytes)));
        return;
      }
      if (!action && method === "DELETE") {
        sendJson(res, 200, hub.webhooks.delete(id));
        return;
      }
      if (action === "test" && method === "POST") {
        sendJson(res, 200, await hub.webhooks.test(id));
        return;
      }
      if (action === "deliveries" && method === "GET") {
        sendJson(res, 200, hub.webhooks.deliveries(id, parseIntParam(url.searchParams.get("limit"))));
        return;
      }
    }

    if (method === "GET" && path === "/api/health") {
      sendJson(res, 200, await hub.health());
      return;
    }

    if (method === "GET" && path === "/api/digest") {
      const start = performance.now();
      const params = url.searchParams;
      const number = (name: string) => params.has(name) ? Number(params.get(name)) : undefined;
      const result = hub.digest({
        hours: number("hours"), since: number("since"), limit: number("limit"),
        channels: params.get("channels") ?? undefined,
        includeGroups: parseBoolParam(params.get("includeGroups")),
        includeAnswered: parseBoolParam(params.get("includeAnswered")),
      });
      res.setHeader("Server-Timing", "digest;dur=" + (performance.now() - start).toFixed(2));
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, 200, result);
      return;
    }

    if (method === "GET" && path === "/api/events") {
      handleSse(req, res, url);
      return;
    }

    if (method === "GET" && path === "/api/threads") {
      const result = hub.listThreads({
        channel: url.searchParams.get("channel") ?? undefined,
        clientId: url.searchParams.get("clientId") ?? undefined,
        needsReply: parseBoolParam(url.searchParams.get("needsReply")),
        needsYou: parseBoolParam(url.searchParams.get("needsYou")),
        unreadOnly: parseBoolParam(url.searchParams.get("unreadOnly")),
        includeSnoozed: parseBoolParam(url.searchParams.get("includeSnoozed")),
        excludeNoise: parseBoolParam(url.searchParams.get("excludeNoise")),
        cursor: url.searchParams.get("cursor") ?? undefined,
        limit: parseIntParam(url.searchParams.get("limit")),
      });
      sendJson(res, 200, result);
      return;
    }

    const threadMessagesMatch = path.match(/^\/api\/threads\/([^/]+)\/messages$/);
    if (method === "GET" && threadMessagesMatch) {
      const threadId = decodeSegment(threadMessagesMatch[1]!);
      const result = hub.getThreadMessages(threadId, {
        limit: parseIntParam(url.searchParams.get("limit")),
        before: url.searchParams.get("before") ?? undefined,
      });
      sendJson(res, 200, result);
      return;
    }

    const threadReadMatch = path.match(/^\/api\/threads\/([^/]+)\/read$/);
    if (method === "POST" && threadReadMatch) {
      const threadId = decodeSegment(threadReadMatch[1]!);
      const seenMessageId = (await readJsonBody<MarkReadRequest | null>(req, maxJsonBytes))?.seenMessageId;
      if (seenMessageId !== undefined && typeof seenMessageId !== "string") {
        throw new HubError(400, "invalid_request", "seenMessageId must be a string");
      }
      sendJson(res, 200, seenMessageId === undefined
        ? { thread: await hub.markThreadRead(threadId) } : await hub.markThreadSeen(threadId, seenMessageId));
      return;
    }

    const threadDecisionFeedbackMatch = path.match(/^\/api\/threads\/([^/]+)\/decision\/feedback$/);
    if (method === "POST" && threadDecisionFeedbackMatch) {
      const threadId = decodeSegment(threadDecisionFeedbackMatch[1]!);
      const body = await readJsonBody<DecisionFeedbackRequest>(req, maxJsonBytes);
      if (
        !body ||
        typeof body.actualAction !== "string" ||
        !DECISION_ACTIONS.includes(body.actualAction as DecisionAction)
      ) {
        throw new HubError(400, "invalid_request", "Valid actualAction is required");
      }
      sendJson(res, 200, hub.submitDecisionFeedback(threadId, body));
      return;
    }

    if (method === "POST" && path === "/api/decisions/recompute") {
      req.setTimeout(0);
      res.setTimeout(0);
      const body = await readJsonBody<RecomputeDecisionsRequest>(req, maxJsonBytes);
      sendJson(res, 200, await hub.recomputeDecisions(body));
      return;
    }

    if (method === "GET" && path === "/api/decisions/stats") {
      sendJson(res, 200, hub.getDecisionStats());
      return;
    }

    const threadPatchMatch = path.match(/^\/api\/threads\/([^/]+)$/);
    if (method === "PATCH" && threadPatchMatch) {
      const threadId = decodeSegment(threadPatchMatch[1]!);
      const body = await readJsonBody<UpdateThreadStateRequest>(req, maxJsonBytes);
      const thread = hub.updateThreadState(threadId, body);
      sendJson(res, 200, { thread });
      return;
    }

    if (method === "GET" && path === "/api/profiles") {
      sendJson(res, 200, hub.listProfiles());
      return;
    }

    if (method === "POST" && path === "/api/sync") {
      sendJson(res, 200, await hub.syncNow(await readJsonBody(req, maxJsonBytes)));
      return;
    }

    if (method === "POST" && path === "/api/backfill") {
      req.setTimeout(0);
      res.setTimeout(0);
      sendJson(res, 200, await hub.backfill(await readJsonBody<BackfillRequest>(req, maxJsonBytes)));
      return;
    }
    const reaction = path.match(/^\/api\/messages\/([^/]+)\/reactions$/);
    if (method === "POST" && reaction) {
      sendJson(res, 200, await hub.reactMessage(decodeSegment(reaction[1]!), await readJsonBody(req, maxJsonBytes)));
      return;
    }
    const message = path.match(/^\/api\/messages\/([^/]+)$/);
    if (message && (method === "PATCH" || method === "DELETE")) {
      const id = decodeSegment(message[1]!);
      sendJson(res, 200, method === "DELETE" ? await hub.deleteMessage(id)
        : await hub.editMessage(id, await readJsonBody(req, maxJsonBytes)));
      return;
    }

    if (method === "POST" && path === "/api/messages/rewrite") {
      sendJson(res, 200, await hub.rewriteMessage(await readJsonBody<RewriteMessageRequest>(req, maxJsonBytes)));
      return;
    }

    const actions = path.match(/^\/api\/threads\/([^/]+)\/actions$/);
    if (method === "POST" && actions) {
      const body = await readJsonBody<ThreadActionRequest>(req, maxJsonBytes);
      sendJson(res, 200, await hub.performThreadAction(decodeSegment(actions[1]!), body));
      return;
    }

    if (method === "POST" && path === "/api/actions/sign") {
      sendJson(res, 200, hub.actions.sign(await readJsonBody<unknown>(req, maxJsonBytes)));
      return;
    }

    if (method === "POST" && path === "/api/actions") {
      sendJson(res, 200, hub.actions.execute(await readJsonBody<unknown>(req, maxJsonBytes)));
      return;
    }

    if (method === "POST" && path === "/api/actions/batch") {
      sendJson(res, 200, hub.actions.executeBatch(await readJsonBody<unknown>(req, maxJsonBytes)));
      return;
    }

    if (method === "POST" && path === "/api/messages/prepare") {
      const body = await readJsonBody<PrepareMessageRequest>(req, maxJsonBytes);
      const result = await hub.prepareMessage(body);
      sendJson(res, 200, result);
      return;
    }

    if (method === "GET" && path === "/api/new-chat/options") {
      sendJson(res, 200, hub.newChatOptions({
        contactId: url.searchParams.get("contactId") ?? undefined,
        address: url.searchParams.get("address") ?? undefined,
      }));
      return;
    }

    if (method === "POST" && path === "/api/new-chat/prepare") {
      sendJson(res, 200, await hub.prepareNewChat(await readJsonBody<PrepareNewChatRequest>(req, maxJsonBytes)));
      return;
    }

    const contactThread = path.match(/^\/api\/contacts\/([^/]+)\/latest-thread$/);
    if (method === "GET" && contactThread) {
      const channel = url.searchParams.get("channel") ?? undefined;
      sendJson(res, 200, hub.latestThreadForContact(decodeSegment(contactThread[1]!), channel));
      return;
    }

    if (method === "POST" && path === "/api/messages/send") {
      const body = await readJsonBody<SendMessageRequest>(req, maxJsonBytes);
      const result = await hub.sendMessage(body);
      sendJson(res, 200, result);
      return;
    }

    if (method === "GET" && path === "/api/search") {
      const q = url.searchParams.get("q") ?? "";
      const result = hub.search({
        q,
        channel: url.searchParams.get("channel") ?? undefined,
        clientId: url.searchParams.get("clientId") ?? undefined,
        limit: parseIntParam(url.searchParams.get("limit")),
      });
      sendJson(res, 200, result);
      return;
    }

    if (method === "GET" && path === "/api/contacts") {
      sendJson(res, 200, hub.listContacts());
      return;
    }

    if (method === "POST" && path === "/api/contacts") {
      const body = await readJsonBody<
        UpsertContactRequest | { readonly contacts: readonly UpsertContactRequest[] }
      >(req, maxJsonBytes);
      if ("contacts" in body && Array.isArray(body.contacts)) {
        const saved = body.contacts.map((item) => hub.upsertContact(item));
        sendJson(res, 200, { ok: true, count: saved.length, contacts: saved });
        return;
      }
      const contact = hub.upsertContact(body as UpsertContactRequest);
      sendJson(res, 200, { ok: true, contact });
      return;
    }

    if (method === "POST" && path === "/api/clients") {
      const body = await readJsonBody<
        ClientConfig | { readonly clients: readonly ClientConfig[] }
      >(req, maxJsonBytes);
      if ("clients" in body && Array.isArray(body.clients)) {
        const saved = body.clients.map((item) => hub.upsertClient(item));
        sendJson(res, 200, { ok: true, count: saved.length, clients: saved });
        return;
      }
      const client = hub.upsertClient(body as ClientConfig);
      sendJson(res, 200, { ok: true, client });
      return;
    }

    if (method === "POST" && path === "/api/organize") {
      const body = await readJsonBody<{
        readonly force?: boolean;
        readonly clients?: readonly ClientConfig[];
        readonly contacts?: readonly UpsertContactRequest[];
        readonly selfHandles?: readonly string[];
        readonly mutedHandles?: readonly string[];
      }>(req, maxJsonBytes);
      sendJson(res, 200, hub.reorganize(body));
      return;
    }

    if (method === "POST" && path === "/api/attachments") {
      const contentType = getHeader(req, "content-type") ?? "application/octet-stream";
      if (contentType.toLowerCase().includes("application/json")) {
        const body = await readJsonBody<{
          name?: string;
          mime?: string;
          bytesBase64?: string;
          messageId?: string;
        }>(req, Math.ceil(hub.config.media.maxAttachmentBytes * 1.4) + 8192);
        if (typeof body.bytesBase64 !== "string") {
          throw new HubError(400, "invalid_request", "bytesBase64 is required");
        }
        const buf = Buffer.from(body.bytesBase64, "base64");
        const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        const attachment = await hub.saveAttachment({
          bytes,
          name: body.name ?? url.searchParams.get("name"),
          mime: body.mime ?? "application/octet-stream",
          messageId: body.messageId ?? null,
        });
        sendJson(res, 201, { attachment });
        return;
      }

      const bytes = await readBodyBytes(req, hub.config.media.maxAttachmentBytes + 1);
      const attachment = await hub.saveAttachment({
        bytes,
        name: getHeader(req, "x-attachment-name") ?? url.searchParams.get("name"),
        mime: contentType,
        messageId: getHeader(req, "x-message-id") ?? url.searchParams.get("messageId"),
      });
      sendJson(res, 201, { attachment });
      return;
    }

    const attachmentGetMatch = path.match(/^\/api\/attachments\/([^/]+)$/);
    if (method === "GET" && attachmentGetMatch) {
      const attId = decodeSegment(attachmentGetMatch[1]!);
      const loaded = await hub.readAttachment(attId);
      if (!loaded) {
        sendJson(res, 404, { code: "attachment_not_found", message: `Attachment "${attId}" not found` });
        return;
      }
      const size = loaded.bytes.byteLength;
      const range = getHeader(req, "range");
      let start = 0;
      let end = size - 1;
      res.setHeader("accept-ranges", "bytes");
      if (range !== undefined) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
        if (!match || (!match[1] && !match[2])) {
          start = size;
        } else if (!match[1]) {
          start = Math.max(0, size - Number(match[2]));
        } else {
          start = Number(match[1]);
          if (match[2]) end = Math.min(end, Number(match[2]));
        }
        if (start > end || start >= size) {
          res.writeHead(416, { "content-range": `bytes */${size}` });
          res.end();
          return;
        }
        res.setHeader("content-range", `bytes ${start}-${end}/${size}`);
      }
      res.writeHead(range ? 206 : 200, {
        "content-type": loaded.mime,
        "content-length": end - start + 1,
        "content-disposition": contentDisposition(loaded.name),
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=3600",
      });
      res.end(loaded.bytes.subarray(start, end + 1));
      return;
    }

    sendJson(res, 404, { code: "not_found", message: `Unknown route ${method} ${path}` });
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (err instanceof HubError) {
        sendJson(res, err.status, {
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        });
        return;
      }
      sendJson(res, 500, {
        code: "internal_error",
        message: err instanceof Error ? err.message : "Internal server error",
      });
    });
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  return {
    server,
    listen(port = hub.config.server.port, host = hub.config.server.host) {
      return new Promise((resolve, reject) => {
        const onError = (err: Error) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          const addr = server.address() as AddressInfo;
          const resolvedHost = addr.address === "::" ? "127.0.0.1" : addr.address;
          resolve({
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
      for (const cleanup of [...activeSseCleanups]) {
        cleanup();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
