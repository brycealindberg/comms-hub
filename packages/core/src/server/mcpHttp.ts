import type { IncomingHttpHeaders } from "node:http";
import {
  CommsHubMcpServer,
  SUPPORTED_PROTOCOL_VERSIONS,
  type JsonRpcResponse,
  type McpJsonRpcServer,
  type McpHubBackend,
} from "@comms-hub/cli";
import { HubError } from "../errors.ts";
import type { CommsHub } from "../supervisor/hub.ts";
import { buildOpenApiDocument } from "./openapi.ts";

const MAX_BATCH = 50;

export interface McpHttpRequest {
  readonly method: string;
  readonly headers: IncomingHttpHeaders;
  readonly readText: () => Promise<string>;
}

export interface McpHttpReply {
  readonly status: number;
  readonly body?: unknown;
  readonly allow?: string;
}

function createHubBackend(hub: CommsHub): McpHubBackend {
  return {
    health: () => hub.health(),
    listThreads: async (query) => hub.listThreads(query),
    claimThread: async (threadId, req) => ({ claim: hub.queue.claimThread({ ...req, threadId }) }),
    releaseThreadClaim: async (threadId, req) => ({ released: hub.queue.releaseClaim({ ...req, threadId }) }),
    listClaims: async (query) => ({ claims: hub.queue.listClaims(query) }),
    getThreadMessages: async (threadId, opts) => hub.getThreadMessages(threadId, opts),
    search: async (query) => hub.search(query),
    listProfiles: async () => hub.listProfiles(),
    rewriteMessage: (req) => hub.rewriteMessage(req),
    performThreadAction: (threadId, req) => hub.performThreadAction(threadId, req),
    prepareMessage: (req) => hub.prepareMessage(req),
    sendMessage: (req) => hub.sendMessage(req),
    uploadAttachment: async ({ name, mime, bytesBase64 }) =>
      ({ attachment: await hub.saveAttachment({ name, mime, bytes: Buffer.from(bytesBase64, "base64") }) }),
    downloadAttachment: async (id) => {
      const file = await hub.readAttachment(id);
      if (!file) throw new HubError(404, "attachment_not_found", `Attachment "${id}" not found`);
      return file;
    },
    markRead: async (threadId) => ({ thread: await hub.markThreadRead(threadId) }),
    signActions: async (req) => hub.actions.sign(req),
    executeActionBatch: async (req) => hub.actions.executeBatch(req),
    digest: async (query) => hub.digest(query),
    listReceipts: async (query) => hub.store.listReceipts(query),
    syncNow: (req) => hub.syncNow(req),
    reactMessage: (messageId, req) => hub.reactMessage(messageId, req),
    editMessage: (messageId, req) => hub.editMessage(messageId, req),
    deleteMessage: (messageId) => hub.deleteMessage(messageId),
    submitDecisionFeedback: async (threadId, req) => hub.submitDecisionFeedback(threadId, req),
    recomputeDecisions: (req) => hub.recomputeDecisions(req),
    getDecisionStats: async () => hub.getDecisionStats(),
    listWebhooks: async () => hub.webhooks.list(),
    listWebhookDeliveries: async (id, opts) => hub.webhooks.deliveries(id, opts?.limit),
    createWebhook: async (req) => hub.webhooks.create(req),
    deleteWebhook: async (webhookId) => hub.webhooks.delete(webhookId),
    testWebhook: (webhookId) => hub.webhooks.test(webhookId),
    getOpenApi: async () => buildOpenApiDocument(hub.config.version),
  };
}

/** Only a browser sends `Sec-Fetch-Site`, so a script or an AI tool is never refused by it. */
export function isFromAnotherSite(headers: IncomingHttpHeaders): boolean {
  return ["cross-site", "same-site"].includes(String(headers["sec-fetch-site"]));
}

function isSameOrigin(headers: IncomingHttpHeaders): boolean {
  if (isFromAnotherSite(headers)) return false;
  if (headers.origin === undefined) return true;
  const origin = URL.parse(headers.origin);
  return origin !== null && origin.host === headers.host?.toLowerCase();
}

function isClientResponse(message: unknown): boolean {
  return typeof message === "object" && message !== null && !("method" in message) &&
    ("result" in message || "error" in message);
}

function rejection(status: number, code: number, message: string): McpHttpReply {
  return { status, body: { jsonrpc: "2.0", id: null, error: { code, message } } };
}

export function createHubMcpServer(hub: CommsHub): McpJsonRpcServer {
  return new CommsHubMcpServer(createHubBackend(hub), { serverName: "@comms-hub/core", singleToolPage: true });
}

/** Stateless Streamable HTTP transport: each POST is answered with JSON, with no session or SSE stream. */
export async function answerMcpRequest(
  server: McpJsonRpcServer, { method, headers, readText }: McpHttpRequest,
): Promise<McpHttpReply> {
  if (!isSameOrigin(headers)) return rejection(403, -32600, "Cross-origin MCP requests are not allowed");
  if (method !== "POST") {
    return { ...rejection(405, -32600, "Use POST for MCP requests"), allow: "POST" };
  }
  if (!/^application\/json\s*(;|$)/i.test(headers["content-type"] ?? "")) {
    return rejection(415, -32600, "Content-Type must be application/json");
  }
  const version = headers["mcp-protocol-version"];
  if (version !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.has(String(version))) {
    return rejection(400, -32600, "Unsupported MCP-Protocol-Version");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readText());
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return rejection(400, -32700, "Parse error");
  }
  const isBatch = Array.isArray(parsed);
  const messages: readonly unknown[] = isBatch ? parsed as unknown[] : [parsed];
  if (messages.length === 0 || messages.length > MAX_BATCH) {
    return rejection(400, -32600, `Invalid Request: a batch must hold 1 to ${MAX_BATCH} messages`);
  }

  const responses: JsonRpcResponse[] = [];
  for (const message of messages) {
    if (isClientResponse(message)) continue;
    const response = await server.handleMessage(message);
    if (response) responses.push(response);
  }
  if (responses.length === 0) return { status: 202 };
  return { status: 200, body: isBatch ? responses : responses[0] };
}
