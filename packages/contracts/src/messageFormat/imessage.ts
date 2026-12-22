import type { FormatMessageInput, FormattedMessage } from "./types.ts";
import {
  assembleFormattedMessage,
  decodeCommonHtmlEntities,
  inputText,
  italicizeBlocks,
  normalizeNewlines,
  parseBlocks,
  stripInvisiblePreheaderNoise,
  type BlockParseOptions,
} from "./shared.ts";

const PLAIN_BLOCK_OPTIONS: BlockParseOptions = {
  inline: { bareUrls: true, emails: true },
  quotes: "none",
};

/** U+FFFC is the NSAttachment placeholder iMessage leaves where an attachment sat. */
export function stripObjectReplacementChars(text: string): string {
  if (text.indexOf("\uFFFC") === -1) return text;
  return text
    .split("\n")
    .map((line) => {
      if (line.indexOf("\uFFFC") === -1) return line;
      const stripped = line.replace(/\uFFFC/g, "");
      return stripped.trim().length === 0 ? "" : stripped.replace(/ {2,}/g, " ");
    })
    .join("\n");
}

const TAPBACK_RE =
  /^(?:(?:Liked|Loved|Disliked|Laughed at|Emphasized|Questioned|Reacted \S{1,16} to|Removed an? (?:like|heart|dislike|laugh|exclamation|question mark|\S{1,16}) from) (?=["\u201c])|(?:Liked|Loved|Disliked|Laughed at|Emphasized|Questioned) an? (?:image|movie|attachment|audio message|sticker)$)/;

/** Tapbacks relayed as text: `Loved “See you at 5”`, `Liked an image`. */
export function isTapbackText(text: string): boolean {
  const t = text.trim();
  if (!TAPBACK_RE.test(t)) return false;
  return !/["\u201c]/.test(t) || t.endsWith('"') || t.endsWith("\u201d");
}

export function formatIMessageMessage(input: FormatMessageInput): FormattedMessage {
  const text = stripObjectReplacementChars(normalizeNewlines(inputText(input.text)));
  const parsed = parseBlocks(text.split("\n"), PLAIN_BLOCK_OPTIONS);
  const blocks = isTapbackText(text) ? italicizeBlocks(parsed) : parsed;
  return assembleFormattedMessage({
    channel: input.channel,
    layout: "chat",
    blocks,
    quoted: null,
    hasAttachments: input.hasAttachments === true,
  });
}

/** Fallback for instagram, linkedin, calls and custom channels: plain text + links + cleanup. */
export function formatGenericMessage(input: FormatMessageInput): FormattedMessage {
  const text = decodeCommonHtmlEntities(
    stripInvisiblePreheaderNoise(stripObjectReplacementChars(normalizeNewlines(inputText(input.text)))),
  );
  const blocks = parseBlocks(text.split("\n"), PLAIN_BLOCK_OPTIONS);
  return assembleFormattedMessage({
    channel: input.channel,
    layout: "chat",
    blocks,
    quoted: null,
    hasAttachments: input.hasAttachments === true,
  });
}
