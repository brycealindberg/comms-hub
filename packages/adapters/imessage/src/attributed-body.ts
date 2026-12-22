const OBJECT_REPLACEMENT_RE = /\ufffc/g;

function decodeBase64(value: string): Uint8Array | null {
  const cleaned = value.trim();
  if (!cleaned || cleaned.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null;
  try {
    return new Uint8Array(Buffer.from(cleaned, "base64"));
  } catch {
    return null;
  }
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, fromIndex = 0): number {
  if (needle.length === 0 || haystack.length < needle.length) return -1;
  outer: for (let i = fromIndex; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

const NS_STRING_MARKER = new TextEncoder().encode("NSString");
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

/**
 * Extracts UTF-8 text from an Apple Messages `attributedBody` (`streamtyped`
 * NSAttributedString) binary payload.
 *
 * In macOS Ventura+ `chat.db`, the `NSString` marker is followed by a short
 * type header ending in `0x2b` (`'+'`), then an encoded byte length:
 * - `0x00..0x7f`: 1-byte length
 * - `0x81`: 2-byte little-endian uint16 length
 * - `0x82`: 4-byte little-endian uint32 length
 */
export function extractStreamtypedBytes(bytes: Uint8Array): string {
  const markerIdx = indexOfBytes(bytes, NS_STRING_MARKER);
  if (markerIdx === -1) {
    return "";
  }

  const searchStart = markerIdx + NS_STRING_MARKER.length;
  const searchLimit = Math.min(bytes.length, searchStart + 16);
  let plusIdx = -1;
  for (let i = searchStart; i < searchLimit; i++) {
    if (bytes[i] === 0x2b) {
      plusIdx = i;
      break;
    }
  }
  if (plusIdx === -1 || plusIdx + 1 >= bytes.length) {
    return "";
  }

  const lenTag = bytes[plusIdx + 1]!;
  let textStart = plusIdx + 2;
  let textLen: number;

  if (lenTag < 0x80) {
    textLen = lenTag;
  } else if (lenTag === 0x81 && plusIdx + 3 < bytes.length) {
    textLen = bytes[plusIdx + 2]! | (bytes[plusIdx + 3]! << 8);
    textStart = plusIdx + 4;
  } else if (lenTag === 0x82 && plusIdx + 5 < bytes.length) {
    textLen =
      (bytes[plusIdx + 2]! |
        (bytes[plusIdx + 3]! << 8) |
        (bytes[plusIdx + 4]! << 16) |
        (bytes[plusIdx + 5]! << 24)) >>>
      0;
    textStart = plusIdx + 6;
  } else {
    return "";
  }

  if (textLen === 0 || textStart + textLen > bytes.length) {
    return "";
  }

  const slice = bytes.subarray(textStart, textStart + textLen);
  return UTF8_DECODER.decode(slice).replace(OBJECT_REPLACEMENT_RE, "").trim();
}

export function extractAttributedBodyText(
  raw: string | Uint8Array | null | undefined,
): string {
  if (raw == null) return "";
  if (raw instanceof Uint8Array) {
    return extractStreamtypedBytes(raw);
  }
  if (typeof raw !== "string") return "";

  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (trimmed.includes("streamtyped") || trimmed.includes("NSString")) {
    const rawBytes = new TextEncoder().encode(trimmed);
    const parsed = extractStreamtypedBytes(rawBytes);
    if (parsed) return parsed;
  }

  const decoded = decodeBase64(trimmed);
  if (decoded && indexOfBytes(decoded, NS_STRING_MARKER) !== -1) {
    const parsed = extractStreamtypedBytes(decoded);
    if (parsed) return parsed;
  }

  return trimmed.replace(OBJECT_REPLACEMENT_RE, "").trim();
}

export interface TextCarrier {
  readonly text?: string | null;
  readonly body?: string | null;
  readonly attributedBody?: string | Uint8Array | null;
  readonly attributed_body?: string | Uint8Array | null;
  readonly attributed_body_base64?: string | null;
}

function stripObjectReplacement(value: string): string {
  return value.includes("\ufffc") ? value.replace(OBJECT_REPLACEMENT_RE, "").trim() : value;
}

export function extractMessageText(row: TextCarrier): string {
  for (const candidate of [row.text, row.body]) {
    if (typeof candidate !== "string") continue;
    const cleaned = stripObjectReplacement(candidate);
    if (cleaned.trim().length > 0) {
      return cleaned;
    }
  }

  for (const candidate of [
    row.attributedBody,
    row.attributed_body,
    row.attributed_body_base64,
  ]) {
    const extracted = extractAttributedBodyText(candidate);
    if (extracted.length > 0) {
      return extracted;
    }
  }

  return "";
}
