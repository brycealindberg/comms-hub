const LINKED_PLACEHOLDER_RE = /\[[ \t\n]{0,8}\[(image|cid):([^[\]]{0,300})\][ \t\n]{0,8}\]\(/gi;
const PLACEHOLDER_RE = /(?:\[(?:image|cid):[^[\]]{0,300}\]|<cid:[^<>\s]{0,300}>)[ \t]?/gi;
const IMAGE_FILE_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp)$/i;
const WALL_LINE_RE = /^[=*~][=*~\-_#+ ]*$/;
const LEADING_WALL_RE = /^([=*~])\1{5,}/;
const MIN_WALL = 6;

function cleanWallLine(line: string): string {
  let at = 0;
  while (at < line.length && (line[at] === ">" || line[at] === " " || line[at] === "\t")) at += 1;
  const rest = line.slice(at).trimEnd();
  if (rest.length < MIN_WALL) return line;
  const first = rest[0] as string;
  if (first !== "=" && first !== "*" && first !== "~") return line;
  const prefix = line.slice(0, at);
  if (WALL_LINE_RE.test(rest)) {
    return rest.replace(/ /g, "").length >= MIN_WALL ? prefix.trimEnd() : line;
  }
  const lead = LEADING_WALL_RE.exec(rest);
  if (!lead) return line;
  const after = rest.slice(lead[0].length);
  // `******1234` is a masked number, not decoration.
  if (first !== "=" && !after.startsWith(" ")) return line;
  let end = after.length;
  while (end > 0 && after[end - 1] === first) end -= 1;
  return prefix + after.slice(0, after.length - end >= 3 ? end : after.length).trim();
}

function cleanSegment(text: string): string {
  let out = text;
  if (out.includes("[") || out.includes("<")) {
    out = out
      .replace(LINKED_PLACEHOLDER_RE, (_m, kind: string, alt: string) => {
        const name = alt.replace(/\s+/g, " ").trim();
        const usable = kind.toLowerCase() === "image" && name.length > 0 && !IMAGE_FILE_RE.test(name);
        return `[${usable ? name : "image"}](`;
      })
      .replace(PLACEHOLDER_RE, (m) => (/\n[ \t]*\n/.test(m) ? m : ""));
  }
  return out.split("\n").map(cleanWallLine).join("\n");
}

/**
 * Removes `[image: …]` / `[cid:…]` placeholders and `======` / `******` / `~~~~~~` walls outside
 * code fences. A linked image keeps its link, labelled with the alt text. Text that holds nothing
 * but noise is returned unchanged, so a message is never blanked.
 */
export function stripEmailArtifacts(text: string): string {
  const parts = text.split("```");
  const fenced = parts.length > 1 && parts.length % 2 === 1;
  const out = fenced
    ? parts.map((part, i) => (i % 2 === 0 ? cleanSegment(part) : part)).join("```")
    : cleanSegment(text);
  return out.trim().length === 0 ? text : out;
}
