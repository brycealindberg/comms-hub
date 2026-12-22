const MAX_PEELS = 8;
const MAX_LINE_SCAN = 8000;
const MAX_SIGNATURE_LINES = 15;
const MAX_FOOTER_LINES = 20;
const MAX_LEGAL_LINES = 40;
const MAX_LEGAL_CHARS = 3000;
const MAX_GAP_BELOW = 3;
const MAX_GAP_ABOVE = 2;
const MAX_GAP_LINE = 160;
const MAX_SENTENCE_OFFSET = 40;

const MOBILE_RES: readonly RegExp[] = [
  /^sent from (?:my|a) [^.!?]{0,50}\b(?:iphone|ipad|ipod|watch|mac|macbook|android|samsung|galaxy|pixel|blackberry|huawei|xiaomi|oneplus|smartphone|phone|mobile|tablet|device)\b[^.!?]{0,40}[.!]?$/i,
  /^sent from (?:the )?(?:outlook|mail for windows|yahoo mail|aol|gmail|proton ?mail|samsung mail)\b.{0,60}$/i,
  /^get outlook for (?:ios|android|mac|windows|mobile)\b.{0,20}$/i,
  /^sent (?:via|with) (?:superhuman|proton ?mail|spark|outlook|blackberry)\b.{0,60}$/i,
];

const FOOTER_LABEL =
  "(?:unsubscribe|opt[- ]?out|(?:manage|update|change|edit)(?: (?:your|my))?(?: (?:e-?mail|notification|subscription|communication))? (?:preferences|subscriptions?|settings|notifications)|(?:e-?mail|notification|subscription) (?:preferences|settings))";
const FOOTER_LINK_RE = new RegExp(`\\[\\s{0,4}${FOOTER_LABEL}[^\\[\\]]{0,40}\\]\\(`, "i");
const FOOTER_SEGMENT_RE = new RegExp(`^(?:click here to )?${FOOTER_LABEL}(?: here| now)?[.:]?$`, "i");
const FOOTER_SENTENCE_RE =
  /you(?:['\u2019]re| are) receiving (?:this|these)|you (?:have )?received this (?:e-?mail|message|newsletter|notification) because|this (?:e-?mail|message|newsletter) was sent to (?:you\b|[^\s@]{1,64}@)|to (?:unsubscribe|opt[- ]out|stop receiving)\b[^?]{0,80}(?:click|visit|reply|use|follow|go to|send)|(?:click|tap) here to unsubscribe|unsubscribe here|if you (?:no longer wish|would prefer not|do not wish|do not want|don['\u2019]t want) to receive/i;
const COPYRIGHT_RE = /^(?:\u00a9|\(c\) (?:19|20)\d\d|copyright (?:\u00a9|\(c\)|(?:19|20)\d\d))/i;
const FOOTER_WEAK_RE =
  /all rights reserved|privacy policy|terms of (?:service|use)|view (?:this )?(?:e-?mail |message )?(?:in|on) (?:your |a |the )?(?:web ?)?browser|view online/i;
const CONVERSATION_RE = /\?$|\b(?:i|i['\u2019]m|i['\u2019]ll|me|my|let|thanks|thank|regards|cheers|best|hi|hello|please)\b/i;

const PROSE_RE = /\?$|\b(?:i|i['\u2019]m|i['\u2019]ll|we|let me|can you|please)\b/i;

const LEGAL_START_RE =
  /^(?:confidential(?:ity)?\b|disclaimer\b|legal (?:notice|disclaimer)|privileged\b|notice:|important:|warning:|(?:the )?(?:information|contents?)\b|this (?:e-?mail|message|communication|transmission|electronic)|if you (?:are not|have received|received)|please (?:consider|think)|e-?mail transmission)/i;
const LEGAL_TITLE_RE = /^(?:confidentiality (?:notice|note|statement|disclaimer)\b|legal (?:notice|disclaimer) ?[:-])/i;
const LEGAL_TERM_RE =
  /intended (?:solely|only)|intended recipient|privileged and confidential|confidential and privileged|received (?:this|it)\b.{0,40}\bin error|\bviruses\b/i;
const LEGAL_PAIR_RE = /\b(?:any|all|its) (?:attachments?|(?:attached )?files)\b.{0,80}\b(?:confidential|privileged)|(?:confidential|privileged)\b.{0,200}\b(?:addressee|individual or entity|disclos|unauthori[sz]ed)/i;
const PRINT_RE = /^please (?:consider|think)[^.]{0,40}(?:environment|before printing)/i;

function visibleText(line: string): string {
  return line
    .slice(0, MAX_LINE_SCAN)
    .replace(/\[([^[\]]{0,200})\]\([^()\s]*\)/g, "$1")
    .replace(/<(?:https?:|mailto:)[^<>\s]*>/gi, "")
    .replace(/https?:\/\/[^\s<>]+/gi, "")
    .replace(/[*_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isBlank(line: string): boolean {
  return line.trim().length === 0;
}

function isRule(line: string): boolean {
  return /^\s*(?:--|[-_=*]{3,})\s*$/.test(line);
}

function isMobileFooter(line: string): boolean {
  const text = visibleText(line);
  return text.length <= 160 && MOBILE_RES.some((re) => re.test(text));
}

function isListFooter(line: string): boolean {
  const text = visibleText(line);
  if (text.length <= 200 && FOOTER_LINK_RE.test(line.slice(0, MAX_LINE_SCAN))) return true;
  const sentence = FOOTER_SENTENCE_RE.exec(text);
  if (sentence && sentence.index <= MAX_SENTENCE_OFFSET) return true;
  if (text.length > 200) return false;
  return COPYRIGHT_RE.test(text) || text.split(/[|\u00b7\u2022\u2013\u2014]/).some((s) => FOOTER_SEGMENT_RE.test(s.trim()));
}

function legalStart(lines: readonly string[], end: number): number {
  let from = end - 1;
  while (from > 0 && end - from < MAX_LEGAL_LINES && !isBlank(lines[from - 1] as string)) from -= 1;
  for (let k = from; k < end; k += 1) {
    if (!LEGAL_START_RE.test(visibleText(lines[k] as string))) continue;
    const text = visibleText(lines.slice(k, end).join(" ").slice(0, MAX_LEGAL_CHARS));
    if (LEGAL_TITLE_RE.test(text) || LEGAL_TERM_RE.test(text) || LEGAL_PAIR_RE.test(text) || PRINT_RE.test(text)) return k;
  }
  return -1;
}

function listFooterStart(lines: readonly string[], end: number): number {
  let start = -1;
  let gap = 0;
  let seen = 0;
  for (let k = end - 1; k >= 0 && seen < MAX_FOOTER_LINES; k -= 1) {
    const line = lines[k] as string;
    if (isBlank(line) || isRule(line)) continue;
    seen += 1;
    if (isListFooter(line)) {
      start = k;
      gap = 0;
      continue;
    }
    const text = visibleText(line);
    if (FOOTER_WEAK_RE.test(text) && text.length <= MAX_GAP_LINE) {
      if (start !== -1 && gap === 0) start = k;
      continue;
    }
    gap += 1;
    if (gap > (start === -1 ? MAX_GAP_BELOW : MAX_GAP_ABOVE)) break;
    if (text.length > MAX_GAP_LINE || CONVERSATION_RE.test(text)) break;
  }
  return start;
}

function delimiterStart(lines: readonly string[], end: number): number {
  let seen = 0;
  for (let k = end - 1; k >= 0 && seen <= MAX_SIGNATURE_LINES; k -= 1) {
    const line = lines[k] as string;
    if (line.trim() === "--") return k;
    if (isBlank(line)) continue;
    const text = visibleText(line);
    if (line.trimStart().startsWith(">") || text.length > 300 || PROSE_RE.test(text)) return -1;
    seen += 1;
  }
  return -1;
}

/**
 * Index of the first line of the trailing footer (`-- ` signature, "Sent from my iPhone",
 * unsubscribe block, confidentiality notice), or -1. At least one real line always stays above it.
 */
export function findFooterStart(lines: readonly string[]): number {
  let min = lines.findIndex((l) => !isBlank(l) && !isRule(l)) + 1;
  if (min === 0) return -1;
  for (let k = lines.length - 1; k >= min; k -= 1) {
    if ((lines[k] as string).includes("```")) {
      min = k + 1;
      break;
    }
  }
  let start = -1;
  let end = lines.length;
  for (let peel = 0; peel < MAX_PEELS; peel += 1) {
    while (end > min && isBlank(lines[end - 1] as string)) end -= 1;
    if (end <= min) break;
    const candidates = [
      isMobileFooter(lines[end - 1] as string) ? end - 1 : -1,
      legalStart(lines, end),
      listFooterStart(lines, end),
      delimiterStart(lines, end),
    ];
    const next = candidates.find((c) => c >= min);
    if (next === undefined) break;
    start = next;
    end = next;
  }
  if (start === -1) return -1;
  while (start > min && (isBlank(lines[start - 1] as string) || isRule(lines[start - 1] as string))) start -= 1;
  return start;
}

/** True when every non-blank line is a mobile footer or a signature delimiter. */
export function isOnlyMobileFooter(lines: readonly string[]): boolean {
  return lines.every((l) => isBlank(l) || isRule(l) || isMobileFooter(l));
}

/** Footer lines without the leading `--` / rule lines, for display. */
export function footerContent(lines: readonly string[]): readonly string[] {
  let k = 0;
  while (k < lines.length && (isBlank(lines[k] as string) || isRule(lines[k] as string))) k += 1;
  return lines.slice(k);
}
