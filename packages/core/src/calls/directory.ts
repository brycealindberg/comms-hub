import type { CallContact, CallDirectory } from "@comms-hub/calls";
import type { CommsThread } from "@comms-hub/contracts";
import type { SqliteStore } from "../store/sqliteStore.ts";

const SOURCE = "matrix-rtc";

function fold(text: string) {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

/** The bridge marks every WhatsApp name this way. */
function displayName(thread: CommsThread) {
  return thread.title.replace(/ \(WA\)$/, "");
}

/** A chat with yourself has an address but no other person in it. */
function isPerson({ externalId, isGroup, participantHandles }: CommsThread) {
  return !isGroup && externalId.startsWith("!") && participantHandles.some(handle => handle.startsWith("@"))
    && participantHandles.some(handle => /@(s\.whatsapp\.net|lid)$/.test(handle));
}

function matches(thread: CommsThread, query: string) {
  if (fold(displayName(thread)).includes(query)) return true;
  const digits = query.replace(/[\s()+.-]/g, "");
  return /^\d{3,}$/.test(digits) &&
    thread.participantHandles.some(handle => handle.endsWith("@s.whatsapp.net") && handle.includes(digits));
}

/** People you can call, taken from your WhatsApp chats. */
export function whatsAppDirectory(store: Pick<SqliteStore, "listThreads" | "getThreadByExternal">): CallDirectory {
  return {
    list(text, limit) {
      const query = fold(text.trim());
      const contacts: CallContact[] = [];
      let cursor: string | undefined;
      do {
        const page = store.listThreads({ channel: "whatsapp", includeSnoozed: true, limit: 200, cursor });
        for (const thread of page.threads) {
          if (!isPerson(thread) || !matches(thread, query)) continue;
          contacts.push({ id: thread.externalId, name: displayName(thread), sourceId: SOURCE, lastMessageAt: thread.lastMessageAt });
          if (contacts.length === limit) return contacts;
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return contacts;
    },
    find(sourceId, externalId) {
      if (sourceId !== SOURCE) return;
      const thread = store.getThreadByExternal("whatsapp", "default", externalId);
      return thread ? { name: displayName(thread), callable: isPerson(thread) } : undefined;
    },
  };
}
