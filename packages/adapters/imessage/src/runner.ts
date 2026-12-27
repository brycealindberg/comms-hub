import { execFile as nodeExecFile } from "node:child_process";

export const DEFAULT_IMSG_BINARY = "imsg";

export interface ImsgChat {
  readonly id: number | string;
  readonly guid?: string | null;
  readonly identifier?: string | null;
  readonly name?: string | null;
  readonly display_name?: string | null;
  readonly contact_name?: string | null;
  readonly service?: string | null;
  readonly is_group?: boolean;
  readonly participants?: readonly string[];
  readonly last_message_at?: string | number | null;
  readonly unread_count?: number;
}

export interface ImsgAttachment {
  readonly id?: number | string | null;
  readonly guid?: string | null;
  readonly filename?: string | null;
  readonly original_name?: string | null;
  readonly transfer_name?: string | null;
  readonly mime_type?: string | null;
  readonly total_bytes?: number | null;
  readonly original_path?: string | null;
}

export interface ImsgReaction {
  readonly type?: string | null;
  readonly emoji?: string | null;
  readonly sender?: string | null;
  readonly is_from_me?: boolean;
  readonly created_at?: string | number | null;
}

export interface ImsgMessage {
  readonly id: number | string;
  readonly guid?: string | null;
  readonly chat_id?: number | string | null;
  readonly sender?: string | null;
  readonly sender_name?: string | null;
  readonly is_from_me?: boolean;
  readonly created_at?: string | number | null;
  readonly text?: string | null;
  readonly body?: string | null;
  readonly attributedBody?: string | Uint8Array | null;
  readonly attributed_body?: string | Uint8Array | null;
  readonly attributed_body_base64?: string | null;
  readonly attachments?: readonly ImsgAttachment[];
  readonly reactions?: readonly ImsgReaction[];
  /** Messages fills this on nearly every message with the one before it. A reply has `thread_originator_guid`. */
  readonly reply_to_guid?: string | null;
  readonly thread_originator_guid?: string | null;
  readonly reply_to_text?: string | null;
  readonly is_deleted?: boolean;
  readonly service?: string | null;
}

export interface ImsgStatus {
  readonly ok: boolean;
  readonly version?: string | null;
  readonly sip?: unknown;
  readonly advanced_features?: boolean;
  readonly fullDiskAccess?: boolean;
  readonly error?: string | null;
}

export interface ImsgSendParams {
  readonly chatId?: string;
  readonly to?: string;
  readonly text: string;
  readonly file?: string;
  readonly service?: "imessage" | "sms" | "auto";
  readonly clientRequestId: string;
}

export interface ImsgSendResult {
  readonly outcome: "sent" | "uncertain" | "failed_before_send";
  readonly externalMessageId?: string | null;
  readonly ts?: number;
  readonly error?: string | null;
}

export interface ImsgRunner {
  status(): Promise<ImsgStatus>;
  listChats(opts?: { limit?: number; unreadOnly?: boolean }): Promise<readonly ImsgChat[]>;
  getHistory(
    chatId: string,
    opts?: { limit?: number; since?: string; until?: string; attachments?: boolean },
  ): Promise<readonly ImsgMessage[]>;
  send(params: ImsgSendParams): Promise<ImsgSendResult>;
}

export interface ExecFileOutput {
  readonly stdout: string;
  readonly stderr: string;
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  opts: { timeout: number; maxBuffer: number },
) => Promise<ExecFileOutput>;

export interface CliImsgRunnerOptions {
  readonly binaryPath?: string;
  readonly timeoutMs?: number;
  readonly sendTimeoutMs?: number;
  readonly maxBufferBytes?: number;
  readonly execFileImpl?: ExecFileLike;
}

const FDA_ERROR_PATTERNS = [
  /full disk access/i,
  /operation not permitted/i,
  /authorization denied/i,
  /permission denied/i,
  /unable to open database/i,
  /\beperm\b/i,
  /\beacces\b/i,
  /chat\.db.*(?:denied|permitted|open)/i,
];

const PRE_SEND_ERROR_PATTERNS = [
  /\benoent\b/i,
  /\beacces\b/i,
  /\beperm\b/i,
  /not_started/i,
  /invalid params/i,
  /unknown flag/i,
  /usage:/i,
  /full disk access/i,
  /operation not permitted/i,
];

export function isFullDiskAccessError(errorOrMessage: unknown): boolean {
  const text = extractErrorText(errorOrMessage);
  return FDA_ERROR_PATTERNS.some((re) => re.test(text));
}

export function extractErrorText(err: unknown): string {
  if (typeof err === "string") return err.trim().slice(0, 500);
  if (err && typeof err === "object") {
    const rec = err as { stderr?: unknown; stdout?: unknown; message?: unknown; code?: unknown; killed?: unknown };
    // Node repeats the whole command here, with the message text and file names in it.
    const isCommand = typeof rec.message === "string" && rec.message.startsWith("Command failed:");
    const message = isCommand ? (rec.killed ? "imsg did not finish in time" : "imsg failed") : rec.message;
    const parts = [rec.stderr, message, rec.stdout, rec.code]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .map((v) => v.trim());
    if (parts.length > 0) {
      return parts.join(" | ").replace(/\s+/g, " ").slice(0, 500);
    }
  }
  return String(err).slice(0, 500);
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  opts: { timeout: number; maxBuffer: number },
): Promise<ExecFileOutput> {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      [...args],
      {
        encoding: "utf8",
        timeout: opts.timeout,
        maxBuffer: opts.maxBuffer,
        shell: false,
      },
      (err, stdout, stderr) => {
        if (err) {
          const enriched = err as Error & { stdout?: string; stderr?: string };
          enriched.stdout = stdout;
          enriched.stderr = stderr;
          reject(enriched);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

export function parseJsonLines<T extends Record<string, unknown>>(
  raw: string,
  label: string,
): T[] {
  const rows: T[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new Error(
        `Invalid JSON from imsg ${label} at line ${i + 1}: ${extractErrorText(err)}`,
        { cause: err },
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Unexpected non-object JSON from imsg ${label} at line ${i + 1}`);
    }
    rows.push(parsed as T);
  }
  return rows;
}

export class CliImsgRunner implements ImsgRunner {
  readonly binaryPath: string;
  private readonly timeoutMs: number;
  private readonly sendTimeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly execFileImpl: ExecFileLike;

  constructor(opts: CliImsgRunnerOptions = {}) {
    this.binaryPath = opts.binaryPath ?? DEFAULT_IMSG_BINARY;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.sendTimeoutMs = opts.sendTimeoutMs ?? 20_000;
    this.maxBufferBytes = opts.maxBufferBytes ?? 16 * 1024 * 1024;
    this.execFileImpl = opts.execFileImpl ?? defaultExecFile;
  }

  private async run(args: readonly string[], timeout = this.timeoutMs): Promise<string> {
    const { stdout } = await this.execFileImpl(this.binaryPath, args, {
      timeout,
      maxBuffer: this.maxBufferBytes,
    });
    return stdout;
  }

  async status(): Promise<ImsgStatus> {
    let version: string | null;
    try {
      version = (await this.run(["--version"], 5_000)).trim() || null;
    } catch (err) {
      return {
        ok: false,
        version: null,
        fullDiskAccess: !isFullDiskAccessError(err),
        error: extractErrorText(err),
      };
    }

    let sip: unknown;
    let advancedFeatures = false;
    try {
      const statusOut = await this.run(["status", "--json"], 10_000);
      const rows = parseJsonLines<Record<string, unknown>>(statusOut, "status");
      const first = rows[0];
      if (first) {
        sip = first.sip;
        advancedFeatures = Boolean(first.advanced_features);
      }
    } catch (err) {
      if (isFullDiskAccessError(err)) {
        return {
          ok: false,
          version,
          fullDiskAccess: false,
          error: extractErrorText(err),
        };
      }
    }

    try {
      await this.run(["chats", "--limit", "1", "--json"], 10_000);
    } catch (err) {
      const fdaDenied = isFullDiskAccessError(err);
      return {
        ok: false,
        version,
        sip,
        advanced_features: advancedFeatures,
        fullDiskAccess: !fdaDenied,
        error: extractErrorText(err),
      };
    }

    return {
      ok: true,
      version,
      sip,
      advanced_features: advancedFeatures,
      fullDiskAccess: true,
      error: null,
    };
  }

  async listChats(opts: { limit?: number; unreadOnly?: boolean } = {}): Promise<readonly ImsgChat[]> {
    const limit = Math.max(1, Math.min(10_000, Math.floor(opts.limit ?? 50)));
    const args: string[] = ["chats", "--limit", String(limit)];
    if (opts.unreadOnly) args.push("--unread-only");
    args.push("--json");
    const stdout = await this.run(args);
    return parseJsonLines<Record<string, unknown>>(stdout, "chats") as unknown as ImsgChat[];
  }

  async getHistory(
    chatId: string,
    opts: { limit?: number; since?: string; until?: string; attachments?: boolean } = {},
  ): Promise<readonly ImsgMessage[]> {
    const limit = Math.max(1, Math.min(1000, Math.floor(opts.limit ?? 50)));
    const args: string[] = ["history", "--chat-id", String(chatId), "--limit", String(limit)];
    if (opts.attachments !== false) args.push("--attachments");
    if (opts.since) args.push("--start", opts.since);
    if (opts.until) args.push("--end", opts.until);
    args.push("--json");
    const stdout = await this.run(args);
    return parseJsonLines<Record<string, unknown>>(stdout, "history") as unknown as ImsgMessage[];
  }

  async send(params: ImsgSendParams): Promise<ImsgSendResult> {
    const args: string[] = ["send"];
    if (params.chatId) {
      args.push("--chat-id", params.chatId);
    } else if (params.to) {
      args.push("--to", params.to);
    } else {
      return {
        outcome: "failed_before_send",
        error: "imsg send requires chatId or to",
      };
    }

    if (params.service) {
      args.push("--service", params.service);
    }
    if (params.text.length > 0) {
      args.push("--text", params.text);
    }
    if (params.file) {
      args.push("--file", params.file);
    }
    args.push("--json");

    try {
      const stdout = await this.run(args, this.sendTimeoutMs);
      const rows = parseJsonLines<Record<string, unknown>>(stdout, "send");
      const first = rows[0];
      const rawId = first?.message_id ?? first?.guid ?? first?.id;
      const externalMessageId =
        rawId !== undefined && rawId !== null && String(rawId).trim().length > 0
          ? String(rawId)
          : `imsg:${params.clientRequestId}`;
      return {
        outcome: "sent",
        externalMessageId,
        ts: Date.now(),
        error: null,
      };
    } catch (err) {
      const msg = extractErrorText(err);
      const stopped = (err as { killed?: unknown } | null)?.killed === true;
      const isPreSend = !stopped && PRE_SEND_ERROR_PATTERNS.some((re) => re.test(msg));
      return {
        outcome: isPreSend ? "failed_before_send" : "uncertain",
        externalMessageId: null,
        error: msg,
      };
    }
  }
}
