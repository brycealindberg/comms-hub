export interface Snippet {
  title: string;
  body: string;
}

const starters: Snippet[] = [
  { title: "Acknowledgement", body: "Thanks for sending this through. I’ll take a look and get back to you." },
  { title: "More details", body: "Could you share a little more detail about what happened?" },
  { title: "Schedule a call", body: "What time would suit you for a quick call?" },
];

export function readSnippets(raw: string | null): Snippet[] {
  if (raw !== null) {
    try {
      const rows: unknown = JSON.parse(raw);
      if (Array.isArray(rows)) return rows.filter(row =>
        typeof row?.title === "string" && row.title.trim() && typeof row.body === "string" && row.body.trim());
    } catch {
      return [...starters];
    }
  }
  return [...starters];
}

export function filterSnippets(items: Snippet[], query: string) {
  const needle = query.trim().toLowerCase();
  return items.filter(item => [item.title, item.body].some(value => value.toLowerCase().includes(needle)));
}

export function isSnippetShortcut(text: string, cursor: number) {
  return cursor === 0 || /\s/.test(text[cursor - 1] ?? "");
}
