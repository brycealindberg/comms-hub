import {
  CommsHubApiError,
  formatMessagePreview,
  type ContractorChange,
  type ContractorGrant,
  type ContractorGrantChange,
  type ContractorThreadBlock,
  type ContractorThreadOption,
} from "@comms-hub/contracts";

export interface PeopleNotice {
  readonly tone: "success" | "destructive";
  readonly text: string;
  readonly undo?: () => void;
}

export type Notify = (notice: PeopleNotice) => void;

export function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function errorText(error: unknown): string {
  return error instanceof CommsHubApiError ? error.message : "Check your connection and try again.";
}

export const notSaved = (error: unknown): PeopleNotice => ({
  tone: "destructive",
  text: `Not saved, so your change was taken back. ${errorText(error)}`,
});

export type StartChoice = "keep" | "now" | "week" | "month" | "date" | "all";

export interface StartValue {
  readonly choice: StartChoice;
  /** `YYYY-MM-DD`, used when `choice` is `date`. */
  readonly date: string;
}

const DAY_MS = 24 * 60 * 60_000;

/** The start to save, or null when there is none: no change, or a date that is empty or in the future. */
export function toVisibleFrom({ choice, date }: StartValue, now = Date.now()): ContractorGrantChange["visibleFrom"] | null {
  switch (choice) {
    case "keep":
      return null;
    case "now":
      // The hub fills in its own time, because this computer's clock can be ahead of it.
      return "now";
    case "week":
      return now - 7 * DAY_MS;
    case "month":
      return now - 30 * DAY_MS;
    case "all":
      return 0;
    case "date": {
      const time = new Date(`${date}T00:00`).getTime();
      return Number.isNaN(time) || time > now ? null : time;
    }
  }
}

export function toDateInput(time: number): string {
  const date = new Date(time);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatDay(time: number, now = Date.now()): string {
  const date = new Date(time);
  const thisYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, {
    month: "short", day: "numeric", ...(thisYear ? {} : { year: "numeric" }),
  });
}

function formatTime(time: number): string {
  return new Date(time).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** The day, with the time when the start is not at midnight. */
export function formatStart(time: number): string {
  const atMidnight = new Date(time).setHours(0, 0, 0, 0) === time;
  return atMidnight ? formatDay(time) : `${formatDay(time)}, ${formatTime(time)}`;
}

export const formatMoment = (time: number): string => `${formatDay(time)}, ${formatTime(time)}`;

export function blockReason(block: ContractorThreadBlock): string {
  switch (block) {
    case "unsupported_channel":
      return "This channel can't be shared";
    case "missing":
      return "No longer available";
  }
}

/** An email quotes older ones in its text, where a start date cannot hide them. */
export const isSharedWhole = (option: Pick<ContractorThreadOption, "channel">): boolean => option.channel === "gmail";

export const grantFor = (
  option: ContractorThreadOption, visibleFrom: ContractorGrantChange["visibleFrom"],
): ContractorGrantChange => ({
  threadId: option.id, visibleFrom: isSharedWhole(option) ? 0 : visibleFrom,
});

export function grantNote(option: ContractorThreadOption, { visibleFrom }: ContractorGrant): string {
  if (option.blocked) return `${blockReason(option.blocked)}, so they don't see it`;
  if (isSharedWhole(option)) {
    return visibleFrom === 0 ? "Whole conversation" : "Email can't have a start date, so they don't see it";
  }
  return visibleFrom === 0 ? "Sees all messages" : `Sees messages from ${formatStart(visibleFrom)}`;
}

export function previewLine(option: ContractorThreadOption): string {
  const text = formatMessagePreview(option.lastMessagePreview, option.channel, { maxLength: 160 });
  if (!text) return "No messages yet";
  return option.lastMessageSender && option.lastMessageSender !== option.title
    ? `${option.lastMessageSender}: ${text}`
    : text;
}

export const UNSORTED = "unsorted";

export function clientLabel(option: Pick<ContractorThreadOption, "clientId" | "clientName">): string {
  return option.clientName ?? (option.clientId === UNSORTED || !option.clientId ? "Unsorted" : option.clientId);
}

/** Changes that were saved together, such as a whole client's conversations, are one line. */
export function groupChanges(changes: readonly ContractorChange[]): readonly (readonly ContractorChange[])[] {
  const groups: ContractorChange[][] = [];
  for (const change of changes) {
    const group = groups.at(-1);
    const first = group?.[0];
    if (
      first && change.threadId && first.personId === change.personId && first.kind === change.kind &&
      first.at === change.at && first.visibleFrom === change.visibleFrom
    ) group.push(change);
    else groups.push([change]);
  }
  return groups;
}

export function describeChange(group: readonly ContractorChange[]): string {
  const [first] = group;
  if (!first) return "";
  const name = first.personName;
  const title = first.threadTitle || "A conversation";
  const chats = group.length === 1 ? title : `${title} and ${count(group.length - 1, "other conversation")}`;
  const start = first.visibleFrom === null ? "" : first.visibleFrom === 0
    ? ", with all messages"
    : `, with messages from ${formatStart(first.visibleFrom)}`;
  switch (first.kind) {
    case "person_added":
      return `${name} was added`;
    case "person_updated":
      return `The name or email of ${name} was changed`;
    case "person_removed":
      return `${name} was removed`;
    case "access_on":
      return `Access was turned on for ${name}`;
    case "access_off":
      return `Access was turned off for ${name}`;
    case "mcp_on":
      return `AI tools were turned on for ${name}`;
    case "mcp_off":
      return `AI tools were turned off for ${name}`;
    case "send_on":
      return `Sending without approval was turned on for ${name}`;
    case "send_off":
      return `Sending without approval was turned off for ${name}`;
    case "ai_send_on":
      return `Sending with AI tools was turned on for ${name}`;
    case "ai_send_off":
      return `Sending with AI tools was turned off for ${name}`;
    case "thread_added":
      return `${name} can see ${chats}${start}`;
    case "thread_removed":
      return `${name} can no longer see ${chats}`;
    case "thread_date_changed":
      return `The start date changed: ${name} sees ${chats}${start}`;
  }
}
