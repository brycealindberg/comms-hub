import type { CommsThread, ContractorDraftRecipient } from "@comms-hub/contracts";
import type { SqliteStore } from "../store/sqliteStore.ts";

const ADDRESS_RE = /^[^\s@<>,;:"]+@[^\s@<>,;:"]+$/;

export interface MailRecipient extends ContractorDraftRecipient {
  /** The email that the reply answers. */
  readonly messageId: string;
}

/**
 * Who a contractor's reply in an email conversation goes to: whoever the newest visible email from someone else asks to
 * be answered. Null when there is no such email or it does not name exactly one address.
 */
export function mailRecipient(store: SqliteStore, thread: CommsThread): MailRecipient | null {
  const message = store.newestVisibleFromOthers(thread);
  // The Gmail adapter picks this list with the same code that addresses the reply.
  const answers = message?.extra?.replyTo;
  if (!message || !Array.isArray(answers) || answers.length !== 1) return null;
  const { name, email } = answers[0] as { readonly name?: unknown; readonly email?: unknown };
  if (typeof email !== "string" || !ADDRESS_RE.test(email)) return null;
  // Invisible characters in a name could make the address next to it read differently.
  const plainName = typeof name === "string" ? name.replace(/\p{C}+/gu, " ").trim() : "";
  return { messageId: message.id, name: plainName || null, address: email };
}
