import { WEBHOOK_FILTER_FLAGS, WEBHOOK_FILTER_LISTS } from "./api.ts";

/** Shared with the OpenAPI document so both forms of discovery expose the same filter fields. */
export const WEBHOOK_FILTER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  description: "Match every specified field and any value within a list. Missing fields do not match. Use {} to clear.",
  properties: {
    ...Object.fromEntries(WEBHOOK_FILTER_LISTS.map(key => [key, {
      type: "array", minItems: 1, maxItems: 100,
      items: { type: "string", minLength: 1, maxLength: 512 },
      ...(key === "keywords" && { description: "Case-insensitive substrings of the message subject or body." }),
    }])),
    ...Object.fromEntries(WEBHOOK_FILTER_FLAGS.map(key => [key, { type: "boolean" }])),
  },
};

export const WEBHOOK_PAYLOAD_MODE_SCHEMA = {
  type: "string", enum: ["metadata", "full"],
  description: "Use metadata to notify an agent without disclosing message content. Full includes event details.",
};

/** Used by REST, MCP and the offline editor. Never silently omit a misspelled restriction. */
export function webhookFilterError(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
      Object.keys(raw).some(key => !Object.hasOwn(WEBHOOK_FILTER_SCHEMA.properties, key))) {
    return "Expected an object with known webhook filter names";
  }
  const input = raw as Record<string, unknown>;
  for (const key of WEBHOOK_FILTER_LISTS) {
    const values = input[key];
    if (values === undefined) continue;
    if (!Array.isArray(values) || !values.length || values.length > 100 ||
        values.some(v => typeof v !== "string" || !v.trim() || v.length > 512)) {
      return `${key} must have 1–100 nonempty strings of up to 512 characters`;
    }
  }
  for (const key of WEBHOOK_FILTER_FLAGS) {
    if (input[key] !== undefined && typeof input[key] !== "boolean") return `${key} must be a boolean`;
  }
  return null;
}
