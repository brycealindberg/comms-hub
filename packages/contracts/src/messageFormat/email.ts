import type {
  BlockNode,
  FormatMessageInput,
  FormattedMessage,
  FormattedSignatureSection,
  InlineNode,
  LinkInline,
  QuotedReplySection,
} from "./types.ts";
import { findFooterStart, footerContent, isOnlyMobileFooter } from "./emailFooter.ts";
import { stripEmailArtifacts } from "./emailNoise.ts";
import {
  assembleFormattedMessage,
  decodeCommonHtmlEntities,
  inputText,
  isQuoteMarkerAt,
  normalizeNewlines,
  parseBlocks,
  stripInvisiblePreheaderNoise,
  type BlockParseOptions,
} from "./shared.ts";

const EMAIL_BLOCK_OPTIONS: BlockParseOptions = {
  inline: {
    angleLinks: true,
    markdownLinks: true,
    bracketUrls: true,
    bareUrls: true,
    emails: true,
  },
  fences: true,
  fenceLanguage: true,
  quotes: "loose",
  lists: true,
  dividers: true,
};

const MAX_LABEL_SCAN = 1000;
const MAX_URL_SCAN = 16384;

function startsWithScheme(text: string, at: number): boolean {
  const head = text.slice(at, at + 8).toLowerCase();
  return head.startsWith("https://") || head.startsWith("http://") || head.startsWith("mailto:");
}

function scanWrappedUrl(text: string, start: number, closer: ")" | ">"): { url: string; end: number } | null {
  const parts: string[] = [];
  let segStart = start;
  let depth = 1;
  let k = start;
  while (k < text.length && k - start <= MAX_URL_SCAN) {
    const ch = text[k] as string;
    if (ch === " " || ch === "\t" || ch === "\n") {
      let w = k;
      let newlines = 0;
      while (w < text.length && (text[w] === " " || text[w] === "\t" || text[w] === "\n")) {
        if (text[w] === "\n") newlines += 1;
        w += 1;
      }
      if (newlines > 1) return null;
      if (newlines === 0 && text[w] !== closer) return null;
      parts.push(text.slice(segStart, k));
      segStart = w;
      k = w;
      continue;
    }
    if (closer === ")") {
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          parts.push(text.slice(segStart, k));
          return { url: parts.join(""), end: k };
        }
      }
    } else if (ch === ">") {
      parts.push(text.slice(segStart, k));
      return { url: parts.join(""), end: k };
    }
    if (ch === "[" || ch === "]" || ch === "<" || ch === '"' || (closer === ")" && ch === ">")) return null;
    k += 1;
  }
  return null;
}

function flattenNestedLinkLabel(rawLabel: string): string {
  const cleaned: string[] = [];
  for (const rawLine of rawLabel.split("\n")) {
    let line = rawLine.trim();
    if (line.length === 0) continue;
    while (line.length >= 2 && line.startsWith("[") && line.endsWith("]")) {
      const inner = line.slice(1, -1).trim();
      if (inner.includes("[") || inner.includes("]")) break;
      line = inner;
    }
    if (line.length === 0) continue;
    const prev = cleaned[cleaned.length - 1];
    if (prev !== undefined && normalizeLabel(prev) === normalizeLabel(line)) continue;
    cleaned.push(line);
  }
  const joined = cleaned.join(" ").replace(/[ \t]+/g, " ").trim();
  return joined.replace(/\\?([[\]])/g, "\\$1");
}

/**
 * Rejoins hard-wrapped `[Label](https://…)` and `<https://…>` links so the line-based parser sees
 * each link on one line. Only whitespace inside a recognized link is touched.
 */
export function rejoinWrappedLinks(text: string): string {
  if (text.indexOf("\n") === -1 && text.indexOf("[[") === -1) return text;
  const out: string[] = [];
  let last = 0;
  let i = 0;
  let nextLinkClose = -2;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "[") {
      if (nextLinkClose !== -1 && nextLinkClose < i + 1) {
        nextLinkClose = text.indexOf("](", i + 1);
      }
      if (nextLinkClose === -1) {
        i += 1;
        continue;
      }
      let j = i + 1;
      let depth = 1;
      let hadNested = false;
      let firstNested = -1;
      let limitExceeded = false;
      while (j < text.length && j - i <= MAX_LABEL_SCAN) {
        const c = text[j];
        if (c === "\\" && (text[j + 1] === "[" || text[j + 1] === "]")) {
          j += 2;
          continue;
        }
        if (c === "[") {
          depth += 1;
          hadNested = true;
          if (firstNested === -1) firstNested = j;
          if (depth > 3) {
            limitExceeded = true;
            break;
          }
          j += 1;
          continue;
        }
        if (c === "]") {
          depth -= 1;
          if (depth === 0) break;
          j += 1;
          continue;
        }
        j += 1;
      }
      if (limitExceeded || depth !== 0 || text[j] !== "]" || text[j + 1] !== "(") {
        if (firstNested !== -1) i = firstNested;
        else i = depth === 0 && text[j] === "]" ? j + 1 : Math.max(j, i + 1);
        continue;
      }
      let u = j + 2;
      while (u < text.length && (text[u] === " " || text[u] === "\t" || text[u] === "\n") && u - j < 16) u += 1;
      if (!startsWithScheme(text, u) || text.slice(j + 2, u).split("\n").length > 2) {
        i = firstNested !== -1 ? firstNested : j + 1;
        continue;
      }
      const res = scanWrappedUrl(text, u, ")");
      if (!res) {
        i = firstNested !== -1 ? firstNested : j + 1;
        continue;
      }
      const rawLabel = text.slice(i + 1, j);
      const label = hadNested
        ? flattenNestedLinkLabel(rawLabel)
        : rawLabel.trim().replace(/[ \t]*\n[ \t]*/g, " ");
      if (label.length === 0) {
        out.push(text.slice(last, i), `<${res.url}>`);
      } else {
        out.push(text.slice(last, i), `[${label}](${res.url})`);
      }
      last = res.end + 1;
      i = last;
      continue;
    }
    if (ch === "<" && startsWithScheme(text, i + 1)) {
      const res = scanWrappedUrl(text, i + 1, ">");
      if (res) {
        out.push(text.slice(last, i), `<${res.url}>`);
        last = res.end + 1;
        i = last;
        continue;
      }
    }
    i += 1;
  }
  if (last === 0) return text;
  out.push(text.slice(last));
  return out.join("");
}

const ATTRIBUTION_PREFIXES = ["On ", "Le ", "Am ", "El ", "Il ", "Em ", "Op "];
const ATTRIBUTION_SUFFIXES = ["wrote:", "a écrit :", "a écrit:", "schrieb:", "escribió:", "ha scritto:", "escreveu:", "schreef:"];
const MAX_ATTRIBUTION = 400;
const ORIGINAL_MESSAGE_RE = /^-{2,} *original message *-{2,}$/i;
const UNDERSCORE_SEPARATOR_RE = /^_{10,}$/;
const HEADER_FROM_RE = /^\*?From:\*? /;
const HEADER_DATE_RE = /^\*?(?:Sent|Date):\*? /;
const HEADER_TO_RE = /^\*?(?:To|Subject):\*? /;

const ATTRIBUTION_META_RE =
  /\b(?:19|20)\d{2}\b|\b\d{1,2}:\d{2}\b|\b\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?\b|[^\s<>]+@[^\s<>]+\.[A-Za-z]{2,}|\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}\b|\b\d{1,2}\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b/i;

function isBlankLine(line: string): boolean {
  return line.trim().length === 0;
}

function isGtLine(line: string): boolean {
  const t = line.trimStart();
  return isQuoteMarkerAt(t, 0);
}

function hasAttributionMetadata(attribution: string): boolean {
  return ATTRIBUTION_META_RE.test(attribution);
}

function isAttributionStart(line: string): boolean {
  return ATTRIBUTION_PREFIXES.some((p) => line.startsWith(p));
}

function isAttributionEnd(line: string): boolean {
  return ATTRIBUTION_SUFFIXES.some((s) => line.endsWith(s));
}

const FORWARD_MARKER_RE = /^(?:-{2,} *forwarded message *-{2,}|begin forwarded message:?)$/i;

function isForwardMarker(line: string): boolean {
  return FORWARD_MARKER_RE.test(line);
}

/** Outlook history flattened onto one line: `From: … Sent: … To: … Subject: …`. */
function isInlineHeaderBlock(line: string): boolean {
  if (!HEADER_FROM_RE.test(line)) return false;
  const date = line.search(/ \*?(?:Sent|Date):\*? /);
  return date !== -1 && / \*?(?:To|Subject):\*? /.test(line.slice(date));
}

interface QuoteSplit {
  readonly start: number;
  readonly contentStart: number;
  readonly attribution?: string;
  readonly stripGt: boolean;
  readonly forward?: boolean;
}

function headerBlockFollows(lines: readonly string[], from: number): boolean {
  let date = false;
  let to = false;
  for (let k = from + 1; k < lines.length && k <= from + 6; k += 1) {
    const l = (lines[k] as string).trim();
    if (HEADER_DATE_RE.test(l)) date = true;
    if (HEADER_TO_RE.test(l)) to = true;
  }
  return date && to;
}

function nextNonBlank(lines: readonly string[], from: number, limit: number): number {
  for (let k = from; k < lines.length && k < from + limit; k += 1) {
    if (!isBlankLine(lines[k] as string)) return k;
  }
  return -1;
}

/** Finds where quoted history starts. Deterministic, linear, and never splits off the whole email. */
export function findQuotedReplySplit(lines: readonly string[]): QuoteSplit | null {
  const n = lines.length;
  const allGt: boolean[] = new Array<boolean>(n + 1);
  const noGt: boolean[] = new Array<boolean>(n + 1);
  const anyGt: boolean[] = new Array<boolean>(n + 1);
  allGt[n] = true;
  noGt[n] = true;
  anyGt[n] = false;
  for (let k = n - 1; k >= 0; k -= 1) {
    const l = lines[k] as string;
    const blank = isBlankLine(l);
    const gt = !blank && isGtLine(l);
    allGt[k] = (allGt[k + 1] as boolean) && (blank || gt);
    noGt[k] = (noGt[k + 1] as boolean) && !gt;
    anyGt[k] = (anyGt[k + 1] as boolean) || gt;
  }

  let seenContent = false;
  let inFence = false;
  let prevNonBlank = "";
  for (let i = 0; i < n; i += 1) {
    const raw = lines[i] as string;
    const line = raw.trim();
    if (line.startsWith("```") && !line.slice(3).includes("```")) inFence = !inFence;
    if (line.length === 0) continue;
    if (!seenContent || inFence || isGtLine(raw)) {
      seenContent = true;
      prevNonBlank = line;
      continue;
    }
    if (isAttributionStart(line)) {
      let contentStart = -1;
      let attribution = "";
      if (isAttributionEnd(line) && line.length <= MAX_ATTRIBUTION) {
        contentStart = i + 1;
        attribution = line;
      } else {
        let joined = line;
        for (let k = i + 1; k < n && k <= i + 2; k += 1) {
          const next = (lines[k] as string).trim();
          if (next.length === 0 || joined.length + next.length + 1 > MAX_ATTRIBUTION) break;
          joined += ` ${next}`;
          if (isAttributionEnd(next)) {
            contentStart = k + 1;
            attribution = joined;
            break;
          }
        }
      }
      if (contentStart !== -1 && nextNonBlank(lines, contentStart, n - contentStart) !== -1) {
        const hasGtTail = (allGt[contentStart] as boolean) && (anyGt[contentStart] as boolean);
        const hasPlainTail = (noGt[contentStart] as boolean) && hasAttributionMetadata(attribution);
        if (hasGtTail || hasPlainTail) {
          return { start: i, contentStart, attribution, stripGt: hasGtTail };
        }
      }
    }
    if (isForwardMarker(line) && nextNonBlank(lines, i + 1, n) !== -1) {
      const stripGt = (allGt[i + 1] as boolean) && (anyGt[i + 1] as boolean);
      const attribution = line.replace(/^-+ *| *-+$|:$/g, "");
      return { start: i, contentStart: i + 1, attribution, stripGt, forward: true };
    }
    if (!isForwardMarker(prevNonBlank)) {
      if (ORIGINAL_MESSAGE_RE.test(line) || UNDERSCORE_SEPARATOR_RE.test(line)) {
        const from = nextNonBlank(lines, i + 1, 4);
        const fromLine = from === -1 ? "" : (lines[from] as string).trim();
        if (HEADER_FROM_RE.test(fromLine)) {
          return { start: i, contentStart: from + 1, attribution: fromLine, stripGt: false };
        }
        if (ORIGINAL_MESSAGE_RE.test(line)) {
          return { start: i, contentStart: i + 1, attribution: line, stripGt: false };
        }
      }
      if (isInlineHeaderBlock(line) && nextNonBlank(lines, i + 1, n) !== -1) {
        return { start: i, contentStart: i + 1, attribution: line, stripGt: false };
      }
      if (HEADER_FROM_RE.test(line) && headerBlockFollows(lines, i)) {
        return { start: i, contentStart: i + 1, attribution: line, stripGt: false };
      }
    }
    prevNonBlank = line;
  }

  let k = n - 1;
  while (k >= 0 && isBlankLine(lines[k] as string)) k -= 1;
  if (k < 0 || !isGtLine(lines[k] as string)) return null;
  let start = k;
  while (k >= 0) {
    const l = lines[k] as string;
    if (isBlankLine(l)) {
      k -= 1;
      continue;
    }
    if (!isGtLine(l)) break;
    start = k;
    k -= 1;
  }
  if (k < 0) return null;
  if (isForwardMarker((lines[k] as string).trim()) && nextNonBlank(lines, 0, n) === k) return null;
  return { start, contentStart: start, stripGt: true };
}

function stripOneGt(line: string): string {
  const t = line.trimStart();
  if (!isQuoteMarkerAt(t, 0)) return line;
  return t[1] === " " ? t.slice(2) : t.slice(1);
}

function trimBlankEdges(lines: readonly string[]): string[] {
  let a = 0;
  let b = lines.length;
  while (a < b && isBlankLine(lines[a] as string)) a += 1;
  while (b > a && isBlankLine(lines[b - 1] as string)) b -= 1;
  return lines.slice(a, b);
}

function normalizeLabel(label: string): string {
  let end = label.length;
  while (end > 0 && " \t.,;:!?".includes(label[end - 1] as string)) end -= 1;
  return label.slice(0, end).trim();
}

function sameLink(a: LinkInline, b: LinkInline): boolean {
  return a.href === b.href && normalizeLabel(a.label) === normalizeLabel(b.label);
}

function isGap(node: InlineNode): boolean {
  return node.kind === "linebreak" || (node.kind === "text" && node.text.trim().length === 0);
}

/** Drops a link immediately repeating the previous link (same href, same label ignoring trailing punctuation). */
export function dedupeConsecutiveLinks(nodes: readonly InlineNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  let lastLinkIdx = -1;
  for (const node of nodes) {
    if (node.kind === "link" && lastLinkIdx !== -1) {
      const prev = out[lastLinkIdx] as LinkInline;
      if (sameLink(prev, node)) {
        out.length = lastLinkIdx + 1;
        continue;
      }
    }
    out.push(node);
    if (node.kind === "link") lastLinkIdx = out.length - 1;
    else if (!isGap(node)) lastLinkIdx = -1;
  }
  return out;
}

function soleLink(block: BlockNode | undefined): LinkInline | null {
  if (!block || block.kind !== "paragraph") return null;
  const content = block.children.filter((n) => !isGap(n));
  return content.length === 1 && content[0]?.kind === "link" ? content[0] : null;
}

function lastLink(block: BlockNode | undefined): LinkInline | null {
  if (!block || block.kind !== "paragraph") return null;
  for (let k = block.children.length - 1; k >= 0; k -= 1) {
    const n = block.children[k] as InlineNode;
    if (isGap(n)) continue;
    return n.kind === "link" ? n : null;
  }
  return null;
}

export function dedupeBlocks(blocks: readonly BlockNode[]): BlockNode[] {
  const out: BlockNode[] = [];
  for (const block of blocks) {
    let next: BlockNode = block;
    if (block.kind === "paragraph") next = { kind: "paragraph", children: dedupeConsecutiveLinks(block.children) };
    else if (block.kind === "list") next = { kind: "list", ordered: block.ordered, items: block.items.map(dedupeConsecutiveLinks) };
    else if (block.kind === "blockquote") next = { kind: "blockquote", children: dedupeBlocks(block.children) };
    const only = soleLink(next);
    const prev = lastLink(out[out.length - 1]);
    if (only && prev && sameLink(prev, only)) continue;
    out.push(next);
  }
  return out;
}

export function prepareEmailText(text: string): string {
  return rejoinWrappedLinks(stripEmailArtifacts(decodeCommonHtmlEntities(stripInvisiblePreheaderNoise(normalizeNewlines(text)))));
}

function parseEmailBlocks(lines: readonly string[]): BlockNode[] {
  return dedupeBlocks(parseBlocks(trimBlankEdges(lines), EMAIL_BLOCK_OPTIONS));
}

/** Drops leading, trailing and repeated dividers left behind once footers and history are split off. */
function tidyDividers(blocks: readonly BlockNode[]): readonly BlockNode[] {
  const out: BlockNode[] = [];
  for (const block of blocks) {
    if (block.kind === "divider" && (out.length === 0 || out[out.length - 1]?.kind === "divider")) continue;
    out.push(block);
  }
  if (out[out.length - 1]?.kind === "divider") out.pop();
  return out.length > 0 ? out : blocks;
}

function toSignature(raw: readonly string[]): FormattedSignatureSection | null {
  const blocks = tidyDividers(parseEmailBlocks(footerContent(raw)));
  return blocks.length > 0 ? { blocks, rawText: trimBlankEdges(raw).join("\n") } : null;
}

function lastNonBlank(lines: readonly string[]): string {
  for (let k = lines.length - 1; k >= 0; k -= 1) {
    if (!isBlankLine(lines[k] as string)) return lines[k] as string;
  }
  return "";
}

export function formatEmailMessage(input: FormatMessageInput): FormattedMessage {
  let lines: readonly string[] = prepareEmailText(inputText(input.text)).split("\n");
  let split = findQuotedReplySplit(lines);
  let tail: readonly string[] = [];
  if (!split) {
    // Bottom footer below the quoted history (mailing lists, Thunderbird).
    const at = findFooterStart(lines);
    if (at !== -1 && isGtLine(lastNonBlank(lines.slice(0, at)))) {
      split = findQuotedReplySplit(lines.slice(0, at));
      if (split) {
        tail = lines.slice(at);
        lines = lines.slice(0, at);
      }
    }
  }
  if (split?.forward && isOnlyMobileFooter(lines.slice(0, split.start))) split = null;
  const main = split ? lines.slice(0, split.start) : lines;
  const footerAt = findFooterStart(main);
  const footer = footerAt === -1 ? [] : main.slice(footerAt);
  const blocks = tidyDividers(parseEmailBlocks(footerAt === -1 ? main : main.slice(0, footerAt)));
  const signature = toSignature(footer.length > 0 && tail.length > 0 ? [...footer, "", ...tail] : [...footer, ...tail]);
  let quoted: QuotedReplySection | null = null;
  if (split) {
    const contentLines = lines.slice(split.contentStart).map((l) => (split.stripGt ? stripOneGt(l) : l));
    const quotedBlocks = tidyDividers(parseEmailBlocks(contentLines));
    const rawText = trimBlankEdges(lines.slice(split.start)).join("\n");
    quoted =
      split.attribution === undefined
        ? { blocks: quotedBlocks, rawText }
        : { attribution: split.attribution, blocks: quotedBlocks, rawText };
  }
  return assembleFormattedMessage({
    channel: input.channel,
    layout: "email",
    blocks,
    quoted,
    signature,
    hasAttachments: input.hasAttachments === true,
  });
}
