import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ContractorMeResponse } from "@comms-hub/contracts";
import { createContractorWorkspace, draftTooLong, notFound, Refusal } from "../contractor/workspace.ts";
import { CONTRACTOR_CHANNELS, type ContractorPersonRecord } from "../store/sqliteStore.ts";
import type { CommsHub } from "../supervisor/hub.ts";
import { loginEmail, verifyCloudflareJwtClaims } from "./cloudflareJwt.ts";
import { createContractorMcpServer } from "./contractorMcp.ts";
import {
  contentDisposition, getHeader, readBodyBytes, sendJson, sendMcpReply, serverHandle, type HubServerHandle,
} from "./http.ts";
import { answerMcpRequest } from "./mcpHttp.ts";

export const MAX_CONTRACTOR_BODY_BYTES = 65_536;
const SEEN_INTERVAL_MS = 60_000;

const PAGE_DIR = fileURLToPath(new URL("../../../web/dist-contractor", import.meta.url));
const PAGE_TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};

const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; " +
    "font-src 'self'; manifest-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "cross-origin-opener-policy": "same-origin",
  "cache-control": "no-store",
};

export interface ContractorServerOptions {
  readonly fetchImpl?: typeof fetch;
  /** The folder with the built page. */
  readonly pageDir?: string;
}

interface PageFile {
  readonly type: string;
  readonly bytes: Uint8Array;
}

/** The page by request path, read once. A request is only ever looked up here, so it cannot name another file. */
function loadPage(dir: string): ReadonlyMap<string, PageFile> {
  const page = new Map<string, PageFile>();
  try {
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const type = PAGE_TYPES[extname(entry.name)];
      if (!entry.isFile() || !type) continue;
      const file = join(entry.parentPath, entry.name);
      page.set(`/${relative(dir, file).split(sep).join("/")}`, { type, bytes: readFileSync(file) });
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const start = page.get("/contractor.html") ?? page.get("/index.html");
  if (start) page.set("/", start);
  else console.warn(`comms-hub: contractorAccess: there is no page in ${dir}, so only the API works. Build the web package first`);
  return page;
}

function readBody(req: IncomingMessage): Promise<string> {
  if (Number(getHeader(req, "content-length") ?? 0) > MAX_CONTRACTOR_BODY_BYTES) throw draftTooLong();
  return readBodyBytes(req, MAX_CONTRACTOR_BODY_BYTES).then((bytes) => Buffer.from(bytes).toString("utf8"), () => {
    throw draftTooLong();
  });
}

async function readJson(req: IncomingMessage): Promise<object> {
  if (!/^application\/json\s*(;|$)/i.test(getHeader(req, "content-type") ?? "")) {
    throw new Refusal(415, "unsupported_media_type", "Send application/json");
  }
  const text = await readBody(req);
  try {
    return JSON.parse(text) ?? {};
  } catch {
    throw new Refusal(400, "invalid_json", "The request is not valid JSON");
  }
}

/** The Access login travels in a cookie, so another site must not be able to change anything with it. */
function requireSameOrigin(req: IncomingMessage): void {
  const origin = URL.parse(getHeader(req, "origin") ?? "");
  if (!origin || origin.host !== getHeader(req, "host") || getHeader(req, "sec-fetch-site") !== "same-origin") {
    throw new Refusal(403, "cross_origin", "Use the contractor page for this");
  }
}

/**
 * The contractor listener. It has its own short route list, so an owner route can never be reached through it.
 */
export function createContractorServer(hub: CommsHub, opts: ContractorServerOptions = {}): HubServerHandle {
  const access = hub.config.contractorAccess;
  if (!access.enabled) throw new Error("contractorAccess is not enabled");
  const fetchImpl = opts.fetchImpl ?? fetch;
  const { store } = hub;
  const workspace = createContractorWorkspace(hub);
  const page = loadPage(opts.pageDir ?? PAGE_DIR);
  // The start page names every script by a hash of its content, so it changes with each build.
  const pageVersion = createHash("sha256").update(page.get("/")?.bytes ?? "").digest("hex").slice(0, 12);

  const signedInPerson = async (req: IncomingMessage): Promise<ContractorPersonRecord | null> => {
    const jwt = getHeader(req, "cf-access-jwt-assertion");
    const email = jwt ? loginEmail(await verifyCloudflareJwtClaims(
      jwt, access.cloudflareAccess, fetchImpl, hub.config.auth.cloudflareAccess.audience).catch(() => null)) : null;
    const person = email ? store.findContractorByEmail(email) : null;
    return person?.enabled ? person : null;
  };

  const unauthorized = () => new Refusal(401, "unauthorized", "Sign in with an account that has access");
  const requireMcp = (person: ContractorPersonRecord) => {
    if (!person.mcpEnabled) throw new Refusal(403, "mcp_off", "MCP is turned off for this account");
  };
  /** WARNING: A body or a file can take long to arrive. Call this after waiting for one, because access can end meanwhile. */
  const signedInStill = async (req: IncomingMessage, { id }: ContractorPersonRecord): Promise<ContractorPersonRecord> => {
    const person = await signedInPerson(req);
    if (person?.id !== id) throw unauthorized();
    return person;
  };

  for (const person of store.listContractorPeople()) {
    for (const { threadId, visibleFrom } of store.listContractorGrants(person.id)) {
      const thread = store.getThread(threadId);
      const isDatedEmail = thread?.channel === "gmail" && visibleFrom !== 0;
      if (thread?.id === threadId && CONTRACTOR_CHANNELS.includes(thread.channel) && !isDatedEmail) continue;
      console.warn(`comms-hub: contractorAccess: ${person.id} cannot see thread ${threadId}, because ${
        !thread ? "it is not in this hub"
          : thread.id !== threadId ? `it was merged into ${thread.id}`
          : isDatedEmail ? "email is shared only as a whole. Share it again in the app"
          : `${thread.channel} is not supported`}`);
    }
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const person = await signedInPerson(req);
    if (!person) throw unauthorized();
    const now = hub.nowFn();
    if (now - (person.lastSeenAt ?? 0) >= SEEN_INTERVAL_MS) store.setContractorSeen(person.id, now);

    // Paths are matched as sent. Encoded characters, dot segments and doubled slashes match nothing.
    const [path = "", search = ""] = (req.url ?? "").split("?", 2);
    const route = `${req.method} ${path}`;
    const query = Object.fromEntries(new URLSearchParams(search));

    if (path === "/mcp") {
      requireMcp(person);
      // WARNING: One request can hold many calls that run one after another, so each call needs the switches as they are now.
      const currentPerson = () => {
        const current = store.getContractorPerson(person.id);
        if (!current?.enabled || current.email !== person.email) throw unauthorized();
        requireMcp(current);
        return current;
      };
      return sendMcpReply(res, await answerMcpRequest(createContractorMcpServer(workspace, currentPerson), {
        method: req.method ?? "",
        headers: req.headers,
        readText: async () => {
          const text = await readBody(req);
          requireMcp(await signedInStill(req, person));
          return text;
        },
      }));
    }

    const file = req.method === "GET" ? page.get(path) : undefined;
    if (file) {
      // The build puts a hash of the content in these names.
      if (path.startsWith("/assets/")) res.setHeader("cache-control", "private, max-age=31536000, immutable");
      res.writeHead(200, { "content-type": file.type, "content-length": file.bytes.byteLength }).end(file.bytes);
      return;
    }
    if (route === "GET /") {
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8" }).end("This page is not available yet.");
      return;
    }
    if (route === "GET /api/me") {
      return sendJson(res, 200, { ...workspace.me(person), pageVersion } satisfies ContractorMeResponse);
    }
    if (route === "GET /api/threads") return sendJson(res, 200, workspace.listThreads(person));
    if (route === "GET /api/drafts") return sendJson(res, 200, workspace.listDrafts(person));
    if (route === "GET /api/search") return sendJson(res, 200, workspace.search(person, query));

    const messages = /^GET \/api\/threads\/([\w-]+)\/messages$/.exec(route);
    if (messages) return sendJson(res, 200, workspace.readThread(person, messages[1]!, query));

    const attachment = /^GET \/api\/attachments\/([\w-]+)\.(\d{1,4})$/.exec(route);
    if (attachment) {
      const { bytes, mime, name } = await workspace.loadFile(person, attachment[1]!, Number(attachment[2]));
      await signedInStill(req, person);
      res.writeHead(200, {
        "content-type": mime, "content-length": bytes.byteLength, "content-disposition": contentDisposition(name),
      }).end(bytes);
      return;
    }

    const read = /^POST \/api\/threads\/([\w-]+)\/read$/.exec(route);
    if (read) {
      requireSameOrigin(req);
      const body = await readJson(req);
      workspace.markRead(await signedInStill(req, person), read[1]!, body);
      return sendJson(res, 200, { ok: true });
    }

    const newDraft = /^POST \/api\/threads\/([\w-]+)\/drafts$/.exec(route);
    if (newDraft) {
      requireSameOrigin(req);
      const body = await readJson(req);
      const { draft, created } = workspace.saveDraft(await signedInStill(req, person), newDraft[1]!, body);
      return sendJson(res, created ? 201 : 200, { draft });
    }

    const sentDraft = /^POST \/api\/drafts\/([\w-]+)\/send$/.exec(route);
    if (sentDraft) {
      requireSameOrigin(req);
      const body = await readJson(req);
      return sendJson(res, 200, await workspace.sendDraft(await signedInStill(req, person), sentDraft[1]!, body));
    }

    const savedDraft = /^DELETE \/api\/drafts\/([\w-]+)$/.exec(route);
    if (savedDraft) {
      requireSameOrigin(req);
      return sendJson(res, 200, workspace.withdrawDraft(person, savedDraft[1]!));
    }

    throw notFound();
  };

  const server = createServer((req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    void handleRequest(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (!req.complete) res.setHeader("connection", "close");
      if (err instanceof Refusal) {
        sendJson(res, err.status, { code: err.code, message: err.message });
        return;
      }
      console.error("comms-hub: contractor request failed:", err);
      sendJson(res, 500, { code: "internal_error", message: "Something went wrong" });
    });
  });
  return serverHandle(server, access);
}
