import { randomUUID } from "node:crypto";
import type {
  CommsThread,
  ContractorGrant,
  ContractorGrantChange,
  ContractorPerson,
  ContractorPersonResponse,
  ContractorThreadOption,
  CreateContractorRequest,
  ListContractorsResponse,
  ListContractorThreadOptionsResponse,
  UpdateContractorGrantsRequest,
  UpdateContractorRequest,
} from "@comms-hub/contracts";
import { HubError } from "../errors.ts";
import { CONTRACTOR_CHANNELS, type ContractorPersonRecord } from "../store/sqliteStore.ts";
import type { CommsHub } from "../supervisor/hub.ts";
import { requireEnabled, requireObject } from "./approvals.ts";

const MAX_CHANGES = 100;
const MAX_GRANTS_PER_CALL = 500;
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:".]+$/;

const invalid = (message: string) => new HubError(400, "invalid_request", message);

function requirePerson(hub: CommsHub, id: string): ContractorPersonRecord {
  const person = hub.store.getContractorPerson(id);
  if (!person) throw new HubError(404, "contractor_not_found", "Contractor not found");
  return person;
}

function readName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 80) throw invalid("name must be 1 to 80 characters");
  return name;
}

function readEmail(hub: CommsHub, value: unknown, personId?: string): string {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (email.length > 254 || !EMAIL_RE.test(email)) throw invalid("email must be an email address");
  if (hub.config.auth.tailscaleAllowedLogins.includes(email)) {
    throw invalid("This email is in auth.tailscaleAllowedLogins, which gives full access to the hub");
  }
  const owner = hub.store.findContractorByEmail(email);
  if (owner && owner.id !== personId) throw new HubError(409, "email_in_use", "Another contractor already has this email");
  return email;
}

function readFlag(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw invalid(`${field} must be true or false`);
  return value;
}

function toPublic(hub: CommsHub, person: ContractorPersonRecord): ContractorPerson {
  const grants = hub.store.listContractorGrants(person.id);
  return { ...person, grants: grants.map(({ threadId, visibleFrom }) => ({ threadId, visibleFrom })) };
}

function blockOf(channel: string): ContractorThreadOption["blocked"] {
  return CONTRACTOR_CHANNELS.includes(channel) ? null : "unsupported_channel";
}

function toOption(thread: CommsThread): ContractorThreadOption {
  return {
    id: thread.id,
    title: thread.title,
    channel: thread.channel,
    clientId: thread.clientId,
    clientName: thread.clientName ?? null,
    isGroup: thread.isGroup,
    lastMessageAt: thread.lastMessageAt,
    lastMessagePreview: thread.lastMessagePreview,
    lastMessageSender: thread.lastMessageSender,
    blocked: blockOf(thread.channel),
  };
}

/** WARNING: The store answers a merged id with the other conversation. Only the exact id counts as this one. */
function findExactThread(hub: CommsHub, id: string): CommsThread | null {
  const thread = hub.store.getThread(id);
  return thread?.id === id ? thread : null;
}

function sharedOption(hub: CommsHub, id: string): ContractorThreadOption {
  const thread = findExactThread(hub, id);
  return thread ? toOption(thread) : {
    id, title: hub.store.lastSharedTitle(id) ?? "", channel: "", clientId: "unsorted", clientName: null, isGroup: false,
    lastMessageAt: 0, lastMessagePreview: "", lastMessageSender: "", blocked: "missing",
  };
}

export function listContractors(hub: CommsHub): ListContractorsResponse {
  const { enabled, publicUrl } = hub.config.contractorAccess;
  const people = hub.store.listContractorPeople().map((person) => toPublic(hub, person));
  const threadIds = new Set(people.flatMap(({ grants }) => grants.map(({ threadId }) => threadId)));
  return {
    enabled,
    pageUrl: publicUrl,
    people,
    threads: [...threadIds].map((id) => sharedOption(hub, id)),
    changes: hub.store.listContractorChanges(MAX_CHANGES),
  };
}

export function listContractorThreads(hub: CommsHub, query: URLSearchParams): ListContractorThreadOptionsResponse {
  const text = (name: string) => query.get(name) || undefined;
  const limit = Math.min(200, Math.max(1, Number.parseInt(query.get("limit") ?? "", 10) || 50));
  const { threads, nextCursor } = hub.store.findThreadsToShare({
    q: text("q"), clientId: text("clientId"), channel: text("channel"), cursor: text("cursor"),
  }, limit);
  return { threads: threads.map(toOption), nextCursor };
}

export function createContractor(hub: CommsHub, body: unknown): ContractorPersonResponse {
  requireEnabled(hub);
  const { name, email } = requireObject<CreateContractorRequest>(body);
  const id = `cp_${randomUUID()}`;
  hub.store.addContractorPerson({ id, name: readName(name), email: readEmail(hub, email) }, hub.nowFn());
  return { person: toPublic(hub, requirePerson(hub, id)) };
}

export function updateContractor(hub: CommsHub, id: string, body: unknown): ContractorPersonResponse {
  requireEnabled(hub);
  const { name, email, enabled, mcpEnabled, canSend, aiCanSend } = requireObject<UpdateContractorRequest>(body);
  const person = requirePerson(hub, id);
  const next = {
    ...person,
    ...(name !== undefined && { name: readName(name) }),
    ...(email !== undefined && { email: readEmail(hub, email, id) }),
    ...(enabled !== undefined && { enabled: readFlag(enabled, "enabled") }),
    ...(mcpEnabled !== undefined && { mcpEnabled: readFlag(mcpEnabled, "mcpEnabled") }),
    ...(canSend !== undefined && { canSend: readFlag(canSend, "canSend") }),
    ...(aiCanSend !== undefined && { aiCanSend: readFlag(aiCanSend, "aiCanSend") }),
  };
  const aiToolsMaySend = next.mcpEnabled && next.canSend;
  if (aiCanSend === true && !aiToolsMaySend) throw invalid("aiCanSend needs mcpEnabled and canSend. Turn those on first");
  // Turned off with either of them, so it never comes back without a new decision.
  hub.store.updateContractorPerson(person, { ...next, aiCanSend: next.aiCanSend && aiToolsMaySend }, hub.nowFn());
  return { person: toPublic(hub, requirePerson(hub, id)) };
}

export function removeContractor(hub: CommsHub, id: string): { readonly ok: true } {
  requireEnabled(hub);
  hub.store.removeContractorPerson(requirePerson(hub, id), hub.nowFn());
  return { ok: true };
}

function readGrants(hub: CommsHub, id: string, body: unknown): {
  readonly grants: readonly ContractorGrant[]; readonly remove: readonly string[]; readonly now: number;
} {
  requireEnabled(hub);
  const { set = [], remove = [] } = requireObject<UpdateContractorGrantsRequest>(body);
  requirePerson(hub, id);
  if (!Array.isArray(set) || !Array.isArray(remove)) throw invalid("set and remove must be lists");
  if (set.length + remove.length > MAX_GRANTS_PER_CALL) {
    throw invalid(`Change at most ${MAX_GRANTS_PER_CALL} conversations at a time`);
  }
  const now = hub.nowFn();
  const stored = new Map(hub.store.listContractorGrants(id).map((grant) => [grant.threadId, grant.visibleFrom]));
  const isTime = (value: unknown) => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= now;
  let isOutdated = false;
  const grants = set.map((grant: Partial<Record<keyof ContractorGrantChange, unknown>> | null): ContractorGrant => {
    const { threadId, visibleFrom, expected } = grant ?? {};
    const thread = typeof threadId === "string" ? findExactThread(hub, threadId) : null;
    if (!thread) throw invalid(`There is no conversation ${JSON.stringify(threadId)}`);
    if (blockOf(thread.channel)) throw invalid(`Conversation ${thread.id} cannot be shared, because it is on ${thread.channel}`);
    if (visibleFrom !== "now" && !isTime(visibleFrom)) {
      throw invalid('visibleFrom must be "now" or a time in milliseconds that is not in the future');
    }
    if (thread.channel === "gmail" && visibleFrom !== 0) {
      throw invalid(`Conversation ${thread.id} is email, which is shared only as a whole, so its visibleFrom must be 0`);
    }
    // Only compared with what is stored, and the config file can hold a date in the future.
    if (expected !== undefined && expected !== null && !Number.isInteger(expected)) {
      throw invalid("expected must be null or a time in milliseconds");
    }
    if (expected !== undefined && expected !== (stored.get(thread.id) ?? null)) isOutdated = true;
    return { threadId: thread.id, visibleFrom: visibleFrom === "now" ? now : Number(visibleFrom) };
  });
  const ids = [...grants.map(({ threadId }) => threadId), ...remove];
  if (ids.some((threadId) => typeof threadId !== "string")) throw invalid("remove must hold conversation ids");
  if (new Set(ids).size !== ids.length) throw invalid("Each conversation can be in the request only once");
  if (isOutdated) {
    throw new HubError(409, "grant_changed", "What this person can see was changed somewhere else. Check the list and try again");
  }
  return { grants, remove, now };
}

/** An older version never heard when an email was moved to the trash, so each one is read again before it is shared. */
async function refreshNewEmail(hub: CommsHub, id: string, grants: readonly ContractorGrant[]): Promise<void> {
  const mails = grants.flatMap(({ threadId }) => {
    const thread = hub.store.getThread(threadId);
    return thread?.channel === "gmail" && hub.store.contractorVisibleFrom(id, threadId) === null ? [thread] : [];
  });
  const [failure] = await hub.refreshEmails(mails);
  if (failure) {
    console.error("comms-hub: could not read an email conversation again before sharing it:", failure.error);
    throw new HubError(503, "email_unavailable", "The email could not be read again, so nothing was changed. Try again later");
  }
}

export async function updateContractorGrants(hub: CommsHub, id: string, body: unknown): Promise<ContractorPersonResponse> {
  await refreshNewEmail(hub, id, readGrants(hub, id, body).grants);
  // Reading email takes time, and what was true before it may have changed.
  const { grants, remove, now } = readGrants(hub, id, body);
  hub.store.updateContractorGrants(id, grants, remove, now);
  return { person: toPublic(hub, requirePerson(hub, id)) };
}
