import type {
  BlockNode,
  FormattedMessage,
  FormattedSignatureSection,
  InlineNode,
  LinkInline,
  MessageLayout,
  QuotedReplySection,
} from "./types.ts";
import type { ChannelId } from "../msgschema.ts";

export const DEFAULT_PREVIEW_MAX = 180;
export const DEFAULT_URL_LABEL_MAX = 48;
const MAX_EMPHASIS_DEPTH = 16;
const MAX_QUOTE_DEPTH = 8;

function isAsciiAlnum(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

export function isHorizontalSpaceCode(c: number): boolean {
  return (
    c === 0x20 ||
    c === 0x09 ||
    c === 0x0b ||
    c === 0x0c ||
    c === 0xa0 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000
  );
}

function isSpaceChar(ch: string | undefined): boolean {
  if (ch === undefined || ch === "") return false;
  const c = ch.charCodeAt(0);
  return c === 0x0a || c === 0x0d || isHorizontalSpaceCode(c);
}

function isWordCode(c: number): boolean {
  if (c < 0x80) return isAsciiAlnum(c);
  if (c >= 0xc0 && c <= 0x1fff) return c !== 0xd7 && c !== 0xf7;
  if (c >= 0x2c00 && c <= 0x2dff) return true;
  if (c >= 0x3040 && c <= 0xd7ff) return true;
  if (c >= 0xf900 && c <= 0xfdff) return true;
  if (c >= 0xfe70 && c <= 0xfefe) return true;
  if ((c >= 0xff10 && c <= 0xff19) || (c >= 0xff21 && c <= 0xff3a) || (c >= 0xff41 && c <= 0xff5a)) {
    return true;
  }
  if (c >= 0xff66 && c <= 0xffdc) return true;
  if (c >= 0xdc00 && c <= 0xdfff) return true;
  if (c >= 0xd800 && c <= 0xd83b) return true;
  if (c >= 0xd840 && c <= 0xdbff) return true;
  return false;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && ch !== "" && isWordCode(ch.charCodeAt(0));
}

function isEmailLocalChar(ch: string | undefined): boolean {
  if (ch === undefined || ch === "") return false;
  const c = ch.charCodeAt(0);
  return isAsciiAlnum(c) || ch === "." || ch === "_" || ch === "%" || ch === "+" || ch === "-";
}

function isDomainChar(ch: string | undefined): boolean {
  if (ch === undefined || ch === "") return false;
  return isAsciiAlnum(ch.charCodeAt(0)) || ch === "-";
}

export function normalizeNewlines(text: string): string {
  return text.indexOf("\r") === -1 ? text : text.replace(/\r\n?/g, "\n");
}

const NOISE_CODES = new Set<number>([0x034f, 0x00ad, 0x200b, 0x200e, 0x200f, 0x2060, 0xfeff]);

const NOISE_ENTITY_RE =
  /&(?:#0*847|#x0*34f|zwnj|zwj|shy|lrm|rlm|#0*173|#x0*ad|#0*820[3-7]|#x0*200[b-f]|#0*8288|#x0*2060|#0*65279|#x0*feff);/gi;

const NOISE_ENTITY_NAMES: Readonly<Record<string, string>> = {
  zwnj: "\u200c",
  zwj: "\u200d",
  shy: "\u00ad",
  lrm: "\u200e",
  rlm: "\u200f",
};

function decodeNoiseEntity(entity: string): string {
  const body = entity.slice(1, -1).toLowerCase();
  const named = NOISE_ENTITY_NAMES[body];
  if (named !== undefined) return named;
  const cp = body.startsWith("#x") ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
  return String.fromCodePoint(cp);
}

function isJoinerNeighbor(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const c = ch.codePointAt(0) ?? 0;
  if (c < 0x0590) return false;
  if (c === 0x200c || c === 0x200d) return false;
  if (NOISE_CODES.has(c) || isHorizontalSpaceCode(c)) return false;
  return true;
}

/**
 * Strips email preheader spacer runs (`\u034f`, `\u00ad`, `\u200b`–`\u200f`, `\u2060`, `\ufeff`
 * and their `&#847;` / `&zwnj;` / `&shy;` entity forms) and collapses the whitespace runs they
 * leave behind. ZWJ/ZWNJ inside emoji sequences and joining scripts are preserved, plain
 * whitespace (including indentation) that never touched noise is preserved, and trailing
 * whitespace on each line is dropped.
 */
export function stripInvisiblePreheaderNoise(text: string): string {
  const src = text.indexOf("&") === -1 ? text : text.replace(NOISE_ENTITY_RE, decodeNoiseEntity);
  const cps = Array.from(src);
  const out: string[] = [];
  let ws = "";
  let wsNoise = false;
  let lineStart = true;
  for (let i = 0; i < cps.length; i += 1) {
    const ch = cps[i] as string;
    if (ch === "\n") {
      ws = "";
      wsNoise = false;
      lineStart = true;
      out.push("\n");
      continue;
    }
    const c = ch.codePointAt(0) ?? 0;
    if (NOISE_CODES.has(c)) {
      wsNoise = true;
      continue;
    }
    if ((c === 0x200c || c === 0x200d) && !(isJoinerNeighbor(cps[i - 1]) && isJoinerNeighbor(cps[i + 1]))) {
      wsNoise = true;
      continue;
    }
    if (isHorizontalSpaceCode(c)) {
      ws += ch;
      continue;
    }
    if (ws.length > 0) {
      if (!wsNoise) out.push(ws);
      else if (!lineStart) out.push(" ");
    }
    ws = "";
    wsNoise = false;
    lineStart = false;
    out.push(ch);
  }
  return out.join("");
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  bull: "\u2022",
};

const ENTITY_RE = /&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,7});/g;

/**
 * Single-pass decode of common HTML entities (`&amp;lt;` becomes `&lt;`, never `<`). Unknown
 * names and invalid code points are left exactly as written. `&nbsp;` becomes a plain space.
 */
export function decodeCommonHtmlEntities(text: string): string {
  if (text.indexOf("&") === -1) return text;
  return text.replace(ENTITY_RE, (whole: string, body: string) => {
    if (body.charCodeAt(0) === 35) {
      const hex = body.charCodeAt(1) === 120 || body.charCodeAt(1) === 88;
      const cp = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return whole;
      if (cp >= 0xd800 && cp <= 0xdfff) return whole;
      if (cp < 0x20 && cp !== 0x09 && cp !== 0x0a) return whole;
      if (cp >= 0x7f && cp <= 0x9f) return whole;
      return String.fromCodePoint(cp);
    }
    const named = NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()];
    return named ?? whole;
  });
}

/** Slack escapes only `&`, `<` and `>`. */
export function unescapeSlackText(text: string): string {
  if (text.indexOf("&") === -1) return text;
  return text.replace(/&(amp|lt|gt);/g, (_m: string, name: string) =>
    name === "amp" ? "&" : name === "lt" ? "<" : ">",
  );
}

const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]{0,31}:\/\//i;
const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,128}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,10}$/;

function hasUnsafeHrefChar(s: string): boolean {
  for (let k = 0; k < s.length; k += 1) {
    const c = s.charCodeAt(k);
    if (c <= 0x20 || c === 0x7f || isHorizontalSpaceCode(c) || c === 0x2028 || c === 0x2029) return true;
    if (c === 0x3c || c === 0x3e || c === 0x22 || c === 0x60 || c === 0x5c) return true;
  }
  return false;
}

function startsWithIgnoreCase(s: string, prefix: string, at = 0): boolean {
  if (s.length - at < prefix.length) return false;
  for (let k = 0; k < prefix.length; k += 1) {
    let c = s.charCodeAt(at + k);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== prefix.charCodeAt(k)) return false;
  }
  return true;
}

function splitAuthority(href: string): { host: string; rest: string } | null {
  const m = URL_SCHEME_RE.exec(href);
  const after = m ? href.slice(m[0].length) : href;
  let end = after.length;
  for (let k = 0; k < after.length; k += 1) {
    const ch = after[k];
    if (ch === "/" || ch === "?" || ch === "#") {
      end = k;
      break;
    }
  }
  const authority = after.slice(0, end);
  const at = authority.lastIndexOf("@");
  const host = at === -1 ? authority : authority.slice(at + 1);
  if (host.length === 0) return null;
  return { host, rest: after.slice(end) };
}

/** Exact hostname (port kept, userinfo dropped) of an http(s) URL, or `undefined`. */
export function getUrlHost(href: string): string | undefined {
  if (!startsWithIgnoreCase(href, "http://") && !startsWithIgnoreCase(href, "https://")) {
    return undefined;
  }
  return splitAuthority(href)?.host;
}

function isValidHost(host: string): boolean {
  if (host.length === 0 || host.length > 255) return false;
  for (let k = 0; k < host.length; k += 1) {
    const ch = host[k] as string;
    const c = ch.charCodeAt(0);
    if (isAsciiAlnum(c) || ch === "." || ch === "-" || ch === ":" || ch === "[" || ch === "]" || ch === "_") {
      continue;
    }
    if (c >= 0x80) continue;
    return false;
  }
  return true;
}

/**
 * Returns a safe href for `http:`, `https:`, `mailto:`, `www.` and bare email addresses, or
 * `null`. `javascript:`, `data:`, `file:` and every other scheme are always rejected.
 */
export function sanitizeLinkHref(raw: string): string | null {
  const s = raw.trim();
  if (s.length === 0 || hasUnsafeHrefChar(s)) return null;
  if (startsWithIgnoreCase(s, "https://") || startsWithIgnoreCase(s, "http://")) {
    const parts = splitAuthority(s);
    if (!parts || !isValidHost(parts.host)) return null;
    const schemeLen = startsWithIgnoreCase(s, "https://") ? 8 : 7;
    return s.slice(0, schemeLen).toLowerCase() + s.slice(schemeLen);
  }
  if (startsWithIgnoreCase(s, "www.")) {
    const parts = splitAuthority(s);
    if (!parts || !isValidHost(parts.host) || parts.host.length < 6 || parts.host.indexOf(".", 4) === -1) {
      return null;
    }
    return `https://${s}`;
  }
  if (startsWithIgnoreCase(s, "mailto:")) {
    const addr = s.slice(7);
    if (addr.length === 0) return null;
    return `mailto:${addr}`;
  }
  if (EMAIL_RE.test(s)) return `mailto:${s}`;
  return null;
}

const TRACKING_HOST_RE =
  /(?:^|\.)(?:sendgrid\.net|mandrillapp\.com|list-manage\.com|iterable\.com|hubspotlinks\.com|mailchi\.mp|mkt\d*\.com|rs6\.net|sparkpostmail\.com|klclick\d*\.com|customeriomail\.com|awstrack\.me)$/i;
const TRACKING_PARAM_RE = /[?&](?:utm_[a-z]+|upn|mc_cid|mc_eid|mkt_tok|_hsenc|_hsmi|fbclid|gclid)=/i;

/** True for click-redirect hosts and URLs carrying `utm_*` / `upn=` style tracking parameters. */
export function isTrackingUrl(href: string): boolean {
  const host = getUrlHost(href);
  return host !== undefined && (TRACKING_HOST_RE.test(host) || TRACKING_PARAM_RE.test(href));
}

/**
 * Shortens long and tracking URLs to a transparent `host/…` (or `host/path…`) label. The exact hostname is
 * never shortened. Short URLs are shown without their scheme. `mailto:` shows the address.
 */
export function formatCompactUrlLabel(href: string, maxLen: number = DEFAULT_URL_LABEL_MAX): string {
  if (startsWithIgnoreCase(href, "mailto:")) {
    const addr = href.slice(7);
    const q = addr.indexOf("?");
    return q === -1 ? addr : addr.slice(0, q);
  }
  const parts = splitAuthority(href);
  if (!parts) return href;
  const { host, rest } = parts;
  const display = rest === "/" ? host : host + rest;
  if (display.length <= maxLen && !isTrackingUrl(href)) return display;
  let pathEnd = rest.length;
  for (let k = 0; k < rest.length; k += 1) {
    if (rest[k] === "?" || rest[k] === "#") {
      pathEnd = k;
      break;
    }
  }
  const path = rest.slice(0, pathEnd);
  if (path.length > 1 && host.length + path.length + 1 <= maxLen) {
    return `${host}${path.endsWith("/") ? path : `${path}/`}…`;
  }
  return `${host}/…`;
}

const TRAILING_URL_PUNCT = ".,;:!?'\"";

/**
 * Trims trailing `. , ; : ! ? ' "` and unmatched `)` / `]` from a raw URL. `extra` adds more
 * trailing characters (e.g. markup delimiters `*_~` on chat channels).
 */
export function trimUrlTrailingPunctuation(rawUrl: string, extra = ""): string {
  let open = 0;
  let close = 0;
  let openSq = 0;
  let closeSq = 0;
  for (let k = 0; k < rawUrl.length; k += 1) {
    const ch = rawUrl[k];
    if (ch === "(") open += 1;
    else if (ch === ")") close += 1;
    else if (ch === "[") openSq += 1;
    else if (ch === "]") closeSq += 1;
  }
  let end = rawUrl.length;
  while (end > 0) {
    const ch = rawUrl[end - 1] as string;
    if (TRAILING_URL_PUNCT.includes(ch) || (extra.length > 0 && extra.includes(ch))) {
      end -= 1;
      continue;
    }
    if (ch === ")" && close > open) {
      close -= 1;
      end -= 1;
      continue;
    }
    if (ch === "]" && closeSq > openSq) {
      closeSq -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return rawUrl.slice(0, end);
}

function looksLikeUrlText(s: string): boolean {
  return startsWithIgnoreCase(s, "http://") || startsWithIgnoreCase(s, "https://") || startsWithIgnoreCase(s, "www.");
}

/** Builds a sanitized link node. `raw` is the URL exactly as written (used as label when short). */
export function makeLinkNode(href: string, label?: string, raw?: string): LinkInline {
  const host = getUrlHost(href);
  let text = label === undefined ? "" : label.replace(/\s+/g, " ").trim();
  let truncated = false;
  const tracking = isTrackingUrl(href);
  if (text.length === 0 || (looksLikeUrlText(text) && (tracking || text.length > DEFAULT_URL_LABEL_MAX))) {
    const asWritten = text.length > 0 ? text : (raw ?? "");
    if (startsWithIgnoreCase(asWritten, "mailto:")) {
      text = formatCompactUrlLabel(href);
    } else if (!tracking && asWritten.length > 0 && asWritten.length <= DEFAULT_URL_LABEL_MAX) {
      text = asWritten;
    } else {
      text = formatCompactUrlLabel(href);
      truncated = text.endsWith("…");
    }
  }
  const node: { kind: "link"; href: string; label: string; displayHost?: string; truncatedUrl?: boolean } = {
    kind: "link",
    href,
    label: text,
  };
  if (host !== undefined) node.displayHost = host;
  if (truncated) node.truncatedUrl = true;
  return node;
}

function isEmojiBase(c: number): boolean {
  if (c >= 0x1f000 && c <= 0x1faff) return true;
  if (c >= 0x2600 && c <= 0x27bf) return true;
  if (c === 0x231a || c === 0x231b || c === 0x2328 || c === 0x23cf) return true;
  if ((c >= 0x23e9 && c <= 0x23f3) || (c >= 0x23f8 && c <= 0x23fa)) return true;
  if ((c >= 0x2b05 && c <= 0x2b07) || c === 0x2b1b || c === 0x2b1c || c === 0x2b50 || c === 0x2b55) {
    return true;
  }
  return c === 0x3030 || c === 0x303d || c === 0x3297 || c === 0x3299;
}

function isEmojiWithSelector(c: number): boolean {
  return (
    c === 0x00a9 ||
    c === 0x00ae ||
    c === 0x203c ||
    c === 0x2049 ||
    c === 0x2122 ||
    c === 0x2139 ||
    (c >= 0x2194 && c <= 0x2199) ||
    c === 0x21a9 ||
    c === 0x21aa ||
    c === 0x24c2 ||
    c === 0x25aa ||
    c === 0x25ab ||
    c === 0x25b6 ||
    c === 0x25c0 ||
    (c >= 0x25fb && c <= 0x25fe) ||
    c === 0x2934 ||
    c === 0x2935
  );
}

function isEmojiContinuation(c: number): boolean {
  return (
    c === 0xfe0f ||
    c === 0xfe0e ||
    c === 0x20e3 ||
    (c >= 0x1f3fb && c <= 0x1f3ff) ||
    (c >= 0xe0020 && c <= 0xe007f)
  );
}

/** True for 1–3 standalone emoji (ZWJ sequences, flags, keycaps, skin tones) with optional spaces. */
export function isEmojiOnlyText(text: string): boolean {
  const cps: number[] = [];
  for (const ch of text) {
    cps.push(ch.codePointAt(0) ?? 0);
    if (cps.length > 64) return false;
  }
  let count = 0;
  let k = 0;
  while (k < cps.length) {
    const c = cps[k] as number;
    if (c === 0x0a || c === 0x0d || isHorizontalSpaceCode(c)) {
      k += 1;
      continue;
    }
    if (c >= 0x1f1e6 && c <= 0x1f1ff) {
      k += 1;
      const next = cps[k];
      if (next !== undefined && next >= 0x1f1e6 && next <= 0x1f1ff) k += 1;
    } else if ((c >= 0x30 && c <= 0x39) || c === 0x23 || c === 0x2a) {
      let j = k + 1;
      if (cps[j] === 0xfe0f) j += 1;
      if (cps[j] !== 0x20e3) return false;
      k = j + 1;
    } else if (isEmojiBase(c)) {
      k += 1;
    } else if (isEmojiWithSelector(c) && cps[k + 1] === 0xfe0f) {
      k += 2;
    } else {
      return false;
    }
    for (;;) {
      const next = cps[k];
      if (next === undefined) break;
      if (isEmojiContinuation(next)) {
        k += 1;
        continue;
      }
      if (next === 0x200d) {
        const after = cps[k + 1];
        if (after !== undefined && (isEmojiBase(after) || isEmojiWithSelector(after))) {
          k += 2;
          continue;
        }
        return false;
      }
      break;
    }
    count += 1;
    if (count > 3) return false;
  }
  return count >= 1;
}

export type EmphasisKind = "bold" | "italic" | "strike";

export interface InlineParseOptions {
  readonly slackTokens?: boolean;
  readonly angleLinks?: boolean;
  readonly markdownLinks?: boolean;
  readonly bracketUrls?: boolean;
  readonly bareUrls?: boolean;
  readonly emails?: boolean;
  readonly codeSpans?: boolean;
  readonly emphasis?: Readonly<Record<string, EmphasisKind>>;
  readonly slackEmoji?: Readonly<Record<string, string>>;
  readonly phoneMentions?: boolean;
  readonly unescapeSlack?: boolean;
  readonly mentionNames?: Readonly<Record<string, string>>;
}

type Piece = { readonly text: string } | { readonly node: InlineNode };

class NextFinder {
  private from = -1;
  private pos = -1;
  private readonly s: string;
  private readonly ch: string;
  constructor(s: string, ch: string) {
    this.s = s;
    this.ch = ch;
  }
  find(from: number): number {
    if (this.from !== -1 && from >= this.from && (this.pos === -1 || this.pos >= from)) return this.pos;
    this.from = from;
    this.pos = this.s.indexOf(this.ch, from);
    return this.pos;
  }
}

function pushText(pieces: Piece[], text: string): void {
  if (text.length > 0) pieces.push({ text });
}

function resolveName(names: Readonly<Record<string, string>> | undefined, id: string): string | undefined {
  if (!names) return undefined;
  const v = Object.prototype.hasOwnProperty.call(names, id) ? names[id] : undefined;
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function withPrefix(prefix: string, name: string): string {
  return name.startsWith(prefix) ? name : prefix + name;
}

/** Parses the inside of a Slack `<…>` token. Returns `null` when it is not a Slack token. */
export function parseSlackToken(
  inner: string,
  mentionNames?: Readonly<Record<string, string>>,
): InlineNode | null {
  if (inner.length === 0) return null;
  const raw = `<${inner}>`;
  const bar = inner.indexOf("|");
  const target = bar === -1 ? inner : inner.slice(0, bar);
  const label = bar === -1 ? undefined : unescapeSlackText(inner.slice(bar + 1));
  const first = inner[0];
  if (first === "@") {
    const id = target.slice(1);
    if (id.length === 0) return null;
    const name = label && label.length > 0 ? label : resolveName(mentionNames, id);
    return { kind: "mention", raw, label: withPrefix("@", name ?? id), mentionKind: "user" };
  }
  if (first === "#") {
    const id = target.slice(1);
    if (id.length === 0) return null;
    const name = label && label.length > 0 ? label : resolveName(mentionNames, id);
    return { kind: "mention", raw, label: withPrefix("#", name ?? id), mentionKind: "channel" };
  }
  if (first === "!") {
    const cmd = target.slice(1);
    if (cmd === "here" || cmd === "channel" || cmd === "everyone") {
      return { kind: "mention", raw, label: label && label.length > 0 ? withPrefix("@", label) : `@${cmd}`, mentionKind: "broadcast" };
    }
    if (cmd.startsWith("subteam^")) {
      const id = cmd.slice(8);
      const name = label && label.length > 0 ? label : resolveName(mentionNames, id) ?? id;
      return { kind: "mention", raw, label: withPrefix("@", name), mentionKind: "broadcast" };
    }
    if (cmd.startsWith("date^")) {
      return { kind: "text", text: label ?? unescapeSlackText(cmd) };
    }
    return { kind: "text", text: label ?? unescapeSlackText(cmd) };
  }
  const url = unescapeSlackText(target);
  const href = sanitizeLinkHref(url);
  if (href && (looksLikeUrlText(url) || startsWithIgnoreCase(url, "mailto:"))) {
    return makeLinkNode(href, label, url);
  }
  if (URL_SCHEME_RE.test(url) || /^[a-z][a-z0-9+.-]{0,31}:/i.test(url)) {
    return { kind: "text", text: label && label.length > 0 ? label : url };
  }
  return null;
}

/** Display text of Slack tokens inside code blocks (no links inside code). */
export function slackTokensToPlainText(text: string, mentionNames?: Readonly<Record<string, string>>): string {
  const out: string[] = [];
  const gt = new NextFinder(text, ">");
  const lt = new NextFinder(text, "<");
  let last = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === "<") {
      const j = gt.find(i + 1);
      if (j === -1) break;
      const k = lt.find(i + 1);
      if (k === -1 || k > j) {
        const node = parseSlackToken(text.slice(i + 1, j), mentionNames);
        if (node) {
          out.push(unescapeSlackText(text.slice(last, i)));
          out.push(inlineToPlainText([node]));
          i = j + 1;
          last = i;
          continue;
        }
      }
    }
    i += 1;
  }
  out.push(unescapeSlackText(text.slice(last)));
  return out.join("");
}

function parseAngleLink(inner: string, allowLabel: boolean): InlineNode | null {
  if (inner.length === 0) return null;
  const bar = allowLabel ? inner.indexOf("|") : -1;
  const target = bar === -1 ? inner : inner.slice(0, bar);
  if (!looksLikeUrlText(target) && !startsWithIgnoreCase(target, "mailto:")) return null;
  const href = sanitizeLinkHref(target);
  if (!href) return null;
  return makeLinkNode(href, bar === -1 ? undefined : inner.slice(bar + 1), target);
}

/** Returns true when `>` at `pos` is a quote marker rather than a comparison operator (`>=`, `>30%`). */
export function isQuoteMarkerAt(line: string, pos: number): boolean {
  if (line[pos] !== ">") return false;
  let k = pos + 1;
  while (line[k] === ">") k += 1;
  const next = line[k];
  if (next === "=" || next === "<") return false;
  if (k === pos + 1 && next !== undefined) {
    const c = next.charCodeAt(0);
    if ((c >= 48 && c <= 57) || next === "$" || next === "\u20AC" || next === "\u00A3") return false;
  }
  return true;
}

function unescapeMarkdownLabel(label: string): string {
  return label.includes("\\") ? label.replace(/\\([[\]])/g, "$1") : label;
}

function findBracketClose(line: string, i: number, rb: NextFinder): number {
  if (rb.find(i + 1) === -1) return -1;
  let k = i + 1;
  while (k < line.length) {
    const ch = line[k];
    if (ch === "\\" && (line[k + 1] === "[" || line[k + 1] === "]")) {
      k += 2;
      continue;
    }
    if (ch === "[") return -1;
    if (ch === "]") return k;
    k += 1;
  }
  return -1;
}

function tryBracketLink(
  line: string,
  i: number,
  rb: NextFinder,
  opts: InlineParseOptions,
): { node: InlineNode; end: number } | null {
  const close = findBracketClose(line, i, rb);
  if (close === -1) return null;
  const rawLabel = line.slice(i + 1, close);
  if (opts.markdownLinks && line[close + 1] === "(") {
    let depth = 1;
    let p = close + 2;
    for (; p < line.length; p += 1) {
      const ch = line[p] as string;
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) break;
      } else if (isSpaceChar(ch) || ch === "[" || ch === "]" || ch === "<" || ch === ">" || ch === '"') {
        p = -1;
        break;
      }
    }
    if (p !== -1 && p < line.length) {
      const url = line.slice(close + 2, p);
      const href = sanitizeLinkHref(url);
      if (href && (looksLikeUrlText(url) || startsWithIgnoreCase(url, "mailto:"))) {
        return { node: makeLinkNode(href, unescapeMarkdownLabel(rawLabel), url), end: p + 1 };
      }
    }
  }
  if (opts.bracketUrls && looksLikeUrlText(rawLabel)) {
    let hasSpace = false;
    for (let k = 0; k < rawLabel.length; k += 1) {
      if (isSpaceChar(rawLabel[k])) {
        hasSpace = true;
        break;
      }
    }
    if (!hasSpace) {
      const href = sanitizeLinkHref(rawLabel);
      if (href) return { node: makeLinkNode(href, undefined, rawLabel), end: close + 1 };
    }
  }
  return null;
}

function scanStructuralTokens(line: string, opts: InlineParseOptions): Piece[] {
  const wantAngle = opts.slackTokens === true || opts.angleLinks === true;
  const wantBracket = opts.markdownLinks === true || opts.bracketUrls === true;
  const wantCode = opts.codeSpans === true;
  if (!wantAngle && !wantBracket && !wantCode) return [{ text: line }];
  const pieces: Piece[] = [];
  const gt = new NextFinder(line, ">");
  const lt = new NextFinder(line, "<");
  const rb = new NextFinder(line, "]");
  let singleCodeOpen = wantCode;
  let tripleCodeOpen = wantCode;
  let textStart = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "`" && (singleCodeOpen || tripleCodeOpen)) {
      let r = 1;
      while (line[i + r] === "`") r += 1;
      if ((r === 1 && singleCodeOpen) || (r === 3 && tripleCodeOpen)) {
        const delim = r === 1 ? "`" : "```";
        const close = line.indexOf(delim, i + r);
        if (close === -1) {
          if (r === 1) singleCodeOpen = false;
          else tripleCodeOpen = false;
        } else if (close > i + r) {
          pushText(pieces, line.slice(textStart, i));
          const rawCode = line.slice(i + r, close);
          const codeText = opts.unescapeSlack ? unescapeSlackText(rawCode) : rawCode;
          pieces.push({ node: { kind: "code", text: codeText } });
          i = close + r;
          textStart = i;
          continue;
        }
      }
      i += r;
      continue;
    }
    if (ch === "<" && wantAngle) {
      const j = gt.find(i + 1);
      const k = j === -1 ? -1 : lt.find(i + 1);
      if (j !== -1 && (k === -1 || k > j)) {
        const inner = line.slice(i + 1, j);
        const node = opts.slackTokens
          ? parseSlackToken(inner, opts.mentionNames)
          : parseAngleLink(inner, true);
        if (node) {
          pushText(pieces, line.slice(textStart, i));
          pieces.push({ node });
          i = j + 1;
          textStart = i;
          continue;
        }
      }
    } else if (ch === "[" && wantBracket) {
      const res = tryBracketLink(line, i, rb, opts);
      if (res) {
        pushText(pieces, line.slice(textStart, i));
        pieces.push({ node: res.node });
        i = res.end;
        textStart = i;
        continue;
      }
    }
    i += 1;
  }
  pushText(pieces, line.slice(textStart));
  return pieces;
}

function isUrlStart(text: string, i: number): number {
  const c = text.charCodeAt(i) | 0x20;
  if (c === 104) {
    if (startsWithIgnoreCase(text, "https://", i)) return 8;
    if (startsWithIgnoreCase(text, "http://", i)) return 7;
  } else if (c === 119) {
    if (startsWithIgnoreCase(text, "www.", i)) return 4;
  } else if (c === 109) {
    if (startsWithIgnoreCase(text, "mailto:", i)) return 7;
  }
  return 0;
}

const BARE_HOST_ENDINGS = new Set("com org edu gov io ai dev co uk eu ca au nz za".split(" "));
/** Also ordinary words or file endings ("call.us", "Safari.app"), so these need a path: "youtu.be/abc". */
const BARE_HOST_ENDINGS_WITH_PATH = new Set(
  "net app me us be to in it is im ly gl gg gy cc tv so sh link info page site shop store online xyz tech cloud de fr es nl ie".split(" "),
);

const MAX_HOST_LENGTH = 253;

/** End of a web address written without `https://` or `www.`, such as `shop.example.com/a`, or -1. */
function scanBareUrlEnd(text: string, i: number): number {
  let end = i;
  let labelStart = i;
  while (isDomainChar(text[end]) || (text[end] === "." && end > labelStart && isDomainChar(text[end + 1]))) {
    if (end - i >= MAX_HOST_LENGTH) return -1;
    if (text[end] === ".") labelStart = end + 1;
    end += 1;
  }
  if (labelStart === i) return -1;
  const ending = text.slice(labelStart, end).toLowerCase();
  const port = /^:\d{1,5}(?![\w:])/.exec(text.slice(end, end + 7))?.[0] ?? "";
  const next = text[end + port.length];
  const isCommon = BARE_HOST_ENDINGS.has(ending);
  if (next === "/" || next === "?" || port) {
    return isCommon || BARE_HOST_ENDINGS_WITH_PATH.has(ending) ? scanUrlEnd(text, end) : -1;
  }
  const joinsNextWord = isWordChar(next) || next === "@" || ((next === "_" || next === ":") && isWordChar(text[end + 1]));
  return isCommon && !joinsNextWord ? end : -1;
}

function isUrlBoundary(prev: string | undefined): boolean {
  if (prev === undefined) return true;
  if (isWordChar(prev)) return false;
  return prev !== "." && prev !== "-" && prev !== "@" && prev !== "/" && prev !== "%" && prev !== "+";
}

function scanUrlEnd(text: string, i: number): number {
  let j = i;
  while (j < text.length) {
    const ch = text[j] as string;
    const c = ch.charCodeAt(0);
    if (c <= 0x20 || c === 0x7f || isHorizontalSpaceCode(c)) break;
    if (ch === "<" || ch === ">" || ch === '"' || ch === "`") break;
    j += 1;
  }
  return j;
}

function scanEmail(text: string, i: number): { end: number; runEnd: number } {
  let l = i;
  while (l < text.length && isEmailLocalChar(text[l])) l += 1;
  if (text[l] !== "@" || l === i) return { end: -1, runEnd: l };
  let d = l + 1;
  let dots = 0;
  let lastLabelStart = d;
  let labelLen = 0;
  while (d < text.length) {
    const ch = text[d];
    if (isDomainChar(ch)) {
      labelLen += 1;
      d += 1;
    } else if (ch === "." && labelLen > 0 && isDomainChar(text[d + 1])) {
      dots += 1;
      labelLen = 0;
      d += 1;
      lastLabelStart = d;
    } else {
      break;
    }
  }
  while (d > lastLabelStart && text[d - 1] === "-") d -= 1;
  const tld = text.slice(lastLabelStart, d);
  if (dots === 0 || tld.length < 2 || !/^[A-Za-z]{2,24}$/.test(tld)) return { end: -1, runEnd: Math.max(l, i + 1) };
  if (text[i] === "." || text[l - 1] === ".") return { end: -1, runEnd: l };
  return { end: d, runEnd: d };
}

interface OpenDelimState {
  readonly delims: Readonly<Record<string, EmphasisKind>>;
  readonly delimChars: ReadonlySet<string>;
  readonly keysDesc: readonly string[];
  readonly stack: string[];
  readonly counts: Map<string, number>;
}

function createOpenDelimState(delims: Readonly<Record<string, EmphasisKind>> | undefined): OpenDelimState | null {
  if (!delims) return null;
  const delimChars = new Set<string>();
  const keys = Object.keys(delims).sort((a, b) => b.length - a.length);
  for (const key of keys) delimChars.add(key[0] as string);
  return { delims, delimChars, keysDesc: keys, stack: [], counts: new Map<string, number>() };
}

function trimUrlWithOpenDelims(rawUrl: string, openState: OpenDelimState | null): string {
  if (!openState || openState.stack.length === 0) return trimUrlTrailingPunctuation(rawUrl);
  let open = 0;
  let close = 0;
  let openSq = 0;
  let closeSq = 0;
  for (let k = 0; k < rawUrl.length; k += 1) {
    const ch = rawUrl[k];
    if (ch === "(") open += 1;
    else if (ch === ")") close += 1;
    else if (ch === "[") openSq += 1;
    else if (ch === "]") closeSq += 1;
  }
  const rem = new Map(openState.counts);
  let end = rawUrl.length;
  while (end > 0) {
    const ch = rawUrl[end - 1] as string;
    if (TRAILING_URL_PUNCT.includes(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ")" && close > open) {
      close -= 1;
      end -= 1;
      continue;
    }
    if (ch === "]" && closeSq > openSq) {
      closeSq -= 1;
      end -= 1;
      continue;
    }
    let matchedKey: string | undefined;
    for (const key of openState.keysDesc) {
      if ((rem.get(key) ?? 0) > 0 && end >= key.length && rawUrl.slice(end - key.length, end) === key) {
        matchedKey = key;
        break;
      }
    }
    if (matchedKey !== undefined) {
      rem.set(matchedKey, (rem.get(matchedKey) ?? 1) - 1);
      end -= matchedKey.length;
      continue;
    }
    break;
  }
  return rawUrl.slice(0, end);
}

function recordDelimRun(
  state: OpenDelimState,
  key: string,
  ch: string,
  before: string,
  after: string,
): void {
  if (!Object.prototype.hasOwnProperty.call(state.delims, key)) return;
  const canOpen = !isFlankSpace(after) && after !== ch && !isFlankWord(before) && before !== ch;
  const canClose = !isFlankSpace(before) && before !== ch && !isFlankWord(after) && after !== ch;
  if (canClose && (state.counts.get(key) ?? 0) > 0) {
    while (state.stack.length > 0) {
      const opener = state.stack.pop() as string;
      state.counts.set(opener, (state.counts.get(opener) ?? 1) - 1);
      if (opener === key) break;
    }
    return;
  }
  if (canOpen && state.stack.length < MAX_EMPHASIS_DEPTH) {
    state.stack.push(key);
    state.counts.set(key, (state.counts.get(key) ?? 0) + 1);
  }
}

function scanFreeText(
  text: string,
  opts: InlineParseOptions,
  out: Piece[],
  openState: OpenDelimState | null,
  startBefore: string,
  endAfter: string,
): void {
  let textStart = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i] as string;
    const prev = i > 0 ? text[i - 1] : undefined;
    if (opts.bareUrls && isUrlBoundary(prev)) {
      const schemeLen = isUrlStart(text, i);
      if (schemeLen > 0) {
        const end = scanUrlEnd(text, i);
        const raw = trimUrlWithOpenDelims(text.slice(i, end), openState);
        if (raw.length > schemeLen) {
          const href = sanitizeLinkHref(raw);
          if (href) {
            pushText(out, text.slice(textStart, i));
            out.push({ node: makeLinkNode(href, undefined, raw) });
            i += raw.length;
            textStart = i;
            continue;
          }
        }
        i = Math.max(i + 1, end);
        continue;
      }
      const bareEnd = isDomainChar(ch) ? scanBareUrlEnd(text, i) : -1;
      if (bareEnd !== -1) {
        const raw = trimUrlWithOpenDelims(text.slice(i, bareEnd), openState);
        const href = sanitizeLinkHref(`https://${raw}`);
        if (href) {
          pushText(out, text.slice(textStart, i));
          out.push({ node: makeLinkNode(href, undefined, raw) });
          i += raw.length;
          textStart = i;
        } else {
          i = bareEnd;
        }
        continue;
      }
    }
    if (opts.slackEmoji && ch === ":") {
      let j = i + 1;
      while (j < n && j - i <= 64) {
        const c = text.charCodeAt(j);
        if (isAsciiAlnum(c) || c === 95 || c === 43 || c === 45 || c === 39) j += 1;
        else break;
      }
      if (j > i + 1 && text[j] === ":") {
        const name = text.slice(i + 1, j).toLowerCase();
        const unicode = Object.prototype.hasOwnProperty.call(opts.slackEmoji, name) ? opts.slackEmoji[name] : undefined;
        pushText(out, text.slice(textStart, i));
        const prevPiece = out[out.length - 1];
        const base = prevPiece && "node" in prevPiece ? prevPiece.node : undefined;
        if (unicode !== undefined && name.startsWith("skin-tone-") && base?.kind === "emoji" && !base.shortcode.includes("::")) {
          out[out.length - 1] = {
            node: { kind: "emoji", shortcode: `${base.shortcode}::${name}`, unicode: base.unicode.replace(/\uFE0F$/, "") + unicode },
          };
        } else out.push({
          node: unicode !== undefined ? { kind: "emoji", shortcode: name, unicode } : { kind: "text", text: text.slice(i, j + 1) },
        });
        i = j + 1;
        textStart = i;
        continue;
      }
    }
    if (opts.phoneMentions && ch === "@" && !isWordChar(prev) && !isEmailLocalChar(prev)) {
      let j = i + 1;
      if (text[j] === "+") j += 1;
      const digitsStart = j;
      while (j < n && text.charCodeAt(j) >= 48 && text.charCodeAt(j) <= 57 && j - digitsStart < 16) j += 1;
      const len = j - digitsStart;
      if (len >= 5 && len <= 15 && !isWordChar(text[j])) {
        const digits = text.slice(digitsStart, j);
        const raw = text.slice(i, j);
        const name = resolveName(opts.mentionNames, digits) ?? resolveName(opts.mentionNames, raw);
        pushText(out, text.slice(textStart, i));
        out.push({ node: { kind: "mention", raw, label: name ? withPrefix("@", name) : raw, mentionKind: "handle" } });
        i = j;
        textStart = i;
        continue;
      }
    }
    if (opts.emails && isEmailLocalChar(ch) && !isEmailLocalChar(prev) && prev !== "/" && prev !== ":") {
      const res = scanEmail(text, i);
      if (res.end !== -1) {
        const addr = text.slice(i, res.end);
        pushText(out, text.slice(textStart, i));
        out.push({ node: makeLinkNode(`mailto:${addr}`, addr) });
        i = res.end;
        textStart = i;
        continue;
      }
      if (openState && openState.delimChars.has(ch)) {
        let r = 1;
        while (text[i + r] === ch) r += 1;
        const before = i > textStart ? (text[i - 1] as string) : i > 0 ? ATOM : startBefore;
        const after = i + r < n ? (text[i + r] as string) : endAfter;
        recordDelimRun(openState, ch.repeat(r), ch, before, after);
        i += r;
        continue;
      }
      let k = i + 1;
      while (k < res.runEnd && isUrlStart(text, k) === 0 && !(openState && openState.delimChars.has(text[k] as string))) k += 1;
      i = k;
      continue;
    }
    if (openState && openState.delimChars.has(ch)) {
      let r = 1;
      while (text[i + r] === ch) r += 1;
      const before = i > textStart ? (text[i - 1] as string) : i > 0 ? ATOM : startBefore;
      const after = i + r < n ? (text[i + r] as string) : endAfter;
      recordDelimRun(openState, ch.repeat(r), ch, before, after);
      i += r;
      continue;
    }
    i += 1;
  }
  pushText(out, text.slice(textStart));
}

interface DelimItem {
  readonly t: "delim";
  readonly key: string;
  readonly kind: EmphasisKind;
  readonly canOpen: boolean;
  readonly canClose: boolean;
  role: "open" | "close" | "literal";
}

type Item = { readonly t: "text"; readonly s: string } | { readonly t: "node"; readonly n: InlineNode } | DelimItem;

const START = "\u0000start";
const END = "\u0000end";
const ATOM = "\u0000atom";

function charBefore(pieces: readonly Piece[], p: number, text: string, i: number): string {
  if (i > 0) return text[i - 1] as string;
  const prev = pieces[p - 1];
  if (prev === undefined) return START;
  if ("text" in prev) return prev.text.length > 0 ? (prev.text[prev.text.length - 1] as string) : START;
  return ATOM;
}

function charAfter(pieces: readonly Piece[], p: number, text: string, i: number): string {
  if (i < text.length) return text[i] as string;
  const next = pieces[p + 1];
  if (next === undefined) return END;
  if ("text" in next) return next.text.length > 0 ? (next.text[0] as string) : END;
  return ATOM;
}

function isFlankSpace(ch: string): boolean {
  return ch === START || ch === END || isSpaceChar(ch);
}

function isFlankWord(ch: string): boolean {
  return ch !== START && ch !== END && ch !== ATOM && isWordChar(ch);
}

function mergeText(nodes: InlineNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  for (const n of nodes) {
    const last = out[out.length - 1];
    if (n.kind === "text") {
      if (n.text.length === 0) continue;
      if (last && last.kind === "text") {
        out[out.length - 1] = { kind: "text", text: last.text + n.text };
        continue;
      }
    }
    out.push(n);
  }
  return out;
}

function applyEmphasis(pieces: readonly Piece[], delims: Readonly<Record<string, EmphasisKind>> | undefined): InlineNode[] {
  if (!delims) {
    return mergeText(pieces.map((p) => ("text" in p ? { kind: "text", text: p.text } : p.node)));
  }
  const delimChars = new Set<string>();
  for (const key of Object.keys(delims)) delimChars.add(key[0] as string);
  const items: Item[] = [];
  for (let p = 0; p < pieces.length; p += 1) {
    const piece = pieces[p] as Piece;
    if (!("text" in piece)) {
      items.push({ t: "node", n: piece.node });
      continue;
    }
    const text = piece.text;
    let segStart = 0;
    let i = 0;
    while (i < text.length) {
      const ch = text[i] as string;
      if (!delimChars.has(ch)) {
        i += 1;
        continue;
      }
      let r = 1;
      while (text[i + r] === ch) r += 1;
      const key = ch.repeat(r);
      const kind = Object.prototype.hasOwnProperty.call(delims, key) ? delims[key] : undefined;
      if (kind === undefined) {
        i += r;
        continue;
      }
      const before = charBefore(pieces, p, text, i);
      const after = charAfter(pieces, p, text, i + r);
      const canOpen = !isFlankSpace(after) && after !== ch && !isFlankWord(before) && before !== ch;
      const canClose = !isFlankSpace(before) && before !== ch && !isFlankWord(after) && after !== ch;
      if (!canOpen && !canClose) {
        i += r;
        continue;
      }
      if (i > segStart) items.push({ t: "text", s: text.slice(segStart, i) });
      items.push({ t: "delim", key, kind, canOpen, canClose, role: "literal" });
      i += r;
      segStart = i;
    }
    if (segStart < text.length) items.push({ t: "text", s: text.slice(segStart) });
  }

  const stack: DelimItem[] = [];
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.t !== "delim") continue;
    if (item.canClose && (counts.get(item.key) ?? 0) > 0) {
      while (stack.length > 0) {
        const opener = stack.pop() as DelimItem;
        counts.set(opener.key, (counts.get(opener.key) ?? 1) - 1);
        if (opener.key === item.key) {
          opener.role = "open";
          item.role = "close";
          break;
        }
      }
      continue;
    }
    if (item.canOpen && stack.length < MAX_EMPHASIS_DEPTH) {
      stack.push(item);
      counts.set(item.key, (counts.get(item.key) ?? 0) + 1);
    }
  }

  const frames: { kind: EmphasisKind | null; children: InlineNode[] }[] = [{ kind: null, children: [] }];
  for (const item of items) {
    const top = frames[frames.length - 1] as { kind: EmphasisKind | null; children: InlineNode[] };
    if (item.t === "text") top.children.push({ kind: "text", text: item.s });
    else if (item.t === "node") top.children.push(item.n);
    else if (item.role === "open") frames.push({ kind: item.kind, children: [] });
    else if (item.role === "close") {
      const done = frames.pop() as { kind: EmphasisKind; children: InlineNode[] };
      const parent = frames[frames.length - 1] as { children: InlineNode[] };
      parent.children.push({ kind: done.kind, children: mergeText(done.children) });
    } else top.children.push({ kind: "text", text: item.key });
  }
  return mergeText((frames[0] as { children: InlineNode[] }).children);
}

/** Parses one line of text into inline nodes according to channel options. */
export function parseInline(line: string, opts: InlineParseOptions): InlineNode[] {
  if (line.length === 0) return [];
  const structural = scanStructuralTokens(line, opts);
  const openState = createOpenDelimState(opts.emphasis);
  const pieces: Piece[] = [];
  for (let p = 0; p < structural.length; p += 1) {
    const piece = structural[p] as Piece;
    if ("text" in piece) {
      const text = opts.unescapeSlack ? unescapeSlackText(piece.text) : piece.text;
      const prevPiece = structural[p - 1];
      const nextPiece = structural[p + 1];
      const startBefore = prevPiece === undefined ? START : "text" in prevPiece ? (prevPiece.text[prevPiece.text.length - 1] ?? START) : ATOM;
      const endAfter = nextPiece === undefined ? END : "text" in nextPiece ? (nextPiece.text[0] ?? END) : ATOM;
      scanFreeText(text, opts, pieces, openState, startBefore, endAfter);
    } else {
      pieces.push(piece);
    }
  }
  return applyEmphasis(pieces, opts.emphasis);
}

export type QuoteStyle = "none" | "loose" | "strict" | "slack";

export interface BlockParseOptions {
  readonly inline: InlineParseOptions;
  readonly fences?: boolean;
  readonly fenceLanguage?: boolean;
  readonly quotes?: QuoteStyle;
  readonly lists?: boolean;
  readonly dividers?: boolean;
  readonly headings?: boolean;
  readonly codeTransform?: (code: string) => string;
}

const BULLET_RE = /^ {0,8}[-*\u2022\u25e6\u2023\u25aa] +(\S.*)$/;
const ORDERED_RE = /^ {0,8}(\d{1,3})[.)] +(\S.*)$/;
const DIVIDER_RE = /^ {0,3}(?:-{3,}|_{3,}|\*{3,}|={3,}) *$/;
const HEADING_RE = /^(#{1,3}) +(\S.*)$/;
const FENCE_LANG_RE = /^[A-Za-z0-9_+.#-]{1,32}$/;

function isBlank(line: string): boolean {
  for (let k = 0; k < line.length; k += 1) {
    if (!isSpaceChar(line[k])) return false;
  }
  return true;
}

function quotePrefix(line: string, style: QuoteStyle): number {
  if (style === "none") return -1;
  if (style === "strict") {
    if (line === ">") return 1;
    return line.startsWith("> ") ? 2 : -1;
  }
  if (style === "slack") {
    if (line.startsWith("&gt;")) {
      const next = line[4];
      if (next === "=" || next === "<") return -1;
      if (next !== undefined) {
        const c = next.charCodeAt(0);
        if ((c >= 48 && c <= 57) || next === "$" || next === "\u20AC" || next === "\u00A3") return -1;
      }
      return next === " " ? 5 : 4;
    }
    if (isQuoteMarkerAt(line, 0)) return line[1] === " " ? 2 : 1;
    return -1;
  }
  let k = 0;
  while (k < 3 && line[k] === " ") k += 1;
  if (!isQuoteMarkerAt(line, k)) return -1;
  return line[k + 1] === " " ? k + 2 : k + 1;
}

function slackTripleQuote(line: string): number {
  if (line.startsWith(">>>")) return 3;
  if (line.startsWith("&gt;&gt;&gt;")) return 12;
  return -1;
}

interface FenceMatch {
  readonly code: string;
  readonly language?: string;
  readonly next: number;
}

function matchFence(lines: readonly string[], i: number, nextClose: readonly number[], opts: BlockParseOptions): FenceMatch | null {
  const line = lines[i] as string;
  const at = line.indexOf("```");
  if (at === -1 || !isBlank(line.slice(0, at))) return null;
  const rest = line.slice(at + 3);
  const restTrim = rest.trimEnd();
  if (restTrim.endsWith("```") && restTrim.length > 3) {
    const inner = restTrim.slice(0, -3);
    if (inner.includes("```") || isBlank(inner)) return null;
    return { code: inner, next: i + 1 };
  }
  if (rest.includes("```")) return null;
  const j = i + 1 < lines.length ? (nextClose[i + 1] as number) : -1;
  if (j === -1) return null;
  const body: string[] = [];
  let language: string | undefined;
  const restClean = restTrim.trim();
  if (restClean.length > 0) {
    if (opts.fenceLanguage && FENCE_LANG_RE.test(restClean)) language = restClean;
    else body.push(restTrim);
  }
  for (let k = i + 1; k < j; k += 1) body.push(lines[k] as string);
  const closeLine = (lines[j] as string).trimEnd();
  const before = closeLine.slice(0, -3);
  if (!isBlank(before)) body.push(before);
  return language === undefined ? { code: body.join("\n"), next: j + 1 } : { code: body.join("\n"), language, next: j + 1 };
}

function orderedNumber(line: string): number {
  const m = ORDERED_RE.exec(line);
  return m ? Number(m[1]) : -1;
}

function parseBlocksAt(lines: readonly string[], opts: BlockParseOptions, depth: number): BlockNode[] {
  const quoteStyle: QuoteStyle = depth >= MAX_QUOTE_DEPTH ? "none" : (opts.quotes ?? "none");
  const nextClose: number[] = new Array<number>(lines.length);
  if (opts.fences) {
    let next = -1;
    for (let k = lines.length - 1; k >= 0; k -= 1) {
      if ((lines[k] as string).trimEnd().endsWith("```")) next = k;
      nextClose[k] = next;
    }
  }
  const inline = (s: string): InlineNode[] => parseInline(s.trimEnd(), opts.inline);
  const blocks: BlockNode[] = [];

  const startsBlock = (k: number): boolean => {
    const line = lines[k] as string;
    if (opts.fences && matchFence(lines, k, nextClose, opts)) return true;
    if (quotePrefix(line, quoteStyle) !== -1) return true;
    if (quoteStyle === "slack" && slackTripleQuote(line) !== -1) return true;
    if (opts.dividers && DIVIDER_RE.test(line)) return true;
    if (opts.headings && HEADING_RE.test(line)) return true;
    if (opts.lists && (BULLET_RE.test(line) || orderedNumber(line) === 1)) return true;
    return false;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (isBlank(line)) {
      i += 1;
      continue;
    }
    if (opts.fences) {
      const fence = matchFence(lines, i, nextClose, opts);
      if (fence) {
        const code = opts.codeTransform ? opts.codeTransform(fence.code) : fence.code;
        blocks.push(fence.language === undefined ? { kind: "code_block", code } : { kind: "code_block", code, language: fence.language });
        i = fence.next;
        continue;
      }
    }
    if (quoteStyle === "slack") {
      const triple = slackTripleQuote(line);
      if (triple !== -1) {
        const inner = [line.slice(triple).replace(/^ /, ""), ...lines.slice(i + 1)];
        blocks.push({ kind: "blockquote", children: parseBlocksAt(inner, opts, depth + 1) });
        break;
      }
    }
    if (quotePrefix(line, quoteStyle) !== -1) {
      const inner: string[] = [];
      while (i < lines.length) {
        const q = quotePrefix(lines[i] as string, quoteStyle);
        if (q === -1) break;
        inner.push((lines[i] as string).slice(q));
        i += 1;
      }
      blocks.push({ kind: "blockquote", children: parseBlocksAt(inner, opts, depth + 1) });
      continue;
    }
    if (opts.dividers && DIVIDER_RE.test(line)) {
      blocks.push({ kind: "divider" });
      i += 1;
      continue;
    }
    if (opts.headings) {
      const h = HEADING_RE.exec(line);
      if (h) {
        blocks.push({ kind: "heading", level: (h[1] as string).length as 1 | 2 | 3, children: inline(h[2] as string) });
        i += 1;
        continue;
      }
    }
    if (opts.lists) {
      const bullet = BULLET_RE.test(line);
      const firstNum = bullet ? -1 : orderedNumber(line);
      if (bullet || firstNum === 1) {
        const ordered = !bullet;
        const items: InlineNode[][] = [];
        let expected = 1;
        while (i < lines.length) {
          const cur = lines[i] as string;
          let content: string | undefined;
          if (ordered) {
            const m = ORDERED_RE.exec(cur);
            if (m && Number(m[1]) === expected) content = m[2];
          } else {
            const m = BULLET_RE.exec(cur);
            if (m) content = m[1];
          }
          if (content !== undefined) {
            items.push(inline(content));
            expected += 1;
            i += 1;
            continue;
          }
          const last = items[items.length - 1];
          if (last && cur.startsWith("  ") && !isBlank(cur) && !startsBlock(i)) {
            last.push({ kind: "linebreak" }, ...inline(cur.trim()));
            i += 1;
            continue;
          }
          break;
        }
        blocks.push({ kind: "list", ordered, items });
        continue;
      }
    }
    const children: InlineNode[] = [];
    let first = true;
    while (i < lines.length) {
      const cur = lines[i] as string;
      if (isBlank(cur)) break;
      if (!first && startsBlock(i)) break;
      if (!first) children.push({ kind: "linebreak" });
      children.push(...inline(cur));
      first = false;
      i += 1;
    }
    blocks.push({ kind: "paragraph", children: mergeText(children) });
  }
  return blocks;
}

export function parseBlocks(lines: readonly string[], opts: BlockParseOptions): BlockNode[] {
  return parseBlocksAt(lines, opts, 0);
}

export function inlineToPlainText(nodes: readonly InlineNode[]): string {
  let out = "";
  for (const n of nodes) {
    switch (n.kind) {
      case "text":
      case "code":
        out += n.text;
        break;
      case "bold":
      case "italic":
      case "strike":
        out += inlineToPlainText(n.children);
        break;
      case "link":
      case "mention":
        out += n.label;
        break;
      case "emoji":
        out += n.unicode;
        break;
      case "linebreak":
        out += "\n";
        break;
    }
  }
  return out;
}

function prefixLines(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((l) => (l.length > 0 ? prefix + l : prefix.trimEnd()))
    .join("\n");
}

function blockToPlainText(block: BlockNode): string {
  switch (block.kind) {
    case "paragraph":
    case "heading":
      return inlineToPlainText(block.children);
    case "code_block":
      return block.code;
    case "blockquote":
      return prefixLines(blocksToPlainText(block.children), "> ");
    case "list":
      return block.items
        .map((item, idx) => {
          const marker = block.ordered ? `${idx + 1}. ` : "\u2022 ";
          return marker + inlineToPlainText(item).split("\n").join(`\n${" ".repeat(marker.length)}`);
        })
        .join("\n");
    case "divider":
      return "---";
  }
}

export function blocksToPlainText(blocks: readonly BlockNode[]): string {
  return blocks
    .map(blockToPlainText)
    .filter((s) => s.length > 0)
    .join("\n\n");
}

function blockToPreview(block: BlockNode): string {
  switch (block.kind) {
    case "divider":
      return "";
    case "blockquote":
      return block.children.map(blockToPreview).join(" ");
    case "list":
      return block.items.map((item) => inlineToPlainText(item)).join(" ");
    default:
      return blockToPlainText(block);
  }
}

/** Truncates to `maxLength` with `…`, preferring a word boundary and never splitting a surrogate pair. */
export function truncatePreview(text: string, maxLength: number = DEFAULT_PREVIEW_MAX): string {
  const max = Math.max(1, Math.floor(maxLength));
  if (text.length <= max) return text;
  let cut = max - 1;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  const space = text.lastIndexOf(" ", cut);
  if (space > max * 0.6) cut = space;
  return `${text.slice(0, cut).trimEnd()}\u2026`;
}

export function blocksToPreview(blocks: readonly BlockNode[], maxLength: number = DEFAULT_PREVIEW_MAX): string {
  const flat = blocks
    .map(blockToPreview)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return truncatePreview(flat, maxLength);
}

export function quotedToPlainText(quoted: QuotedReplySection): string {
  const body = blocksToPlainText(quoted.blocks);
  const lines: string[] = [];
  if (quoted.attribution) lines.push(quoted.attribution);
  if (body.length > 0) lines.push(prefixLines(body, "> "));
  return lines.join("\n");
}

export function joinPlainText(
  blocks: readonly BlockNode[],
  signature: FormattedSignatureSection | null | undefined,
  quoted: QuotedReplySection | null,
): string {
  return [blocksToPlainText(blocks), signature ? blocksToPlainText(signature.blocks) : "", quoted ? quotedToPlainText(quoted) : ""]
    .filter((s) => s.length > 0)
    .join("\n\n");
}

/** Renders a system-style line (tapback, contract notice) subtly: same words, in italics. */
export function italicizeBlocks(blocks: readonly BlockNode[]): BlockNode[] {
  return blocks.map((b) =>
    b.kind === "paragraph" ? { kind: "paragraph", children: [{ kind: "italic", children: b.children }] } : b,
  );
}

export interface AssembleArgs {
  readonly channel: ChannelId;
  readonly layout: MessageLayout;
  readonly blocks: readonly BlockNode[];
  readonly quoted: QuotedReplySection | null;
  readonly signature?: FormattedSignatureSection | null;
  readonly hasAttachments?: boolean;
}

export function assembleFormattedMessage(args: AssembleArgs): FormattedMessage {
  const body = blocksToPlainText(args.blocks);
  const plainText = joinPlainText(args.blocks, args.signature, args.quoted);
  let previewText = blocksToPreview(args.blocks);
  if (previewText.length === 0 && args.quoted) previewText = blocksToPreview(args.quoted.blocks);
  if (previewText.length === 0 && args.hasAttachments) previewText = "Attachment";
  return {
    channel: args.channel,
    layout: args.layout,
    blocks: args.blocks,
    quoted: args.quoted,
    signature: args.signature ?? null,
    emojiOnly: args.layout !== "email" && args.hasAttachments !== true && isEmojiOnlyText(body),
    previewText,
    plainText,
  };
}

/** Merges `extra.mentionNames` (if it is a string map) with explicit `mentionNames` (which win). */
export function resolveMentionNames(
  mentionNames?: Readonly<Record<string, string>>,
  extra?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string>> | undefined {
  const fromExtra = extra?.["mentionNames"];
  const merged: Record<string, string> = {};
  let any = false;
  if (fromExtra && typeof fromExtra === "object" && !Array.isArray(fromExtra)) {
    for (const [k, v] of Object.entries(fromExtra as Record<string, unknown>)) {
      if (typeof v === "string") {
        merged[k] = v;
        any = true;
      }
    }
  }
  if (mentionNames) {
    for (const [k, v] of Object.entries(mentionNames)) {
      if (typeof v === "string") {
        merged[k] = v;
        any = true;
      }
    }
  }
  return any ? merged : undefined;
}

export function inputText(text: unknown): string {
  return typeof text === "string" ? text : text === undefined || text === null ? "" : String(text);
}
