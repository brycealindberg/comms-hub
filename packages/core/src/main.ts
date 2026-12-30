import { existsSync } from "node:fs";
import { loadConfig } from "./config.ts";
import { createContractorServer } from "./server/contractorHttp.ts";
import { createHubServer } from "./server/http.ts";
import { shutDown } from "./server/shutdown.ts";
import { CommsHub } from "./supervisor/hub.ts";

// WARNING: Keep this under systemd's 90 s stop limit and the 45 s that ops/watchdog-host/watchdog.ts gives a restart.
const SHUTDOWN_LIMIT_MS = 40_000;

async function main(): Promise<void> {
  const argPath = process.argv[2];
  const defaultPath = existsSync("./comms.config.json") ? "./comms.config.json" : undefined;
  const configPath = argPath ?? process.env.COMMS_HUB_CONFIG ?? defaultPath;
  const config = loadConfig(configPath, process.env);

  const hub = new CommsHub({ config });
  const httpServer = createHubServer(hub);
  const contractorServer = config.contractorAccess.enabled ? createContractorServer(hub) : null;

  await hub.start();
  const { baseUrl } = await httpServer.listen(config.server.port, config.server.host);
  console.log(`comms-hub listening on ${baseUrl} (db: ${config.server.dbPath})`);
  if (contractorServer) {
    const contractor = await contractorServer.listen();
    console.log(`comms-hub contractor access listening on ${contractor.baseUrl}`);
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`comms-hub shutting down (${signal})...`);
    const servers = contractorServer ? [contractorServer, httpServer] : [httpServer];
    process.exit(await shutDown(servers, hub, SHUTDOWN_LIMIT_MS) ? 0 : 1);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

void main().catch((err: unknown) => {
  console.error("comms-hub failed to start:", err);
  process.exit(1);
});
