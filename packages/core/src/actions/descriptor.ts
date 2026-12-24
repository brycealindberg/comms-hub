import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { HubError } from "../errors.ts";

/**
 * Signed Action Descriptor: `v1.<base64url(json_payload)>.<base64url(hmac_sha256)>`.
 *
 * A descriptor authorizes exactly one zero-token action on one receipt/thread
 * inside one card until `exp`. The HMAC covers the literal `v1.<payload>` text.
 */

export const ACTION_DESCRIPTOR_VERSION = "v1";
export const ACTION_KEY_DERIVATION_LABEL = "comms-hub-action-v1";

export const SIGNABLE_ACTIONS = [
  "skip", "mute_sender", "unmute_sender", "mark_handled", "snooze", "draft_reply", "check_calendar", "send",
] as const;
export type SignableAction = typeof SIGNABLE_ACTIONS[number];

export const DEFAULT_ACTION_TTL_SECONDS = 24 * 60 * 60;
export const MAX_ACTION_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface ActionDescriptorPayload {
  /** action id */
  readonly aid: string;
  /** receipt id */
  readonly rid: string;
  /** thread id (null when the card item has no hub thread) */
  readonly tid: string | null;
  /** allowed action */
  readonly act: SignableAction;
  /** card id */
  readonly cid: string;
  /** expiry, unix seconds */
  readonly exp: number;
  /** nonce */
  readonly n: string;
}

export function isSignableAction(value: unknown): value is SignableAction {
  return typeof value === "string" && (SIGNABLE_ACTIONS as readonly string[]).includes(value);
}

/**
 * Resolve the HMAC key: `COMMS_HUB_ACTION_SECRET` when set, otherwise
 * `HMAC-SHA256(COMMS_HUB_TOKEN, "comms-hub-action-v1")`. Returns null when neither
 * exists so callers fail closed.
 */
export function resolveActionSecret(opts: {
  readonly actionSecret?: string | null;
  readonly hubToken?: string | null;
}): Buffer | null {
  const explicit = opts.actionSecret?.trim();
  if (explicit) return Buffer.from(explicit, "utf8");
  const token = opts.hubToken?.trim();
  if (token) return createHmac("sha256", token).update(ACTION_KEY_DERIVATION_LABEL).digest();
  return null;
}

function hmac(secret: Buffer, signingInput: string): Buffer {
  return createHmac("sha256", secret).update(signingInput, "utf8").digest();
}

export function signActionDescriptor(payload: ActionDescriptorPayload, secret: Buffer): string {
  const body = Buffer.from(JSON.stringify({
    aid: payload.aid, rid: payload.rid, tid: payload.tid, act: payload.act,
    cid: payload.cid, exp: payload.exp, n: payload.n,
  }), "utf8").toString("base64url");
  const signingInput = `${ACTION_DESCRIPTOR_VERSION}.${body}`;
  return `${signingInput}.${hmac(secret, signingInput).toString("base64url")}`;
}

export function createActionDescriptor(
  input: {
    readonly act: SignableAction;
    readonly rid: string;
    readonly tid?: string | null;
    readonly cid: string;
    readonly ttlSeconds?: number;
    readonly aid?: string;
    readonly n?: string;
  },
  secret: Buffer,
  nowMs: number,
): { readonly descriptor: string; readonly payload: ActionDescriptorPayload } {
  const ttl = input.ttlSeconds ?? DEFAULT_ACTION_TTL_SECONDS;
  const payload: ActionDescriptorPayload = {
    aid: input.aid ?? randomUUID(),
    rid: input.rid,
    tid: input.tid ?? null,
    act: input.act,
    cid: input.cid,
    exp: Math.floor(nowMs / 1000) + ttl,
    n: input.n ?? randomBytes(16).toString("base64url"),
  };
  return { descriptor: signActionDescriptor(payload, secret), payload };
}

const SEGMENT = /^[A-Za-z0-9_-]+$/;
const MAX_DESCRIPTOR_LENGTH = 4096;

function malformed(message: string): HubError {
  return new HubError(400, "descriptor_malformed", message);
}

function nonEmptyString(value: unknown, max = 512): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

/**
 * Verify signature (constant time), payload shape, allowlist and expiry.
 * Throws HubError: 400 malformed, 403 forged/expired.
 */
export function verifyActionDescriptor(
  descriptor: unknown,
  secret: Buffer,
  nowMs: number,
): ActionDescriptorPayload {
  if (typeof descriptor !== "string" || !descriptor || descriptor.length > MAX_DESCRIPTOR_LENGTH) {
    throw malformed("descriptor must be a non-empty string");
  }
  const parts = descriptor.split(".");
  if (parts.length !== 3) throw malformed("descriptor must have three dot-separated segments");
  const [version, body, sig] = parts as [string, string, string];
  if (version !== ACTION_DESCRIPTOR_VERSION) throw malformed(`unsupported descriptor version "${version}"`);
  if (!SEGMENT.test(body) || !SEGMENT.test(sig)) throw malformed("descriptor segments must be base64url");

  const expected = hmac(secret, `${version}.${body}`);
  const provided = Buffer.from(sig, "base64url");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw new HubError(403, "descriptor_forged", "descriptor signature is invalid");
  }

  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw malformed("descriptor payload is not valid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw malformed("descriptor payload must be an object");
  const p = raw as Record<string, unknown>;
  if (!nonEmptyString(p.aid, 128)) throw malformed("descriptor aid is invalid");
  if (!nonEmptyString(p.rid)) throw malformed("descriptor rid is invalid");
  if (p.tid !== null && !nonEmptyString(p.tid)) throw malformed("descriptor tid is invalid");
  if (!nonEmptyString(p.cid)) throw malformed("descriptor cid is invalid");
  if (!nonEmptyString(p.n, 128)) throw malformed("descriptor nonce is invalid");
  if (typeof p.exp !== "number" || !Number.isSafeInteger(p.exp) || p.exp <= 0) {
    throw malformed("descriptor exp is invalid");
  }
  if (!isSignableAction(p.act)) {
    throw new HubError(400, "action_not_allowed", `descriptor action "${String(p.act)}" is not in the allowlist`);
  }
  if (p.exp <= Math.floor(nowMs / 1000)) {
    throw new HubError(403, "descriptor_expired", "descriptor has expired");
  }
  return {
    aid: p.aid, rid: p.rid, tid: p.tid as string | null, act: p.act, cid: p.cid, exp: p.exp, n: p.n,
  };
}
