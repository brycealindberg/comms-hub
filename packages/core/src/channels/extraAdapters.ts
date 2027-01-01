import { CallsAdapter } from "@comms-hub/adapter-calls";
import { InstantlyAdapter } from "@comms-hub/adapter-instantly";
import { TelegramAdapter, TelegramBridgeAdapter } from "@comms-hub/adapter-telegram";
import { GoogleChatAdapter } from "@comms-hub/adapter-gchat";
import { ChatwootAdapter } from "@comms-hub/adapter-chatwoot";
import type { ChannelAdapter } from "@comms-hub/contracts";
import type { ChannelConfig } from "../config.ts";

export function createExtraAdapter(id: string, cfg: ChannelConfig, env: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): ChannelAdapter | undefined {
  if (!cfg.enabled || ["matrix", "edge", "plugin"].includes(cfg.mode ?? "")) return;
  const str = (key: string) => typeof cfg[key] === "string" ? cfg[key].trim() : undefined;
  const secret = (key: string, fallback: string) => str(key) || env[str(key + "Env") || fallback]?.trim() || "";
  const common = { accountId: str("accountId"), baseUrl: str("baseUrl"), allowSends: cfg.allowSends,
    allowGroupSends: cfg.allowGroupSends, fetchImpl };
  if (id === "telegram" && cfg.mode === "http-bridge") {
    return new TelegramBridgeAdapter({ ...common, apiKey: secret("apiKey", "TELEGRAM_BRIDGE_API_KEY"),
      bearerToken: secret("bearerToken", "TELEGRAM_BRIDGE_TOKEN"), authHeader: str("authHeader") });
  }
  if (cfg.mode === "http-bridge" || (cfg.mode === "webhook" && !["calls", "telegram"].includes(id))) return;
  switch (id) {
    case "calls":
      return new CallsAdapter({ ...common, jsonlPath: str("jsonlPath"), feedUrl: str("feedUrl"),
        bearerToken: secret("bearerToken", "CALLS_FEED_TOKEN") });
    case "instantly": return new InstantlyAdapter({ ...common, apiKey: secret("apiKey", "INSTANTLY_API_KEY") });
    case "telegram": return new TelegramAdapter({ ...common, botToken: secret("botToken", "TELEGRAM_BOT_TOKEN") });
    case "gchat": return new GoogleChatAdapter({ ...common, accessToken: secret("accessToken", "GCHAT_ACCESS_TOKEN"), selfUser: str("selfUser") });
    case "chatwoot": return new ChatwootAdapter({ ...common, accountId: str("accountId") ?? "", baseUrl: str("baseUrl") ?? "",
      token: secret("token", "CHATWOOT_TOKEN") });
  }
}
