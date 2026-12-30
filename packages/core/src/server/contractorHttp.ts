import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  blocksToPlainText,
  truncatePreview,
  type BlockNode,
  type CommsMessage,
  type CommsThread,
  type InlineNode,
} from "@comms-hub/contracts";
import type { ContractorPersonConfig } from "../config.ts";
import { computeTextHash } from "../policy/gate.ts";
import { isRawHandleTitle, type ContractorDraftRecord } from "../store/sqliteStore.ts";
import { UUID_RE, type CommsHub } from "../supervisor/hub.ts";
import { contractorOf, verifyCloudflareJwtClaims } from "./cloudflareJwt.ts";
import { contentDisposition, getHeader, readBodyBytes, sendJson, serverHandle, type HubServerHandle } from "./http.ts";

export const MAX_CONTRACTOR_BODY_BYTES = 65_536;
export const MAX_CONTRACTOR_DRAFT_CHARS = 8_000;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 50;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

const PAGE_FILES: Readonly<Record<string, readonly [file: string, type: string]>> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
};

const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "cross-origin-opener-policy": "same-origin",
  "cache-control": "no-store",
};

export interface ContractorServerOptions {
  readonly fetchImpl?: typeof fetch;
}

/** The only errors a contractor sees. Any other error becomes a plain 500. */
class Refusal extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const notFound = () => new Refusal(404, "not_found", "Not found");

interface AllowedThread {
  readonly thread: CommsThread;
  readonly visibleFrom: number;
}

/** Titles and sender names are sometimes a phone number, an email or a channel id. Those stay with the owner. */
function safeName(name: string, fallback: string, ids: readonly (string | null | undefined)[], isList = false): string {
  const parts = isList ? name.split(",") : [name];
  return !name.trim() || parts.some((part) => ids.includes(part.trim()) || isRawHandleTitle(part)) ? fallback : name;
}

const PLAIN_MENTION: Readonly<Record<string, string>> = { "#": "#channel", "@": "@someone" };
/** A Slack mention with no known name, also where it is not parsed as one, such as inside code. */
const SLACK_ID_RE = /<?([#@])[CDGUW](?=[A-Z]*\d)[A-Z0-9]{7,}(?:\|[^<>\n]*)?>?/g;

function plainInline(nodes: readonly InlineNode[]): InlineNode[] {
  return nodes.map((node): InlineNode => {
    if (node.kind === "link") {
      const target = node.href.replace(/^mailto:|\/$/g, "");
      const isTarget = node.truncatedUrl || target.endsWith(node.label.replace(/\/$/, ""));
      return { kind: "text", text: isTarget ? target : `${node.label} (${target})` };
    }
    if (node.kind === "mention" && (node.label === node.raw || /^[@#][A-Z0-9]{7,}$/.test(node.label))) {
      return { kind: "text", text: PLAIN_MENTION[node.label[0]!] ?? "@someone" };
    }
    return "children" in node ? { ...node, children: plainInline(node.children) } : node;
  });
}

function plainBlock(block: BlockNode): BlockNode {
  switch (block.kind) {
    case "paragraph":
    case "heading":
      return { ...block, children: plainInline(block.children) };
    case "list":
      return { ...block, items: block.items.map(plainInline) };
    case "blockquote":
      return { ...block, children: block.children.map(plainBlock) };
    default:
      return block;
  }
}

const FORWARDED_MAIL_RE = /^(?:--.*\b(?:forwarded|original) message\b|begin forwarded message\b)/i;
const MAIL_ATTRIBUTION_RE = /\bwrote\s*:$|\b(?:a écrit|schrieb|escribió|ha scritto|escreveu|schreef)(?!\p{L})/iu;
const MAIL_ATTRIBUTION_LEAD_RE = /^(?:on|le|am|el|il|em|op)\b|@|\b\d{4}\b|\d:\d\d/i;
const MAIL_FROM_RE = /^from:/i;
const MAIL_HEADER_RE = /^(?:sent|date|to|cc|subject):/i;
const MAIL_INLINE_HEADER_RE = /\s[*_]*(?:sent|date|to|cc|subject):/i;

const isMailAttribution = (line: string) => line.endsWith(":") && MAIL_ATTRIBUTION_RE.test(line);

/** Without the quote marks and the bold or italic marks around it. A loop, because a long line would make a pattern slow. */
function bareLine(line: string): string {
  let end = line.length;
  while (end > 0 && /[\s*_]/.test(line[end - 1]!)) end -= 1;
  return line.slice(0, end).replace(/^[\s>*_]+/, "");
}

/**
 * Cuts an email at the first line that looks like the start of older mail. The hub's own split keeps the text when it is
 * not sure, so the owner misses nothing. A contractor gets the opposite: new text may be hidden, old text should not show.
 */
function withoutEarlierMail(text: string): string {
  const raw = text.split("\n");
  const lines = raw.map(bareLine);
  let start = lines.findIndex((line, i) => FORWARDED_MAIL_RE.test(line) || isMailAttribution(line) ||
    (MAIL_FROM_RE.test(line) &&
      (MAIL_INLINE_HEADER_RE.test(line) || lines.slice(i + 1, i + 7).some((next) => MAIL_HEADER_RE.test(next)))));
  if (start === -1) return text;
  if (isMailAttribution(lines[start]!)) {
    // A long attribution wraps, so the sender's name and address can be on the lines above "wrote:".
    const end = start;
    for (let i = end - 1; i >= Math.max(0, end - 2) && lines[i]; i -= 1) {
      if (MAIL_ATTRIBUTION_LEAD_RE.test(lines[i]!)) start = i;
    }
  }
  return raw.slice(0, start).join("\n").trimEnd();
}

/** Emails repeat older mail below or between the new lines. That part and the signature are left out. */
function messageText(message: CommsMessage): { readonly text: string; readonly earlierTextHidden: boolean } {
  const formatted = message.formatted;
  if (message.deleted || !formatted) return { text: "", earlierTextHidden: false };
  const isEmail = formatted.layout === "email";
  const blocks = isEmail ? formatted.blocks.filter((block) => block.kind !== "blockquote") : formatted.blocks;
  const shown = blocksToPlainText(blocks.map(plainBlock));
  const text = isEmail ? withoutEarlierMail(shown)
    : message.channel === "slack" ? shown.replace(SLACK_ID_RE, (_, sign: string) => PLAIN_MENTION[sign]!) : shown;
  return {
    text,
    earlierTextHidden: isEmail &&
      (formatted.quoted !== null || blocks.length < formatted.blocks.length || text.length < shown.trimEnd().length),
  };
}

const oneLine = (text: string) => truncatePreview(text.replace(/\s+/g, " ").trim());

async function readDraft(req: IncomingMessage): Promise<{ readonly text: string; readonly clientRequestId: string }> {
  if (!/^application\/json\s*(;|$)/i.test(getHeader(req, "content-type") ?? "")) {
    throw new Refusal(415, "unsupported_media_type", "Send application/json");
  }
  const tooLarge = new Refusal(413, "too_large", "This draft is too long");
  if (Number(getHeader(req, "content-length") ?? 0) > MAX_CONTRACTOR_BODY_BYTES) throw tooLarge;
  const bytes = await readBodyBytes(req, MAX_CONTRACTOR_BODY_BYTES).catch(() => {
    throw tooLarge;
  });
  let body: { readonly text?: unknown; readonly clientRequestId?: unknown } | null;
  try {
    body = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new Refusal(400, "invalid_json", "The request is not valid JSON");
  }
  const { text, clientRequestId } = body ?? {};
  if (typeof text !== "string" || !text.trim()) throw new Refusal(400, "invalid_text", "Write a reply first");
  if (text.length > MAX_CONTRACTOR_DRAFT_CHARS) throw tooLarge;
  if (typeof clientRequestId !== "string" || !UUID_RE.test(clientRequestId)) {
    throw new Refusal(400, "invalid_client_request_id", "clientRequestId must be a valid UUID");
  }
  return { text, clientRequestId };
}

/** The Access login travels in a cookie, so another site must not be able to post with it. */
function requireSameOrigin(req: IncomingMessage): void {
  const origin = URL.parse(getHeader(req, "origin") ?? "");
  if (!origin || origin.host !== getHeader(req, "host") || getHeader(req, "sec-fetch-site") !== "same-origin") {
    throw new Refusal(403, "cross_origin", "Save drafts from the contractor page");
  }
}

/**
 * The contractor listener. It has its own short route list, so an owner route can never be reached through it.
 * Every response is built field by field.
 */
export function createContractorServer(hub: CommsHub, opts: ContractorServerOptions = {}): HubServerHandle {
  const access = hub.config.contractorAccess;
  if (!access.enabled) throw new Error("contractorAccess is not enabled");
  const fetchImpl = opts.fetchImpl ?? fetch;
  const { store } = hub;
  const ownerName = hub.config.ownerNames?.[0] ?? "Owner";
  const page = new Map(Object.entries(PAGE_FILES).map(([path, [file, type]]) =>
    [path, { type, bytes: readFileSync(new URL(`./contractor/${file}`, import.meta.url)) }]));

  const signedInPerson = async (req: IncomingMessage): Promise<ContractorPersonConfig | undefined> => {
    const jwt = getHeader(req, "cf-access-jwt-assertion");
    const claims = jwt
      ? await verifyCloudflareJwtClaims(jwt, access.cloudflareAccess, fetchImpl, hub.config.auth.cloudflareAccess.audience)
        .catch(() => null)
      : null;
    return contractorOf(claims, access.people);
  };

  /** WARNING: A merged thread answers to its old id, so the check must use the id the store returns. */
  const allowedThread = (person: ContractorPersonConfig, requestedId: string): AllowedThread | null => {
    const thread = store.getThread(requestedId);
    const grant = thread && person.threads.find(({ id }) => id === thread.id);
    return grant ? { thread, visibleFrom: Date.parse(grant.visibleFrom) } : null;
  };

  const senderName = (thread: CommsThread, message: CommsMessage) => message.isFromMe
    ? ownerName : safeName(message.sender, "Contact", [message.senderId, thread.externalId]);

  const quoteView = ({ thread, visibleFrom }: AllowedThread, message: CommsMessage) => {
    // An email's reply header names the mail it answers. It quotes nothing.
    if (message.deleted || !message.replyTo || message.formatted?.layout === "email") return null;
    const quoted = message.replyTo.id ? store.getVisibleMessage(thread, visibleFrom, message.replyTo.id) : null;
    return quoted && !quoted.deleted
      ? { sender: senderName(thread, quoted), text: oneLine(messageText(quoted).text) }
      : { sender: null, text: null };
  };

  const messageView = (allowed: AllowedThread, message: CommsMessage) => {
    const reactions = new Map<string, number>();
    for (const reaction of message.deleted ? [] : message.reactions) {
      const emoji = reaction.emoji ?? reaction.key;
      reactions.set(emoji, (reactions.get(emoji) ?? 0) + 1);
    }
    return {
      id: message.id,
      sender: senderName(allowed.thread, message),
      fromOwner: message.isFromMe,
      sentAt: message.ts,
      ...messageText(message),
      deleted: message.deleted,
      quote: quoteView(allowed, message),
      attachments: (message.deleted ? [] : message.attachments).map((file, index) => ({
        // The hub's own file ids contain the channel's message ids.
        id: `${message.id}.${index}`,
        name: file.name ?? null,
        isImage: IMAGE_TYPES.includes(file.mime ?? ""),
        size: file.size ?? null,
        transcript: file.transcript ?? null,
      })),
      reactions: [...reactions].map(([emoji, count]) => ({ emoji, count })),
    };
  };

  const threadView = ({ thread, visibleFrom }: AllowedThread) => {
    const latest = store.listVisibleMessages(thread, visibleFrom, { limit: 1 }).messages[0];
    const { text, earlierTextHidden } = latest ? messageText(latest) : { text: "", earlierTextHidden: false };
    const preview = !latest ? null
      : latest.deleted ? "Deleted message"
      : oneLine(text) || (latest.attachments.length ? "File" : earlierTextHidden ? "Earlier email text is hidden" : "");
    return {
      id: thread.id,
      // WARNING: The hub titles an email with the subject of its newest mail, which can be an unsent draft or too old to show.
      title: thread.channel === "gmail"
        ? safeName(latest?.deleted ? "" : latest?.subject ?? "", "Email conversation", [thread.externalId])
        : safeName(thread.title, "Unnamed conversation", [thread.externalId], true),
      channel: thread.channel,
      lastMessageAt: latest?.ts ?? null,
      preview,
    };
  };

  const draftView = (draft: ContractorDraftRecord) => {
    const delivery = draft.outboxDraftId ? store.getOutboxByDraftId(draft.outboxDraftId)?.state : undefined;
    return {
      id: draft.id,
      threadId: draft.threadId,
      text: draft.text,
      state: draft.state === "rejected" ? "not_approved"
        : draft.state === "pending" || (delivery === "failed_before_send" && !draft.mayHaveSent) ? "waiting"
        : delivery === "sent" ? "sent" : "approved",
      reason: draft.state === "rejected" ? draft.reason : null,
      createdAt: draft.createdAt,
    };
  };

  const sendAttachment = async (res: ServerResponse, person: ContractorPersonConfig, messageId: string, index: number) => {
    const threadId = store.getMessageById(messageId)?.threadId;
    const allowed = threadId ? allowedThread(person, threadId) : null;
    const message = allowed && store.getVisibleMessage(allowed.thread, allowed.visibleFrom, messageId);
    const file = message && !message.deleted ? message.attachments[index] : undefined;
    if (!message || !file || store.getAttachment(file.id)?.messageId !== message.id) throw notFound();
    const loaded = await hub.readAttachment(file.id).catch(() => null);
    if (!loaded) throw new Refusal(503, "file_unavailable", "This file could not be loaded. Try again later");
    res.writeHead(200, {
      "content-type": IMAGE_TYPES.includes(loaded.mime) ? loaded.mime : "application/octet-stream",
      "content-length": loaded.bytes.byteLength,
      "content-disposition": contentDisposition(loaded.name),
    });
    res.end(loaded.bytes);
  };

  const saveDraft = async (req: IncomingMessage, res: ServerResponse, person: ContractorPersonConfig, threadId: string) => {
    requireSameOrigin(req);
    const { text, clientRequestId } = await readDraft(req);
    const allowed = allowedThread(person, threadId);
    if (!allowed) throw notFound();
    const { thread, visibleFrom } = allowed;
    const { draft, created } = store.addContractorDraft({
      personId: person.id,
      personName: person.name,
      threadId: thread.id,
      text,
      textHash: computeTextHash(text),
      sinceMessageId: store.listVisibleMessages(thread, visibleFrom, { limit: 1 }).messages[0]?.id ?? null,
      clientRequestId,
      createdAt: hub.nowFn(),
    });
    if (draft.text !== text || draft.threadId !== thread.id || (!created && draft.createdAt < visibleFrom)) {
      throw new Refusal(409, "client_request_id_conflict", "This request id was already used for another draft");
    }
    sendJson(res, created ? 201 : 200, { draft: draftView(draft) });
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const person = await signedInPerson(req);
    if (!person) throw new Refusal(401, "unauthorized", "Sign in with an account that has access");

    // Paths are matched as sent. Encoded characters, dot segments and doubled slashes match nothing.
    const [path = "", search = ""] = (req.url ?? "").split("?", 2);
    const route = `${req.method} ${path}`;

    const file = req.method === "GET" ? page.get(path) : undefined;
    if (file) {
      res.writeHead(200, { "content-type": file.type, "content-length": file.bytes.byteLength });
      res.end(file.bytes);
      return;
    }
    if (route === "GET /api/me") return sendJson(res, 200, { name: person.name });
    if (route === "GET /api/threads") {
      const threads = person.threads
        .flatMap(({ id }) => allowedThread(person, id) ?? [])
        .filter(({ thread }, index, all) => all.findIndex((other) => other.thread.id === thread.id) === index)
        .map(threadView)
        .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0));
      return sendJson(res, 200, { threads });
    }
    if (route === "GET /api/drafts") {
      const drafts = store.listContractorDrafts({ personId: person.id })
        .filter((draft) => draft.createdAt >= (allowedThread(person, draft.threadId)?.visibleFrom ?? Infinity))
        .map(draftView);
      return sendJson(res, 200, { drafts });
    }

    const messages = /^GET \/api\/threads\/([\w-]+)\/messages$/.exec(route);
    if (messages) {
      const allowed = allowedThread(person, messages[1]!);
      if (!allowed) throw notFound();
      const query = new URLSearchParams(search);
      const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(query.get("limit") ?? "", 10) || DEFAULT_PAGE_SIZE));
      const result = store.listVisibleMessages(allowed.thread, allowed.visibleFrom, {
        limit, before: query.get("before") ?? undefined,
      });
      return sendJson(res, 200, {
        messages: result.messages.map((message) => messageView(allowed, message)), more: result.more,
      });
    }

    const attachment = /^GET \/api\/attachments\/([\w-]+)\.(\d{1,4})$/.exec(route);
    if (attachment) return sendAttachment(res, person, attachment[1]!, Number(attachment[2]));

    const draft = /^POST \/api\/threads\/([\w-]+)\/drafts$/.exec(route);
    if (draft) return saveDraft(req, res, person, draft[1]!);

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
