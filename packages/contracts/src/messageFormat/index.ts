import type { ChannelId } from "../msgschema.ts";
import type { FormatMessageInput, FormatPlainTextOptions, FormatPreviewOptions, FormattedMessage } from "./types.ts";
import { DEFAULT_PREVIEW_MAX, blocksToPreview, joinPlainText } from "./shared.ts";
import { formatEmailMessage } from "./email.ts";
import { formatSlackMessage } from "./slack.ts";
import { formatWhatsAppMessage } from "./whatsapp.ts";
import { formatUpworkMessage } from "./upwork.ts";
import { formatGenericMessage, formatIMessageMessage } from "./imessage.ts";

export type * from "./types.ts";
export {
  DEFAULT_PREVIEW_MAX,
  DEFAULT_URL_LABEL_MAX,
  blocksToPlainText,
  blocksToPreview,
  decodeCommonHtmlEntities,
  formatCompactUrlLabel,
  getUrlHost,
  inlineToPlainText,
  isEmojiOnlyText,
  sanitizeLinkHref,
  stripInvisiblePreheaderNoise,
  trimUrlTrailingPunctuation,
  truncatePreview,
  unescapeSlackText,
} from "./shared.ts";
export { SLACK_EMOJI } from "./slack.ts";

const EMAIL_CHANNELS = new Set(["gmail", "email", "outlook", "mail", "imap"]);
const IMESSAGE_CHANNELS = new Set(["imessage", "sms"]);

/** Parses raw channel text into the shared formatting AST. Deterministic and linear-time. */
export function formatMessage(input: FormatMessageInput): FormattedMessage {
  const channel = String(input.channel).toLowerCase();
  if (EMAIL_CHANNELS.has(channel)) return formatEmailMessage(input);
  if (channel === "slack") return formatSlackMessage(input);
  if (channel === "whatsapp") return formatWhatsAppMessage(input);
  if (channel === "upwork") return formatUpworkMessage(input);
  if (IMESSAGE_CHANNELS.has(channel)) return formatIMessageMessage(input);
  return formatGenericMessage(input);
}

/** Clean single-line preview (quoted email history excluded), max `opts.maxLength` (default 180). */
export function formatMessagePreview(text: string, channel: ChannelId, opts: FormatPreviewOptions = {}): string {
  const input: FormatMessageInput = {
    text,
    channel,
    ...(opts.mentionNames ? { mentionNames: opts.mentionNames } : {}),
    ...(opts.extra ? { extra: opts.extra } : {}),
  };
  const formatted = formatMessage(input);
  const max = opts.maxLength ?? DEFAULT_PREVIEW_MAX;
  if (max === DEFAULT_PREVIEW_MAX && formatted.previewText.length > 0) return formatted.previewText;
  const body = blocksToPreview(formatted.blocks, max);
  return body.length > 0 || !formatted.quoted ? body : blocksToPreview(formatted.quoted.blocks, max);
}

/**
 * Clean multi-line plain text: labels instead of raw URLs, quoted history as `> ` lines.
 * A `FormattedMessage` yields only the human message unless `opts` asks for more. Raw input keeps
 * its original behavior and includes the signature and quoted history unless `opts` turns them off.
 */
export function formatMessagePlainText(
  message: FormattedMessage | FormatMessageInput,
  opts: FormatPlainTextOptions = {},
): string {
  const parsed = "blocks" in message;
  const formatted = parsed ? message : formatMessage(message);
  return joinPlainText(
    formatted.blocks,
    (opts.includeSignature ?? !parsed) ? formatted.signature : null,
    (opts.includeQuoted ?? !parsed) ? formatted.quoted : null,
  );
}

/**
 * A Matrix reply repeats the message it answers above its own text: `> ` lines, then a blank line. A quote that names its
 * sender (`> <@ana:example.test> …`) also goes when that blank line is missing.
 */
export function stripReplyFallback(body: string): string {
  return body.replace(/\r\n?/g, "\n").replace(/^(?:>[^\n]*\n)+\n|^> (?:\* )?<@[^\n]*(?:\n>[^\n]*)*\n*/, "");
}
