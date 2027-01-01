import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CommsHubApiError,
  CommsHubClient,
  MSGSCHEMA_VERSION,
  DECISION_ACTIONS,
  normalizeDecisionAction,
  MAX_MESSAGE_FILE_BYTES,
  THREAD_ACTIONS,
  type ReplyMode,
  formatRelativeAge,
  getChannelMeta,
  isThreadSnoozed,
  type AdapterHealth,
  type CommsHubEvent,
  type CommsMessage,
  type CommsThread,
  type GateApprovals,
  type GateFinding,
  type HubHealthResponse,
  type ListThreadsResponse,
  type OutboxRecord,
  type PrepareMessageResponse,
  type RequiredConfirmation,
  type SearchResponse,
  type SendMessageResponse,
  type ThreadMessagesResponse,
} from "@comms-hub/contracts";
import type { ChannelCatalogResponse } from "../../core/src/server/authRoutes.ts";
import { hubRequest, openInBrowser, runGoogleAuth, runHubGoogleAuth, type HubTarget } from "./authGoogle.ts";
import { diagnostics, initialize } from "./setup.ts";
import { runStdioMcpServer } from "./mcp.ts";

export const DEFAULT_HUB_URL = "http://127.0.0.1:4740";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly stdin?: AsyncIterable<string | Uint8Array>;
}

export interface RunCliOptions {
  readonly client?: CommsHubClient;
  readonly fetchImpl?: typeof fetch;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly io?: CliIo;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly randomUuid?: () => string;
  /** Opens the Google consent page. Defaults to the system browser. */
  readonly openUrl?: (url: string) => void;
  /** How often `auth google --hub` checks whether sign-in finished. */
  readonly authPollIntervalMs?: number;
}

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

interface FlagSpec {
  readonly type: "boolean" | "string";
  readonly alias?: string;
}

interface ParsedArgs {
  readonly positionals: readonly string[];
  readonly flags: Readonly<Record<string, string | boolean>>;
}

const GLOBAL_FLAGS: Readonly<Record<string, FlagSpec>> = {
  url: { type: "string" },
  "base-url": { type: "string" },
  token: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", alias: "h" },
};

const COMMAND_FLAGS: Readonly<Record<string, Readonly<Record<string, FlagSpec>>>> = {
  health: {},
  doctor: {},
  init: { dir: { type: "string" }, owner: { type: "string" }, yes: { type: "boolean", alias: "y" }, "non-interactive": { type: "boolean" } },
  digest: {
    hours: { type: "string" }, channels: { type: "string" }, limit: { type: "string" },
    "include-groups": { type: "boolean" }, "include-answered": { type: "boolean" },
  },
  recent: { channel: { type: "string" }, limit: { type: "string" } },
  find: { channel: { type: "string" }, limit: { type: "string" } },
  receipts: { since: { type: "string" }, limit: { type: "string" }, channel: { type: "string" } },
  upload: { mime: { type: "string" } },
  react: { remove: { type: "boolean" } },
  edit: { text: { type: "string" } },
  delete: {},
  feedback: { note: { type: "string" } },
  threads: {
    channel: { type: "string" },
    client: { type: "string" },
    "needs-you": { type: "boolean" },
    unread: { type: "boolean" },
    "include-snoozed": { type: "boolean" },
    cursor: { type: "string" },
    limit: { type: "string" },
  },
  read: {
    limit: { type: "string" },
    before: { type: "string" },
  },
  search: {
    channel: { type: "string" },
    client: { type: "string" },
    limit: { type: "string" },
  },
  profiles: {},
  rewrite: { text: { type: "string" }, profile: { type: "string" }, instruction: { type: "string" } },
  action: {
    label: { type: "string" }, subject: { type: "string" }, text: { type: "string" },
    to: { type: "string" }, "reply-to": { type: "string" },
  },
  prepare: {
    attachments: { type: "string" },
    voice: { type: "boolean" },
    expressive: { type: "boolean" },
    "voice-preset": { type: "string" },
    profile: { type: "string" },
    "reply-mode": { type: "string" },
    "exclude-recipients": { type: "string" },
    text: { type: "string" },
    since: { type: "string" },
    subject: { type: "string" },
    "reply-to": { type: "string" },
    cc: { type: "string" },
    "voice-clone": { type: "boolean" },
    source: { type: "string" },
  },
  send: {
    "audio-sha256": { type: "string" },
    "thread-head-seq": { type: "string" },
    "override-style-reason": { type: "string" },
    hash: { type: "string" },
    "request-id": { type: "string" },
    "money-ok": { type: "boolean" },
    "dev-ok": { type: "boolean" },
    "resend-ok": { type: "boolean" },
    "race-ok": { type: "boolean" },
    "override-reason": { type: "string" },
    "typed-yes": { type: "string" },
    "new-chat-to": { type: "string" },
  },
  "mark-read": {},
  watch: {
    since: { type: "string" },
  },
  mcp: {},
  auth: {
    preset: { type: "string" },
    scopes: { type: "string" },
    "client-id": { type: "string" },
    "client-secret": { type: "string" },
    email: { type: "string" },
    port: { type: "string" },
    "no-open": { type: "boolean" },
    "env-file": { type: "string" },
    hub: { type: "boolean" },
  },
  channels: {},
  "mcp-config": { client: { type: "string" } },
  help: {},
};

const CONFIRMATION_FLAG_HINT: Readonly<Record<RequiredConfirmation, string>> = {
  moneyOk: "--money-ok",
  devOk: "--dev-ok",
  resendOk: "--resend-ok",
  raceOk: "--race-ok",
  overrideReason: '--override-reason "..."',
  typedYes: '--typed-yes "..."',
  newChatTo: "--new-chat-to <address>",
};

function parseCommandArgs(
  argv: readonly string[],
  allowedFlags: Readonly<Record<string, FlagSpec>>,
): ParsedArgs {
  const specs: Record<string, FlagSpec> = { ...GLOBAL_FLAGS, ...allowedFlags };
  const aliasMap = new Map<string, string>();
  for (const [name, spec] of Object.entries(specs)) {
    if (spec.alias) aliasMap.set(spec.alias, name);
  }

  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eqIdx = body.indexOf("=");
      const name = eqIdx === -1 ? body : body.slice(0, eqIdx);
      const inlineValue = eqIdx === -1 ? undefined : body.slice(eqIdx + 1);
      const spec = specs[name];
      if (!spec) {
        throw new CliUsageError(`Unknown option: --${name}`);
      }
      if (spec.type === "boolean") {
        if (inlineValue !== undefined) {
          if (inlineValue === "true") flags[name] = true;
          else if (inlineValue === "false") flags[name] = false;
          else throw new CliUsageError(`Invalid boolean value for --${name}: ${inlineValue}`);
        } else {
          flags[name] = true;
        }
      } else if (inlineValue !== undefined) {
        flags[name] = inlineValue;
      } else {
        const next = argv[i + 1];
        if (next === undefined) {
          throw new CliUsageError(`Option --${name} requires a value`);
        }
        flags[name] = next;
        i += 1;
      }
      continue;
    }
    if (token.startsWith("-") && token.length === 2) {
      const alias = token.slice(1);
      const canonical = aliasMap.get(alias);
      if (!canonical) {
        throw new CliUsageError(`Unknown option: ${token}`);
      }
      const spec = specs[canonical]!;
      if (spec.type === "boolean") {
        flags[canonical] = true;
      } else {
        const next = argv[i + 1];
        if (next === undefined) {
          throw new CliUsageError(`Option ${token} requires a value`);
        }
        flags[canonical] = next;
        i += 1;
      }
      continue;
    }
    positionals.push(token);
  }

  return { positionals, flags };
}

function findCommand(argv: readonly string[]): {
  readonly command: string | null;
  readonly rest: readonly string[];
} {
  let i = 0;
  const leading: string[] = [];
  while (i < argv.length) {
    const token = argv[i]!;
    if (token === "--") {
      const next = argv[i + 1];
      if (next) return { command: next, rest: [...leading, ...argv.slice(i + 2)] };
      return { command: null, rest: leading };
    }
    if (token === "--url" || token === "--base-url" || token === "--token") {
      leading.push(token);
      if (i + 1 < argv.length) {
        leading.push(argv[i + 1]!);
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (
      token.startsWith("--url=") ||
      token.startsWith("--base-url=") ||
      token.startsWith("--token=") ||
      token === "--json" ||
      token === "--help" ||
      token === "-h"
    ) {
      leading.push(token);
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      leading.push(token);
      i += 1;
      continue;
    }
    return { command: token, rest: [...leading, ...argv.slice(i + 1)] };
  }
  return { command: null, rest: leading };
}

function getStringFlag(
  flags: Readonly<Record<string, string | boolean>>,
  name: string,
): string | undefined {
  const val = flags[name];
  return typeof val === "string" ? val : undefined;
}

function getBoolFlag(
  flags: Readonly<Record<string, string | boolean>>,
  name: string,
): boolean {
  return flags[name] === true;
}

function parseOptionalIntFlag(
  flags: Readonly<Record<string, string | boolean>>,
  name: string,
  min: number,
): number | undefined {
  const raw = getStringFlag(flags, name);
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw)) {
    throw new CliUsageError(`Option --${name} must be an integer (got "${raw}")`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new CliUsageError(`Option --${name} must be >= ${min} (got "${raw}")`);
  }
  return parsed;
}

function formatTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((h) => h.length);
  for (const row of rows) {
    for (let i = 0; i < headers.length; i++) {
      const cell = row[i] ?? "";
      if (cell.length > (widths[i] ?? 0)) {
        widths[i] = cell.length;
      }
    }
  }
  const renderRow = (cells: readonly string[]): string =>
    cells
      .map((cell, idx) => (idx === cells.length - 1 ? cell : cell.padEnd(widths[idx] ?? 0)))
      .join("  ");
  const lines = [renderRow(headers)];
  for (const row of rows) {
    lines.push(renderRow(row));
  }
  return lines.join("\n");
}

function truncateText(text: string, maxLen: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxLen - 3))}...`;
}

function formatIso(ts: number): string {
  return new Date(ts).toISOString();
}

export function formatHealthReport(
  res: HubHealthResponse,
  opts?: { readonly doctor?: boolean; readonly nowMs?: number },
): string {
  const nowMs = opts?.nowMs ?? res.now ?? Date.now();
  const lines: string[] = [];
  lines.push(opts?.doctor ? "Comms Hub Doctor" : "Comms Hub Health");
  lines.push(`Hub:       ${res.ok ? "OK" : "UNHEALTHY"}  v${res.version}  (${res.dbMode})`);
  const macLastSeen =
    res.macEdgeLastSeenAt !== null
      ? `${formatRelativeAge(res.macEdgeLastSeenAt, nowMs)} ago (${formatIso(res.macEdgeLastSeenAt)})`
      : "never";
  lines.push(
    `Mac Edge:  ${res.macEdgeConnected ? "connected" : "disconnected"} (last seen: ${macLastSeen})`,
  );
  lines.push("");

  if (res.channels.length === 0) {
    lines.push("Channels:  none configured");
  } else {
    const rows = res.channels.map((ch: AdapterHealth) => [
      String(ch.channel),
      ch.hostAffinity,
      ch.status,
      ch.allowSends ? "ON" : "OFF",
      ch.allowGroupSends ? "ON" : "OFF",
      String(ch.queueDepth),
      ch.lastSyncAt !== null ? formatRelativeAge(ch.lastSyncAt, nowMs) : "never",
      ch.lastError ? truncateText(ch.lastError, 60) : "-",
    ]);
    lines.push(
      formatTable(
        ["CHANNEL", "HOST", "STATUS", "SENDS", "GROUPS", "QUEUE", "LAST SYNC", "ERROR"],
        rows,
      ),
    );
  }

  const sendsEnabled = res.channels.filter((c) => c.allowSends).length;
  const groupSendsEnabled = res.channels.filter((c) => c.allowGroupSends).length;
  const totalQueue = res.channels.reduce((sum, c) => sum + c.queueDepth, 0);
  lines.push("");
  lines.push(
    `Kill switches: sends ON ${sendsEnabled}/${res.channels.length}, group sends ON ${groupSendsEnabled}/${res.channels.length} | total queue depth: ${totalQueue}`,
  );

  if (opts?.doctor) {
    const issues: string[] = [];
    if (!res.ok) {
      issues.push("Hub reported ok=false");
    }
    const macChannels = res.channels.filter((c) => c.hostAffinity === "mac");
    if (macChannels.length > 0 && !res.macEdgeConnected) {
      issues.push(
        `Mac Edge is disconnected (affects: ${macChannels.map((c) => c.channel).join(", ")})`,
      );
    }
    for (const ch of res.channels) {
      if (ch.status === "offline" || ch.status === "degraded") {
        issues.push(
          `Channel ${ch.channel} is ${ch.status}${ch.lastError ? `: ${ch.lastError}` : ""}`,
        );
      } else if (ch.lastError) {
        issues.push(`Channel ${ch.channel} has error: ${ch.lastError}`);
      }
      if (ch.queueDepth > 0) {
        issues.push(`Channel ${ch.channel} has ${ch.queueDepth} queued outbound item(s)`);
      }
    }
    lines.push("");
    if (issues.length === 0) {
      lines.push("Diagnostics: no channel issues detected.");
    } else {
      lines.push(`Diagnostics (${issues.length} issue(s)):`);
      for (const issue of issues) {
        lines.push(`- ${issue}`);
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

export function formatThreadsReport(res: ListThreadsResponse, nowMs: number = Date.now()): string {
  const lines: string[] = [];
  lines.push(
    `Threads: ${res.threads.length} shown (needs reply: ${res.totalNeedsReply}, unread: ${res.totalUnread})`,
  );
  if (res.threads.length === 0) {
    lines.push("No matching threads.");
    return `${lines.join("\n")}\n`;
  }
  lines.push("");
  const rows = res.threads.map((t: CommsThread) => {
    const meta = getChannelMeta(t.channel);
    const flags: string[] = [];
    if (t.needsReply) flags.push("NEEDS_REPLY");
    if (t.unreadCount > 0) flags.push(`UNREAD:${t.unreadCount}`);
    if (t.pendingOutboxCount > 0) flags.push(`OUTBOX:${t.pendingOutboxCount}`);
    if (t.muted) flags.push("MUTED");
    if (isThreadSnoozed(t, nowMs)) flags.push("SNOOZED");
    return [
      meta.shortLabel,
      t.clientName ?? t.clientId,
      truncateText(t.title, 28),
      flags.length > 0 ? flags.join(",") : "-",
      formatRelativeAge(t.lastMessageAt, nowMs),
      t.id,
      truncateText(t.lastMessagePreview, 44),
    ];
  });
  lines.push(formatTable(["CH", "CLIENT", "TITLE", "FLAGS", "AGE", "THREAD ID", "PREVIEW"], rows));
  if (res.nextCursor) {
    lines.push("");
    lines.push(`Next cursor: ${res.nextCursor}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatThreadReadReport(
  res: ThreadMessagesResponse,
  nowMs: number = Date.now(),
): string {
  const meta = getChannelMeta(res.thread.channel);
  const lines: string[] = [];
  lines.push(
    `[${meta.shortLabel}] ${res.thread.title} (${res.thread.id}) — ${MSGSCHEMA_VERSION} — client: ${res.thread.clientName ?? res.thread.clientId}`,
  );
  lines.push(
    `Messages: ${res.messages.length} | complete: ${res.complete} | truncated: ${res.truncated}${res.more ? ` | more: ${res.more}` : ""}`,
  );
  lines.push("");

  if (res.messages.length === 0) {
    lines.push("(no messages)");
  } else {
    for (const msg of res.messages) {
      lines.push(...formatMessageBlock(msg, nowMs));
    }
  }

  lines.push("");
  if (res.pendingOutbox.length === 0) {
    lines.push("Pending Outbox: none");
  } else {
    lines.push(`Pending Outbox (${res.pendingOutbox.length}):`);
    for (const item of res.pendingOutbox) {
      lines.push(formatOutboxLine(item));
    }
  }

  return `${lines.join("\n")}\n`;
}

function formatMessageBlock(msg: CommsMessage, nowMs: number): string[] {
  const lines: string[] = [];
  const who = msg.isFromMe ? `You (${msg.sender})` : msg.sender;
  lines.push(
    `[${formatIso(msg.ts)} | ${formatRelativeAge(msg.ts, nowMs)}] ${who} (id: ${msg.id})`,
  );
  if (msg.subject) {
    lines.push(`  Subject: ${msg.subject}`);
  }
  if (msg.replyTo) {
    const snippet = msg.replyTo.deleted
      ? "[deleted]"
      : msg.replyTo.text
        ? truncateText(msg.replyTo.text, 60)
        : (msg.replyTo.id ?? "unknown");
    lines.push(`  Reply-To: ${snippet}`);
  }
  lines.push(`  ${msg.deleted ? "[deleted]" : msg.text}`);
  if (msg.edits.length > 0) {
    lines.push(`  [edited ${msg.edits.length}x]`);
  }
  if (msg.reactions.length > 0) {
    const rx = msg.reactions.map((r) => `${r.key} ${r.sender}`).join(", ");
    lines.push(`  [reactions: ${rx}]`);
  }
  for (const att of msg.attachments) {
    const label = att.name ?? att.id;
    const mime = att.mime ? ` (${att.mime})` : "";
    const transcript = att.transcript
      ? ` transcript="${truncateText(att.transcript, 80)}"`
      : ` transcriptStatus=${att.transcriptStatus}`;
    lines.push(`  [attachment: ${label}${mime}${transcript}]`);
  }
  if (msg.truncated) {
    lines.push(`  [truncated${msg.more ? ` more=${msg.more}` : ""}]`);
  }
  return lines;
}

function formatOutboxLine(item: OutboxRecord): string {
  const err = item.error ? ` error="${item.error}"` : "";
  return `- ${item.draftId} [${item.state}] host=${item.targetHost} hash=${item.textHash.slice(0, 12)} text="${truncateText(item.text, 50)}"${err}`;
}

export function formatSearchReport(res: SearchResponse, nowMs: number = Date.now()): string {
  const lines: string[] = [];
  lines.push(`Search "${res.query}": ${res.hits.length} hit(s)`);
  if (res.hits.length === 0) {
    return `${lines.join("\n")}\n`;
  }
  lines.push("");
  const rows = res.hits.map((hit) => {
    const meta = getChannelMeta(hit.message.channel);
    return [
      meta.shortLabel,
      hit.clientId,
      truncateText(hit.threadTitle, 24),
      hit.message.sender,
      formatRelativeAge(hit.message.ts, nowMs),
      hit.message.threadId,
      truncateText(hit.snippet, 56),
    ];
  });
  lines.push(formatTable(["CH", "CLIENT", "THREAD", "SENDER", "AGE", "THREAD ID", "SNIPPET"], rows));
  return `${lines.join("\n")}\n`;
}

export function formatPrepareReport(res: PrepareMessageResponse): string {
  const { verdict } = res;
  const lines: string[] = [];
  lines.push(`Draft ID:      ${res.draftId}`);
  lines.push(`Text Hash:     ${res.textHash}`);
  lines.push(`Thread:        ${res.threadId} (${res.channel})`);
  lines.push(`Expires At:    ${formatIso(res.expiresAt)}`);
  if (res.previewAttachmentId) {
    lines.push(`Preview Audio: ${res.previewAttachmentId}`);
  }
  lines.push(
    `Verdict:       allow=${verdict.allow} wouldAllow=${verdict.wouldAllow} hardBlocked=${verdict.hardBlocked} mode=${verdict.mode}`,
  );

  if (verdict.requiredConfirmations.length > 0) {
    const mapped = verdict.requiredConfirmations.map(
      (c) => `${c} (${CONFIRMATION_FLAG_HINT[c]})`,
    );
    lines.push(`Required Confirmations: ${mapped.join(", ")}`);
  } else {
    lines.push("Required Confirmations: none");
  }

  if (verdict.findings.length === 0) {
    lines.push("Findings: none");
  } else {
    lines.push(`Findings (${verdict.findings.length}):`);
    for (const f of verdict.findings) {
      lines.push(formatFindingLine(f));
    }
  }

  if (res.kind === "voice" && !res.audioSha256) {
    lines.push("No preview generated. Resolve findings and prepare again.");
  } else if (!verdict.hardBlocked) {
    const confirmFlags = verdict.requiredConfirmations
      .map((c) => CONFIRMATION_FLAG_HINT[c])
      .join(" ");
    const suffix = confirmFlags ? ` ${confirmFlags}` : "";
    lines.push("");
    const voice = res.audioSha256 ? ` --audio-sha256 ${res.audioSha256} --thread-head-seq ${res.threadHeadSeq}` : "";
    lines.push(`Next: comms-hub send ${res.draftId} --hash ${res.textHash}${voice}${suffix}`);
  }

  return `${lines.join("\n")}\n`;
}

function formatFindingLine(f: GateFinding): string {
  const confirm = f.confirmation ? ` [confirm: ${f.confirmation}]` : "";
  return `- [${f.severity}] ${f.stage}/${f.code}: ${f.message}${confirm}`;
}

export function formatSendReport(res: SendMessageResponse): string {
  const { outbox } = res;
  const lines: string[] = [];
  lines.push(`Draft ID:          ${outbox.draftId}`);
  lines.push(`Client Request ID: ${outbox.clientRequestId ?? "-"}`);
  lines.push(`State:             ${outbox.state}`);
  lines.push(`Channel:           ${outbox.channel} (${outbox.targetHost})`);
  lines.push(`Text Hash:         ${outbox.textHash}`);
  lines.push(`External ID:       ${outbox.externalMessageId ?? "-"}`);
  lines.push(`Deduplicated:      ${res.deduplicated ? "yes" : "no"}`);
  if (outbox.error) {
    lines.push(`Error:             ${outbox.error}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatEventLine(ev: CommsHubEvent): string {
  const prefix = `#${ev.seq} [${formatIso(ev.ts)}] ${ev.kind}`;
  switch (ev.kind) {
    case "hello":
      return `${prefix} v${ev.version}`;
    case "heartbeat":
      return prefix;
    case "message.created":
      return `${prefix} [${getChannelMeta(ev.message.channel).shortLabel}] ${ev.thread.title} (${ev.thread.id}) ${ev.message.sender}: ${truncateText(ev.message.text, 60)}`;
    case "message.updated":
      return `${prefix} thread=${ev.threadId} msg=${ev.message.id} ${truncateText(ev.message.text, 60)}`;
    case "thread.updated":
      return `${prefix} [${getChannelMeta(ev.thread.channel).shortLabel}] ${ev.thread.title} (${ev.thread.id}) unread=${ev.thread.unreadCount} needsReply=${ev.thread.needsReply}`;
    case "decision.updated":
      return `${prefix} thread=${ev.threadId} action=${ev.decision.action} p=${ev.decision.priority} (${ev.decision.tier})`;
    case "outbox.updated":
      return `${prefix} draft=${ev.outbox.draftId} state=${ev.outbox.state} channel=${ev.outbox.channel}`;
    case "draft.prepared":
      return `${prefix} [${getChannelMeta(ev.thread.channel).shortLabel}] ${ev.thread.title} (${ev.thread.id}) draft=${ev.outbox.draftId}`;
    case "channel.health":
      return `${prefix} ${ev.health.channel} status=${ev.health.status} queue=${ev.health.queueDepth}`;
  }
}

export function getHelpText(): string {
  return `comms-hub — thin CLI & stdio MCP server for Comms Hub

Usage:
  comms-hub [--url <url>] [--token <token>] [--json] <command> [options]

Commands:
  health                                          Show hub, Mac Edge, and channel health table
  init [--dir path] [--owner name] [--yes]        Generate private config and .env with sends off
  doctor                                          Check configuration, credentials, Hub and writers
  digest [--hours N] [--channels a,b] [--limit N] Summarize cached activity
         [--include-groups] [--include-answered]
  recent [--channel ch] [--limit N]               Recent threads and latest message previews
  find <query> [--channel ch] [--limit N]         Search message text
  receipts [--since cursor] [--limit N] [--channel ch]  Omit cursor to checkpoint, use 0 for all
  upload <threadId> <filePath> [--mime type]      Stage a file without sending
  react <messageId> <emoji> [--remove]            Add or remove a reaction
  edit <messageId> --text "..."                   Edit a sent message
  delete <messageId>                              Delete a sent message
  feedback <threadId> <action> [--note "..."]     Record a decision
         ${DECISION_ACTIONS.join(", ")}
  threads [--channel <ch>] [--client <id>]        List unified inbox threads
          [--needs-you] [--unread] [--include-snoozed] [--limit N] [--cursor <c>]
  read <threadId> [--limit N] [--before <c>]      Read msgschema/2 thread history + pending outbox
  search <query> [--channel <ch>] [--client <id>] Full-text search across messages
         [--limit N]
  profiles                                       List writing profiles
  rewrite <threadId> --text "..." [--profile <id>] [--instruction "..."]
  action <threadId> <action> [--label "..."] [--subject "..."] [--text "..."] [--to "..."] [--reply-to <id>]
         ${THREAD_ACTIONS.join(", ")}
  prepare <threadId> [--text "..."] [--attachments id,id]                 Dry-run outbound policy gate (never sends)
          [--since <msgId>] [--subject "..."] [--reply-to <msgId>]
          [--voice] [--expressive] [--voice-preset <id>] [--profile <id>]
          [--reply-mode reply|reply_all|forward_draft|private_note] [--exclude-recipients "..."]
          [--cc "a@b,c@d"] [--voice-clone] [--source "..."]
  send <draftId> --hash <textHash>                Execute prepared draft via Hub policy gate
       [--request-id <uuid>] [--money-ok] [--dev-ok] [--resend-ok] [--race-ok]
       [--audio-sha256 <hash>] [--thread-head-seq <seq>] [--override-style-reason "..."]
       [--override-reason "..."] [--typed-yes "..."] [--new-chat-to <address>]
  mark-read <threadId>                            Mark a thread as read
  watch [--since N]                               Stream live SSE events from the Hub
  mcp                                             Start stdio JSON-RPC 2.0 MCP server
  auth google                                     Connect a Google account (Gmail, Calendar, Workspace)
       [--preset gmail-calendar|gmail-only|workspace-full] [--scopes a,b]
       [--client-id <id>] [--client-secret <secret>] [--email <hint>]
       [--port N] [--no-open] [--env-file <path>] [--hub]
  channels                                        List every channel you can connect, with status and setup steps
  mcp-config [--client <name>]                    Print MCP setup for an AI client: claude-desktop,
                                                  claude-code (default), cursor, codex or http

Environment:
  COMMS_HUB_URL    Base URL of the Hub (default: ${DEFAULT_HUB_URL})
  COMMS_HUB_TOKEN  Bearer token for Hub authentication
  COMMS_HUB_GOOGLE_CLIENT_ID, COMMS_HUB_GOOGLE_CLIENT_SECRET
                   Google OAuth client for "auth google" (keeps the secret out of shell history)
  COMMS_HUB_GOOGLE_CREDS_FILE
                   Where connected Google accounts are saved (default: next to the hub database)
`;
}

function defaultIo(): CliIo {
  return {
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
    stdin: process.stdin,
  };
}

function writeJson(io: CliIo, value: unknown): void {
  io.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

function resolveHubTarget(
  flags: Readonly<Record<string, string | boolean>>,
  opts: RunCliOptions,
): HubTarget {
  const env = opts.env ?? process.env;
  return {
    baseUrl:
      getStringFlag(flags, "url") ??
      getStringFlag(flags, "base-url") ??
      env.COMMS_HUB_URL ??
      DEFAULT_HUB_URL,
    token: getStringFlag(flags, "token") ?? env.COMMS_HUB_TOKEN,
    fetchImpl: opts.fetchImpl,
  };
}

function createClient(
  flags: Readonly<Record<string, string | boolean>>,
  opts: RunCliOptions,
): CommsHubClient {
  return opts.client ?? new CommsHubClient(resolveHubTarget(flags, opts));
}

export function formatChannelCatalog(res: ChannelCatalogResponse): string {
  const lines = [
    formatTable(
      ["CHANNEL", "NAME", "STATUS", "SETUP"],
      res.channels.map((ch) => [
        ch.id,
        ch.displayName,
        ch.connected ? "connected" : ch.enabled ? "enabled, not connected" : "off",
        ch.setupKind,
      ]),
    ),
  ];
  const todo = res.channels.filter((ch) => !ch.connected);
  if (todo.length > 0) {
    lines.push("", "Set up only the ones you use:");
    for (const ch of todo) lines.push("", `${ch.displayName} (${ch.id})`, `  ${ch.setup}`);
  }
  return `${lines.join("\n")}\n`;
}

export const MCP_CONFIG_CLIENTS = ["claude-desktop", "claude-code", "cursor", "codex", "http"] as const;
export type McpConfigClient = (typeof MCP_CONFIG_CLIENTS)[number];

const TOKEN_PLACEHOLDER = "<your COMMS_HUB_TOKEN>";

/** Builds MCP client config. Refers to the hub token by name and never contains its value. */
export function buildMcpConfig(
  client: McpConfigClient,
  hubUrl: string,
  launch: { readonly command: string; readonly args: readonly string[] } = {
    command: process.execPath,
    args: [fileURLToPath(new URL("./main.ts", import.meta.url)), "mcp"],
  },
): { readonly config: Readonly<Record<string, unknown>>; readonly text: string; readonly hint: string } {
  const baseUrl = hubUrl.replace(/\/+$/, "");
  const json = (server: Readonly<Record<string, unknown>>, hint: string) => {
    const config = { mcpServers: { "comms-hub": server } };
    return { config, text: `${JSON.stringify(config, null, 2)}\n`, hint };
  };
  const stdio = (token: string) => ({
    command: launch.command,
    args: [...launch.args],
    env: { COMMS_HUB_URL: baseUrl, COMMS_HUB_TOKEN: token },
  });
  switch (client) {
    case "claude-desktop":
      return json(
        stdio(TOKEN_PLACEHOLDER),
        "Paste into claude_desktop_config.json (Settings > Developer > Edit Config), fill in the token, then restart Claude Desktop.",
      );
    case "claude-code":
      return json(
        { type: "stdio", ...stdio("${COMMS_HUB_TOKEN}") },
        "Save as .mcp.json in your project. Claude Code reads COMMS_HUB_TOKEN from your environment.",
      );
    case "cursor":
      return json(
        stdio("${env:COMMS_HUB_TOKEN}"),
        "Paste into ~/.cursor/mcp.json. Cursor reads COMMS_HUB_TOKEN from your environment.",
      );
    case "http":
      return json(
        {
          type: "http",
          url: `${baseUrl}/api/mcp`,
          headers: { Authorization: `Bearer ${TOKEN_PLACEHOLDER}` },
        },
        "For clients that speak Streamable HTTP. Fill in the token. The hub must serve /api/mcp.",
      );
    case "codex": {
      const server = {
        command: launch.command,
        args: [...launch.args],
        env_vars: ["COMMS_HUB_TOKEN"],
        env: { COMMS_HUB_URL: baseUrl },
      };
      // JSON strings and string arrays are also valid TOML.
      const text = [
        "[mcp_servers.comms-hub]",
        `command = ${JSON.stringify(server.command)}`,
        `args = ${JSON.stringify(server.args)}`,
        `env_vars = ${JSON.stringify(server.env_vars)}`,
        "",
        "[mcp_servers.comms-hub.env]",
        `COMMS_HUB_URL = ${JSON.stringify(baseUrl)}`,
        "",
      ].join("\n");
      return {
        config: { mcp_servers: { "comms-hub": server } },
        text,
        hint: "Paste into ~/.codex/config.toml. Codex passes COMMS_HUB_TOKEN from your environment.",
      };
    }
  }
}

async function runAuthCommand(
  parsed: ParsedArgs,
  opts: RunCliOptions,
  io: CliIo,
  jsonMode: boolean,
): Promise<number> {
  const { flags, positionals } = parsed;
  if (positionals.length !== 1 || positionals[0] !== "google") {
    throw new CliUsageError("Usage: comms-hub auth google [--preset <name>] [--no-open] [--hub]");
  }
  const envFile = getStringFlag(flags, "env-file");
  const port = parseOptionalIntFlag(flags, "port", 0);
  if (port !== undefined && port > 65535) throw new CliUsageError("Option --port must be <= 65535");
  const useHub = getBoolFlag(flags, "hub");
  if (useHub && (envFile !== undefined || port !== undefined)) {
    throw new CliUsageError("--hub signs in through the hub, so --env-file and --port do not apply");
  }
  const clientId = getStringFlag(flags, "client-id");
  if (getStringFlag(flags, "client-secret") !== undefined && !clientId) {
    throw new CliUsageError("Option --client-secret needs --client-id");
  }

  // With --json, stdout carries only the final result.
  const say = jsonMode ? io.stderr : io.stdout;
  const env = opts.env ?? process.env;
  const request = {
    preset: getStringFlag(flags, "preset"),
    scopes: getStringFlag(flags, "scopes")?.split(",").map((s) => s.trim()).filter(Boolean),
    emailHint: getStringFlag(flags, "email"),
    clientId: clientId ?? (useHub ? undefined : env.COMMS_HUB_GOOGLE_CLIENT_ID),
    clientSecret: clientId
      ? getStringFlag(flags, "client-secret")
      : useHub ? undefined : env.COMMS_HUB_GOOGLE_CLIENT_SECRET,
  };
  const onAuthUrl = (url: string): void => {
    say(`Open this link to connect Google:\n\n${url}\n\nWaiting for you to approve access...\n`);
    if (!getBoolFlag(flags, "no-open")) (opts.openUrl ?? openInBrowser)(url);
  };

  if (useHub) {
    const account = await runHubGoogleAuth({
      target: resolveHubTarget(flags, opts),
      request,
      onAuthUrl,
      signal: opts.signal,
      now: opts.now,
      pollIntervalMs: opts.authPollIntervalMs,
    });
    if (jsonMode) writeJson(io, { ok: true, account });
    else {
      say(`Connected ${account.email}\nScopes:\n${account.scopes.map((s) => `  ${s}\n`).join("")}`);
      if (account.status === "not_loaded") {
        say("Gmail is not running on the hub yet. Enable channels.gmail and restart the hub.\n");
      }
    }
    return 0;
  }

  const result = await runGoogleAuth({
    request, port, envFile, env, onAuthUrl,
    fetchImpl: opts.fetchImpl,
    signal: opts.signal,
    now: opts.now,
  });
  if (jsonMode) writeJson(io, { ok: true, ...result });
  else {
    say(`Connected ${result.email}\nScopes:\n${result.scopes.map((s) => `  ${s}\n`).join("")}`);
    say(`Saved to ${result.credentialsFile}\n`);
    if (result.envFile) say(`Updated ${result.envFile} (${result.envKeys.join(", ")})\n`);
    say(`Restart the hub to load it. The hub must use this file: set COMMS_HUB_GOOGLE_CREDS_FILE if its database is elsewhere.\n`);
  }
  return 0;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export async function runCli(
  argv: readonly string[],
  opts: RunCliOptions = {},
): Promise<number> {
  const io = opts.io ?? defaultIo();
  const now = opts.now ?? (() => Date.now());
  const nextUuid = opts.randomUuid ?? randomUUID;
  let jsonMode = argv.includes("--json");

  try {
    const { command, rest } = findCommand(argv);
    if (!command) {
      if (rest.length > 0) {
        const parsed = parseCommandArgs(rest, {});
        jsonMode = getBoolFlag(parsed.flags, "json");
      }
      io.stdout(getHelpText());
      return 0;
    }
    if (command === "help") {
      io.stdout(getHelpText());
      return 0;
    }

    const commandFlags = COMMAND_FLAGS[command];
    if (!commandFlags) {
      throw new CliUsageError(`Unknown command: ${command}\nRun "comms-hub --help" for usage.`);
    }

    const parsed = parseCommandArgs(rest, commandFlags);
    jsonMode = getBoolFlag(parsed.flags, "json");

    if (getBoolFlag(parsed.flags, "help")) {
      io.stdout(getHelpText());
      return 0;
    }

    const client = createClient(parsed.flags, opts);

    switch (command) {
      case "auth":
        return await runAuthCommand(parsed, opts, io, jsonMode);

      case "channels": {
        const res = await hubRequest<ChannelCatalogResponse>(
          resolveHubTarget(parsed.flags, opts), "GET", "/api/channels/catalog", { signal: opts.signal },
        );
        if (jsonMode) writeJson(io, res);
        else io.stdout(formatChannelCatalog(res));
        return 0;
      }

      case "mcp-config": {
        const requested = getStringFlag(parsed.flags, "client") ?? "claude-code";
        const target = MCP_CONFIG_CLIENTS.find((name) => name === requested);
        if (!target) {
          throw new CliUsageError(`Option --client must be one of: ${MCP_CONFIG_CLIENTS.join(", ")}`);
        }
        const built = buildMcpConfig(target, resolveHubTarget(parsed.flags, opts).baseUrl);
        if (jsonMode) writeJson(io, built.config);
        else {
          // The hint goes to stderr so stdout can be piped straight into a file.
          io.stdout(built.text);
          io.stderr(`${built.hint}\n`);
        }
        return 0;
      }

      case "init": {
        if (parsed.positionals.length) throw new CliUsageError("Usage: comms-hub init [--dir path] [--owner name] [--yes]");
        const files = await initialize(
          getStringFlag(parsed.flags, "dir") ?? ".", getStringFlag(parsed.flags, "owner"),
          Boolean(process.stdin.isTTY && !jsonMode && !getBoolFlag(parsed.flags, "yes") &&
            !getBoolFlag(parsed.flags, "non-interactive")), opts.signal,
        );
        if (jsonMode) writeJson(io, files);
        else io.stdout(`Created ${files.configPath} and ${files.envPath} (0600). All channels and sends are off.\nRun docker compose up --build from the checkout.\n`);
        return 0;
      }

      case "doctor": {
        const { token } = resolveHubTarget(parsed.flags, opts);
        const env = opts.env ?? process.env;
        let health: HubHealthResponse | undefined;
        try {
          const timeout = AbortSignal.timeout(10_000);
          health = await client.health(opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout);
        } catch (error) {
          const { warnings } = diagnostics(env, token);
          const problem = error instanceof CommsHubApiError && [401, 403].includes(error.status)
            ? "Authentication failed. Check COMMS_HUB_TOKEN against the Hub configuration."
            : "Cannot reach the Hub. Check COMMS_HUB_URL and run docker compose ps.";
          if (jsonMode) writeJson(io, { ok: false, error: problem, warnings });
          else io.stderr([problem, ...warnings].join("\n") + "\n");
          return 1;
        }
        const { warnings, configError } = diagnostics(env, token, health);
        const ok = health.ok && !configError;
        if (jsonMode) writeJson(io, { ...health, ok, warnings });
        else {
          io.stdout(formatHealthReport(health, { doctor: true, nowMs: now() }));
          for (const warning of warnings) io.stdout(`- ${warning}\n`);
        }
        return ok ? 0 : 1;
      }

      case "health": {
        const res = await client.health(opts.signal);
        if (jsonMode) writeJson(io, res);
        else io.stdout(formatHealthReport(res, { nowMs: now() }));
        return res.ok ? 0 : 1;
      }

      case "digest": {
        const res = await client.digest({
          hours: parseOptionalIntFlag(parsed.flags, "hours", 1),
          channels: getStringFlag(parsed.flags, "channels"),
          includeGroups: getBoolFlag(parsed.flags, "include-groups") || undefined,
          includeAnswered: getBoolFlag(parsed.flags, "include-answered") || undefined,
          limit: parseOptionalIntFlag(parsed.flags, "limit", 1),
        }, opts.signal);
        if (jsonMode) writeJson(io, res);
        else {
          io.stdout(`Last ${res.windowHours}h · ${res.items.length} conversations · ${res.alerts.length} alerts · ${res.groupCount} groups\n`);
          const stale = Object.entries(res.channels).filter(([, info]) => info.stale).map(([id]) => id);
          if (stale.length) io.stdout(`Stale channels: ${stale.join(", ")}\n`);
          for (const item of [...res.items, ...res.alerts, ...res.groups]) {
            io.stdout(`[${item.channel}/${item.category}] ${item.label} · ${item.sender} · ${formatRelativeAge(item.ts * 1000, now())} · ${item.hubThreadId}\n  ${truncateText(item.text, 160)}\n`);
          }
        }
        return 0;
      }

      case "receipts": {
        const res = await client.listReceipts({
          after: parseOptionalIntFlag(parsed.flags, "since", 0), limit: parseOptionalIntFlag(parsed.flags, "limit", 1),
          channel: getStringFlag(parsed.flags, "channel"),
        }, opts.signal);
        if (jsonMode) writeJson(io, res);
        else {
          for (const receipt of res.receipts) {
            io.stdout(`${receipt.seq}  ${receipt.channel}  ${receipt.threadId}  ${receipt.messageId}  ${formatIso(receipt.receivedAt)}\n`);
          }
          io.stdout(`Next --since ${res.cursor}${res.hasMore ? " (more available)" : ""}\n`);
        }
        return 0;
      }

      case "upload": {
        const [threadId, path] = parsed.positionals;
        if (!threadId || !path || parsed.positionals.length !== 2) throw new CliUsageError("Usage: comms-hub upload <threadId> <filePath> [--mime type]");
        const file = await stat(path);
        if (!file.isFile() || file.size > MAX_MESSAGE_FILE_BYTES) throw new CliUsageError("Expected a regular file up to 25 MiB");
        await client.getThreadMessages(threadId, { limit: 1 }, opts.signal);
        const { attachment } = await client.uploadAttachment({
          name: basename(path), mime: getStringFlag(parsed.flags, "mime") ?? "application/octet-stream",
          bytesBase64: (await readFile(path)).toString("base64"),
        }, opts.signal);
        if (jsonMode) writeJson(io, { threadId, attachment });
        else io.stdout(`Uploaded ${attachment.id}. To prepare it, run comms-hub prepare ${threadId} --attachments ${attachment.id}\n`);
        return 0;
      }

      case "react":
      case "edit":
      case "delete": {
        const [id, value] = parsed.positionals;
        const text = getStringFlag(parsed.flags, "text");
        const expected = command === "delete" || text !== undefined ? 1 : 2;
        if (!id || parsed.positionals.length !== expected || (command !== "delete" && !(text ?? value)?.trim())) {
          throw new CliUsageError(`Usage: comms-hub ${command} <messageId>${command === "edit" ? " --text <text>" : command === "react" ? " <emoji> [--remove]" : ""}`);
        }
        const res = command === "react" ? await client.reactMessage(id, {
          emoji: value!, remove: getBoolFlag(parsed.flags, "remove") || undefined,
        }, opts.signal) : command === "edit" ? await client.editMessage(id, { text: text ?? value! }, opts.signal)
          : await client.deleteMessage(id, opts.signal);
        writeJson(io, res);
        return res.ok ? 0 : 1;
      }

      case "feedback": {
        const [threadId, action] = parsed.positionals;
        const actualAction = normalizeDecisionAction(action);
        if (!threadId || !actualAction || parsed.positionals.length !== 2) {
          throw new CliUsageError(`Usage: comms-hub feedback <threadId> <${DECISION_ACTIONS.join("|")}>`);
        }
        const res = await client.submitDecisionFeedback(threadId, {
          actualAction, source: "cli", note: getStringFlag(parsed.flags, "note"),
        }, opts.signal);
        writeJson(io, res);
        return 0;
      }

      case "recent":
      case "threads": {
        const res = await client.listThreads(
          {
            channel: getStringFlag(parsed.flags, "channel"),
            clientId: getStringFlag(parsed.flags, "client"),
            needsReply: getBoolFlag(parsed.flags, "needs-you") ? true : undefined,
            unreadOnly: getBoolFlag(parsed.flags, "unread") ? true : undefined,
            includeSnoozed: getBoolFlag(parsed.flags, "include-snoozed") ? true : undefined,
            cursor: getStringFlag(parsed.flags, "cursor"),
            limit: parseOptionalIntFlag(parsed.flags, "limit", 1),
          },
          opts.signal,
        );
        if (jsonMode) {
          writeJson(io, res);
        } else {
          io.stdout(formatThreadsReport(res, now()));
        }
        return 0;
      }

      case "read": {
        const threadId = parsed.positionals[0];
        if (!threadId) {
          throw new CliUsageError("Usage: comms-hub read <threadId> [--limit N] [--before <c>]");
        }
        const res = await client.getThreadMessages(
          threadId,
          {
            limit: parseOptionalIntFlag(parsed.flags, "limit", 1),
            before: getStringFlag(parsed.flags, "before"),
          },
          opts.signal,
        );
        if (jsonMode) {
          writeJson(io, res);
        } else {
          io.stdout(formatThreadReadReport(res, now()));
        }
        return 0;
      }

      case "find":
      case "search": {
        const query = parsed.positionals.join(" ").trim();
        if (!query) {
          throw new CliUsageError(
            "Usage: comms-hub search <query> [--channel <ch>] [--client <id>] [--limit N]",
          );
        }
        const res = await client.search(
          {
            q: query,
            channel: getStringFlag(parsed.flags, "channel"),
            clientId: getStringFlag(parsed.flags, "client"),
            limit: parseOptionalIntFlag(parsed.flags, "limit", 1),
          },
          opts.signal,
        );
        if (jsonMode) {
          writeJson(io, res);
        } else {
          io.stdout(formatSearchReport(res, now()));
        }
        return 0;
      }

      case "profiles": {
        const res = await client.listProfiles(opts.signal);
        if (jsonMode) writeJson(io, res);
        else for (const p of res.profiles) io.stdout(`${p.id}  ${p.name}${p.isDefault ? " (default)" : ""}  ${p.description ?? ""}\n`);
        return 0;
      }

      case "rewrite": {
        const threadId = parsed.positionals[0];
        const text = getStringFlag(parsed.flags, "text");
        if (!threadId || !text) throw new CliUsageError("Expected rewrite <threadId> --text <draft>");
        const res = await client.rewriteMessage({
          threadId, text, profileId: getStringFlag(parsed.flags, "profile"),
          instruction: getStringFlag(parsed.flags, "instruction"),
        }, opts.signal);
        if (jsonMode) writeJson(io, res);
        else {
          io.stdout(res.rewrittenText + "\n");
          for (const f of res.styleFindings) io.stdout(`[${f.severity}] ${f.message}\n`);
        }
        return res.ok ? 0 : 1;
      }

      case "action": {
        const [threadId, name] = parsed.positionals;
        const action = THREAD_ACTIONS.find(a => a === name);
        if (!threadId || !action) throw new CliUsageError(`Expected action <threadId> <${THREAD_ACTIONS.join("|")}>`);
        const res = await client.performThreadAction(threadId, {
          action, label: getStringFlag(parsed.flags, "label"), subject: getStringFlag(parsed.flags, "subject"),
          text: getStringFlag(parsed.flags, "text"), replyToId: getStringFlag(parsed.flags, "reply-to"),
          to: getStringFlag(parsed.flags, "to")?.split(",").map(s => s.trim()),
        }, opts.signal);
        writeJson(io, res);
        return res.ok ? 0 : 1;
      }

      case "prepare": {
        const threadId = parsed.positionals[0];
        if (!threadId) {
          throw new CliUsageError(
            'Usage: comms-hub prepare <threadId> --text "..." [--since <msgId>] [--subject "..."] [--voice-clone]',
          );
        }
        const text = getStringFlag(parsed.flags, "text") ?? "";
        const attachmentIds = getStringFlag(parsed.flags, "attachments")?.split(",").map(id => id.trim()).filter(Boolean);
        if (!text.trim() && !attachmentIds?.length) {
          throw new CliUsageError('Option --text "..." is required for prepare without attachments');
        }
        const ccRaw = getStringFlag(parsed.flags, "cc");
        const cc = ccRaw
          ? ccRaw
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;

        const res = await client.prepareMessage(
          {
            threadId,
            text,
            attachmentIds,
            sinceMessageId: getStringFlag(parsed.flags, "since"),
            subject: getStringFlag(parsed.flags, "subject"),
            replyToId: getStringFlag(parsed.flags, "reply-to"),
            cc,
            kind: getBoolFlag(parsed.flags, "voice") ? "voice" : undefined,
            expressive: getBoolFlag(parsed.flags, "expressive") || undefined,
            voicePreset: getStringFlag(parsed.flags, "voice-preset"),
            profileId: getStringFlag(parsed.flags, "profile"),
            replyMode: getStringFlag(parsed.flags, "reply-mode") as ReplyMode | undefined,
            excludeRecipients: getStringFlag(parsed.flags, "exclude-recipients")?.split(",").map(s => s.trim()),
            voiceClone: getBoolFlag(parsed.flags, "voice-clone") ? true : undefined,
            source: getStringFlag(parsed.flags, "source") ?? "cli",
          },
          opts.signal,
        );
        if (jsonMode) {
          writeJson(io, res);
        } else {
          io.stdout(formatPrepareReport(res));
        }
        return 0;
      }

      case "send": {
        const draftId = parsed.positionals[0];
        if (!draftId) {
          throw new CliUsageError(
            'Usage: comms-hub send <draftId> --hash <textHash> [--request-id <uuid>] [--money-ok] [--dev-ok] [--resend-ok] [--race-ok] [--override-reason "..."] [--typed-yes "..."] [--new-chat-to <address>]',
          );
        }
        const textHash = getStringFlag(parsed.flags, "hash");
        if (!textHash || textHash.trim() === "") {
          throw new CliUsageError("Option --hash <textHash> is required for send");
        }
        const explicitRequestId = getStringFlag(parsed.flags, "request-id");
        const clientRequestId = explicitRequestId ?? nextUuid();
        if (!UUID_RE.test(clientRequestId)) {
          throw new CliUsageError(
            `Option --request-id must be a valid UUID (got "${clientRequestId}")`,
          );
        }

        const confirmations: {
          moneyOk?: boolean;
          devOk?: boolean;
          resendOk?: boolean;
          raceOk?: boolean;
          overrideReason?: string;
          typedYes?: string;
          newChatTo?: string;
        } = {};
        if (getBoolFlag(parsed.flags, "money-ok")) confirmations.moneyOk = true;
        if (getBoolFlag(parsed.flags, "dev-ok")) confirmations.devOk = true;
        if (getBoolFlag(parsed.flags, "resend-ok")) confirmations.resendOk = true;
        if (getBoolFlag(parsed.flags, "race-ok")) confirmations.raceOk = true;
        const overrideReason = getStringFlag(parsed.flags, "override-reason");
        if (overrideReason !== undefined) confirmations.overrideReason = overrideReason;
        const typedYes = getStringFlag(parsed.flags, "typed-yes");
        if (typedYes !== undefined) confirmations.typedYes = typedYes;
        const newChatTo = getStringFlag(parsed.flags, "new-chat-to");
        if (newChatTo !== undefined) confirmations.newChatTo = newChatTo;

        const hasConfirmations = Object.keys(confirmations).length > 0;
        const approvals: GateApprovals | undefined = hasConfirmations ? confirmations : undefined;

        const res = await client.sendMessage(
          {
            draftId,
            textHash,
            clientRequestId,
            audioSha256: getStringFlag(parsed.flags, "audio-sha256"),
            threadHeadSeq: parseOptionalIntFlag(parsed.flags, "thread-head-seq", 0),
            overrideStyleReason: getStringFlag(parsed.flags, "override-style-reason"),
            ...(approvals ? { confirmations: approvals } : {}),
          },
          opts.signal,
        );
        if (jsonMode) {
          writeJson(io, res);
        } else {
          io.stdout(formatSendReport(res));
        }
        return 0;
      }

      case "mark-read": {
        const threadId = parsed.positionals[0];
        if (!threadId) {
          throw new CliUsageError("Usage: comms-hub mark-read <threadId>");
        }
        const res = await client.markRead(threadId, opts.signal);
        if (jsonMode) {
          writeJson(io, res);
        } else {
          io.stdout(`Marked read: ${res.thread.title} (${res.thread.id})\n`);
        }
        return 0;
      }

      case "watch": {
        const since = parseOptionalIntFlag(parsed.flags, "since", 0);
        try {
          for await (const ev of client.subscribeEvents({ since, signal: opts.signal })) {
            if (jsonMode) {
              io.stdout(`${JSON.stringify(ev)}\n`);
            } else {
              io.stdout(`${formatEventLine(ev)}\n`);
            }
          }
        } catch (err) {
          if (opts.signal?.aborted || isAbortError(err)) {
            return 0;
          }
          throw err;
        }
        return 0;
      }

      case "mcp": {
        if (!io.stdin) {
          throw new CliUsageError("MCP server requires a readable stdin stream");
        }
        await runStdioMcpServer({
          client,
          input: io.stdin,
          output: io.stdout,
          signal: opts.signal,
        });
        return 0;
      }

      default:
        throw new CliUsageError(`Unknown command: ${command}`);
    }
  } catch (err) {
    if (err instanceof CliUsageError) {
      if (jsonMode) {
        io.stderr(`${JSON.stringify({ code: "usage_error", error: err.message })}\n`);
      } else {
        io.stderr(`Error: ${err.message}\n`);
      }
      return 2;
    }
    if (err instanceof CommsHubApiError) {
      if (jsonMode) {
        io.stderr(
          `${JSON.stringify({ code: err.code, status: err.status, error: err.message })}\n`,
        );
      } else {
        io.stderr(`API Error (${err.status} ${err.code}): ${err.message}\n`);
      }
      return 1;
    }
    const message = err instanceof Error ? err.message : String(err);
    if (jsonMode) {
      io.stderr(`${JSON.stringify({ code: "cli_error", error: message })}\n`);
    } else {
      io.stderr(`Error: ${message}\n`);
    }
    return 1;
  }
}
