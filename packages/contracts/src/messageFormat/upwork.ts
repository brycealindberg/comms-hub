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

const UPWORK_BLOCK_OPTIONS: BlockParseOptions = {
  inline: {
    angleLinks: true,
    markdownLinks: true,
    bareUrls: true,
    emails: true,
    codeSpans: true,
    emphasis: { "*": "bold", "**": "bold", _: "italic" },
  },
  fences: true,
  fenceLanguage: true,
  quotes: "none",
  lists: true,
};

const NOTICE_RE =
  /^(?:milestone|contract|offer|payment|escrow)\b[^?\n]{0,160}\b(?:was|has been|is now)\s+(?:funded|activated|released|approved|submitted|accepted|declined|ended|closed|paused|resumed|requested|refunded|created|updated|withdrawn)\b[^?\n]{0,160}$/i;

/** Upwork room messages: Slack-style and Markdown links, entities, light emphasis, lists, code. */
export function formatUpworkMessage(input: FormatMessageInput): FormattedMessage {
  const text = decodeCommonHtmlEntities(stripInvisiblePreheaderNoise(normalizeNewlines(inputText(input.text))));
  const parsed = parseBlocks(text.split("\n"), UPWORK_BLOCK_OPTIONS);
  const blocks = NOTICE_RE.test(text.trim()) ? italicizeBlocks(parsed) : parsed;
  return assembleFormattedMessage({
    channel: input.channel,
    layout: "room",
    blocks,
    quoted: null,
    hasAttachments: input.hasAttachments === true,
  });
}
