import type { ChannelId } from "../msgschema.ts";

/**
 * Channel-aware message formatting AST.
 *
 * Every parser in `messageFormat/` turns raw channel text (Gmail plain text, Slack mrkdwn,
 * WhatsApp markup, Upwork room text, iMessage plain text) into this one deterministic shape so
 * BT3 Web, BT3 Mobile and custom frontends can render every channel with the same components.
 * The AST never summarizes: every written word and every link URL survives. Emails lose only
 * decoration (`[image: …]` placeholders, `======` walls); footers and history move to sections.
 */

export type MentionKind = "user" | "channel" | "broadcast" | "handle";

export interface TextInline {
  readonly kind: "text";
  readonly text: string;
}

export interface BoldInline {
  readonly kind: "bold";
  readonly children: readonly InlineNode[];
}

export interface ItalicInline {
  readonly kind: "italic";
  readonly children: readonly InlineNode[];
}

export interface StrikeInline {
  readonly kind: "strike";
  readonly children: readonly InlineNode[];
}

export interface CodeInline {
  readonly kind: "code";
  readonly text: string;
}

export interface LinkInline {
  readonly kind: "link";
  /** Exact, sanitized target. Only `http:`, `https:` and `mailto:` are ever emitted. */
  readonly href: string;
  /** Human label: the author's label, the URL as written, or a compact `host/…` form. */
  readonly label: string;
  /** Exact hostname of `href` for http(s) links, so UIs can show where a link really goes. */
  readonly displayHost?: string;
  /** True when `label` is a shortened form of a long URL (the full URL is still in `href`). */
  readonly truncatedUrl?: boolean;
}

export interface MentionInline {
  readonly kind: "mention";
  /** The raw source token, e.g. `<@U01ALICE>` or `@15550001111`. */
  readonly raw: string;
  /** Display label, e.g. `@Alice`, `#general`, `@here`. */
  readonly label: string;
  readonly mentionKind: MentionKind;
}

export interface EmojiInline {
  readonly kind: "emoji";
  /** Shortcode without colons, e.g. `thumbsup`. */
  readonly shortcode: string;
  readonly unicode: string;
}

export interface LinebreakInline {
  readonly kind: "linebreak";
}

export type InlineNode =
  | TextInline
  | BoldInline
  | ItalicInline
  | StrikeInline
  | CodeInline
  | LinkInline
  | MentionInline
  | EmojiInline
  | LinebreakInline;

export interface ParagraphBlock {
  readonly kind: "paragraph";
  readonly children: readonly InlineNode[];
}

export interface HeadingBlock {
  readonly kind: "heading";
  readonly level: 1 | 2 | 3;
  readonly children: readonly InlineNode[];
}

export interface CodeBlock {
  readonly kind: "code_block";
  readonly code: string;
  readonly language?: string;
}

export interface BlockquoteBlock {
  readonly kind: "blockquote";
  readonly children: readonly BlockNode[];
}

export interface ListBlock {
  readonly kind: "list";
  readonly ordered: boolean;
  readonly items: readonly (readonly InlineNode[])[];
}

export interface DividerBlock {
  readonly kind: "divider";
}

export type BlockNode =
  | ParagraphBlock
  | HeadingBlock
  | CodeBlock
  | BlockquoteBlock
  | ListBlock
  | DividerBlock;

/** Quoted reply history split out of an email so UIs can collapse it. Nothing is deleted. */
export interface QuotedReplySection {
  /** The attribution line, e.g. `On Mon, Jan 5, 2026 at 9:00 AM Alice <alice@example.com> wrote:`. */
  readonly attribution?: string;
  readonly blocks: readonly BlockNode[];
  /** The exact quoted region (after newline/invisible-noise normalization), separator lines included. */
  readonly rawText: string;
}

/** Trailing signature, mobile footer, unsubscribe block or legal notice split out of an email. */
export interface FormattedSignatureSection {
  readonly blocks: readonly BlockNode[];
  /** The footer lines (after normalization), including any `--` delimiter. */
  readonly rawText: string;
}

export type MessageLayout = "email" | "chat" | "room";

export interface FormattedMessage {
  readonly channel: ChannelId;
  readonly layout: MessageLayout;
  readonly blocks: readonly BlockNode[];
  readonly quoted: QuotedReplySection | null;
  /** Email signature / footer, so UIs can collapse it. Absent or `null` when there is none. */
  readonly signature?: FormattedSignatureSection | null;
  /** 1–3 standalone emoji (chat layouts only), so UIs can render a large emoji bubble. */
  readonly emojiOnly: boolean;
  /** Clean single-line human preview (default max 180 chars). Excludes signature and quoted history. */
  readonly previewText: string;
  /** Clean multi-line plain text. Links render as their labels; signature, then quoted history as `> ` lines, follow. */
  readonly plainText: string;
}

export interface FormatMessageInput {
  readonly text: string;
  readonly channel: ChannelId;
  readonly extra?: Readonly<Record<string, unknown>>;
  /** Mention id -> display name, e.g. `{ U01ALICE: "Alice" }`. Wins over `extra.mentionNames`. */
  readonly mentionNames?: Readonly<Record<string, string>>;
  readonly hasAttachments?: boolean;
}

export interface FormatPlainTextOptions {
  readonly includeQuoted?: boolean;
  readonly includeSignature?: boolean;
}

export interface FormatPreviewOptions {
  readonly maxLength?: number;
  readonly mentionNames?: Readonly<Record<string, string>>;
  readonly extra?: Readonly<Record<string, unknown>>;
}
