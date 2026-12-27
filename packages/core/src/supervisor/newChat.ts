import type { AdapterHealth, ChannelId } from "@comms-hub/contracts";
import { normalizeEmail } from "@comms-hub/adapter-sdk";

const EMAIL = /^[^\s<>@,;:"()]+@[^\s<>@,;:"()]+\.[^\s<>@,;:"()]+$/;
const WHATSAPP_USER = /^([1-9]\d{6,14})(?::\d+)?@s\.whatsapp\.net$/i;

const NO_FIRST_MESSAGE: Readonly<Record<string, string>> = {
  slack: "The Slack connection can only write in a direct message that already exists",
  upwork: "Upwork only allows messages in a room that Upwork opened for a proposal, interview or contract",
  instagram: "Instagram does not allow a first message from here. The other person has to write first",
};

export function noFirstMessageReason(channel: ChannelId, health: AdapterHealth): string {
  return NO_FIRST_MESSAGE[channel] ?? (health.hostAffinity === "mac"
    ? "Update the Mac worker to start new chats here"
    : "This connection cannot start a new chat");
}

export type NewChatAddress =
  | { readonly address: string; readonly externalId: string }
  | { readonly reason: string };

/** The one spelling of an address a first message may go to. It never guesses a missing country code. */
export function parseNewChatAddress(channel: ChannelId, raw: string): NewChatAddress {
  const value = raw.trim();
  if (EMAIL.test(value) && channel !== "whatsapp") {
    const address = normalizeEmail(value);
    return { address, externalId: address };
  }
  if (channel === "gmail") return { reason: "This is not an email address" };
  const digits = channel === "whatsapp" ? WHATSAPP_USER.exec(value)?.[1] : undefined;
  const number = digits ? `+${digits}` : value;
  if (!/^\+[\d\s.()-]+$/.test(number) || /\(0\)/.test(number)) {
    return { reason: "This needs a full phone number that starts with + and the country code" };
  }
  const address = `+${number.replace(/\D/g, "")}`;
  if (!/^\+[1-9]\d{6,14}$/.test(address)) return { reason: "This is not a valid phone number" };
  return { address, externalId: channel === "whatsapp" ? `${address.slice(1)}@s.whatsapp.net` : address };
}

/** The accounts a channel says it can send from. */
export function sendingAccounts(health: AdapterHealth): readonly { id: string; label?: string; connected: boolean }[] {
  const { accounts, accountId } = health.details ?? {};
  if (Array.isArray(accounts)) {
    return accounts.flatMap((account: Readonly<Record<string, unknown>> | null) =>
      typeof account?.accountId === "string" && account.accountId ? [{
        id: account.accountId,
        ...(typeof account.email === "string" && { label: account.email }),
        connected: account.status === undefined || account.status === "connected",
      }] : []);
  }
  return typeof accountId === "string" && accountId ? [{ id: accountId, connected: true }] : [];
}
