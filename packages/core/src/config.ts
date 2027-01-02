import type { ConsentMode, ConsentPolicy } from "@comms-hub/calls";
import type { VoiceConfig } from "@comms-hub/voice";
import type { StyleConfig } from "@comms-hub/style";
import { isIP } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { MAX_MESSAGE_FILE_BYTES } from "@comms-hub/contracts";
import type {
  AdapterDisplayMeta,
  AdapterTransport,
  ChannelId,
  GateMode,
  HostAffinity,
} from "@comms-hub/contracts";

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly dbPath: string;
  readonly mediaDir: string;
  readonly insecureTestMode: boolean;
}

export interface CloudflareAccessConfig {
  readonly enabled: boolean;
  readonly teamDomain: string;
  readonly audience: string;
}

export interface AuthConfig {
  readonly bearerToken?: string;
  readonly bearerTokenEnv?: string;
  readonly webhookSecret?: string;
  readonly webhookSecretEnv?: string;
  readonly edgeToken?: string;
  readonly edgeTokenEnv?: string;
  /** HMAC key for signed action descriptors; falls back to a key derived from bearerToken. */
  readonly actionSecret?: string;
  readonly actionSecretEnv?: string;
  readonly tailscaleAllowedLogins: readonly string[];
  readonly cloudflareAccess: CloudflareAccessConfig;
}

export interface ContractorThreadConfig {
  readonly id: string;
  /** ISO date and time with a zone. Older messages are treated as if they do not exist. */
  readonly visibleFrom: string;
}

export interface ContractorPersonConfig {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly threads: readonly ContractorThreadConfig[];
}

/** A second listener where contractors read chosen threads and save drafts for approval. */
export interface ContractorAccessConfig {
  readonly enabled: boolean;
  readonly host: string;
  readonly port: number;
  readonly cloudflareAccess: Pick<CloudflareAccessConfig, "teamDomain" | "audience">;
  /** The https origin where contractors sign in. */
  readonly publicUrl: string | null;
  /** Copied into the database on the first start. After that the owner changes access in the hub. */
  readonly people: readonly ContractorPersonConfig[];
}

export interface ContractorAccessConfigInput
  extends Partial<Omit<ContractorAccessConfig, "cloudflareAccess">> {
  readonly cloudflareAccess?: Partial<ContractorAccessConfig["cloudflareAccess"]>;
}

export interface QuietHoursConfig {
  readonly enabled: boolean;
  readonly timezone: string;
  readonly startHour: number;
  readonly endHour: number;
}

export interface DncEntryConfig {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly handles?: readonly string[];
  readonly reason?: string;
  readonly mode?: "block" | "log";
}

export interface DeveloperEntryConfig {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly handles?: readonly string[];
  readonly neverTellTerms?: readonly string[];
}

export interface PolicyConfig {
  readonly mode: GateMode;
  readonly duplicateWindowSeconds: number;
  readonly duplicateShortWindowSeconds: number;
  readonly duplicateShortMaxChars: number;
  readonly maxWords: number;
  readonly maxChars?: number;
  readonly draftTtlMs: number;
  /** First messages to new people that one account may send in 24 hours. */
  readonly firstMessagesPerDay: number;
  readonly doNotContact: readonly (string | DncEntryConfig)[];
  readonly neverTellTerms: readonly string[];
  readonly developers: readonly (string | DeveloperEntryConfig)[];
  readonly quietHours: QuietHoursConfig;
}

export interface MediaConfig {
  readonly transcriptionConcurrency?: number;
  readonly transcriptionBackoffMs?: number;
  readonly maxAttachmentBytes: number;
  readonly whisperUrl: string;
  readonly ttsUrl: string;
}

export interface RoutingRuleConfig {
  readonly channel?: ChannelId;
  readonly accountId?: string;
  readonly handle?: string;
  readonly handlePattern?: string;
  readonly domain?: string;
  readonly titlePattern?: string;
  readonly externalThreadId?: string;
  readonly priority?: number;
}

export interface ClientConfig {
  readonly id: string;
  readonly name: string;
  readonly slug?: string | null;
  readonly repoPath?: string | null;
  readonly rules: readonly RoutingRuleConfig[];
}

export interface ChannelConfig {
  readonly enabled: boolean;
  readonly allowSends: boolean;
  readonly allowGroupSends?: boolean;
  readonly hostAffinity?: HostAffinity;
  readonly pollIntervalMs?: number;
  /**
   * How a channel connects. Built-ins keep their own modes. Any channel may also use
   * "matrix", "http-bridge", "webhook", "plugin" or "edge" (see docs/plugins-and-bridges.md).
   */
  readonly mode?: string;
  /** For `mode: "edge"`: the worker id that owns this channel. Defaults to the channel id. */
  readonly edgeId?: string;
  /** For `mode: "plugin"`: module path or package name exporting `createAdapter`. */
  readonly module?: string;
  readonly displayName?: string;
  readonly transport?: AdapterTransport;
  readonly displayMeta?: AdapterDisplayMeta;
  readonly [key: string]: unknown;
}

export const ADAPTER_TRANSPORTS: readonly AdapterTransport[] = [
  "official-api", "unofficial-bridge", "matrix-bridge", "http-bridge", "webhook", "edge", "plugin",
];

const EDGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Edge ids the built-in Mac and Upwork edge workers already use. */
export function isReservedEdgeId(edgeId: string): boolean {
  return ["cloud", "mac", "mac-edge", "upwork", "upwork-edge"].includes(edgeId) || edgeId.startsWith("mac-edge:");
}

function validateChannelExtras(id: string, ch: Readonly<Record<string, unknown>>): void {
  for (const key of ["mode", "edgeId", "module", "displayName"]) {
    if (ch[key] !== undefined && typeof ch[key] !== "string") {
      throw new Error(`Invalid config: channels.${id}.${key} must be a string`);
    }
  }
  if (ch.transport !== undefined && !ADAPTER_TRANSPORTS.includes(ch.transport as AdapterTransport)) {
    throw new Error(`Invalid config: channels.${id}.transport must be one of ${ADAPTER_TRANSPORTS.join(", ")}`);
  }
  if (ch.displayMeta !== undefined) {
    const meta = ch.displayMeta;
    if (!meta || typeof meta !== "object" || Array.isArray(meta) ||
        Object.values(meta).some(value => typeof value !== "string")) {
      throw new Error(`Invalid config: channels.${id}.displayMeta must be an object of strings`);
    }
  }
  if (ch.mode === "edge" && id !== "upwork" && ch.hostAffinity !== "mac") {
    const edgeId = typeof ch.edgeId === "string" && ch.edgeId.trim() ? ch.edgeId.trim() : id;
    if (!EDGE_ID_RE.test(edgeId) || isReservedEdgeId(edgeId)) {
      throw new Error(
        `Invalid config: channels.${id}.edgeId "${edgeId}" must be 1-64 letters, digits, ".", "_" or "-" ` +
        "and must not be a built-in edge id",
      );
    }
  }
}

export interface DecisionConfig {
  readonly enabled?: boolean;
  readonly provider?: "none" | "anthropic" | "openrouter" | "openai-compatible";
  readonly baseUrl?: string;
  readonly apiKeyEnv?: string;
  readonly model?: string;
  readonly policyVersion?: string;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly maxMessagesContext?: number;
  readonly autoApplyHighConfidence?: boolean;
}

export interface WebhooksConfig {
  /** Lets outbound webhooks target loopback, private and link-local addresses (self-hosted LAN). */
  readonly allowPrivateUrls: boolean;
  readonly allowedPrivateUrls?: readonly string[];
}

export interface ClassificationConfig {
  readonly promoDomains?: readonly string[];
  readonly automatedSenders?: readonly string[];
  readonly partnerClientIds?: readonly string[];
}

export interface CallsConfig {
  readonly enabled?: boolean;
  readonly dbPath?: string;
  readonly audioDir?: string;
  readonly livekitUrl?: string;
  readonly livekitPublicUrl?: string;
  readonly livekitApiKey?: string;
  readonly livekitApiKeyEnv?: string;
  readonly livekitApiSecret?: string;
  readonly livekitApiSecretEnv?: string;
  readonly recorderUrl?: string;
  readonly recorderApiKey?: string;
  readonly recorderApiKeyEnv?: string;
  readonly clientToken?: string;
  readonly clientTokenEnv?: string;
  readonly recorderCallbackBaseUrl?: string;
  readonly whisperUrl?: string;
  readonly matrixHomeserverUrl?: string;
  readonly matrixFocusUrl?: string;
  readonly matrixAllowedHomeservers?: readonly string[];
  readonly matrixAccessToken?: string;
  readonly matrixAccessTokenEnv?: string;
  readonly apnsKeyPath?: string;
  readonly apnsKeyId?: string;
  readonly apnsTeamId?: string;
  readonly apnsBundleId?: string;
  readonly apnsSandbox?: boolean;
  readonly webhookUrl?: string;
  readonly webhookSecret?: string;
  readonly webhookSecretEnv?: string;
  readonly autoRecordDefault?: boolean;
  readonly requireNoticeConfirmation?: boolean;
  readonly consentPolicy?: ConsentMode | ConsentPolicy;
  readonly retentionDays?: number;
  readonly ringingTimeoutMs?: number;
  readonly recordingStartTimeoutMs?: number;
  readonly recordingProcessingTimeoutMs?: number;
  readonly maxRecordingUploadBytes?: number;
}

export function hasRecordingNotice(policy: ConsentPolicy) {
  return policy.mode !== "off" || Object.values(policy.overrides ?? {}).some(mode => mode !== "off");
}

function resolveCalls(input: CallsConfig | undefined, env: NodeJS.ProcessEnv): CallsConfig | undefined {
  if (!input || input.enabled !== true) return input && { enabled: false };
  const secret = (value: string | undefined, name: string) => value?.trim() || env[name]?.trim();
  const consent = input.consentPolicy ?? "announcement";
  const policy = typeof consent === "string" ? { mode: consent } : consent;
  if (![policy.mode, ...Object.values(policy.overrides ?? {})].every(mode =>
    mode === "off" || mode === "beep" || mode === "announcement")) {
    throw new Error("Invalid config: calls.consentPolicy");
  }
  if (input.requireNoticeConfirmation !== undefined && typeof input.requireNoticeConfirmation !== "boolean") {
    throw new Error("Invalid config: calls.requireNoticeConfirmation must be a boolean");
  }
  const hasNotice = hasRecordingNotice(policy);
  if (!hasNotice && input.requireNoticeConfirmation) {
    throw new Error("Invalid config: calls.requireNoticeConfirmation requires a consentPolicy other than off");
  }
  return {
    ...input,
    livekitApiKey: secret(input.livekitApiKey, input.livekitApiKeyEnv ?? "LIVEKIT_API_KEY"),
    livekitApiSecret: secret(input.livekitApiSecret, input.livekitApiSecretEnv ?? "LIVEKIT_API_SECRET"),
    recorderApiKey: secret(input.recorderApiKey, input.recorderApiKeyEnv ?? "RECORDER_API_KEY"),
    clientToken: secret(input.clientToken, input.clientTokenEnv ?? "COMMS_CALLS_CLIENT_TOKEN"),
    matrixAccessToken: secret(input.matrixAccessToken, input.matrixAccessTokenEnv ?? "MATRIX_SERVICE_TOKEN"),
    webhookSecret: secret(input.webhookSecret, input.webhookSecretEnv ?? "COMMS_CALLS_WEBHOOK_SECRET"),
    matrixAllowedHomeservers: asStringList(input.matrixAllowedHomeservers, "calls.matrixAllowedHomeservers"),
    autoRecordDefault: input.autoRecordDefault === true,
    requireNoticeConfirmation: input.requireNoticeConfirmation ?? hasNotice,
    consentPolicy: policy,
    retentionDays: asNonNegativeInt(input.retentionDays, 0, "calls.retentionDays"),
    ringingTimeoutMs: asPositiveInt(input.ringingTimeoutMs, 90000, "calls.ringingTimeoutMs"),
    recordingStartTimeoutMs: asPositiveInt(input.recordingStartTimeoutMs, 90000, "calls.recordingStartTimeoutMs"),
    recordingProcessingTimeoutMs: asPositiveInt(input.recordingProcessingTimeoutMs, 3600000, "calls.recordingProcessingTimeoutMs"),
    maxRecordingUploadBytes: asPositiveInt(input.maxRecordingUploadBytes, 256 * 1024 * 1024, "calls.maxRecordingUploadBytes"),
  };
}

export interface CommsHubConfig {
  readonly webhooks: WebhooksConfig;
  readonly voice?: VoiceConfig;
  readonly style?: StyleConfig;
  readonly decision?: DecisionConfig;
  readonly classification?: ClassificationConfig;
  readonly calls?: CallsConfig;
  readonly version: string;
  readonly server: ServerConfig;
  readonly auth: AuthConfig;
  readonly contractorAccess: ContractorAccessConfig;
  readonly policy: PolicyConfig;
  readonly media: MediaConfig;
  readonly clients: readonly ClientConfig[];
  readonly channels: Readonly<Record<string, ChannelConfig>>;
  readonly ownerNames?: readonly string[];
  readonly mentionHandles?: readonly string[];
  readonly selfHandles?: readonly string[];
  readonly mutedHandles?: readonly string[];
}

export interface CommsHubConfigInput {
  readonly webhooks?: Partial<WebhooksConfig>;
  readonly voice?: VoiceConfig;
  readonly style?: StyleConfig;
  readonly decision?: DecisionConfig;
  readonly classification?: ClassificationConfig;
  readonly calls?: CallsConfig;
  readonly version?: string;
  readonly server?: Partial<ServerConfig>;
  readonly auth?: Omit<Partial<AuthConfig>, "cloudflareAccess"> & {
    readonly cloudflareAccess?: Partial<CloudflareAccessConfig>;
  };
  readonly contractorAccess?: ContractorAccessConfigInput;
  readonly policy?: Omit<Partial<PolicyConfig>, "quietHours"> & {
    readonly quietHours?: Partial<QuietHoursConfig>;
  };
  readonly media?: Partial<MediaConfig>;
  readonly clients?: readonly ClientConfig[];
  readonly channels?: Readonly<Record<string, Partial<ChannelConfig>>>;
  readonly ownerNames?: readonly string[];
  readonly mentionHandles?: readonly string[];
  readonly selfHandles?: readonly string[];
  readonly mutedHandles?: readonly string[];
}

export const HUB_VERSION = "0.1.0";

const DEFAULT_CHANNELS: Readonly<Record<string, ChannelConfig>> = {
  instagram: {
    enabled: false,
    allowSends: false,
    allowGroupSends: false,
    hostAffinity: "cloud",
    pollIntervalMs: 30000,
  },
  whatsapp: {
    enabled: false,
    allowSends: false,
    allowGroupSends: false,
    hostAffinity: "cloud",
    pollIntervalMs: 5000,
  },
  slack: {
    enabled: false,
    allowSends: false,
    allowGroupSends: false,
    hostAffinity: "cloud",
    pollIntervalMs: 5000,
  },
  gmail: {
    enabled: false,
    allowSends: false,
    allowGroupSends: false,
    hostAffinity: "cloud",
    pollIntervalMs: 15000,
  },
  upwork: {
    enabled: false,
    allowSends: false,
    allowGroupSends: false,
    hostAffinity: "cloud",
    pollIntervalMs: 30000,
  },
  imessage: {
    enabled: false,
    allowSends: false,
    allowGroupSends: false,
    hostAffinity: "mac",
    pollIntervalMs: 4000,
  },
  ...Object.fromEntries(["calls", "instantly", "telegram", "gchat", "chatwoot"].map(id => [
    id, { enabled: false, allowSends: false, allowGroupSends: false, hostAffinity: "cloud", pollIntervalMs: 30000 },
  ])),
};

function parseGateMode(raw: unknown): GateMode {
  if (raw === "report" || raw === "enforce") return raw;

  return "enforce";
}

function asNonNegativeInt(raw: unknown, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw new Error(`Invalid config: ${name} must be a non-negative integer`);
  }
  return raw;
}

function asPositiveInt(raw: unknown, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    throw new Error(`Invalid config: ${name} must be a positive integer`);
  }
  return raw;
}

function asHour(raw: unknown, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 23) {
    throw new Error(`Invalid config: ${name} must be an integer between 0 and 23`);
  }
  return raw;
}

function asStringList(raw: unknown, name: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some(value => typeof value !== "string")) {
    throw new Error(`Invalid config: ${name} must be an array of strings`);
  }
  return [...new Set(raw.map((value: string) => value.trim()).filter(Boolean))];
}

function privateTargets(raw: unknown): string[] {
  return asStringList(raw, "webhooks.allowedPrivateUrls").map(value => {
    const url = URL.parse(value);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        value.includes("#") || !isIP(url.hostname.replace(/^\[|\]$/g, ""))) {
      throw new Error("Invalid config: webhooks.allowedPrivateUrls requires HTTP(S) IP literals without credentials or fragments");
    }
    return url.href;
  });
}

const ISO_DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function isIsoDateTime(raw: unknown): raw is string {
  const day = typeof raw === "string" ? ISO_DATE_TIME_RE.exec(raw)?.[1] : undefined;
  if (!day || !Number.isFinite(Date.parse(String(raw)))) return false;
  const midnight = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(midnight) && new Date(midnight).toISOString().startsWith(day);
}

function contractorAccess(
  raw: unknown, auth: AuthConfig, server: Pick<ServerConfig, "port" | "insecureTestMode">,
): ContractorAccessConfig {
  const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
  const input = (raw ?? {}) as ContractorAccessConfigInput;
  const host = text(input.host) || "127.0.0.1";
  const port = asNonNegativeInt(input.port, 4742, "contractorAccess.port");
  if (input.enabled !== true) {
    return { enabled: false, host, port, cloudflareAccess: { teamDomain: "", audience: "" }, publicUrl: null, people: [] };
  }

  const fail = (message: string): never => {
    throw new Error(`Invalid config: contractorAccess.${message}`);
  };
  if (server.insecureTestMode) fail("enabled cannot be used with server.insecureTestMode, which opens the owner's API to anyone");
  const teamDomain = text(input.cloudflareAccess?.teamDomain);
  const audience = text(input.cloudflareAccess?.audience);
  if (!teamDomain || !audience) fail("cloudflareAccess needs a teamDomain and an audience");
  if (audience === auth.cloudflareAccess.audience) {
    fail("cloudflareAccess.audience must differ from auth.cloudflareAccess.audience, or contractors could use the owner's API");
  }
  if (port > 65535) fail("port must be <= 65535");
  if (port !== 0 && port === server.port) fail("port must differ from server.port");
  const publicUrl = input.publicUrl ? URL.parse(text(input.publicUrl)) : null;
  if (input.publicUrl && (publicUrl?.protocol !== "https:" || publicUrl.href !== `${publicUrl.origin}/`)) {
    fail("publicUrl must be an https address without a path, like https://contractors.example.com");
  }
  const listed = input.people ?? [];
  if (input.people !== undefined && !Array.isArray(input.people)) fail("people must be an array");

  const ids = new Set<string>();
  const emails = new Set<string>();
  const people = listed.map((person, i): ContractorPersonConfig => {
    const at = `people[${i}]`;
    const id = text(person?.id);
    const name = text(person?.name);
    const email = text(person?.email).toLowerCase();
    if (!id || ids.has(id)) fail(`${at}.id must be set and unique`);
    if (!name) fail(`${at}.name must be set`);
    if (!email || emails.has(email)) fail(`${at}.email must be set and unique`);
    if (auth.tailscaleAllowedLogins.includes(email)) {
      fail(`${at}.email is also in auth.tailscaleAllowedLogins, which gives full access`);
    }
    ids.add(id);
    emails.add(email);
    if (!Array.isArray(person.threads)) fail(`${at}.threads must be an array`);
    const threadIds = new Set<string>();
    const threads = person.threads.map((thread, j): ContractorThreadConfig => {
      const threadId = text(thread?.id);
      if (!threadId || threadIds.has(threadId)) fail(`${at}.threads[${j}].id must be set and unique`);
      if (/[*?%]/.test(threadId)) fail(`${at}.threads[${j}].id must not contain a wildcard`);
      if (!isIsoDateTime(thread.visibleFrom)) {
        fail(`${at}.threads[${j}].visibleFrom must be an ISO date and time with a zone, like 2026-01-31T00:00:00Z`);
      }
      threadIds.add(threadId);
      return { id: threadId, visibleFrom: thread.visibleFrom };
    });
    return { id, name, email, threads };
  });
  return { enabled: true, host, port, cloudflareAccess: { teamDomain, audience }, publicUrl: publicUrl?.origin ?? null, people };
}

function ensureUnsortedClient(clients: readonly ClientConfig[]): ClientConfig[] {
  const list = clients.map((c) => ({
    id: c.id,
    name: c.name,
    slug: c.slug ?? null,
    repoPath: c.repoPath ?? null,
    rules: Array.isArray(c.rules) ? [...c.rules] : [],
  }));
  if (!list.some((c) => c.id === "unsorted")) {
    list.push({
      id: "unsorted",
      name: "Unsorted",
      slug: "unsorted",
      repoPath: null,
      rules: [],
    });
  }
  return list;
}

export function createDefaultConfig(overrides: CommsHubConfigInput = {}): CommsHubConfig {
  return validateConfig(overrides, {});
}

export function validateConfig(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): CommsHubConfig {
  if (raw !== null && raw !== undefined && typeof raw !== "object") {
    throw new Error("Invalid config: root must be an object");
  }
  const input = (raw ?? {}) as CommsHubConfigInput;

  const portOverride = env.COMMS_HUB_PORT?.trim();
  const port = asNonNegativeInt(portOverride ? Number(portOverride) : input.server?.port, 4740, "server.port");
  if (port > 65535) {
    throw new Error("Invalid config: server.port must be <= 65535");
  }
  const server: ServerConfig = {
    host: env.COMMS_HUB_HOST?.trim() || (input.server?.host ?? "127.0.0.1"),
    port,
    dbPath: env.COMMS_HUB_DB_PATH?.trim() || (input.server?.dbPath ?? ":memory:"),
    mediaDir: env.COMMS_HUB_MEDIA_DIR?.trim() || (input.server?.mediaDir ?? ":memory:"),
    insecureTestMode: Boolean(input.server?.insecureTestMode ?? false),
  };

  const bearerTokenEnv = input.auth?.bearerTokenEnv ?? "COMMS_HUB_TOKEN";
  const edgeTokenEnv = input.auth?.edgeTokenEnv ?? "COMMS_HUB_EDGE_TOKEN";
  const resolvedBearer =
    input.auth?.bearerToken ??
    (bearerTokenEnv ? env[bearerTokenEnv]?.trim() || undefined : undefined);
  const resolvedEdge =
    input.auth?.edgeToken ??
    (edgeTokenEnv ? env[edgeTokenEnv]?.trim() || undefined : undefined);

  const webhookSecretEnv = input.auth?.webhookSecretEnv ?? "COMMS_HUB_WEBHOOK_SECRET";
  const actionSecretEnv = input.auth?.actionSecretEnv ?? "COMMS_HUB_ACTION_SECRET";
  const resolvedActionSecret =
    input.auth?.actionSecret?.trim() ||
    (actionSecretEnv ? env[actionSecretEnv]?.trim() || undefined : undefined);
  const auth: AuthConfig = {
    actionSecret: resolvedActionSecret,
    actionSecretEnv,
    webhookSecretEnv,
    webhookSecret: (input.auth?.webhookSecret ?? env[webhookSecretEnv])?.trim(),
    bearerToken: resolvedBearer,
    bearerTokenEnv,
    edgeToken: resolvedEdge,
    edgeTokenEnv,
    tailscaleAllowedLogins: Array.isArray(input.auth?.tailscaleAllowedLogins)
      ? input.auth.tailscaleAllowedLogins.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
      : [],
    cloudflareAccess: {
      enabled: Boolean(input.auth?.cloudflareAccess?.enabled ?? false),
      teamDomain: String(input.auth?.cloudflareAccess?.teamDomain ?? "").trim(),
      audience: String(input.auth?.cloudflareAccess?.audience ?? "").trim(),
    },
  };

  const quietHours: QuietHoursConfig = {
    enabled: Boolean(input.policy?.quietHours?.enabled ?? false),
    timezone: String(input.policy?.quietHours?.timezone ?? "UTC").trim() || "UTC",
    startHour: asHour(input.policy?.quietHours?.startHour, 22, "policy.quietHours.startHour"),
    endHour: asHour(input.policy?.quietHours?.endHour, 7, "policy.quietHours.endHour"),
  };

  const policy: PolicyConfig = {
    mode: parseGateMode(input.policy?.mode ?? "enforce"),
    duplicateWindowSeconds: asPositiveInt(
      input.policy?.duplicateWindowSeconds,
      86400,
      "policy.duplicateWindowSeconds",
    ),
    duplicateShortWindowSeconds: asPositiveInt(
      input.policy?.duplicateShortWindowSeconds,
      600,
      "policy.duplicateShortWindowSeconds",
    ),
    duplicateShortMaxChars: asPositiveInt(
      input.policy?.duplicateShortMaxChars,
      15,
      "policy.duplicateShortMaxChars",
    ),
    maxWords: asPositiveInt(input.policy?.maxWords, 160, "policy.maxWords"),
    maxChars:
      input.policy?.maxChars !== undefined
        ? asPositiveInt(input.policy.maxChars, 4000, "policy.maxChars")
        : undefined,
    draftTtlMs: asPositiveInt(input.policy?.draftTtlMs, 15 * 60 * 1000, "policy.draftTtlMs"),
    firstMessagesPerDay: asPositiveInt(input.policy?.firstMessagesPerDay, 10, "policy.firstMessagesPerDay"),
    doNotContact: Array.isArray(input.policy?.doNotContact) ? [...input.policy.doNotContact] : [],
    neverTellTerms: Array.isArray(input.policy?.neverTellTerms)
      ? input.policy.neverTellTerms.map((t) => String(t)).filter(Boolean)
      : [],
    developers: Array.isArray(input.policy?.developers) ? [...input.policy.developers] : [],
    quietHours,
  };

  const media: MediaConfig = {
    transcriptionConcurrency: asPositiveInt(input.media?.transcriptionConcurrency, 2, "media.transcriptionConcurrency"),
    transcriptionBackoffMs: asPositiveInt(input.media?.transcriptionBackoffMs, 1000, "media.transcriptionBackoffMs"),
    maxAttachmentBytes: asPositiveInt(
      input.media?.maxAttachmentBytes,
      MAX_MESSAGE_FILE_BYTES,
      "media.maxAttachmentBytes",
    ),
    whisperUrl: String(input.media?.whisperUrl ?? "").trim(),
    ttsUrl: String(input.media?.ttsUrl ?? "").trim(),
  };

  const voice: VoiceConfig = {
    tts: input.voice?.tts ?? (media.ttsUrl ? { provider: "http-custom", ttsUrl: media.ttsUrl } : { provider: "none" }),
    stt: input.voice?.stt ?? (media.whisperUrl ? { provider: "http-whisper", whisperUrl: media.whisperUrl } : { provider: "none" }),
    presets: input.voice?.presets ?? [],
  };
  const style = input.style ?? {};
  const decision: DecisionConfig = {
    enabled: Boolean(input.decision?.enabled ?? false),
    provider: input.decision?.provider ?? "none",
    baseUrl: input.decision?.baseUrl?.trim() || undefined,
    apiKeyEnv: input.decision?.apiKeyEnv?.trim() || undefined,
    model: input.decision?.model?.trim() || undefined,
    policyVersion: input.decision?.policyVersion?.trim() || "v1",
    concurrency:
      input.decision?.concurrency !== undefined
        ? asPositiveInt(input.decision.concurrency, 4, "decision.concurrency")
        : 4,
    timeoutMs:
      input.decision?.timeoutMs !== undefined
        ? asPositiveInt(input.decision.timeoutMs, 15_000, "decision.timeoutMs")
        : 15_000,
    maxMessagesContext:
      input.decision?.maxMessagesContext !== undefined
        ? asPositiveInt(input.decision.maxMessagesContext, 5, "decision.maxMessagesContext")
        : 5,
    autoApplyHighConfidence: Boolean(input.decision?.autoApplyHighConfidence ?? false),
  };
  if (!["none", "anthropic", "openrouter", "openai-compatible"].includes(decision.provider!)) {
    throw new Error("Invalid config: unsupported decision provider");
  }
  if (!["none", "http-custom", "elevenlabs", "openai-compatible"].includes(voice.tts!.provider) ||
      !["none", "http-whisper", "openai-compatible"].includes(voice.stt!.provider) ||
      (style.rewriter && !["none", "anthropic", "openrouter", "openai-compatible"].includes(style.rewriter.provider))) {
    throw new Error("Invalid config: unsupported voice or style provider");
  }
  const ids = new Set<string>();
  for (const preset of voice.presets ?? []) {
    if (!preset.id?.trim() || ids.has(preset.id) || !preset.label?.trim() || typeof preset.supportsExpressive !== "boolean") {
      throw new Error("Invalid config: invalid or duplicate voice preset");
    }
    ids.add(preset.id);
  }

  const clients = ensureUnsortedClient(
    Array.isArray(input.clients) ? input.clients : [],
  );

  const channels: Record<string, ChannelConfig> = {};
  for (const [id, def] of Object.entries(DEFAULT_CHANNELS)) {
    channels[id] = { ...def };
  }
  if (input.channels && typeof input.channels === "object") {
    for (const [id, rawCh] of Object.entries(input.channels)) {
      if (!rawCh || typeof rawCh !== "object") continue;
      const base = channels[id] ?? {
        enabled: false,
        allowSends: false,
        allowGroupSends: false,
        hostAffinity: "cloud" as HostAffinity,
        pollIntervalMs: 10000,
      };
      validateChannelExtras(id, { ...base, ...rawCh });
      channels[id] = {
        ...base,
        ...rawCh,
        enabled: Boolean(rawCh.enabled ?? base.enabled),
        allowSends: id !== "calls" && Boolean(rawCh.allowSends ?? base.allowSends),
        allowGroupSends: Boolean(rawCh.allowGroupSends ?? base.allowGroupSends ?? false),
        hostAffinity: rawCh.hostAffinity ?? base.hostAffinity ?? "cloud",
        pollIntervalMs:
          rawCh.pollIntervalMs !== undefined
            ? asPositiveInt(rawCh.pollIntervalMs, base.pollIntervalMs ?? 5000, `channels.${id}.pollIntervalMs`)
            : base.pollIntervalMs,
      };
    }
  }

  const selfHandles = Array.isArray(input.selfHandles)
    ? input.selfHandles.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const rules = input.classification;
  if (rules !== undefined && (!rules || typeof rules !== "object" || Array.isArray(rules))) {
    throw new Error("Invalid config: classification must be an object");
  }
  const mutedHandles = Array.isArray(input.mutedHandles)
    ? input.mutedHandles.map((s) => String(s).trim()).filter(Boolean)
    : [];

  return {
    voice,
    style,
    decision,
    classification: rules && {
      promoDomains: asStringList(rules.promoDomains, "classification.promoDomains"),
      automatedSenders: asStringList(rules.automatedSenders, "classification.automatedSenders"),
      partnerClientIds: asStringList(rules.partnerClientIds, "classification.partnerClientIds"),
    },
    version: input.version ?? HUB_VERSION,
    server,
    auth,
    ...(input.calls && { calls: resolveCalls(input.calls, env) }),
    contractorAccess: contractorAccess(input.contractorAccess, auth, server),
    policy,
    media,
    webhooks: {
      allowPrivateUrls: input.webhooks?.allowPrivateUrls === true,
      allowedPrivateUrls: privateTargets(input.webhooks?.allowedPrivateUrls),
    },
    clients,
    channels,
    ownerNames: asStringList(input.ownerNames, "ownerNames"),
    mentionHandles: asStringList(input.mentionHandles, "mentionHandles"),
    selfHandles,
    mutedHandles,
  };
}

export function loadConfig(
  configPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): CommsHubConfig {
  const target = configPath ?? env.COMMS_HUB_CONFIG;
  if (!target) {
    return validateConfig({}, env);
  }
  if (!existsSync(target)) {
    throw new Error(`Config file not found: ${target}`);
  }
  const text = readFileSync(target, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Failed to parse config file ${target}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  return validateConfig(parsed, env);
}
