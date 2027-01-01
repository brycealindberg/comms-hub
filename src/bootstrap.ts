import type {
  AdapterCapabilities,
  AdapterDisplayMeta,
  AdapterTransport,
  ChannelAdapter,
  ChannelId,
} from "@comms-hub/contracts";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { HttpBridgeAdapter, MatrixAdapter, type HttpBridgeOptions, type MatrixOptions } from "@comms-hub/adapter-sdk";
import { InstagramAdapter } from "@comms-hub/adapter-instagram";
import { IMessageAdapter } from "@comms-hub/adapter-imessage";
import { ADAPTER_TRANSPORTS, createExtraAdapter, loadConfig, type ChannelConfig, type CommsHubConfig } from "@comms-hub/core";
import { GmailAdapter, type GmailAccountConfig } from "@comms-hub/adapter-gmail";
import { SlackAdapter } from "@comms-hub/adapter-slack";
import { UpworkAdapter } from "@comms-hub/adapter-upwork";
import { WhatsAppAdapter, WhatsAppMatrixAdapter } from "@comms-hub/adapter-whatsapp";

function readString(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = obj[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readSecret(
  obj: Readonly<Record<string, unknown>>,
  valueKey: string,
  envKey: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const direct = readString(obj, valueKey);
  if (direct) return direct;
  const envName = readString(obj, envKey);
  if (envName) {
    const fromEnv = env[envName]?.trim();
    if (fromEnv) return fromEnv;
  }
  return undefined;
}

const BUILT_IN_CHANNELS: ReadonlySet<string> = new Set([
  "whatsapp", "slack", "gmail", "upwork", "imessage", "instagram",
]);

/** What a custom adapter factory or plugin receives. */
export interface AdapterFactoryContext {
  readonly channel: ChannelId;
  /** This channel's entry from `config.channels`. */
  readonly options: Readonly<ChannelConfig>;
  readonly env: NodeJS.ProcessEnv;
}

export type AdapterFactory = (ctx: AdapterFactoryContext) => ChannelAdapter | null | undefined;
export type AsyncAdapterFactory = (
  ctx: AdapterFactoryContext,
) => ChannelAdapter | null | undefined | Promise<ChannelAdapter | null | undefined>;

/**
 * Factories for channels the built-in modes do not cover. A factory is looked up by the
 * channel's `mode` first, then by the channel id.
 */
export class AdapterRegistry {
  private readonly factories = new Map<string, AdapterFactory>();

  register(key: string, factory: AdapterFactory): this {
    if (!key.trim()) throw new Error("Adapter registry key must be non-empty");
    this.factories.set(key, factory);
    return this;
  }

  get(key: string): AdapterFactory | undefined {
    return this.factories.get(key);
  }

  has(key: string): boolean {
    return this.factories.has(key);
  }
}

function readDisplayMeta(obj: Readonly<Record<string, unknown>>): AdapterDisplayMeta | undefined {
  const raw = obj.displayMeta;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const meta = raw as Readonly<Record<string, unknown>>;
  const out: { label?: string; shortLabel?: string; accentHex?: string; icon?: string } = {};
  for (const key of ["label", "shortLabel", "accentHex", "icon"] as const) {
    const value = readString(meta, key);
    if (value) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

function readTransport(obj: Readonly<Record<string, unknown>>): AdapterTransport | undefined {
  const value = obj.transport;
  return ADAPTER_TRANSPORTS.includes(value as AdapterTransport) ? value as AdapterTransport : undefined;
}

function readCapabilities(obj: Readonly<Record<string, unknown>>): Partial<AdapterCapabilities> | undefined {
  const raw = obj.capabilities;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw).filter(([, value]) => typeof value === "boolean");
  return entries.length ? Object.fromEntries(entries) as Partial<AdapterCapabilities> : undefined;
}

function httpBridgeOptions(
  channel: Readonly<Record<string, unknown>>,
  env: NodeJS.ProcessEnv,
): HttpBridgeOptions {
  const timeoutMs = channel.timeoutMs;
  return {
    baseUrl: readString(channel, "baseUrl"),
    apiKey: readSecret(channel, "apiKey", "apiKeyEnv", env),
    bearerToken: readSecret(channel, "bearerToken", "bearerTokenEnv", env),
    authHeader: readString(channel, "authHeader"),
    displayName: readString(channel, "displayName"),
    displayMeta: readDisplayMeta(channel),
    transport: readTransport(channel),
    capabilities: readCapabilities(channel),
    allowSends: channel.allowSends === true,
    allowGroupSends: channel.allowGroupSends === true,
    ...(typeof timeoutMs === "number" && Number.isInteger(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
  };
}

function parseGmailAccounts(
  raw: unknown,
  env: NodeJS.ProcessEnv,
): GmailAccountConfig[] {
  if (!Array.isArray(raw)) return [];
  const accounts: GmailAccountConfig[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Readonly<Record<string, unknown>>;
    const email = readString(rec, "email");
    if (!email) continue;
    accounts.push({
      accountId: readString(rec, "accountId"),
      email,
      clientId: readSecret(rec, "clientId", "clientIdEnv", env),
      clientSecret: readSecret(rec, "clientSecret", "clientSecretEnv", env),
      refreshToken: readSecret(rec, "refreshToken", "refreshTokenEnv", env),
      accessToken: readSecret(rec, "accessToken", "accessTokenEnv", env),
      tokenEndpoint: readString(rec, "tokenEndpoint"),
      apiBaseUrl: readString(rec, "apiBaseUrl"),
      query: readString(rec, "query"),
    });
  }
  return accounts;
}

export function buildConfiguredCloudAdapters(
  config: CommsHubConfig,
  env: NodeJS.ProcessEnv = process.env,
  registry?: AdapterRegistry,
): ChannelAdapter[] {
  const adapters: ChannelAdapter[] = [];
  function matrixOptions(channel: Readonly<Record<string, unknown>>): MatrixOptions {
    const syncTimeoutMs = channel.syncTimeoutMs;
    return {
      homeserverUrl: readString(channel, "homeserverUrl") ?? "",
      homeserverAddress: readString(channel, "homeserverAddress"),
      accessToken: readSecret(channel, "accessToken", "accessTokenEnv", env) ?? "",
      managementRoom: readSecret(channel, "managementRoom", "managementRoomEnv", env) ?? "",
      user: readSecret(channel, "user", "userEnv", env),
      bot: readSecret(channel, "bot", "botEnv", env),
      selfUsers: readSecret(channel, "selfUsers", "selfUsersEnv", env)?.split(",").map(s => s.trim()),
      allowSends: channel.allowSends === true,
      allowGroupSends: channel.allowGroupSends === true,
      displayName: readString(channel, "displayName"),
      protocolId: readString(channel, "protocolId"),
      botPattern: readString(channel, "botPattern"),
      displayMeta: readDisplayMeta(channel),
      ...(typeof syncTimeoutMs === "number" && Number.isInteger(syncTimeoutMs) && syncTimeoutMs >= 0
        ? { syncTimeoutMs }
        : {}),
      realtime: channel.realtime === true,
    };
  }

  const ig = config.channels.instagram;
  if (ig?.enabled) {
    adapters.push(new InstagramAdapter({
      ...matrixOptions(ig),
      guardPath: config.server.dbPath === ":memory:" ? undefined :
        join(dirname(config.server.dbPath), "instagram-guard.json"),
    }));
  }

  const im = config.channels.imessage;
  if (im?.enabled && im.backend === "imessage-rs") {
    adapters.push(new IMessageAdapter({
      backend: "imessage-rs", baseUrl: readString(im, "baseUrl"),
      token: env[readString(im, "tokenEnv") ?? "IMESSAGE_RS_TOKEN"]?.trim(),
      allowSends: im.allowSends, allowGroupSends: im.allowGroupSends,
    }));
  }

  const wa = config.channels.whatsapp as Readonly<Record<string, unknown>> | undefined;
  if (wa && wa.enabled === true) {
    const shimBaseUrl = readString(wa, "shimBaseUrl");
    const apiKey = readSecret(wa, "apiKey", "apiKeyEnv", env) ?? "";
    if (wa.mode === "matrix") {
      adapters.push(new WhatsAppMatrixAdapter(matrixOptions(wa)));
    } else if (shimBaseUrl) {
      const adapter = new WhatsAppAdapter({
        shimBaseUrl,
        apiKey,
        allowSends: wa.allowSends === true,
        allowGroupSends: wa.allowGroupSends === true,
      });
      // WARNING: The v1 shim advertises voice support but would send the script as text.
      if (adapter.manifest.version === "0.1.0") {
        Object.assign(adapter.manifest.capabilities, { voiceNotes: false });
      }
      adapters.push(adapter);
    }
  }

  const slack = config.channels.slack as Readonly<Record<string, unknown>> | undefined;
  if (slack && slack.enabled === true) {
    const bridgeBaseUrl = readString(slack, "bridgeBaseUrl");
    if (bridgeBaseUrl) {
      adapters.push(
        new SlackAdapter({
          bridgeBaseUrl,
          apiKey: readSecret(slack, "apiKey", "apiKeyEnv", env),
          bearerToken: readSecret(slack, "bearerToken", "bearerTokenEnv", env),
          allowSends: slack.allowSends === true,
          allowGroupSends: slack.allowGroupSends === true,
        }),
      );
    }
  }

  const gmail = config.channels.gmail as Readonly<Record<string, unknown>> | undefined;
  if (gmail && gmail.enabled === true) {
    const accounts = parseGmailAccounts(gmail.accounts, env);
    adapters.push(
      new GmailAdapter({
        accounts,
        probeOnHealth: false,
        watchTopicName: readString(gmail, "watchTopicName"),
        allowSends: gmail.allowSends === true,
        allowGroupSends: gmail.allowGroupSends === true,
      }),
    );
  }

  const upwork = config.channels.upwork as Readonly<Record<string, unknown>> | undefined;
  if (upwork && upwork.enabled === true && upwork.mode !== "edge") {
    adapters.push(
      new UpworkAdapter({
        bridgeCommand: readString(upwork, "bridgeCommand"),
        httpBaseUrl: readString(upwork, "httpBaseUrl"),
        httpApiKey: readSecret(upwork, "httpApiKey", "apiKeyEnv", env),
        allowSends: upwork.allowSends === true,
        allowGroupSends: upwork.allowGroupSends === true,
      }),
    );
  }

  for (const [channelId, chCfg] of Object.entries(config.channels)) {
    if (BUILT_IN_CHANNELS.has(channelId) || !chCfg?.enabled) continue;
    const mode = typeof chCfg.mode === "string" ? chCfg.mode : "";
    const factory = (mode && registry?.get(mode)) || registry?.get(channelId);
    if (factory) {
      const adapter = factory({ channel: channelId, options: chCfg, env });
      if (adapter) adapters.push(assertPluginAdapter(adapter, channelId, `registry factory "${mode || channelId}"`));
      continue;
    }
    const extra = createExtraAdapter(channelId, chCfg, env);
    if (extra) adapters.push(extra);
    else if (mode === "matrix") {
      adapters.push(new MatrixAdapter(channelId, matrixOptions(chCfg)));
    } else if (mode === "http-bridge") {
      adapters.push(new HttpBridgeAdapter(channelId, httpBridgeOptions(chCfg, env)));
    } else if (mode === "webhook") {
      adapters.push(new HttpBridgeAdapter(channelId, {
        ...httpBridgeOptions(chCfg, env), webhookOnly: true, transport: "webhook",
      }));
    }
  }

  return adapters;
}

function assertPluginAdapter(value: unknown, channelId: ChannelId, source: string): ChannelAdapter {
  const adapter = value as Partial<ChannelAdapter> | null;
  const manifest = adapter?.manifest;
  const problems: string[] = [];
  if (!adapter || typeof adapter !== "object") problems.push("is not an object");
  else {
    if (!manifest || typeof manifest !== "object") problems.push("has no manifest");
    else {
      if (manifest.id !== channelId) problems.push(`manifest.id is "${String(manifest.id)}", expected "${channelId}"`);
      if (typeof manifest.displayName !== "string" || !manifest.displayName) problems.push("manifest.displayName is missing");
      if (manifest.hostAffinity !== "cloud" && manifest.hostAffinity !== "mac") problems.push("manifest.hostAffinity must be cloud or mac");
      if (!manifest.capabilities || typeof manifest.capabilities !== "object") problems.push("manifest.capabilities is missing");
    }
    for (const method of ["health", "syncSince", "fetchThreadHistory", "send"] as const) {
      if (typeof adapter[method] !== "function") problems.push(`${method}() is missing`);
    }
  }
  if (problems.length) {
    throw new Error(`Adapter for channel "${channelId}" from ${source} is invalid: ${problems.join("; ")}`);
  }
  return adapter as ChannelAdapter;
}

function pluginSpecifier(moduleRef: string, configDir: string): string {
  if (moduleRef.startsWith("file:")) return moduleRef;
  if (moduleRef.startsWith(".") || isAbsolute(moduleRef)) {
    return pathToFileURL(resolve(configDir, moduleRef)).href;
  }
  return moduleRef;
}

/**
 * Builds every adapter `buildConfiguredCloudAdapters` builds, then imports each
 * `mode: "plugin"` channel's `module` and calls its `createAdapter` (or default) export.
 * Relative module paths resolve against `configDir`, else the working directory.
 */
export async function loadConfiguredCloudAdapters(
  config: CommsHubConfig,
  env: NodeJS.ProcessEnv = process.env,
  opts: { readonly configDir?: string; readonly registry?: AdapterRegistry } = {},
): Promise<ChannelAdapter[]> {
  const adapters = buildConfiguredCloudAdapters(config, env, opts.registry);
  const configDir = opts.configDir ?? process.cwd();
  for (const [channelId, chCfg] of Object.entries(config.channels)) {
    if (BUILT_IN_CHANNELS.has(channelId) || !chCfg?.enabled || chCfg.mode !== "plugin") continue;
    const mode = chCfg.mode;
    if (opts.registry?.get(mode) || opts.registry?.get(channelId)) continue;
    const moduleRef = readString(chCfg, "module");
    if (!moduleRef) throw new Error(`channels.${channelId}.module is required for mode "plugin"`);
    let mod: Record<string, unknown>;
    try {
      mod = await import(pluginSpecifier(moduleRef, configDir)) as Record<string, unknown>;
    } catch (err) {
      throw new Error(
        `Could not load plugin for channel "${channelId}" from "${moduleRef}": ` +
        (err instanceof Error ? err.message : String(err)),
        { cause: err },
      );
    }
    const factory = typeof mod.createAdapter === "function" ? mod.createAdapter as AsyncAdapterFactory :
      typeof mod.default === "function" ? mod.default as AsyncAdapterFactory : null;
    if (!factory) {
      throw new Error(`Plugin "${moduleRef}" for channel "${channelId}" must export createAdapter() or a default function`);
    }
    const adapter = await factory({ channel: channelId, options: chCfg, env });
    adapters.push(assertPluginAdapter(adapter, channelId, `plugin "${moduleRef}"`));
  }
  return adapters;
}

export function loadHubWithAdapters(
  configPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): { config: CommsHubConfig; adapters: ChannelAdapter[] } {
  const config = loadConfig(configPath, env);
  return { config, adapters: buildConfiguredCloudAdapters(config, env) };
}

export async function loadHubWithAdaptersAsync(
  configPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { readonly registry?: AdapterRegistry } = {},
): Promise<{ config: CommsHubConfig; adapters: ChannelAdapter[] }> {
  const config = loadConfig(configPath, env);
  const target = configPath ?? env.COMMS_HUB_CONFIG;
  const configDir = target ? dirname(resolve(target)) : process.cwd();
  return { config, adapters: await loadConfiguredCloudAdapters(config, env, { configDir, registry: opts.registry }) };
}
