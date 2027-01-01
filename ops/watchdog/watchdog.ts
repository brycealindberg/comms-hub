import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HubHealthResponse } from "@comms-hub/contracts";

const MINUTE = 60_000;

interface WatchState {
  checkedAt: number;
  status: string;
  channels: Record<string, string>;
  missingSince: number | null;
  restarts: number[];
}

export function evaluateHealth(now: number, previous: Partial<WatchState>, health?: HubHealthResponse | "auth") {
  const channels: Record<string, string> = {};
  const rows = health && health !== "auth" ? health.channels : [];
  const cloud = rows.filter(h => h.hostAffinity === "cloud" && h.details?.mode !== "edge");
  const missingSince = cloud.some(h => !h.lastSyncAt) ? previous.missingSince ?? now : null;
  const stuck = cloud.length > 0 && cloud.every(h => now - (h.lastSyncAt ?? missingSince ?? now) > 10 * MINUTE);
  for (const h of rows) {
    channels[h.channel] = h.status !== "connected" ? h.status :
      !h.lastSyncAt || now - h.lastSyncAt > 10 * MINUTE ? "stale" : "connected";
  }
  const status = !health ? "unreachable" : health === "auth" ? "unauthorized" : stuck ? "stuck" :
    Object.values(channels).some(v => v !== "connected") ? "degraded" : "healthy";
  const restarts = (previous.restarts ?? []).filter(t => now - t < 360 * MINUTE);
  const restart = (!health || stuck) && restarts.length < 2 && restarts.every(t => now - t >= 30 * MINUTE);
  if (restart) restarts.push(now);
  const state: WatchState = { checkedAt: now, status, channels, missingSince, restarts };
  const changed = previous.status !== status || JSON.stringify(previous.channels) !== JSON.stringify(channels);
  return { restart, state, changed };
}

export interface ProbeDeps {
  token?: string | undefined;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  attempts?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Probes the hub health endpoint. A single slow or failed attempt (for example while a backfill saturates the
 * event loop) is retried before the hub is reported unreachable, so one transient timeout never triggers a restart.
 * Returns "auth" at once for a missing token or HTTP 401/403, and undefined only when every attempt failed.
 */
export async function probeHealth(deps: ProbeDeps = {}): Promise<HubHealthResponse | "auth" | undefined> {
  const token = "token" in deps ? deps.token : process.env.COMMS_HUB_TOKEN;
  if (!token) return "auth";
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 12_000;
  const attempts = Math.max(1, deps.attempts ?? 2);
  const retryDelayMs = deps.retryDelayMs ?? 3_000;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await sleep(retryDelayMs);
    try {
      const res = await fetchImpl("http://127.0.0.1:4740/api/health", {
        headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 401 || res.status === 403) return "auth";
      if (res.ok) {
        const health = await res.json() as HubHealthResponse;
        if (health.ok && Array.isArray(health.channels)) return health;
      } else if (res.status < 500) {
        return;
      }
    } catch {
      continue;
    }
  }
}

async function main() {
  const dir = join(homedir(), ".local/state/comms-hub");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "health.json");
  const log = (line: string) => appendFileSync(join(dir, "watchdog.log"),
    new Date().toISOString() + " " + line + "\n", { mode: 0o600 });
  let previous: Partial<WatchState> = {};
  try {
    previous = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const health = await probeHealth();
  const { state, changed, restart } = evaluateHealth(Date.now(), previous, health);
  writeFileSync(path + ".tmp", JSON.stringify(state) + "\n", { mode: 0o600 });
  renameSync(path + ".tmp", path);
  if (changed) log(state.status + " " + JSON.stringify(state.channels));
  if (restart) {
    log("Restarting comms-hub.service");
    execFileSync("systemctl", ["--user", "restart", "comms-hub.service"], { stdio: "ignore", timeout: 45_000 });
  }
}

if (import.meta.main) main().catch(() => {
  console.error("Watchdog could not update state or restart comms-hub");
  process.exitCode = 1;
});
