import {
  createPublicKey,
  verify as cryptoVerify,
  type JsonWebKey as CryptoJsonWebKey,
} from "node:crypto";
import type { CloudflareAccessConfig, ContractorPersonConfig } from "../config.ts";

export interface CloudflareJwtClaims {
  readonly iss?: string;
  readonly aud?: string | string[];
  readonly exp?: number;
  readonly nbf?: number;
  readonly email?: unknown;
}

interface JwksKey {
  readonly kid?: string;
  readonly kty?: string;
  readonly [key: string]: unknown;
}

interface JwksCacheEntry {
  readonly keys: readonly JwksKey[];
  readonly expiresAt: number;
}

const jwksCache = new Map<string, JwksCacheEntry>();

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * Returns the claims of a valid Cloudflare Access login, or null when any check fails.
 * A login that also names `refusedAudience`, the other listener's audience, is not valid here.
 */
export async function verifyCloudflareJwtClaims(
  jwt: string,
  cfg: Pick<CloudflareAccessConfig, "teamDomain" | "audience">,
  fetchImpl: typeof fetch,
  refusedAudience = "",
): Promise<CloudflareJwtClaims | null> {
  if (!cfg.teamDomain || !cfg.audience) return null;
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  const [headerSeg, payloadSeg, sigSeg] = parts as [string, string, string];
  const header = decodeBase64UrlJson<{ kid?: string; alg?: string }>(headerSeg);
  const payload = decodeBase64UrlJson<CloudflareJwtClaims>(payloadSeg);
  if (!header || !payload) return null;
  if (header.alg !== "RS256") return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) return null;
  if (typeof payload.nbf === "number" && payload.nbf > nowSec + 30) return null;

  const expectedIss = cfg.teamDomain.startsWith("https://")
    ? cfg.teamDomain.replace(/\/+$/, "")
    : `https://${cfg.teamDomain.replace(/\/+$/, "")}`;
  if (payload.iss !== expectedIss) return null;

  const audList = Array.isArray(payload.aud)
    ? payload.aud
    : typeof payload.aud === "string"
      ? [payload.aud]
      : [];
  if (!audList.includes(cfg.audience)) return null;
  if (refusedAudience && audList.includes(refusedAudience)) return null;

  const certsUrl = `${expectedIss}/cdn-cgi/access/certs`;
  const cached = jwksCache.get(certsUrl);
  let keys: readonly JwksKey[];
  if (cached && cached.expiresAt > Date.now()) {
    keys = cached.keys;
  } else {
    const res = await fetchImpl(certsUrl);
    if (!res.ok) return null;
    const body = (await res.json()) as { keys?: JwksKey[] };
    keys = Array.isArray(body.keys) ? body.keys : [];
    jwksCache.set(certsUrl, { keys, expiresAt: Date.now() + 5 * 60_000 });
  }

  const candidateKeys = header.kid ? keys.filter((k) => k.kid === header.kid) : keys;
  const signingInput = Buffer.from(`${headerSeg}.${payloadSeg}`, "utf8");
  const signature = Buffer.from(sigSeg, "base64url");

  for (const jwk of candidateKeys) {
    try {
      const pubKey = createPublicKey({ key: jwk as CryptoJsonWebKey, format: "jwk" });
      if (cryptoVerify("RSA-SHA256", signingInput, pubKey, signature)) {
        return payload;
      }
    } catch {
      continue;
    }
  }
  return null;
}

/** The contractor a login belongs to, if any. */
export function contractorOf(
  claims: CloudflareJwtClaims | null, people: readonly ContractorPersonConfig[],
): ContractorPersonConfig | undefined {
  const email = typeof claims?.email === "string" ? claims.email.trim().toLowerCase() : "";
  return email ? people.find((person) => person.email === email) : undefined;
}
