import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  MSGSCHEMA_VERSION,
  type AdapterHealth,
  type AdapterManifest,
  type AdapterSendRequest,
  type AdapterSendResult,
  type AdapterStatus,
  type BackfillOptions,
  type ChannelAdapter,
  type CommsAttachment,
  type CommsMessage,
  type FullReadEnvelope,
  type HistoryOptions,
  type InboundEvent,
  type InboundThreadUpsert,
} from "@comms-hub/contracts";
import {
  assertAdapterCapabilities,
  createHealthSnapshot,
} from "@comms-hub/adapter-sdk";

const execFileAsync = promisify(execFile);

export const UPWORK_MANIFEST: AdapterManifest = {
  id: "upwork",
  displayName: "Upwork",
  hostAffinity: "cloud",
  version: "0.1.0",
  capabilities: {
    reply: true,
    react: false,
    edit: false,
    delete: false,
    markRead: false,
    attachments: true,
    voiceNotes: false,
    subject: false,
    threads: true,
    realtime: false,
    groupSend: true,
  },
};

export interface UpworkAttachmentRecord {
  readonly id?: string | null;
  readonly file_id?: string | null;
  readonly uid?: string | null;
  readonly name?: string | null;
  readonly file_name?: string | null;
  readonly mime?: string | null;
  readonly mimeType?: string | null;
  readonly contentType?: string | null;
  readonly size?: number | null;
  readonly url?: string | null;
}

export interface UpworkStoryRecord {
  readonly id: string;
  readonly message?: string | null;
  readonly createdDateTime?: string | null;
  readonly createdAt?: number | null;
  readonly from?: string | null;
  readonly fromId?: string | null;
  readonly from_self?: boolean | null;
  readonly from_my_organization?: boolean | null;
  readonly from_organization?: string | null;
  readonly from_org_type?: string | null;
  readonly from_side?: string | null;
  readonly on_behalf_of?: string | null;
  readonly attachments?: readonly UpworkAttachmentRecord[] | null;
  readonly deleted?: boolean | null;
}

export interface UpworkParticipantRecord {
  readonly id?: string | null;
  readonly name?: string | null;
}

export interface UpworkRoomRecord {
  readonly id: string;
  readonly roomName?: string | null;
  readonly topic?: string | null;
  readonly roomType?: string | null;
  readonly contractStatus?: string | null;
  readonly contractId?: string | null;
  readonly clientName?: string | null;
  readonly clientId?: string | null;
  readonly organizationName?: string | null;
  readonly numUnread?: number | null;
  readonly lastActivity?: number | string | null;
  readonly awaiting_reply_from?: string | null;
  readonly last_message_from_self?: boolean | null;
  readonly participants?: readonly UpworkParticipantRecord[] | null;
  readonly latestStory?: UpworkStoryRecord | null;
}

export interface UpworkListRoomsOptions {
  readonly limit?: number;
  readonly cursor?: string | null;
  readonly unreadOnly?: boolean;
  readonly roomType?: string;
}

export interface UpworkListRoomsResult {
  readonly rooms: readonly UpworkRoomRecord[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

export interface UpworkListMessagesOptions {
  readonly roomId: string;
  readonly cursor?: string | null;
  readonly limit?: number;
}

export interface UpworkListMessagesResult {
  readonly stories: readonly UpworkStoryRecord[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly room?: UpworkRoomRecord | null;
}

export interface UpworkSendMessageInput {
  readonly roomId: string;
  readonly message: string;
  readonly attachments?: readonly {
    readonly file_id: string;
    readonly file_name: string;
  }[];
  readonly clientRequestId: string;
}

export interface UpworkSendMessageResult {
  readonly storyId: string;
  readonly createdDateTime?: string | null;
  readonly ts?: number;
}

export interface UpworkHealthCheckResult {
  readonly ok: boolean;
  readonly error?: string | null;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface UpworkTransport {
  readonly name: string;
  healthCheck?(): Promise<UpworkHealthCheckResult>;
  listRooms(opts?: UpworkListRoomsOptions): Promise<UpworkListRoomsResult>;
  listMessages(opts: UpworkListMessagesOptions): Promise<UpworkListMessagesResult>;
  sendMessage(input: UpworkSendMessageInput): Promise<UpworkSendMessageResult>;
}

export class UpworkTransportError extends Error {
  readonly code: number;

  constructor(message: string, code = 4) {
    super(message);
    this.name = "UpworkTransportError";
    this.code = code;
  }
}

export class UpworkAuthError extends UpworkTransportError {
  constructor(message: string, code = 3) {
    super(message, code);
    this.name = "UpworkAuthError";
  }
}

export class UpworkPreSendError extends UpworkTransportError {
  constructor(message: string, code = 2) {
    super(message, code);
    this.name = "UpworkPreSendError";
  }
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: {
    readonly timeout?: number;
    readonly maxBuffer?: number;
    readonly env?: NodeJS.ProcessEnv;
  },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface McpBridgeUpworkTransportConfig {
  readonly bridgeCommand?: string;
  readonly bridgeArgs?: readonly string[];
  readonly serverName?: string;
  readonly readTool?: string;
  readonly sendTool?: string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly execFileImpl?: ExecFileFn;
}

const UNTRUSTED_FENCE_RE = /<\/?untrusted_participant_content>/g;

export function stripUpworkFences(raw: string | null | undefined, keepLines = false): string {
  const cleaned = String(raw ?? "").replace(UNTRUSTED_FENCE_RE, "").trim();
  if (keepLines) {
    return cleaned
      .split(/\r?\n/)
      .map((line) => line.replace(/[ \t]+$/g, ""))
      .join("\n")
      .trim();
  }
  return cleaned.replace(/\s+/g, " ").trim();
}

export function parseUpworkTimestamp(
  isoOrEpoch: string | number | null | undefined,
): number {
  if (typeof isoOrEpoch === "number" && Number.isFinite(isoOrEpoch) && isoOrEpoch > 0) {
    return isoOrEpoch < 1_000_000_000_000 ? Math.round(isoOrEpoch * 1000) : Math.round(isoOrEpoch);
  }
  if (typeof isoOrEpoch !== "string") return 0;
  const trimmed = isoOrEpoch.trim();
  if (!trimmed) return 0;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    return num < 1_000_000_000_000 ? Math.round(num * 1000) : Math.round(num);
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseJsonFromBridgeOutput(stdout: string): Record<string, unknown> {
  const start = stdout.indexOf("{");
  if (start < 0) {
    throw new UpworkTransportError(
      "Upwork bridge output did not contain JSON",
    );
  }
  const slice = stdout.slice(start).trim();
  try {
    const parsed = JSON.parse(slice) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const lastBrace = slice.lastIndexOf("}");
    if (lastBrace > 0) {
      const candidate = slice.slice(0, lastBrace + 1);
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    }
  }
  throw new UpworkTransportError(
    "Upwork bridge returned invalid JSON",
  );
}

function readNextCursor(payload: Record<string, unknown>): string | null {
  const snake = payload.next_cursor;
  if (typeof snake === "string" && snake.length > 0) return snake;
  const camel = payload.nextCursor;
  if (typeof camel === "string" && camel.length > 0) return camel;
  return null;
}

function extractStoriesFromBridgePayload(data: Record<string, unknown>): UpworkStoryRecord[] {
  const roomStories = data.roomStories as Record<string, unknown> | undefined;
  if (roomStories && Array.isArray(roomStories.edges)) {
    const stories: UpworkStoryRecord[] = [];
    for (const edge of roomStories.edges) {
      if (edge && typeof edge === "object") {
        const node = (edge as Record<string, unknown>).node;
        if (node && typeof node === "object" && typeof (node as Record<string, unknown>).id === "string") {
          stories.push(node as UpworkStoryRecord);
        }
      }
    }
    return stories;
  }
  if (Array.isArray(data.stories)) {
    return data.stories.filter(
      (s): s is UpworkStoryRecord =>
        Boolean(s) && typeof s === "object" && typeof (s as Record<string, unknown>).id === "string",
    );
  }
  if (Array.isArray(data.messages)) {
    return data.messages.filter(
      (s): s is UpworkStoryRecord =>
        Boolean(s) && typeof s === "object" && typeof (s as Record<string, unknown>).id === "string",
    );
  }
  return [];
}

/**
 * Default Upwork transport invoking `mcp-bridge upwork ...` via `execFile`
 * with an argument array (no shell interpolation, zero shell injection).
 */
export class McpBridgeUpworkTransport implements UpworkTransport {
  readonly name = "mcp-bridge";

  private readonly bridgeCommand: string;
  private readonly bridgeArgs: readonly string[];
  private readonly serverName: string;
  private readonly readTool: string;
  private readonly sendTool: string;
  private readonly timeoutMs: number;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly execFileImpl: ExecFileFn;

  constructor(config: McpBridgeUpworkTransportConfig = {}) {
    this.bridgeCommand = config.bridgeCommand ?? "mcp-bridge";
    this.bridgeArgs = config.bridgeArgs ?? [];
    this.serverName = config.serverName ?? "upwork";
    this.readTool = config.readTool ?? "upwork--get-messages";
    this.sendTool = config.sendTool ?? "upwork--send-message";
    this.timeoutMs = config.timeoutMs ?? 150_000;
    this.env = config.env;
    this.execFileImpl =
      config.execFileImpl ??
      ((file, args, options) => execFileAsync(file, [...args], { ...options, encoding: "utf8" }));
  }

  private async runBridge(args: readonly string[], isSend = false): Promise<Record<string, unknown>> {
    const fullArgs = [...this.bridgeArgs, ...args];
    try {
      const { stdout } = await this.execFileImpl(this.bridgeCommand, fullArgs, {
        timeout: this.timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: this.env,
      });
      return parseJsonFromBridgeOutput(stdout);
    } catch (err) {
      if (err instanceof UpworkTransportError) {
        throw err;
      }
      const execErr = err as { code?: number | string };
      if (execErr.code === 3) {
        throw new UpworkAuthError("Upwork login session expired (exit 3)", 3);
      }
      if (isSend && (execErr.code === 2 || execErr.code === 7)) {
        throw new UpworkPreSendError(
          `Upwork bridge refused send before dispatch (exit ${execErr.code})`,
          execErr.code,
        );
      }
      const numericCode = typeof execErr.code === "number" ? execErr.code : 4;
      throw new UpworkTransportError(
        `mcp-bridge failed with code ${numericCode}`,
        numericCode,
      );
    }
  }

  async healthCheck(): Promise<UpworkHealthCheckResult> {
    try {
      await this.listRooms({ limit: 1 });
      return { ok: true, details: { transport: this.name, command: this.bridgeCommand } };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        details: { transport: this.name, command: this.bridgeCommand },
      };
    }
  }

  async listRooms(opts: UpworkListRoomsOptions = {}): Promise<UpworkListRoomsResult> {
    const params: Record<string, unknown> = {
      limit: Math.max(1, Math.min(100, opts.limit ?? 50)),
    };
    if (opts.unreadOnly) {
      params.unread_only = true;
    }
    if (opts.roomType && opts.roomType !== "ALL") {
      params.room_type = opts.roomType;
    }
    if (opts.cursor) {
      params.cursor = opts.cursor;
    }
    const payload = await this.runBridge([
      this.serverName,
      this.readTool,
      "--action",
      "list_rooms",
      "--params",
      JSON.stringify(params),
    ]);
    const data = payload.data as Record<string, unknown> | undefined;
    if (!data || !Array.isArray(data.rooms)) {
      throw new UpworkTransportError("Upwork bridge list_rooms response missing data.rooms");
    }
    const rooms = data.rooms.filter(
      (r): r is UpworkRoomRecord =>
        Boolean(r) && typeof r === "object" && typeof (r as Record<string, unknown>).id === "string",
    );
    return {
      rooms,
      hasMore: Boolean(payload.hasMore),
      nextCursor: readNextCursor(payload),
    };
  }

  async listMessages(opts: UpworkListMessagesOptions): Promise<UpworkListMessagesResult> {
    // WARNING: Upwork MCP list_messages returns HTTP 400 when limit is passed, so omit it.
    const params: Record<string, unknown> = {
      room_id: opts.roomId,
    };
    if (opts.cursor) {
      params.cursor = opts.cursor;
    }
    const payload = await this.runBridge([
      this.serverName,
      this.readTool,
      "--action",
      "list_messages",
      "--params",
      JSON.stringify(params),
    ]);
    const data = payload.data as Record<string, unknown> | undefined;
    if (!data) {
      throw new UpworkTransportError(
        `Upwork bridge list_messages response missing data for ${opts.roomId}`,
      );
    }
    return {
      stories: extractStoriesFromBridgePayload(data),
      hasMore: Boolean(payload.hasMore),
      nextCursor: readNextCursor(payload),
      room:
        data.room && typeof data.room === "object"
          ? (data.room as UpworkRoomRecord)
          : null,
    };
  }

  async sendMessage(input: UpworkSendMessageInput): Promise<UpworkSendMessageResult> {
    const params: Record<string, unknown> = {
      room_id: input.roomId,
      message: input.message,
    };
    if (input.attachments && input.attachments.length > 0) {
      params.attachments = input.attachments;
    }
    const payload = await this.runBridge(
      [
        this.serverName,
        this.sendTool,
        "--action",
        "send",
        "--params",
        JSON.stringify(params),
      ],
      true,
    );
    const data = (payload.data as Record<string, unknown> | undefined) ?? payload;
    const storyId =
      (typeof data.storyId === "string" && data.storyId) ||
      (typeof data.id === "string" && data.id) ||
      (typeof payload.storyId === "string" && payload.storyId) ||
      (typeof payload.id === "string" && payload.id) ||
      `story_${input.clientRequestId}`;
    const createdDateTime =
      typeof data.createdDateTime === "string" ? data.createdDateTime : null;
    return {
      storyId,
      createdDateTime,
      ts: createdDateTime ? parseUpworkTimestamp(createdDateTime) : undefined,
    };
  }
}

const DIRECT_UPWORK_NOT_REACHED_RE =
  /cannot use MCP server at \S+: (ConnectTimeout|ConnectError|Connection refused|.*nodename nor servname|.*Name or service not known)/;
const DIRECT_UPWORK_REFUSED_RE = /^Error: .*\(trace_id: [0-9a-f]+\)/m;
const UPWORK_STORY_ID_RE = /story_[0-9a-f]{16,}/;
const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
];
const SPAWN_PRE_SEND_CODES = new Set(["ENOENT", "EACCES", "ENOTDIR", "EISDIR"]);

function stripProxyEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...(base ?? process.env) };
  for (const key of PROXY_ENV_KEYS) {
    delete out[key];
  }
  return out;
}

function isStaleMcp2CliList(code: number | string | undefined, out: string, tool: string): boolean {
  return code === 2 && out.includes(`invalid choice: '${tool}'`);
}

function sanitizeDirectError(text: string, secretValue: string): string {
  const scrubbed = secretValue ? text.split(secretValue).join("[REDACTED]") : text;
  const line = scrubbed.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" | ");
  return line.slice(0, 300) || "Upwork send failed";
}

export interface DirectMcpUpworkSendTransportConfig {
  readonly readTransport?: UpworkTransport;
  readonly mcp2cliCommand?: string;
  readonly pythonCommand?: string;
  readonly headersScript?: string;
  readonly authHeader?: readonly [string, string];
  readonly getAuthHeader?: () => Promise<readonly [string, string]>;
  readonly serverName?: string;
  readonly mcpUrl?: string;
  readonly sendTool?: string;
  readonly orgUid?: string;
  readonly cacheTtlSec?: number;
  readonly headerTimeoutMs?: number;
  readonly sendTimeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly execFileImpl?: ExecFileFn;
}

export class DirectMcpUpworkSendTransport implements UpworkTransport {
  readonly name = "mcp2cli-direct";

  private readonly readTransport: UpworkTransport;
  private readonly mcp2cliCommand: string;
  private readonly pythonCommand: string;
  private readonly headersScript?: string;
  private readonly authHeader?: readonly [string, string];
  private readonly getAuthHeader?: () => Promise<readonly [string, string]>;
  private readonly serverName: string;
  private readonly mcpUrl: string;
  private readonly sendTool: string;
  private readonly orgUid?: string;
  private readonly cacheTtlSec: number;
  private readonly headerTimeoutMs: number;
  private readonly sendTimeoutMs: number;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly execFileImpl: ExecFileFn;

  constructor(config: DirectMcpUpworkSendTransportConfig = {}) {
    this.mcp2cliCommand = config.mcp2cliCommand ?? "mcp2cli";
    this.pythonCommand = config.pythonCommand ?? "python3";
    this.headersScript = config.headersScript;
    this.authHeader = config.authHeader;
    this.getAuthHeader = config.getAuthHeader;
    this.serverName = config.serverName ?? "upwork";
    this.mcpUrl = config.mcpUrl ?? "https://mcp.upwork.com/mcp";
    this.sendTool = config.sendTool ?? "upwork--send-message";
    this.orgUid = config.orgUid;
    this.cacheTtlSec = config.cacheTtlSec ?? 86_400;
    this.headerTimeoutMs = config.headerTimeoutMs ?? 20_000;
    this.sendTimeoutMs = config.sendTimeoutMs ?? 120_000;
    this.env = config.env;
    this.execFileImpl =
      config.execFileImpl ??
      ((file, args, options) => execFileAsync(file, [...args], { ...options, encoding: "utf8" }));
    this.readTransport =
      config.readTransport ??
      new McpBridgeUpworkTransport({
        serverName: this.serverName,
        env: this.env,
        execFileImpl: this.execFileImpl,
      });
  }

  healthCheck(): Promise<UpworkHealthCheckResult> {
    if (this.readTransport.healthCheck) {
      return this.readTransport.healthCheck();
    }
    return Promise.resolve({ ok: true, details: { transport: this.name } });
  }

  listRooms(opts?: UpworkListRoomsOptions): Promise<UpworkListRoomsResult> {
    return this.readTransport.listRooms(opts);
  }

  listMessages(opts: UpworkListMessagesOptions): Promise<UpworkListMessagesResult> {
    return this.readTransport.listMessages(opts);
  }

  private async resolveAuthHeader(): Promise<readonly [string, string]> {
    if (this.getAuthHeader) {
      return this.getAuthHeader();
    }
    if (this.authHeader) {
      return this.authHeader;
    }
    if (!this.headersScript) {
      throw new UpworkAuthError(
        "Upwork direct send requires headersScript, authHeader, or getAuthHeader",
        3,
      );
    }
    const env: NodeJS.ProcessEnv = {
      ...stripProxyEnv(this.env),
      CLAUDE_CODE_MCP_SERVER_NAME: this.serverName,
      CLAUDE_CODE_MCP_SERVER_URL: this.mcpUrl,
    };
    let stdout: string;
    try {
      const res = await this.execFileImpl(this.pythonCommand, [this.headersScript], {
        timeout: this.headerTimeoutMs,
        maxBuffer: 1024 * 1024,
        env,
      });
      stdout = res.stdout;
    } catch (err) {
      const execErr = err as { stderr?: string; code?: number | string; message?: string };
      const detail =
        (typeof execErr.stderr === "string" && execErr.stderr.trim().split(/\r?\n/).pop()) ||
        (execErr.code !== undefined ? `exit ${String(execErr.code)}` : execErr.message) ||
        "auth helper failed";
      throw new UpworkAuthError(`Upwork login helper failed: ${detail.slice(0, 200)}`, 3);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new UpworkAuthError("Upwork login helper returned invalid JSON", 3);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new UpworkAuthError("Upwork login helper returned no headers", 3);
    }
    const entries = Object.entries(parsed as Record<string, unknown>);
    const first = entries[0];
    if (!first || typeof first[1] !== "string" || !first[1].trim()) {
      throw new UpworkAuthError("Upwork login helper returned empty Authorization header", 3);
    }
    return [first[0], first[1]];
  }

  private buildMcp2CliArgs(
    headerName: string,
    paramsJson: string,
    refresh: boolean,
  ): readonly string[] {
    const args: string[] = [
      "--mcp",
      this.mcpUrl,
      "--auth-header",
      `${headerName}:env:MCPB_AUTH`,
      "--transport",
      "streamable",
      "--cache-key",
      `mcpb-${this.serverName}`,
      "--cache-ttl",
      String(this.cacheTtlSec),
    ];
    if (refresh) {
      args.push("--refresh");
    }
    args.push(this.sendTool, "--action", "send");
    if (this.orgUid) {
      args.push("--org-uid", this.orgUid);
    }
    args.push("--params", paramsJson);
    return args;
  }

  async sendMessage(input: UpworkSendMessageInput): Promise<UpworkSendMessageResult> {
    const [headerName, headerValue] = await this.resolveAuthHeader();
    const params: Record<string, unknown> = {
      room_id: input.roomId,
      message: input.message,
    };
    if (input.attachments && input.attachments.length > 0) {
      params.attachments = input.attachments;
    }
    const paramsJson = JSON.stringify(params);
    const callEnv: NodeJS.ProcessEnv = {
      ...stripProxyEnv(this.env),
      MCPB_AUTH: headerValue,
    };

    const invoke = async (refresh: boolean): Promise<{ stdout: string; stderr: string }> =>
      this.execFileImpl(
        this.mcp2cliCommand,
        this.buildMcp2CliArgs(headerName, paramsJson, refresh),
        {
          timeout: this.sendTimeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          env: callEnv,
        },
      );

    let stdout = "";
    try {
      const res = await invoke(false);
      stdout = res.stdout;
    } catch (firstErr) {
      const e1 = firstErr as {
        code?: number | string;
        killed?: boolean;
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      const out1 = `${e1.stdout ?? ""}${e1.stderr ?? ""}`;
      let finalErr = e1;
      let finalOut = out1;

      if (isStaleMcp2CliList(e1.code, out1, this.sendTool)) {
        try {
          const retryRes = await invoke(true);
          stdout = retryRes.stdout;
          finalErr = undefined as never;
        } catch (retryErr) {
          const e2 = retryErr as {
            code?: number | string;
            killed?: boolean;
            stdout?: string;
            stderr?: string;
            message?: string;
          };
          finalErr = e2;
          finalOut = `${e2.stdout ?? ""}${e2.stderr ?? ""}`;
        }
      }

      if (finalErr) {
        if (typeof finalErr.code === "string" && SPAWN_PRE_SEND_CODES.has(finalErr.code)) {
          throw new UpworkPreSendError(
            `mcp2cli could not start (${finalErr.code})`,
            2,
          );
        }
        const detail = sanitizeDirectError(finalOut || finalErr.message || "", headerValue);
        if (
          !finalErr.killed &&
          (DIRECT_UPWORK_NOT_REACHED_RE.test(finalOut) ||
            DIRECT_UPWORK_REFUSED_RE.test(finalOut) ||
            (finalErr.code === 2 &&
              (finalOut.includes("usage:") ||
                isStaleMcp2CliList(finalErr.code, finalOut, this.sendTool))))
        ) {
          throw new UpworkPreSendError(`Upwork refused send: ${detail}`, 2);
        }
        throw new UpworkTransportError(
          `Uncertain Upwork send outcome: ${detail}`,
          typeof finalErr.code === "number" ? finalErr.code : 5,
        );
      }
    }

    if (!stdout.trim()) {
      throw new UpworkTransportError("Uncertain Upwork send outcome: empty response", 5);
    }

    let payload: Record<string, unknown>;
    try {
      payload = parseJsonFromBridgeOutput(stdout);
    } catch {
      const match = UPWORK_STORY_ID_RE.exec(stdout);
      return {
        storyId: match?.[0] ?? `story_${input.clientRequestId}`,
        createdDateTime: null,
      };
    }

    const data = (payload.data as Record<string, unknown> | undefined) ?? payload;
    const matchedStory = UPWORK_STORY_ID_RE.exec(stdout)?.[0];
    const storyId =
      (typeof data.storyId === "string" && data.storyId) ||
      (typeof data.id === "string" && data.id) ||
      (typeof payload.storyId === "string" && payload.storyId) ||
      (typeof payload.id === "string" && payload.id) ||
      matchedStory ||
      `story_${input.clientRequestId}`;
    const createdDateTime =
      typeof data.createdDateTime === "string" ? data.createdDateTime : null;
    return {
      storyId,
      createdDateTime,
      ts: createdDateTime ? parseUpworkTimestamp(createdDateTime) : undefined,
    };
  }
}

export interface HttpUpworkTransportConfig {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Optional HTTP API transport for Upwork bridge/proxy deployments.
 */
export class HttpUpworkTransport implements UpworkTransport {
  readonly name = "http";

  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly extraHeaders: Readonly<Record<string, string>>;
  private readonly fetchImpl: typeof fetch;

  constructor(config: HttpUpworkTransportConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.extraHeaders = config.headers ?? {};
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
  }

  private async requestJson<T>(
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...this.extraHeaders,
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    let body: string | undefined;
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.body);
    }
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init.method ?? "GET",
      headers,
      body,
    });
    const text = await res.text();
    if (res.status === 401 || res.status === 403) {
      throw new UpworkAuthError(
        `Upwork HTTP API auth failed (HTTP ${res.status}): ${text.slice(0, 200)}`,
        res.status,
      );
    }
    if (!res.ok) {
      throw new UpworkTransportError(
        `Upwork HTTP API error (HTTP ${res.status} on ${path}): ${text.slice(0, 200)}`,
        res.status,
      );
    }
    return (text.trim() ? JSON.parse(text) : {}) as T;
  }

  async healthCheck(): Promise<UpworkHealthCheckResult> {
    try {
      await this.requestJson<Record<string, unknown>>("/health");
      return { ok: true, details: { transport: this.name, baseUrl: this.baseUrl } };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        details: { transport: this.name, baseUrl: this.baseUrl },
      };
    }
  }

  async listRooms(opts: UpworkListRoomsOptions = {}): Promise<UpworkListRoomsResult> {
    const qs = new URLSearchParams();
    if (opts.limit) qs.set("limit", String(opts.limit));
    if (opts.cursor) qs.set("cursor", opts.cursor);
    if (opts.unreadOnly) qs.set("unread_only", "true");
    if (opts.roomType && opts.roomType !== "ALL") qs.set("room_type", opts.roomType);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const resp = await this.requestJson<Record<string, unknown>>(`/rooms${suffix}`);
    const rooms = Array.isArray(resp.rooms) ? (resp.rooms as UpworkRoomRecord[]) : [];
    return {
      rooms,
      hasMore: Boolean(resp.hasMore),
      nextCursor: readNextCursor(resp),
    };
  }

  async listMessages(opts: UpworkListMessagesOptions): Promise<UpworkListMessagesResult> {
    const qs = new URLSearchParams();
    if (opts.cursor) qs.set("cursor", opts.cursor);
    if (opts.limit) qs.set("limit", String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const resp = await this.requestJson<Record<string, unknown>>(
      `/rooms/${encodeURIComponent(opts.roomId)}/messages${suffix}`,
    );
    const stories = Array.isArray(resp.stories)
      ? (resp.stories as UpworkStoryRecord[])
      : extractStoriesFromBridgePayload(resp);
    return {
      stories,
      hasMore: Boolean(resp.hasMore),
      nextCursor: readNextCursor(resp),
      room:
        resp.room && typeof resp.room === "object"
          ? (resp.room as UpworkRoomRecord)
          : null,
    };
  }

  async sendMessage(input: UpworkSendMessageInput): Promise<UpworkSendMessageResult> {
    const resp = await this.requestJson<Record<string, unknown>>(
      `/rooms/${encodeURIComponent(input.roomId)}/messages`,
      {
        method: "POST",
        body: {
          message: input.message,
          attachments: input.attachments,
          clientRequestId: input.clientRequestId,
        },
      },
    );
    const storyId =
      (typeof resp.storyId === "string" && resp.storyId) ||
      (typeof resp.id === "string" && resp.id) ||
      `story_${input.clientRequestId}`;
    const createdDateTime =
      typeof resp.createdDateTime === "string" ? resp.createdDateTime : null;
    return {
      storyId,
      createdDateTime,
      ts: createdDateTime ? parseUpworkTimestamp(createdDateTime) : undefined,
    };
  }
}

export interface UpworkAdapterConfig {
  readonly accountId?: string;
  readonly allowSends?: boolean;
  readonly allowGroupSends?: boolean;
  readonly transport?: UpworkTransport;
  readonly bridgeCommand?: string;
  readonly bridgeArgs?: readonly string[];
  readonly httpBaseUrl?: string;
  readonly httpApiKey?: string;
  readonly maxRoomsPerSync?: number;
  readonly useRoomSummaries?: boolean;
  readonly maxRoomPages?: number;
  readonly maxMessagePages?: number;
  readonly probeOnHealth?: boolean;
  readonly now?: () => number;
}

interface RoomWatermark {
  readonly ts: number;
  readonly storyId: string;
  readonly unread?: number;
}

interface UpworkCursorState {
  readonly v: 1;
  readonly rooms: Record<string, RoomWatermark>;
}

function parseUpworkCursor(raw: string | null): Record<string, RoomWatermark> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Partial<UpworkCursorState>;
    if (parsed && parsed.v === 1 && parsed.rooms && typeof parsed.rooms === "object") {
      const out: Record<string, RoomWatermark> = {};
      for (const [roomId, wm] of Object.entries(parsed.rooms)) {
        if (
          wm &&
          typeof wm === "object" &&
          typeof wm.ts === "number" &&
          typeof wm.storyId === "string"
        ) {
          out[roomId] = { ts: wm.ts, storyId: wm.storyId, unread: wm.unread };
        }
      }
      return out;
    }
  } catch {
    return {};
  }
  return {};
}

function serializeUpworkCursor(rooms: Record<string, RoomWatermark>): string {
  const state: UpworkCursorState = { v: 1, rooms: { ...rooms } };
  return JSON.stringify(state);
}

function mapAttachment(
  storyId: string,
  att: UpworkAttachmentRecord,
  index: number,
): CommsAttachment {
  const externalId = att.file_id ?? att.uid ?? att.id ?? null;
  return {
    id: `${storyId}:${externalId ?? String(index + 1)}`,
    externalId,
    name: att.file_name ?? att.name ?? null,
    mime: att.mime ?? att.mimeType ?? att.contentType ?? null,
    size: typeof att.size === "number" ? att.size : null,
    transcript: null,
    transcriptStatus: "none",
    url: att.url ?? null,
  };
}

function deriveRoomTitle(room: UpworkRoomRecord | null | undefined, roomId: string): string {
  if (!room) return roomId;
  return (
    stripUpworkFences(room.roomName) ||
    stripUpworkFences(room.topic) ||
    room.id ||
    roomId
  );
}

function deriveRoomParticipants(
  room: UpworkRoomRecord | null | undefined,
  stories: readonly UpworkStoryRecord[],
): string[] {
  const seen = new Set<string>();
  const handles: string[] = [];
  const add = (val: string | null | undefined): void => {
    const clean = stripUpworkFences(val);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      handles.push(clean);
    }
  };

  for (const participant of room?.participants ?? []) {
    add(participant.name ?? participant.id);
  }
  if (room?.clientName) {
    add(room.clientName);
  }
  for (const story of stories) {
    add(story.from ?? story.fromId);
  }
  return handles;
}

function buildThreadUpsert(
  accountId: string,
  room: UpworkRoomRecord | null | undefined,
  roomId: string,
  stories: readonly UpworkStoryRecord[],
): InboundThreadUpsert {
  const title = deriveRoomTitle(room, roomId);
  const participants = deriveRoomParticipants(room, stories);
  const isGroup =
    room?.roomType?.toUpperCase() === "GROUP" ||
    (room?.participants ? room.participants.length > 2 : false);

  let lastMessageAt = 0;
  for (const st of stories) {
    const ts = parseUpworkTimestamp(st.createdDateTime ?? st.createdAt);
    if (ts > lastMessageAt) lastMessageAt = ts;
  }
  if (lastMessageAt === 0 && room) {
    lastMessageAt =
      parseUpworkTimestamp(room.latestStory?.createdDateTime ?? room.latestStory?.createdAt) ||
      parseUpworkTimestamp(room.lastActivity);
  }

  return {
    externalId: roomId,
    accountId,
    title,
    isGroup,
    participantHandles: participants,
    lastMessageAt: lastMessageAt > 0 ? lastMessageAt : undefined,
    unreadCount: typeof room?.numUnread === "number" ? room.numUnread : undefined,
  };
}

function mapStoryToMessageBody(
  story: UpworkStoryRecord,
  room: UpworkRoomRecord | null | undefined,
  roomId: string,
): Omit<CommsMessage, "id" | "threadId"> {
  const isFromMe = Boolean(story.from_self ?? (room?.latestStory?.id === story.id && room.last_message_from_self));
  const sender = isFromMe
    ? stripUpworkFences(story.from) || "Me"
    : stripUpworkFences(story.from) || "Upwork user";
  const ts = parseUpworkTimestamp(story.createdDateTime ?? story.createdAt);
  const text = stripUpworkFences(story.message, true);
  const attachments = (story.attachments ?? []).map((att, idx) =>
    mapAttachment(story.id, att, idx),
  );
  const title = deriveRoomTitle(room, roomId);

  return {
    externalId: story.id,
    channel: "upwork",
    sender,
    senderId: story.fromId ?? (sender || null),
    isFromMe,
    ts,
    text,
    subject: null,
    replyTo: null,
    edits: [],
    deleted: Boolean(story.deleted),
    reactions: [],
    attachments,
    truncated: false,
    more: null,
    extra: {
      roomId,
      roomName: title,
      roomType: room?.roomType ?? null,
      contractStatus: room?.contractStatus ?? null,
      contractId: room?.contractId ?? null,
      clientName: room?.clientName ?? null,
      clientId: room?.clientId ?? null,
      organizationName: room?.organizationName ?? null,
      awaitingReplyFrom: room?.awaiting_reply_from ?? null,
      fromSide: story.from_side ?? null,
      fromOrganization: story.from_organization ?? null,
      fromOrgType: story.from_org_type ?? null,
      fromMyOrganization: Boolean(story.from_my_organization),
      onBehalfOf: story.on_behalf_of ?? null,
    },
  };
}

export class UpworkAdapter implements ChannelAdapter {
  readonly manifest: AdapterManifest = UPWORK_MANIFEST;

  private readonly accountId: string;
  private readonly allowSends: boolean;
  private readonly allowGroupSends: boolean;
  private readonly transport: UpworkTransport;
  private readonly maxRoomsPerSync: number;
  private readonly useRoomSummaries: boolean;
  private readonly maxRoomPages: number;
  private readonly maxMessagePages: number;
  private readonly probeOnHealth: boolean;
  private readonly now: () => number;

  private status: AdapterStatus = "connected";
  private lastSyncAt: number | null = null;
  private lastError: string | null = null;
  private readonly roomCache = new Map<string, UpworkRoomRecord>();
  private readonly sentReceipts = new Map<string, AdapterSendResult>();

  constructor(config: UpworkAdapterConfig = {}) {
    this.accountId = config.accountId ?? "upwork:default";
    this.allowSends = config.allowSends ?? false;
    this.allowGroupSends = config.allowGroupSends ?? false;
    this.maxRoomsPerSync = Math.max(1, config.maxRoomsPerSync ?? 100);
    this.useRoomSummaries = config.useRoomSummaries ?? false;
    this.maxRoomPages = Math.max(1, config.maxRoomPages ?? 20);
    this.maxMessagePages = Math.max(1, config.maxMessagePages ?? 20);
    this.probeOnHealth = config.probeOnHealth ?? false;
    this.now = config.now ?? (() => Date.now());

    if (config.transport) {
      this.transport = config.transport;
    } else if (config.httpBaseUrl) {
      this.transport = new HttpUpworkTransport({
        baseUrl: config.httpBaseUrl,
        apiKey: config.httpApiKey,
      });
    } else {
      this.transport = new McpBridgeUpworkTransport({
        bridgeCommand: config.bridgeCommand,
        bridgeArgs: config.bridgeArgs,
      });
    }
  }

  async health(): Promise<AdapterHealth> {
    let details: Readonly<Record<string, unknown>> = {
      accountId: this.accountId,
      transport: this.transport.name,
    };

    if (this.probeOnHealth && this.transport.healthCheck) {
      const check = await this.transport.healthCheck();
      if (check.ok) {
        this.status = "connected";
        this.lastError = null;
      } else {
        this.status = "degraded";
        this.lastError = check.error ?? "Upwork health check failed";
      }
      if (check.details) {
        details = { ...details, ...check.details };
      }
    }

    return createHealthSnapshot(this.manifest, {
      status: this.status,
      allowSends: this.allowSends,
      allowGroupSends: this.allowGroupSends,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      details,
    });
  }

  private async fetchAllRooms(): Promise<UpworkRoomRecord[]> {
    const rooms: UpworkRoomRecord[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;

    for (let page = 0; page < this.maxRoomPages; page++) {
      const remaining = this.maxRoomsPerSync - rooms.length;
      if (remaining <= 0) break;
      const result = await this.transport.listRooms({
        limit: Math.min(100, remaining),
        cursor,
      });
      for (const room of result.rooms) {
        if (!room.id || seen.has(room.id)) continue;
        seen.add(room.id);
        this.roomCache.set(room.id, room);
        rooms.push(room);
      }
      if (!result.hasMore || !result.nextCursor || result.rooms.length === 0) {
        break;
      }
      cursor = result.nextCursor;
    }

    return rooms.slice(0, this.maxRoomsPerSync);
  }

  private async fetchRoomStories(
    roomId: string,
    opts: { readonly initialCursor?: string | null; readonly limit?: number } = {},
  ): Promise<{
    readonly stories: UpworkStoryRecord[];
    readonly hasMore: boolean;
    readonly nextCursor: string | null;
    readonly room: UpworkRoomRecord | null;
  }> {
    const stories: UpworkStoryRecord[] = [];
    const seen = new Set<string>();
    let cursor: string | null = opts.initialCursor ?? null;
    let hasMore = false;
    let nextCursor: string | null = null;
    let resolvedRoom: UpworkRoomRecord | null = this.roomCache.get(roomId) ?? null;

    for (let page = 0; page < this.maxMessagePages; page++) {
      const resp = await this.transport.listMessages({
        roomId,
        cursor,
        limit: opts.limit,
      });
      if (resp.room) {
        resolvedRoom = resp.room;
        this.roomCache.set(roomId, resp.room);
      }
      for (const story of resp.stories) {
        if (!story.id || seen.has(story.id)) continue;
        seen.add(story.id);
        stories.push(story);
      }
      hasMore = resp.hasMore;
      nextCursor = resp.nextCursor;

      if (opts.limit && stories.length >= opts.limit) {
        break;
      }
      if (!hasMore || !nextCursor || resp.stories.length === 0) {
        break;
      }
      cursor = nextCursor;
    }

    stories.sort(
      (a, b) =>
        parseUpworkTimestamp(a.createdDateTime ?? a.createdAt) -
        parseUpworkTimestamp(b.createdDateTime ?? b.createdAt),
    );

    return {
      stories,
      hasMore,
      nextCursor,
      room: resolvedRoom,
    };
  }

  async *syncSince(cursor: string | null): AsyncIterable<InboundEvent> {
    const watermarks = parseUpworkCursor(cursor);

    try {
      const rooms = await this.fetchAllRooms();
      for (const room of rooms) {
        const watermark = watermarks[room.id];
        const latest = this.useRoomSummaries ? room.latestStory : null;
        if (latest?.id && watermark?.storyId === latest.id) {
          if (typeof room.numUnread === "number" && room.numUnread !== watermark.unread) {
            watermarks[room.id] = { ...watermark, unread: room.numUnread };
            yield {
              kind: "thread.read", channel: "upwork", accountId: this.accountId,
              externalThreadId: room.id, unreadCount: room.numUnread, cursor: serializeUpworkCursor(watermarks),
            };
          }
          continue;
        }
        const stories = latest?.id && latest.createdDateTime && !watermark
          ? [{ ...latest, from: latest.from || room.roomName }]
          : (await this.fetchRoomStories(room.id)).stories;
        const threadUpsert = buildThreadUpsert(this.accountId, room, room.id, stories);

        for (const story of stories) {
          const ts = parseUpworkTimestamp(story.createdDateTime ?? story.createdAt);
          if (watermark) {
            if (ts < watermark.ts) continue;
            if (ts === watermark.ts && story.id === watermark.storyId) continue;
          }

          watermarks[room.id] = { ts, storyId: story.id, unread: room.numUnread ?? undefined };
          const serializedCursor = serializeUpworkCursor(watermarks);

          yield {
            kind: "message.upserted",
            channel: "upwork",
            accountId: this.accountId,
            thread: threadUpsert,
            message: mapStoryToMessageBody(story, room, room.id),
            cursor: serializedCursor,
          };
        }
      }

      this.status = "connected";
      this.lastError = null;
      this.lastSyncAt = this.now();
    } catch (err) {
      this.status = "degraded";
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  async *backfill(opts: BackfillOptions = {}): AsyncIterable<InboundEvent> {
    const maxRooms =
      typeof opts.maxThreads === "number" && opts.maxThreads > 0
        ? Math.floor(opts.maxThreads)
        : Math.max(this.maxRoomsPerSync, 2_000);
    const maxMessagePages =
      typeof opts.maxPagesPerThread === "number" && opts.maxPagesPerThread > 0
        ? Math.floor(opts.maxPagesPerThread)
        : Math.max(this.maxMessagePages, 50);
    const maxRoomPages = Math.max(this.maxRoomPages, Math.ceil(maxRooms / 100) + 5);

    let threadsProcessed = 0;
    const threadsSkipped = 0;
    let messagesEmitted = 0;

    try {
      const rooms: UpworkRoomRecord[] = [];
      const seenRooms = new Set<string>();
      let roomCursor: string | null = null;

      for (let page = 0; page < maxRoomPages; page++) {
        const remaining = maxRooms - rooms.length;
        if (remaining <= 0) break;
        const result = await this.transport.listRooms({
          limit: Math.min(100, remaining),
          cursor: roomCursor,
        });
        for (const room of result.rooms) {
          if (!room.id || seenRooms.has(room.id)) continue;
          seenRooms.add(room.id);
          this.roomCache.set(room.id, room);
          rooms.push(room);
        }
        if (!result.hasMore || !result.nextCursor || result.rooms.length === 0) {
          break;
        }
        roomCursor = result.nextCursor;
      }

      for (const room of rooms) {
        const stories: UpworkStoryRecord[] = [];
        const seenStories = new Set<string>();
        let msgCursor: string | null = null;
        let resolvedRoom: UpworkRoomRecord = room;

        for (let page = 0; page < maxMessagePages; page++) {
          const resp = await this.transport.listMessages({
            roomId: room.id,
            cursor: msgCursor,
          });
          if (resp.room) {
            resolvedRoom = resp.room;
            this.roomCache.set(room.id, resp.room);
          }
          let added = 0;
          for (const story of resp.stories) {
            if (!story.id || seenStories.has(story.id)) continue;
            seenStories.add(story.id);
            stories.push(story);
            added += 1;
          }
          if (!resp.hasMore || !resp.nextCursor || resp.stories.length === 0 || added === 0) {
            break;
          }
          msgCursor = resp.nextCursor;
        }

        stories.sort(
          (a, b) =>
            parseUpworkTimestamp(a.createdDateTime ?? a.createdAt) -
            parseUpworkTimestamp(b.createdDateTime ?? b.createdAt),
        );

        const threadUpsert = buildThreadUpsert(this.accountId, resolvedRoom, room.id, stories);
        for (const story of stories) {
          messagesEmitted += 1;
          yield {
            kind: "message.upserted",
            channel: "upwork",
            accountId: this.accountId,
            thread: threadUpsert,
            message: mapStoryToMessageBody(story, resolvedRoom, room.id),
          };
        }

        threadsProcessed += 1;
        opts.onProgress?.({
          channel: "upwork",
          threadsProcessed,
          threadsSkipped,
          messagesEmitted,
          detail: threadUpsert.title,
        });
      }

      this.status = "connected";
      this.lastError = null;
      this.lastSyncAt = this.now();
    } catch (err) {
      this.status = "degraded";
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  async fetchThreadHistory(
    externalThreadId: string,
    opts?: HistoryOptions,
  ): Promise<FullReadEnvelope> {
    const limit = opts?.limit && opts.limit > 0 ? opts.limit : undefined;
    const { stories, hasMore, nextCursor, room } = await this.fetchRoomStories(externalThreadId, {
      initialCursor: opts?.before ?? null,
      limit,
    });

    let selected = stories;
    let truncated = Boolean(hasMore && nextCursor);
    let more: string | null = truncated ? nextCursor : null;

    if (limit && selected.length > limit) {
      selected = selected.slice(selected.length - limit);
      truncated = true;
      more = nextCursor ?? selected[0]?.id ?? null;
    }

    const effectiveAccountId = opts?.accountId ?? this.accountId;
    const threadUpsert = buildThreadUpsert(effectiveAccountId, room, externalThreadId, selected);
    const messages: CommsMessage[] = selected.map((story) => ({
      ...mapStoryToMessageBody(story, room, externalThreadId),
      id: `upwork:${effectiveAccountId}:${story.id}`,
      threadId: `upwork:${effectiveAccountId}:${externalThreadId}`,
    }));

    return {
      schema: MSGSCHEMA_VERSION,
      channel: "upwork",
      thread: {
        externalId: externalThreadId,
        title: threadUpsert.title,
        isGroup: threadUpsert.isGroup,
        accountId: effectiveAccountId,
        participantHandles: threadUpsert.participantHandles,
      },
      messages,
      count: messages.length,
      complete: !truncated,
      truncated,
      more,
    };
  }

  async send(req: AdapterSendRequest): Promise<AdapterSendResult> {
    const cached = this.sentReceipts.get(req.clientRequestId);
    if (cached) {
      return cached;
    }

    if (!this.allowSends) {
      return {
        outcome: "failed_before_send",
        error: "upwork adapter sends are disabled (allowSends=false)",
      };
    }

    if (req.isGroup && !this.allowGroupSends) {
      return {
        outcome: "failed_before_send",
        error: "upwork adapter group sends are disabled (allowGroupSends=false)",
      };
    }

    const capErr = assertAdapterCapabilities(this.manifest.capabilities, {
      isGroup: req.isGroup,
      hasAttachments: Boolean(req.attachments && req.attachments.length > 0),
      voiceNote: req.voiceNote,
    });
    if (capErr) {
      return { outcome: "failed_before_send", error: capErr };
    }

    if (!req.text.trim() && (!req.attachments || req.attachments.length === 0)) {
      return {
        outcome: "failed_before_send",
        error: "Upwork send requires non-empty message text or attachments",
      };
    }

    const attachments = req.attachments?.map((att) => ({
      file_id: att.id,
      file_name: att.name,
    }));

    try {
      const sent = await this.transport.sendMessage({
        roomId: req.externalThreadId,
        message: req.text,
        attachments,
        clientRequestId: req.clientRequestId,
      });
      const result: AdapterSendResult = {
        outcome: "sent",
        externalMessageId: sent.storyId,
        ts: sent.ts && sent.ts > 0 ? sent.ts : this.now(),
      };
      this.sentReceipts.set(req.clientRequestId, result);
      this.status = "connected";
      this.lastError = null;
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof UpworkAuthError) {
        this.status = "degraded";
        this.lastError = msg;
        return { outcome: "failed_before_send", error: msg };
      }
      if (err instanceof UpworkPreSendError) {
        return { outcome: "failed_before_send", error: msg };
      }
      return { outcome: "uncertain", error: msg };
    }
  }
}
