import type { FormatMessageInput, FormattedMessage } from "./types.ts";
import {
  assembleFormattedMessage,
  inputText,
  normalizeNewlines,
  parseBlocks,
  resolveMentionNames,
  type BlockParseOptions,
} from "./shared.ts";

/**
 * WhatsApp markup: strict word-boundary `*bold*` (also Markdown `**bold**`, which people paste), `_italic_`, `~strike~`, ```` ```monospace``` ````,
 * `` `code` ``, `> ` quotes, `- ` / `* ` bullets, `1. ` ordered lists, auto-linked URLs/emails and
 * `@15550001111` handle mentions (resolved through `mentionNames`).
 */
export function formatWhatsAppMessage(input: FormatMessageInput): FormattedMessage {
  const mentionNames = resolveMentionNames(input.mentionNames, input.extra);
  const options: BlockParseOptions = {
    inline: {
      bareUrls: true,
      emails: true,
      codeSpans: true,
      phoneMentions: true,
      emphasis: { "*": "bold", "**": "bold", _: "italic", "~": "strike" },
      ...(mentionNames ? { mentionNames } : {}),
    },
    fences: true,
    fenceLanguage: false,
    quotes: "strict",
    lists: true,
  };
  // WhatsApp prefixes some lines with an invisible LRM, which would hide quote and list markers.
  const text = normalizeNewlines(inputText(input.text)).replace(/^\u200e+/gm, "");
  const blocks = parseBlocks(text.split("\n"), options);
  return assembleFormattedMessage({
    channel: input.channel,
    layout: "chat",
    blocks,
    quoted: null,
    hasAttachments: input.hasAttachments === true,
  });
}
