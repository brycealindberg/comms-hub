import { createHash } from "node:crypto";
import type { ChannelId } from "@comms-hub/contracts";

const INVISIBLE_UNICODE_GLOBAL_RE = /[\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/g;

export function normalizeForMatching(text: string): string {
  return text.replace(INVISIBLE_UNICODE_GLOBAL_RE, "").normalize("NFKC");
}

export function computeDupKey(input: {
  readonly channel: ChannelId;
  readonly accountId: string;
  readonly externalThreadId: string;
  readonly text: string;
  readonly attachmentIds?: readonly string[];
}): string {
  const normText = normalizeForMatching(input.text).toLowerCase().replace(/\s+/g, " ").trim();
  const attachments = [...(input.attachmentIds ?? [])].sort().join(",");
  const raw = [
    input.channel,
    input.accountId,
    input.externalThreadId,
    normText,
    attachments,
  ].join("\x1f");
  return createHash("sha256").update(raw, "utf8").digest("hex");
}
