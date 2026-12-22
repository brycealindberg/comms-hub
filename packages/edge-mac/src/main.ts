import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterHealth, ChannelAdapter, HubHealthResponse } from "@comms-hub/contracts";
import { CliImsgRunner, DEFAULT_IMSG_BINARY, IMessageAdapter } from "@comms-hub/adapter-imessage";
import { loadMacAddressBookContacts } from "./macContacts.ts";
import { FileEdgeStateStore, MacEdgeWorker, type EdgeLogger } from "./worker.ts";

export interface EdgeMacConfig {
  readonly hubUrl: string;
  readonly edgeToken: string;
  readonly edgeId: string;
  readonly stateDir: string;
  readonly syncContacts: boolean;
  readonly imsgBinary: string;
  readonly allowSends: boolean;
  readonly allowGroupSends: boolean;
  readonly pollIntervalMs: number;
  readonly maxBackoffMs: number;
  readonly requestTimeoutMs: number;
  readonly wakeGraceDelayMs: number;
}

interface RawHubConfig {
  readonly auth?: {
    readonly edgeTokenEnv?: string;
  };
  readonly channels?: {
    readonly imessage?: {
      readonly allowSends?: boolean;
      readonly allowGroupSends?: boolean;
      readonly imsgBinary?: string;
      readonly pollIntervalMs?: number;
    };
  };
}

function parseBoolEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const lower = value.trim().toLowerCase();
  if (lower === "1" || lower === "true" || lower === "yes") return true;
  if (lower === "0" || lower === "false" || lower === "no") return false;
  return fallback;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

export function loadEdgeConfig(
  opts: {
    readonly configPath?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly hubUrl?: string;
    readonly stateDir?: string;
    readonly imsgBinary?: string;
  } = {},
): EdgeMacConfig {
  const env = opts.env ?? process.env;
  const configPath = opts.configPath ?? env.COMMS_HUB_CONFIG;
  let fileCfg: RawHubConfig = {};
  if (configPath && fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, "utf8");
    fileCfg = JSON.parse(raw) as RawHubConfig;
  }

  const edgeTokenEnvName = fileCfg.auth?.edgeTokenEnv ?? "COMMS_HUB_EDGE_TOKEN";
  const imsgCfg = fileCfg.channels?.imessage;

  return {
    hubUrl: (opts.hubUrl ?? env.COMMS_HUB_URL ?? "http://127.0.0.1:4740").replace(/\/+$/, ""),
    edgeToken: env[edgeTokenEnvName] ?? env.COMMS_HUB_EDGE_TOKEN ?? "",
    syncContacts: parseBoolEnv(env.COMMS_EDGE_SYNC_CONTACTS, true),
    edgeId: env.COMMS_EDGE_ID ?? `mac-edge:${os.hostname()}`,
    stateDir:
      opts.stateDir ??
      env.COMMS_EDGE_STATE_DIR ??
      path.join(os.homedir(), ".local", "state", "comms-hub-edge-mac"),
    imsgBinary: opts.imsgBinary ?? env.COMMS_IMSG_BINARY ?? imsgCfg?.imsgBinary ?? DEFAULT_IMSG_BINARY,
    allowSends: parseBoolEnv(env.COMMS_IMESSAGE_ALLOW_SENDS, imsgCfg?.allowSends ?? false),
    allowGroupSends: parseBoolEnv(
      env.COMMS_IMESSAGE_ALLOW_GROUP_SENDS,
      imsgCfg?.allowGroupSends ?? false,
    ),
    pollIntervalMs: parsePositiveInt(env.COMMS_EDGE_POLL_MS, imsgCfg?.pollIntervalMs ?? 4_000),
    maxBackoffMs: parsePositiveInt(env.COMMS_EDGE_MAX_BACKOFF_MS, 60_000),
    requestTimeoutMs: parsePositiveInt(env.COMMS_EDGE_REQUEST_TIMEOUT_MS, 30_000),
    wakeGraceDelayMs: parseNonNegativeInt(env.COMMS_EDGE_WAKE_GRACE_MS, 8_000),
  };
}

export interface DoctorCheckResult {
  readonly ok: boolean;
  readonly detail: string;
}

export interface EdgeDoctorReport {
  readonly ok: boolean;
  readonly platform: string;
  readonly hubUrl: string;
  readonly imsgBinary: string;
  readonly checks: {
    readonly macosPlatform: DoctorCheckResult;
    readonly imsgBinary: DoctorCheckResult;
    readonly imessageAdapter: DoctorCheckResult;
    readonly hubHealth: DoctorCheckResult;
  };
  readonly adapterHealth: AdapterHealth | null;
  readonly hubHealth: HubHealthResponse | null;
}

export interface RunDoctorDeps {
  readonly platform?: string;
  readonly binaryExists?: (binaryPath: string) => boolean;
  readonly adapter?: ChannelAdapter;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export function defaultBinaryExecutable(
  binaryPath: string,
  pathEnv: string | undefined = process.env.PATH,
): boolean {
  const isExecutable = (candidate: string): boolean => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (binaryPath.includes("/") || binaryPath.includes(path.sep)) {
    return isExecutable(binaryPath);
  }
  for (const dir of (pathEnv ?? "").split(path.delimiter)) {
    if (!dir) continue;
    if (isExecutable(path.join(dir, binaryPath))) {
      return true;
    }
  }
  return false;
}

export async function runDoctor(
  config: EdgeMacConfig,
  deps: RunDoctorDeps = {},
): Promise<EdgeDoctorReport> {
  const platform = deps.platform ?? process.platform;
  const checkBin = deps.binaryExists ?? defaultBinaryExecutable;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 10_000;

  const macosOk = platform === "darwin";
  const macosCheck: DoctorCheckResult = {
    ok: macosOk,
    detail: macosOk ? "macOS (darwin)" : `Expected darwin, found ${platform}`,
  };

  const binOk = checkBin(config.imsgBinary);
  const binCheck: DoctorCheckResult = {
    ok: binOk,
    detail: binOk
      ? `Executable binary found at ${config.imsgBinary}`
      : `Binary missing or not executable at ${config.imsgBinary}`,
  };

  const adapter =
    deps.adapter ??
    new IMessageAdapter({
      imsgBinary: config.imsgBinary,
      allowSends: config.allowSends,
      allowGroupSends: config.allowGroupSends,
    });

  let adapterHealth: AdapterHealth | null = null;
  let adapterCheck: DoctorCheckResult;
  try {
    adapterHealth = await adapter.health();
    const ok = adapterHealth.status === "connected";
    adapterCheck = {
      ok,
      detail: ok
        ? `Connected (version=${String(adapterHealth.details?.version ?? "unknown")}, allowSends=${adapterHealth.allowSends})`
        : `Status ${adapterHealth.status}: ${adapterHealth.lastError ?? "unavailable"}`,
    };
  } catch (err) {
    adapterCheck = {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  let hubHealth: HubHealthResponse | null = null;
  let hubCheck: DoctorCheckResult;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = { accept: "application/json" };
    if (config.edgeToken) {
      headers.authorization = `Bearer ${config.edgeToken}`;
    }
    const res = await fetchImpl(`${config.hubUrl}/api/health`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      hubCheck = {
        ok: false,
        detail: `Hub returned HTTP ${res.status}: ${text.slice(0, 200)}`,
      };
    } else {
      const parsed = JSON.parse(text) as HubHealthResponse;
      hubHealth = parsed;
      const ok = Boolean(parsed.ok);
      hubCheck = {
        ok,
        detail: ok
          ? `Hub healthy (version=${parsed.version}, macEdgeConnected=${parsed.macEdgeConnected})`
          : `Hub reported ok=false`,
      };
    }
  } catch (err) {
    hubCheck = {
      ok: false,
      detail: `Failed to reach ${config.hubUrl}/api/health: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }

  const allOk = macosCheck.ok && binCheck.ok && adapterCheck.ok && hubCheck.ok;
  return {
    ok: allOk,
    platform,
    hubUrl: config.hubUrl,
    imsgBinary: config.imsgBinary,
    checks: {
      macosPlatform: macosCheck,
      imsgBinary: binCheck,
      imessageAdapter: adapterCheck,
      hubHealth: hubCheck,
    },
    adapterHealth,
    hubHealth,
  };
}

function createConsoleLogger(): EdgeLogger {
  return {
    info(msg, meta) {
      console.log(JSON.stringify({ level: "info", ts: new Date().toISOString(), msg, ...meta }));
    },
    warn(msg, meta) {
      console.warn(JSON.stringify({ level: "warn", ts: new Date().toISOString(), msg, ...meta }));
    },
    error(msg, meta) {
      console.error(JSON.stringify({ level: "error", ts: new Date().toISOString(), msg, ...meta }));
    },
  };
}

export function parseCliArgs(argv: readonly string[]): {
  command: string;
  configPath?: string;
  hubUrl?: string;
  stateDir?: string;
  imsgBinary?: string;
  maxThreads?: number;
  maxPages?: number;
  batchSize?: number;
  delayMs?: number;
  skipThreads?: number;
  once: boolean;
  json: boolean;
} {
  let command = "serve";
  let configPath: string | undefined;
  let hubUrl: string | undefined;
  let stateDir: string | undefined;
  let imsgBinary: string | undefined;
  let maxThreads: number | undefined;
  let maxPages: number | undefined;
  let batchSize: number | undefined;
  let delayMs: number | undefined;
  let skipThreads: number | undefined;
  let once = false;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("-") && i === 0) {
      command = arg;
      continue;
    }
    if (arg === "--config" && argv[i + 1]) {
      configPath = argv[++i];
    } else if (arg === "--hub-url" && argv[i + 1]) {
      hubUrl = argv[++i];
    } else if (arg === "--state-dir" && argv[i + 1]) {
      stateDir = argv[++i];
    } else if (arg === "--imsg-binary" && argv[i + 1]) {
      imsgBinary = argv[++i];
    } else if (arg === "--max-threads" && argv[i + 1]) {
      maxThreads = parsePositiveInt(argv[++i], 10_000);
    } else if (arg === "--max-pages" && argv[i + 1]) {
      maxPages = parsePositiveInt(argv[++i], 100);
    } else if (arg === "--batch-size" && argv[i + 1]) {
      batchSize = parsePositiveInt(argv[++i], 100);
    } else if (arg === "--delay-ms" && argv[i + 1]) {
      delayMs = parseNonNegativeInt(argv[++i], 150);
    } else if (arg === "--skip-threads" && argv[i + 1]) {
      skipThreads = parseNonNegativeInt(argv[++i], 0);
    } else if (arg === "--once") {
      once = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      command = "help";
    }
  }

  return {
    command, configPath, hubUrl, stateDir, imsgBinary, maxThreads, maxPages, batchSize, delayMs, skipThreads, once, json,
  };
}

export async function runCli(
  argv: readonly string[],
  deps: {
    readonly stdout?: (line: string) => void;
    readonly doctorDeps?: RunDoctorDeps;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<number> {
  const out = deps.stdout ?? ((line: string) => console.log(line));
  const parsed = parseCliArgs(argv);

  if (parsed.command === "help") {
    out(
      [
        "Usage: comms-edge-mac <serve|doctor|backfill> [options]",
        "",
        "Commands:",
        "  serve     Run the Mac Edge daemon bridging iMessage to the remote Hub",
        "  doctor    Check macOS platform, pinned imsg binary, Full Disk Access, and Hub /api/health",
        "  backfill  Stream all local iMessage chats and history to the remote Hub",
        "",
        "Options:",
        "  --config <path>       Path to comms.config.json (or COMMS_HUB_CONFIG)",
        "  --hub-url <url>       Remote Hub URL (or COMMS_HUB_URL)",
        "  --state-dir <dir>     Persistent cursor/outbox state directory",
        "  --imsg-binary <path>  Pinned imsg binary path",
        "  --max-threads <n>     Max chats to backfill (default: 10000)",
        "  --max-pages <n>       Max history pages per chat (default: 100)",
        "  --batch-size <n>      Events per /api/edge/inbound batch (default: 100)",
        "  --delay-ms <ms>       Pause between backfill batches (default: 150)",
        "  --skip-threads <n>    Skip the first n chats to resume a stopped backfill (default: 0)",
        "  --once                Run one sync/outbox tick and exit (serve)",
        "  --json                Output JSON report (doctor/backfill)",
      ].join("\n"),
    );
    return 0;
  }

  const config = loadEdgeConfig({
    configPath: parsed.configPath,
    hubUrl: parsed.hubUrl,
    stateDir: parsed.stateDir,
    imsgBinary: parsed.imsgBinary,
    env: deps.env,
  });

  if (parsed.command === "doctor") {
    const report = await runDoctor(config, deps.doctorDeps);
    if (parsed.json) {
      out(JSON.stringify(report, null, 2));
    } else {
      out(`comms-hub edge-mac doctor (${report.ok ? "OK" : "FAILED"})`);
      for (const [name, check] of Object.entries(report.checks)) {
        out(`  [${check.ok ? "PASS" : "FAIL"}] ${name}: ${check.detail}`);
      }
    }
    return report.ok ? 0 : 1;
  }

  if (parsed.command === "backfill") {
    const logger = createConsoleLogger();
    const runner = new CliImsgRunner({
      binaryPath: config.imsgBinary,
      timeoutMs: 180_000,
      maxBufferBytes: 64 * 1024 * 1024,
    });
    const adapter = new IMessageAdapter({
      runner,
      allowSends: config.allowSends,
      allowGroupSends: config.allowGroupSends,
    });
    const stateStore = new FileEdgeStateStore(path.join(config.stateDir, "edge-state.json"));
    const worker = new MacEdgeWorker({
      edgeId: config.edgeId,
      hubUrl: config.hubUrl,
      edgeToken: config.edgeToken || undefined,
      adapters: [adapter],
      contactsLoader: config.syncContacts ? () => loadMacAddressBookContacts() : undefined,
      stateStore,
      requestTimeoutMs: Math.max(config.requestTimeoutMs, 60_000),
      maxInboundBatchSize: parsed.batchSize ?? 100,
      logger,
    });
    const result = await worker.runBackfill({
      maxThreads: parsed.maxThreads,
      maxPagesPerThread: parsed.maxPages,
      batchSize: parsed.batchSize,
      batchDelayMs: parsed.delayMs,
      skipThreads: parsed.skipThreads,
    });
    out(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }

  if (parsed.command === "serve") {
    const logger = createConsoleLogger();
    const adapter = new IMessageAdapter({
      imsgBinary: config.imsgBinary,
      allowSends: config.allowSends,
      allowGroupSends: config.allowGroupSends,
    });
    const stateStore = new FileEdgeStateStore(path.join(config.stateDir, "edge-state.json"));
    const worker = new MacEdgeWorker({
      edgeId: config.edgeId,
      hubUrl: config.hubUrl,
      edgeToken: config.edgeToken || undefined,
      adapters: [adapter],
      contactsLoader: config.syncContacts ? () => loadMacAddressBookContacts() : undefined,
      stateStore,
      basePollMs: config.pollIntervalMs,
      maxBackoffMs: config.maxBackoffMs,
      requestTimeoutMs: config.requestTimeoutMs,
      wakeGraceDelayMs: config.wakeGraceDelayMs,
      logger,
    });

    if (parsed.once) {
      const tick = await worker.runTick();
      out(JSON.stringify(tick, null, 2));
      return tick.hubReachable ? 0 : 1;
    }

    logger.info("Starting comms-hub Mac Edge Worker", {
      edgeId: config.edgeId,
      hubUrl: config.hubUrl,
      pollIntervalMs: config.pollIntervalMs,
      wakeGraceDelayMs: config.wakeGraceDelayMs,
      allowSends: config.allowSends,
    });

    worker.start();

    await new Promise<void>((resolve) => {
      const shutdown = (): void => {
        logger.info("Stopping comms-hub Mac Edge Worker");
        worker.stop();
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        resolve();
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    });
    return 0;
  }

  out(`Unknown command: ${parsed.command}. Run with --help for usage.`);
  return 2;
}

const isMainModule =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
