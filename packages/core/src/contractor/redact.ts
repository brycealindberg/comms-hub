import {
  blocksToPlainText,
  blocksToPreview,
  formatMessage,
  formatMessagePlainText,
  stripReplyFallback,
  truncatePreview,
  type BlockNode,
  type CommsAttachment,
  type CommsMessage,
  type FormattedMessage,
  type InlineNode,
  type LinkInline,
} from "@comms-hub/contracts";
import { isRawAddress } from "../store/sqliteStore.ts";

const SLACK_ID_ONLY_RE = /^[#@]?[CDFGSTUW][A-Z0-9]{8,}$/;

/** Titles and sender names are sometimes a phone number, an email or a channel id. Those stay with the owner. */
export function safeName(
  name: string, fallback: string, channel: string, ids: readonly (string | null | undefined)[], isList = false,
): string {
  const parts = (isList ? name.split(",") : [name]).map((part) => part.trim().replace(/^Chat (?=\S+$)| \(thread\)$/g, ""));
  return !name.trim() || parts.some((part) =>
    ids.includes(part) || isRawAddress(part) || (channel === "slack" && SLACK_ID_ONLY_RE.test(part))) ? fallback : name;
}

const plainMention = (mention: string) => (mention.startsWith("#") ? "#channel" : "@someone");
/** Names of people in a conversation, by their id in the channel. */
export type Names = Readonly<Record<string, string>>;

/**
 * Slack writes mentions and links as `<target|label>`. Names replace the ids here, before the text is formatted, because
 * inside code the formatter turns a mention into text that no longer shows it was one.
 */
function plainSlackTokens(text: string, names: Names): string {
  return text.replace(/<([^<>|]+)(?:\|([^<>]*))?>/g, (token: string, target: string, label: string = "") => {
    const mention = /^(?:([#@])|!subteam\^)/.exec(target);
    if (!mention) return SLACK_ID_ONLY_RE.test(label.trim()) ? `<${target}>` : token;
    const sign = mention[1] ?? "@";
    const name = (label || names[target.slice(mention[0].length)] || "").trim().replace(/^[#@]/, "");
    return !name || isRawAddress(name) || SLACK_ID_ONLY_RE.test(name) ? plainMention(sign)
      : `<${sign}known|${name.replace(/[<>]/g, "")}>`;
  });
}

/** A Slack mention with no known name, also where it is not parsed as one, such as inside code. */
const SLACK_ID_RE = /<?(#|@|!subteam\^)[CDGSUW](?=[A-Z]*\d)[A-Z0-9]{7,}(?:\|[^<>\n]*)?>?/g;
/** Links into the owner's Slack hold channel, account and file ids. A contractor cannot open them, so only the site stays. */
const SLACK_LINK_PATH_RE = /\b(slack\.com|slack:)\.?(?::\d+)?(?:[/?]|%2F)(?:[^\s<>|)]*[\w/=…-])?/gi;

function hideIds(channel: string, text: string): string {
  const plain = text.replace(SLACK_LINK_PATH_RE, "$1");
  return channel === "slack" ? plain.replace(SLACK_ID_RE, (_, sign: string) => plainMention(sign))
    : channel === "whatsapp" ? plain.replace(/(?<!\w)@\+?\d{7,}/g, "@someone") : plain;
}

function plainLink(node: LinkInline): string {
  const target = node.href.replace(/^mailto:|\/$/g, "");
  const isTarget = node.truncatedUrl || target.endsWith(node.label.replace(/\/$/, ""));
  return isTarget ? target : `${node.label} (${target})`;
}

function isOpenLink({ href }: LinkInline, channel: string): boolean {
  const url = URL.parse(href);
  return url !== null && ["http:", "https:"].includes(url.protocol) && !/(?:^|\.)slack\.com\.?$/i.test(url.hostname) &&
    hideIds(channel, href) === href;
}

function safeInline(nodes: readonly InlineNode[], channel: string, keepLinks: boolean): InlineNode[] {
  const hide = (text: string) => hideIds(channel, text);
  return nodes.map((node): InlineNode => {
    switch (node.kind) {
      case "link":
        return keepLinks && isOpenLink(node, channel) ? { ...node, label: hide(node.label) }
          : { kind: "text", text: hide(plainLink(node)) };
      case "mention":
        return node.label === node.raw || isRawAddress(node.label.replace(/^[@#]/, ""))
          ? { kind: "text", text: plainMention(node.label) } : { ...node, raw: node.label };
      case "text":
      case "code":
        return { ...node, text: hide(node.text) };
      default:
        return "children" in node ? { ...node, children: safeInline(node.children, channel, keepLinks) } : node;
    }
  });
}

function safeBlock(block: BlockNode, channel: string, keepLinks: boolean): BlockNode {
  switch (block.kind) {
    case "paragraph":
    case "heading":
      return { ...block, children: safeInline(block.children, channel, keepLinks) };
    case "list":
      return { ...block, items: block.items.map((item) => safeInline(item, channel, keepLinks)) };
    case "blockquote":
      return { ...block, children: block.children.map((child) => safeBlock(child, channel, keepLinks)) };
    case "code_block":
      return { ...block, code: hideIds(channel, block.code) };
    default:
      return block;
  }
}

/** The message without ids. `own` is what this message says itself, without an email's signature and quoted text. */
function cleanMessage(
  { channel, deleted, extra, replyTo, text }: CommsMessage, names: Names,
): { readonly own: string; readonly text: string; readonly formatted: FormattedMessage | null } {
  if (deleted) return { own: "", text: "", formatted: null };
  const mentionNames = { ...names, ...extra?.mentionNames as Names | undefined };
  // A stored WhatsApp reply can still start with the message it answers, which may be from before `visibleFrom`. WhatsApp
  // puts an invisible mark in front of some texts.
  const own = channel === "slack" ? plainSlackTokens(text, mentionNames)
    : replyTo && /^[\u200e\u200f]*> (?:\* )?<@/.test(text) ? stripReplyFallback(text.replace(/^[\u200e\u200f]+/, "")) : text;
  const parsed = formatMessage({ text: own, channel, mentionNames });
  const { layout, emojiOnly } = parsed;
  // Only an email is shared with all it quotes. In a chat a quote can be from before `visibleFrom`.
  const { signature = null, quoted } = layout === "email" ? parsed : { quoted: null };
  const clean = (keepLinks: boolean) => {
    const cleanPart = <T extends { readonly blocks: readonly BlockNode[]; readonly rawText?: string }>(part: T): T => ({
      ...part, blocks: part.blocks.map((block) => safeBlock(block, channel, keepLinks)),
      ...(part.rawText !== undefined && { rawText: hideIds(channel, part.rawText) }),
    });
    return {
      ...cleanPart({ blocks: parsed.blocks }),
      ...(signature && { signature: cleanPart(signature) }),
      quoted: quoted && { ...cleanPart(quoted), ...(quoted.attribution && { attribution: hideIds(channel, quoted.attribution) }) },
    };
  };
  const allText = (message: ReturnType<typeof clean>) =>
    formatMessagePlainText(message as FormattedMessage, { includeSignature: true, includeQuoted: true });
  const plain = clean(false);
  const linked = clean(true);
  const plainText = allText(linked);
  // An id can be split over two nodes, where only the joined text shows it. The page then uses the plain text.
  const isClean = hideIds(channel, plainText) === plainText;
  return {
    own: hideIds(channel, blocksToPlainText(plain.blocks)),
    text: hideIds(channel, allText(plain)),
    formatted: isClean ? { channel, layout, ...linked, emojiOnly, previewText: blocksToPreview(linked.blocks), plainText } : null,
  };
}

/** The message without ids, as plain text and with its formatting. */
export function messageBody(
  message: CommsMessage, names: Names = {},
): { readonly text: string; readonly formatted: FormattedMessage | null } {
  const { text, formatted } = cleanMessage(message, names);
  return { text, formatted };
}

/** The start of the message on one line. */
export function messagePreview(message: CommsMessage, names: Names = {}): string {
  return truncatePreview(cleanMessage(message, names).own.replace(/\s+/g, " ").trim());
}

/** With a digit, because a plain word such as CHANGELOG is a real name. */
const SLACK_FILE_ID_RE = /^[CDFGSTUW](?=[A-Z]*\d)[A-Z0-9]{8,}$/;
const CHAT_ADDRESS_RE = /@(?:s\.whatsapp\.net|c\.us|g\.us|lid)\b/i;

/**
 * WhatsApp names a file without a name after its chat, which holds the phone number, or after the message it answers.
 * iMessage can give the full path on the owner's Mac.
 */
export function fileName(file: CommsAttachment): string | null {
  const name = file.name?.trim();
  if (!name || name === file.id || name === file.externalId || /^>|[\r\n]/.test(name)) return null;
  const base = name.split(/[\\/]/).pop()!;
  return !base || CHAT_ADDRESS_RE.test(base) || isRawAddress(base) || SLACK_FILE_ID_RE.test(base) ? null : base;
}
