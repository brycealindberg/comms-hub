import crypto from "node:crypto";
import type { CommsAttachment } from "@comms-hub/contracts";
import { normalizeEmail } from "@comms-hub/adapter-sdk";

export interface GmailMessageHeader {
  readonly name: string;
  readonly value: string;
}

export interface GmailMessageBody {
  readonly attachmentId?: string;
  readonly size?: number;
  readonly data?: string;
}

export interface GmailMessagePart {
  readonly partId?: string;
  readonly mimeType?: string;
  readonly filename?: string;
  readonly headers?: readonly GmailMessageHeader[];
  readonly body?: GmailMessageBody;
  readonly parts?: readonly GmailMessagePart[];
}

export interface DecodedGmailPayload {
  readonly text: string;
  readonly html: string | null;
  readonly attachments: readonly CommsAttachment[];
}

export interface Rfc2822AttachmentInput {
  readonly name: string;
  readonly mime: string;
  readonly bytesBase64: string;
}

export interface Rfc2822MessageInput {
  readonly from?: string | null;
  readonly to: readonly string[] | string;
  readonly cc?: readonly string[];
  readonly bcc?: readonly string[];
  readonly subject?: string | null;
  readonly inReplyTo?: string | null;
  readonly references?: readonly string[] | string | null;
  readonly text: string;
  readonly html?: string | null;
  readonly attachments?: readonly Rfc2822AttachmentInput[];
  readonly boundary?: string;
  readonly allowEmptyTo?: boolean;
}

const LINK_RE = /(?<url>(?:https?:\/\/|www\.)[^\s<>"]+)|(?<email>[\w.+-]+@[\w-]+(?:\.[\w-]+)+)/g;
const TRAILING_PUNCT = new Set([".", ",", ";", ":", "!", "?", "'", '"']);

function escapeHtml(value: string, escapeQuotes = false): string {
  let out = value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  if (escapeQuotes) {
    out = out.replaceAll('"', "&quot;");
  }
  return out;
}

function countChar(str: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === ch) count++;
  }
  return count;
}

function trimUrlTrailing(url: string): string {
  let trimmed = url;
  while (trimmed.length > 0) {
    const last = trimmed[trimmed.length - 1]!;
    if (TRAILING_PUNCT.has(last)) {
      trimmed = trimmed.slice(0, -1);
    } else if (last === ")" && countChar(trimmed, ")") > countChar(trimmed, "(")) {
      trimmed = trimmed.slice(0, -1);
    } else if (last === "]" && countChar(trimmed, "]") > countChar(trimmed, "[")) {
      trimmed = trimmed.slice(0, -1);
    } else {
      break;
    }
  }
  return trimmed;
}

function escapeTextSegment(segment: string): string {
  return escapeHtml(segment, false).replaceAll("  ", "&nbsp; ");
}

function formatHtmlLine(line: string): string {
  const parts: string[] = [];
  let pos = 0;
  LINK_RE.lastIndex = 0;
  for (const match of line.matchAll(LINK_RE)) {
    const idx = match.index ?? 0;
    if (idx < pos) continue;
    let raw = match[0];
    let href: string;
    if (match.groups?.url) {
      raw = trimUrlTrailing(raw);
      href = raw.startsWith("http") ? raw : `http://${raw}`;
    } else {
      raw = raw.replace(/\.+$/, "");
      href = `mailto:${raw}`;
    }
    if (!raw) continue;
    parts.push(escapeTextSegment(line.slice(pos, idx)));
    parts.push(`<a href="${escapeHtml(href, true)}">${escapeHtml(raw, false)}</a>`);
    pos = idx + raw.length;
  }
  parts.push(escapeTextSegment(line.slice(pos)));
  return parts.join("");
}

/**
 * Converts plain text into Gmail composer style HTML (`<div dir="ltr">...</div>`).
 * Mirrors the owner's gmail_html.py conventions so replies fold cleanly in Gmail.
 */
export function textToGmailHtml(text: string): string {
  const normalized = (text ?? "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replaceAll("\t", "    ");
  const lines = normalized.split("\n");
  while (lines.length > 0 && lines[0]!.trim() === "") {
    lines.shift();
  }
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") {
    lines.pop();
  }
  if (lines.length === 0) {
    throw new Error("email body is blank");
  }
  const rows = lines.map((ln) =>
    ln.trim() ? `<div>${formatHtmlLine(ln)}</div>` : "<div><br></div>",
  );
  return `<div dir="ltr">${rows.join("")}</div>`;
}

export function encodeBase64Url(input: string | Uint8Array): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  return buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeBase64Url(encoded: string): Buffer {
  const standard = encoded.replaceAll("-", "+").replaceAll("_", "/");
  const padLen = (4 - (standard.length % 4)) % 4;
  return Buffer.from(standard + "=".repeat(padLen), "base64");
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function encodeMimeHeader(value: string): string {
  const clean = sanitizeHeaderValue(value);
  if (!clean) return "";
  if (/^[\x20-\x7e]*$/.test(clean)) {
    return clean;
  }
  const b64 = Buffer.from(clean, "utf8").toString("base64");
  return `=?UTF-8?B?${b64}?=`;
}

function wrapBase64(b64: string, width = 76): string {
  const clean = b64.replace(/\s+/g, "");
  const lines: string[] = [];
  for (let i = 0; i < clean.length; i += width) {
    lines.push(clean.slice(i, i + width));
  }
  return lines.join("\r\n");
}

export function encodeQuotedPrintable(text: string): string {
  const bytes = Buffer.from(text.replaceAll("\r\n", "\n").replaceAll("\r", "\n"), "utf8");
  const lines: string[] = [];
  let current = "";

  const pushToken = (token: string): void => {
    if (current.length + token.length > 75) {
      lines.push(`${current}=`);
      current = token;
    } else {
      current += token;
    }
  };

  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    if (byte === 0x0a) {
      if (current.endsWith(" ")) {
        current = `${current.slice(0, -1)}=20`;
      } else if (current.endsWith("\t")) {
        current = `${current.slice(0, -1)}=09`;
      }
      lines.push(current);
      current = "";
      continue;
    }
    const isSafePrintable =
      (byte >= 33 && byte <= 60) ||
      (byte >= 62 && byte <= 126) ||
      byte === 32 ||
      byte === 9;
    if (isSafePrintable) {
      pushToken(String.fromCharCode(byte));
    } else {
      pushToken(`=${byte.toString(16).toUpperCase().padStart(2, "0")}`);
    }
  }
  if (current.endsWith(" ")) {
    current = `${current.slice(0, -1)}=20`;
  } else if (current.endsWith("\t")) {
    current = `${current.slice(0, -1)}=09`;
  }
  lines.push(current);
  return lines.join("\r\n");
}

function formatMessageId(raw: string): string {
  const trimmed = sanitizeHeaderValue(raw);
  if (!trimmed) return "";
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) return trimmed;
  return `<${trimmed.replace(/^<+|>+$/g, "")}>`;
}

function normalizeReferences(
  references: readonly string[] | string | null | undefined,
  inReplyTo: string | null | undefined,
): string {
  const list: string[] = [];
  const seen = new Set<string>();
  const addToken = (tok: string): void => {
    const formatted = formatMessageId(tok);
    if (formatted && !seen.has(formatted)) {
      seen.add(formatted);
      list.push(formatted);
    }
  };

  if (typeof references === "string") {
    for (const part of references.split(/\s+/)) {
      if (part.trim()) addToken(part);
    }
  } else if (Array.isArray(references)) {
    for (const entry of references) {
      for (const part of entry.split(/\s+/)) {
        if (part.trim()) addToken(part);
      }
    }
  }
  if (inReplyTo) {
    addToken(inReplyTo);
  }
  return list.join(" ");
}

/** Old mail apps read the plain name, and the encoded one keeps accents and other scripts. */
function filenameParameters(key: "name" | "filename", raw: string): string {
  const name = sanitizeHeaderValue(raw).replaceAll('"', "'").replaceAll("\\", "_") || "attachment";
  if (/^[\x20-\x7e]*$/.test(name)) return `${key}="${name}"`;
  const encoded = encodeURIComponent(Buffer.from(name).toString()).replace(/['()*!]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${key}="${name.replace(/[^\x20-\x7e]+/g, "_")}"; ${key}*=UTF-8''${encoded}`;
}

/** Gmail takes a large email as the raw message next to its metadata. */
export function buildUploadBody(metadata: object, message: string): { contentType: string; bytes: Uint8Array<ArrayBuffer> } {
  const boundary = `upload_${crypto.randomBytes(18).toString("hex")}`;
  return {
    contentType: `multipart/related; boundary="${boundary}"`,
    bytes: new TextEncoder().encode([
      `--${boundary}`,
      "Content-Type: application/json; charset=UTF-8",
      "",
      JSON.stringify(metadata),
      `--${boundary}`,
      "Content-Type: message/rfc822",
      "",
      message,
      `--${boundary}--`,
      "",
    ].join("\r\n")),
  };
}

/**
 * Builds an RFC 2822 / MIME message with plain-text + clean HTML alternative
 * (and optional multipart/mixed attachments).
 */
export function buildRfc2822Message(input: Rfc2822MessageInput): string {
  const toList = (Array.isArray(input.to) ? input.to : [input.to])
    .map((addr) => sanitizeHeaderValue(addr))
    .filter(Boolean);
  if (toList.length === 0 && !input.allowEmptyTo) {
    throw new Error("RFC 2822 message requires at least one To recipient");
  }

  const text = input.text ?? "";
  const hasAttachments = Boolean(input.attachments && input.attachments.length > 0);
  const isBlank = !text.trim() && !(input.html && input.html.trim());
  if (isBlank && !hasAttachments) {
    throw new Error("email body is blank");
  }
  const html = input.html ?? (isBlank ? '<div dir="ltr"><br></div>' : textToGmailHtml(text));

  const baseBoundary = input.boundary ?? `comms_${crypto.randomBytes(12).toString("hex")}`;
  const altBoundary = `${baseBoundary}_alt`;

  const headers: string[] = ["MIME-Version: 1.0"];
  if (input.from) {
    headers.push(`From: ${encodeMimeHeader(input.from)}`);
  }
  if (toList.length > 0) {
    headers.push(`To: ${toList.map((a) => encodeMimeHeader(a)).join(", ")}`);
  }
  if (input.cc && input.cc.length > 0) {
    const ccClean = input.cc.map((a) => encodeMimeHeader(a)).filter(Boolean);
    if (ccClean.length > 0) {
      headers.push(`Cc: ${ccClean.join(", ")}`);
    }
  }
  if (input.bcc && input.bcc.length > 0) {
    const bccClean = input.bcc.map((a) => encodeMimeHeader(a)).filter(Boolean);
    if (bccClean.length > 0) {
      headers.push(`Bcc: ${bccClean.join(", ")}`);
    }
  }
  if (input.subject !== undefined && input.subject !== null && input.subject.trim() !== "") {
    headers.push(`Subject: ${encodeMimeHeader(input.subject)}`);
  }
  if (input.inReplyTo && input.inReplyTo.trim() !== "") {
    headers.push(`In-Reply-To: ${formatMessageId(input.inReplyTo)}`);
  }
  const refs = normalizeReferences(input.references, input.inReplyTo);
  if (refs) {
    headers.push(`References: ${refs}`);
  }

  const alternativeBody = [
    `--${altBoundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: quoted-printable",
    "",
    encodeQuotedPrintable(text),
    `--${altBoundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: quoted-printable",
    "",
    encodeQuotedPrintable(html),
    `--${altBoundary}--`,
  ].join("\r\n");

  if (!hasAttachments) {
    headers.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`);
    return `${headers.join("\r\n")}\r\n\r\n${alternativeBody}\r\n`;
  }

  const mixedBoundary = `${baseBoundary}_mixed`;
  headers.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);
  const parts: string[] = [
    `--${mixedBoundary}`,
    `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
    "",
    alternativeBody,
  ];

  for (const att of input.attachments!) {
    const safeMime = sanitizeHeaderValue(att.mime || "application/octet-stream");
    parts.push(
      `--${mixedBoundary}`,
      `Content-Type: ${safeMime}; ${filenameParameters("name", att.name)}`,
      `Content-Disposition: attachment; ${filenameParameters("filename", att.name)}`,
      "Content-Transfer-Encoding: base64",
      "",
      wrapBase64(att.bytesBase64),
    );
  }
  parts.push(`--${mixedBoundary}--`);

  return `${headers.join("\r\n")}\r\n\r\n${parts.join("\r\n")}\r\n`;
}

export function getHeader(
  headers: readonly GmailMessageHeader[] | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  for (const h of headers) {
    if (h.name.toLowerCase() === target) {
      return h.value;
    }
  }
  return null;
}

export function splitAddressList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const results: string[] = [];
  let current = "";
  let inQuotes = false;
  let angleDepth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '"' && raw[i - 1] !== "\\") {
      inQuotes = !inQuotes;
      current += ch;
    } else if (!inQuotes && ch === "<") {
      angleDepth++;
      current += ch;
    } else if (!inQuotes && ch === ">") {
      angleDepth = Math.max(0, angleDepth - 1);
      current += ch;
    } else if (!inQuotes && angleDepth === 0 && ch === ",") {
      const trimmed = current.trim();
      if (trimmed) results.push(trimmed);
      current = "";
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) results.push(tail);
  return results;
}

export function parseAddressEmails(raw: string | null | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of splitAddressList(raw)) {
    const email = normalizeEmail(entry);
    if (email && !seen.has(email)) {
      seen.add(email);
      out.push(email);
    }
  }
  return out;
}

export function parseSender(raw: string | null | undefined): {
  readonly display: string;
  readonly email: string;
} {
  if (!raw || !raw.trim()) {
    return { display: "Unknown", email: "" };
  }
  const email = normalizeEmail(raw);
  const angleIdx = raw.indexOf("<");
  if (angleIdx > 0) {
    const namePart = raw
      .slice(0, angleIdx)
      .trim()
      .replace(/^"(.*)"$/, "$1")
      .trim();
    if (namePart) {
      return { display: namePart, email };
    }
  }
  return { display: email || raw.trim(), email };
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  zwnj: "\u200c",
  zwj: "\u200d",
  shy: "\u00ad",
  lsquo: "\u2018",
  rsquo: "\u2019",
  sbquo: "\u201a",
  ldquo: "\u201c",
  rdquo: "\u201d",
  bdquo: "\u201e",
  copy: "©",
  reg: "®",
  trade: "™",
  bull: "•",
  middot: "·",
  laquo: "«",
  raquo: "»",
  times: "×",
  deg: "°",
  euro: "€",
  pound: "£",
  cent: "¢",
  yen: "¥",
};

const TOKEN_OPEN = "\uE000";
const TOKEN_CLOSE = "\uE001";
const QUOTE_OPEN = "\uE002";
const QUOTE_CLOSE = "\uE003";
const SOFT_BREAK = "\uE004";
const PARA_BREAK = "\uE005";
const SENTINEL_RE = /[\uE000-\uE005]/g;
const BREAK_RUN_RE = /\n?[ ]*(?:[\uE004\uE005][ ]*)+/g;
const TOKEN_RE = /\uE000(\d+)\uE001/g;

function codePointText(cp: number, full: string): string {
  if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return full;
  }
  if (cp >= 0xe000 && cp <= 0xe005) return "";
  return String.fromCodePoint(cp);
}

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (full, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      return codePointText(Number.parseInt(entity.slice(2), 16), full);
    }
    if (entity.startsWith("#")) {
      return codePointText(Number.parseInt(entity.slice(1), 10), full);
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

const HAS_SPACER_RE = /[\u034f\u00ad\u200b-\u200f\u2060\ufeff]/;
const SPACER_RUN_RE = /[ \t\u00a0]*[\u034f\u00ad\u200b-\u200f\u2060\ufeff][\u034f\u00ad\u200b-\u200f\u2060\ufeff \t\u00a0]*/g;
const RUN_HAS_WHITESPACE_RE = /[ \t\u00a0]/;
const EMOJI_BEFORE_ZWJ_RE = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f]$/u;
const EMOJI_AFTER_ZWJ_RE = /^\p{Extended_Pictographic}$/u;
const LETTER_OR_MARK_RE = /^[\p{L}\p{M}]$/u;

function charBefore(text: string, index: number): string {
  if (index <= 0) return "";
  const low = text.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(index - 2, index);
  }
  return text[index - 1]!;
}

function charAfter(text: string, index: number): string {
  const cp = text.codePointAt(index);
  return cp === undefined ? "" : String.fromCodePoint(cp);
}

function isScriptLetter(ch: string): boolean {
  return (ch.codePointAt(0) ?? 0) > 0x7f && LETTER_OR_MARK_RE.test(ch);
}

function keepJoiner(ch: string, text: string, index: number): boolean {
  if (ch !== "\u200c" && ch !== "\u200d") return false;
  const before = charBefore(text, index);
  const after = charAfter(text, index + 1);
  if (ch === "\u200d" && EMOJI_BEFORE_ZWJ_RE.test(before) && EMOJI_AFTER_ZWJ_RE.test(after)) {
    return true;
  }
  return isScriptLetter(before) && isScriptLetter(after);
}

/**
 * Removes invisible preheader spacer characters (U+034F, U+00AD, U+200B–U+200F,
 * U+2060, U+FEFF) that bulk senders pad previews with. A spacer run that touches
 * whitespace collapses to one space (or to nothing at a line edge); a run glued
 * inside a word is dropped. Valid emoji ZWJ sequences are preserved.
 */
export function stripInvisibleSpacers(text: string): string {
  if (!HAS_SPACER_RE.test(text)) return text;
  const cleaned = text.replace(SPACER_RUN_RE, (run: string, offset: number, whole: string) => {
    if (!RUN_HAS_WHITESPACE_RE.test(run)) {
      return run.length === 1 && keepJoiner(run, whole, offset) ? run : "";
    }
    const end = offset + run.length;
    const atLineStart = offset === 0 || whole[offset - 1] === "\n";
    const atLineEnd = end >= whole.length || whole[end] === "\n" || whole[end] === "\r";
    return atLineStart || atLineEnd ? "" : " ";
  });
  return cleaned.replace(/\n{3,}/g, "\n\n");
}

const TAG_ATTRS = String.raw`(?:[^>"']|"[^"]*"|'[^']*')*`;
const OPEN_TAG_SOURCE = String.raw`<([a-zA-Z][a-zA-Z0-9:-]*)(${TAG_ATTRS})>`;
const ANY_TAG_RE = new RegExp(String.raw`<\/?[a-zA-Z][a-zA-Z0-9:-]*${TAG_ATTRS}>`, "g");
const ANCHOR_RE = new RegExp(String.raw`<a\b(${TAG_ATTRS})>([\s\S]*?)<\/a\s*>`, "gi");
const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

function tagRe(names: string, closing: "open" | "close" | "both"): RegExp {
  const slash = closing === "open" ? "" : closing === "close" ? String.raw`\/` : String.raw`\/?`;
  return new RegExp(String.raw`<${slash}(?:${names})\b${TAG_ATTRS}>`, "gi");
}

const BR_RE = tagRe("br", "both");
const HR_RE = tagRe("hr", "both");
const BLOCKQUOTE_OPEN_RE = tagRe("blockquote", "open");
const BLOCKQUOTE_CLOSE_RE = tagRe("blockquote", "close");
const HEADING_RE = tagRe("h[1-3]", "both");
const LI_OPEN_RE = tagRe("li", "open");
const PARAGRAPH_RE = tagRe("p", "both");
const BLOCK_RE = tagRe(
  "div|li|ul|ol|dl|dt|dd|tr|table|tbody|thead|tfoot|h[4-6]|section|article|header|footer|nav|main|aside|center|form|figure|figcaption|address",
  "both",
);
const CELL_CLOSE_RE = tagRe("td|th", "close");

function getAttr(attrs: string, name: string): string | null {
  const re = new RegExp(String.raw`(?:^|\s)${name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))`, "i");
  const match = re.exec(attrs);
  return match ? (match[1] ?? match[2] ?? match[3] ?? "") : null;
}

function isZeroCss(value: string): boolean {
  return /\d/.test(value) && /^[+-]?0*(?:\.0+)?(?:px|em|rem|pt|%)?$/.test(value);
}

function isHiddenStyle(rawStyle: string): boolean {
  const decls = new Map<string, string>();
  for (const decl of decodeHtmlEntities(rawStyle).toLowerCase().split(";")) {
    const idx = decl.indexOf(":");
    if (idx < 0) continue;
    const prop = decl.slice(0, idx).trim();
    const value = decl
      .slice(idx + 1)
      .replace(/!\s*important\s*$/, "")
      .trim();
    if (prop) decls.set(prop, value);
  }
  if (decls.get("display") === "none") return true;
  if (decls.get("visibility") === "hidden") return true;
  if (decls.get("mso-hide") === "all") return true;
  const opacity = decls.get("opacity");
  if (opacity !== undefined && isZeroCss(opacity)) return true;
  const maxHeight = decls.get("max-height");
  return maxHeight !== undefined && isZeroCss(maxHeight) && decls.get("overflow") === "hidden";
}

function findMatchingClose(html: string, tag: string, from: number): number {
  const re = new RegExp(String.raw`<(\/?)${tag}\b(${TAG_ATTRS})>`, "gi");
  re.lastIndex = from;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    if (match[1]) {
      depth--;
      if (depth === 0) return re.lastIndex;
    } else if (!/\/\s*$/.test(match[2] ?? "")) {
      depth++;
    }
  }
  return -1;
}

function removeHiddenElements(html: string): string {
  const re = new RegExp(OPEN_TAG_SOURCE, "g");
  let out = "";
  let pos = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const attrs = match[2] ?? "";
    const style = getAttr(attrs, "style");
    if (style === null || !isHiddenStyle(style)) continue;
    const tag = match[1]!.toLowerCase();
    let end = re.lastIndex;
    if (!VOID_TAGS.has(tag) && !/\/\s*$/.test(attrs)) {
      const close = findMatchingClose(html, tag, end);
      if (close === -1) continue;
      end = close;
    }
    out += html.slice(pos, match.index);
    pos = end;
    re.lastIndex = end;
  }
  return out + html.slice(pos);
}

function collapseInline(text: string): string {
  return text.replace(/[\s\u00a0]+/g, " ").trim();
}

function inlineText(innerHtml: string): string {
  const stripped = innerHtml.replace(BR_RE, " ").replace(ANY_TAG_RE, "");
  return collapseInline(stripInvisibleSpacers(decodeHtmlEntities(stripped)));
}

function safeLinkHref(raw: string): string | null {
  const href = decodeHtmlEntities(raw).trim();
  if (!/^(?:https?:\/\/[^\s/?#]|mailto:[^\s])/i.test(href)) return null;
  if (/[\s<>"]/.test(href) || HAS_SPACER_RE.test(href)) return null;
  for (let i = 0; i < href.length; i++) {
    const code = href.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return href.replaceAll("(", "%28").replaceAll(")", "%29");
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

interface LinkToken {
  readonly text: string;
  readonly key: string | null;
}

function anchorToToken(attrs: string, innerHtml: string): LinkToken | null {
  const label = inlineText(innerHtml);
  const rawHref = getAttr(attrs, "href");
  const href = rawHref === null ? null : safeLinkHref(rawHref);
  if (!href) return label ? { text: label, key: null } : null;
  if (!label) return null;
  if (stripTrailingSlash(label) === stripTrailingSlash(href)) {
    return { text: href, key: `${stripTrailingSlash(href)}\u0000${href}` };
  }
  if (/^mailto:/i.test(href) && label.toLowerCase() === href.slice(7).toLowerCase()) {
    return { text: label, key: `${label}\u0000${href}` };
  }
  const keyLabel = label.replace(/[\s\p{P}]+$/u, "");
  return {
    text: `[${label.replace(/[[\]]/g, "\\$&")}](${href})`,
    key: `${keyLabel}\u0000${href}`,
  };
}

const LINK_GAP_RE = /^[\s\p{P}\p{S}]*$/u;

function dedupeAdjacentLinks(text: string, tokens: readonly LinkToken[]): string {
  let out = "";
  let pos = 0;
  let prevKey: string | null = null;
  for (const match of text.matchAll(TOKEN_RE)) {
    const idx = match.index ?? 0;
    const end = idx + match[0].length;
    const key = tokens[Number(match[1])]?.key ?? null;
    if (key !== null && key === prevKey && LINK_GAP_RE.test(text.slice(pos, idx))) {
      pos = end;
      continue;
    }
    out += text.slice(pos, end);
    pos = end;
    prevKey = key;
  }
  return out + text.slice(pos);
}

function quotePrefix(depth: number): string {
  return "> ".repeat(depth);
}

function assembleLines(lines: readonly string[]): string {
  const out: string[] = [];
  let depth = 0;
  let lastDepth = 0;
  let pendingBlank = false;
  for (const line of lines) {
    if (line === QUOTE_OPEN) {
      depth++;
      continue;
    }
    if (line === QUOTE_CLOSE) {
      if (depth > 0) depth--;
      continue;
    }
    if (!line) {
      if (out.length > 0) pendingBlank = true;
      continue;
    }
    if (out.length > 0 && (pendingBlank || depth < lastDepth)) {
      const shared = Math.min(depth, lastDepth);
      out.push(shared > 0 ? quotePrefix(shared).trimEnd() : "");
    }
    out.push(quotePrefix(depth) + line);
    pendingBlank = false;
    lastDepth = depth;
  }
  return out.join("\n");
}

/** Outlook-only `<!--[if mso]>…<![endif]-->` blocks. `[if !mso]><!-->` content is visible, so it stays. */
const CONDITIONAL_COMMENT_RE =
  /<!--\s*\[if[^\]]{0,200}\]>(?!\s*(?:<!--\s*-->|(?:<!)?-->))[\s\S]*?<!\[endif\]\s*-->/gi;

/**
 * Converts an HTML email body to readable plain text. Deterministic: drops
 * head/style/script/comments and hidden preheaders, keeps safe links as
 * `[label](href)`, and keeps quotes, headings, list items and rules readable.
 */
export function stripHtmlToText(html: string): string {
  let work = (html ?? "")
    .replace(SENTINEL_RE, "")
    .replace(CONDITIONAL_COMMENT_RE, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<head\b[\s\S]*?<\/head\s*>/gi, " ")
    .replace(/<(style|script|title|xml)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  work = removeHiddenElements(work);
  work = work.replace(
    /<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi,
    (_m, inner: string) => `<br>${inner.replace(/\r\n?|\n/g, "<br>")}<br>`,
  );
  work = work.replace(/[ \t\r\n\f]+/g, " ");

  const tokens: LinkToken[] = [];
  work = work.replace(ANCHOR_RE, (_m, attrs: string, inner: string) => {
    const token = anchorToToken(attrs, inner);
    if (!token) return "";
    tokens.push(token);
    return `${TOKEN_OPEN}${tokens.length - 1}${TOKEN_CLOSE}`;
  });

  const para = `${SOFT_BREAK}${PARA_BREAK}${SOFT_BREAK}`;
  work = work
    .replace(BR_RE, "\n")
    .replace(HR_RE, `${para}---${para}`)
    .replace(BLOCKQUOTE_OPEN_RE, `${SOFT_BREAK}${QUOTE_OPEN}${SOFT_BREAK}`)
    .replace(BLOCKQUOTE_CLOSE_RE, `${SOFT_BREAK}${QUOTE_CLOSE}${SOFT_BREAK}`)
    .replace(HEADING_RE, para)
    .replace(LI_OPEN_RE, `${SOFT_BREAK}- `)
    .replace(PARAGRAPH_RE, para)
    .replace(BLOCK_RE, SOFT_BREAK)
    .replace(CELL_CLOSE_RE, " ")
    .replace(ANY_TAG_RE, "")
    .replace(/<![^>]*>|<\?[^>]*>/g, "")
    .replace(BREAK_RUN_RE, (run: string) => (run.includes(PARA_BREAK) ? "\n\n" : "\n"));
  work = stripInvisibleSpacers(decodeHtmlEntities(work));

  const lines = work
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0\u2000-\u200a\u202f\u205f\u3000]+/g, " ").trim());
  const text = dedupeAdjacentLinks(assembleLines(lines), tokens);
  return text.replace(TOKEN_RE, (_m, idx: string) => tokens[Number(idx)]?.text ?? "").trim();
}

const LONG_URL = 120;
const MIN_NOISE_SCORE = 4;
const MIN_WORD_COVERAGE = 0.5;
const PLAIN_URL_RE = /([[<(]?)(https?:\/\/[^\s<>[\]"]+)/gi;
const PLACEHOLDER_RE = /\[(?:image|cid):[^[\]]{0,300}\]|<?\bcid:[^\s<>[\]]{1,300}>?/gi;
const WALL_RE = /^[ \t]*(?:={5,}|-{5,}|_{5,}|\*{5,}|~{5,})[ \t]*$/gm;
const WORD_RE = /[\p{L}\p{N}]{2,}/gu;

function withoutLinkTargets(text: string): string {
  return text.replace(/\]\((?:https?:|mailto:)[^\s)]*\)/gi, "]");
}

/** Scores machine-generated clutter in a text body: tracking URLs, image placeholders, ASCII walls. */
function textNoiseScore(text: string): number {
  const visible = withoutLinkTargets(text);
  let score = 0;
  for (const match of visible.matchAll(PLAIN_URL_RE)) {
    const wrapped = match[1] !== "";
    if (match[2]!.length > LONG_URL) score += wrapped ? 4 : 2;
    else if (wrapped) score += 1;
  }
  score += 2 * (visible.match(PLACEHOLDER_RE)?.length ?? 0);
  score += 2 * (visible.match(WALL_RE)?.length ?? 0);
  return score;
}

function wordCount(text: string): number {
  const prose = withoutLinkTargets(text).replace(PLAIN_URL_RE, " ").replace(PLACEHOLDER_RE, " ");
  return prose.match(WORD_RE)?.length ?? 0;
}

/**
 * Picks the readable body. The sender's text/plain wins unless it is clearly noisier than the
 * cleaned HTML and the HTML still carries most of its words.
 */
function chooseBodyText(plain: string, html: string | null): string {
  if (!html) return plain;
  if (!plain) return stripHtmlToText(html);
  const plainNoise = textNoiseScore(plain);
  if (plainNoise < MIN_NOISE_SCORE) return plain;
  const fromHtml = stripHtmlToText(html);
  if (textNoiseScore(fromHtml) * 2 > plainNoise) return plain;
  const htmlWords = wordCount(fromHtml);
  return htmlWords > 0 && htmlWords >= wordCount(plain) * MIN_WORD_COVERAGE ? fromHtml : plain;
}

export const INLINE_PART_REF = "part:";

export function findGmailPart(part: GmailMessagePart | undefined, partId: string): GmailMessagePart | undefined {
  if (!part || part.partId === partId) return part;
  for (const child of part.parts ?? []) {
    const found = findGmailPart(child, partId);
    if (found) return found;
  }
  return undefined;
}

export function decodeGmailPayload(
  payload: GmailMessagePart | undefined,
  messageId: string,
): DecodedGmailPayload {
  const plainParts: string[] = [];
  const htmlParts: string[] = [];
  const attachments: CommsAttachment[] = [];
  let attachmentIndex = 0;

  const walk = (part: GmailMessagePart | undefined): void => {
    if (!part) return;
    const mimeType = (part.mimeType ?? "").toLowerCase();
    const filename = (part.filename ?? "").trim();
    const disposition = (getHeader(part.headers, "Content-Disposition") ?? "").toLowerCase();
    const isAttachment =
      Boolean(filename) ||
      Boolean(part.body?.attachmentId) ||
      disposition.startsWith("attachment") ||
      mimeType.startsWith("image/");

    if (isAttachment && !mimeType.startsWith("multipart/")) {
      attachmentIndex++;
      // Gmail puts a small file's bytes in the message and gives it no attachment id.
      const ref = part.body?.attachmentId ?? (part.body?.data && part.partId ? INLINE_PART_REF + part.partId : null);
      attachments.push({
        id: `${messageId}:${part.partId || String(attachmentIndex)}`,
        externalId: ref ? `${messageId}:${ref}` : null,
        name: filename || null,
        mime: part.mimeType ?? null,
        size: typeof part.body?.size === "number" ? part.body.size : null,
        transcript: null,
        transcriptStatus: "none",
      });
    } else if (mimeType === "text/plain" && part.body?.data) {
      plainParts.push(decodeBase64Url(part.body.data).toString("utf8"));
    } else if (mimeType === "text/html" && part.body?.data) {
      htmlParts.push(decodeBase64Url(part.body.data).toString("utf8"));
    }

    if (part.parts) {
      for (const child of part.parts) {
        walk(child);
      }
    }
  };

  walk(payload);

  const htmlJoined = htmlParts.length > 0 ? htmlParts.join("\n").trim() : null;
  const plainJoined = stripInvisibleSpacers(plainParts.join("\n").replaceAll("\r\n", "\n")).trim();
  const text = chooseBodyText(plainJoined, htmlJoined);

  return {
    text,
    html: htmlJoined,
    attachments,
  };
}
