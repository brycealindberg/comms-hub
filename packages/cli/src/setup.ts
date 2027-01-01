import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { HubHealthResponse } from "@comms-hub/contracts";
import { loadConfig } from "../../core/src/config.ts";

export async function initialize(dir: string, owner: string | undefined, interactive: boolean, signal?: AbortSignal) {
  const configPath = resolve(dir, "comms.config.json");
  const envPath = resolve(dir, ".env");
  for (const path of [configPath, envPath]) {
    if (existsSync(path)) throw new Error(`Refusing to overwrite ${path}`);
  }
  if (interactive && owner === undefined) {
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    try {
      owner = await prompt.question("Your name for digest mentions (optional): ", { signal });
    } finally {
      prompt.close();
    }
  }
  const starter = JSON.parse(readFileSync(new URL("../../../comms.config.example.json", import.meta.url), "utf8"));
  delete starter._readme;
  starter.ownerNames = owner?.trim() ? [owner.trim()] : [];
  starter.mentionHandles = [];
  for (const channel of Object.values(starter.channels) as Record<string, unknown>[]) {
    Object.assign(channel, { enabled: false, allowSends: false, allowGroupSends: false });
  }
  const env = ["TOKEN", "EDGE_TOKEN", "WEBHOOK_SECRET", "ACTION_SECRET"]
    .map(key => `COMMS_HUB_${key}=${randomBytes(32).toString("hex")}\n`).join("");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const options = { flag: "wx", mode: 0o600 };
  writeFileSync(configPath, JSON.stringify(starter, null, 2) + "\n", options);
  writeFileSync(envPath, env, options);
  return { configPath, envPath };
}

export function diagnostics(
  env: Readonly<Record<string, string | undefined>>, token: string | undefined, health?: HubHealthResponse,
) {
  const warnings: string[] = [];
  const path = env.COMMS_HUB_CONFIG || "comms.config.json";
  const writers = new Set(health?.channels.filter(c => c.allowSends).map(c => c.channel));
  let configError = false;
  if (!token?.trim()) warnings.push("Set COMMS_HUB_TOKEN or use --token for bearer authentication.");
  if (!existsSync(path) && !env.COMMS_HUB_CONFIG) {
    warnings.push("No local config. For self-hosting run comms-hub init or set COMMS_HUB_CONFIG.");
  } else {
    try {
      const config = loadConfig(path, env);
      if (config.server.insecureTestMode) warnings.push("Disable server.insecureTestMode before accepting connections.");
      if (config.server.dbPath === ":memory:") warnings.push("Set server.dbPath to persist data between restarts.");
      for (const [id, channel] of Object.entries(config.channels)) {
        if (!channel.enabled) continue;
        if (channel.allowSends) writers.add(id);
        const keys = channel.mode === "matrix" ? ["accessTokenEnv", "managementRoomEnv", "botEnv", "userEnv"] :
          channel.backend === "edge-mac" ? [] : ["apiKeyEnv", "tokenEnv"];
        for (const key of keys) {
          const name = channel[key];
          if (typeof name === "string" && !env[name]?.trim()) warnings.push(`${id}: set ${name} in the Hub environment.`);
        }
      }
    } catch {
      configError = true;
      warnings.push(`Cannot load ${path}. Check the path, JSON and server settings.`);
    }
  }
  for (const channel of writers) {
    warnings.push(`${channel}: single-writer check. Disable other senders or set allowSends to false.`);
  }
  for (const channel of health?.channels ?? []) {
    if (channel.status !== "connected") warnings.push(`${channel.channel} is ${channel.status}. Check credentials and bridge connectivity.`);
  }
  return { configError, warnings };
}
