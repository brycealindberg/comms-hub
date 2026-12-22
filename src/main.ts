import { existsSync } from "node:fs";
import { CommsHub, createHubServer } from "@comms-hub/core";
import { loadHubWithAdaptersAsync } from "./bootstrap.ts";

async function main(): Promise<void> {
  const argPath = process.argv[2];
  const defaultPath = existsSync("./comms.config.json") ? "./comms.config.json" : undefined;
  const configPath = argPath ?? process.env.COMMS_HUB_CONFIG ?? defaultPath;
  const { config, adapters } = await loadHubWithAdaptersAsync(configPath, process.env);

  const hub = new CommsHub({ config });
  for (const adapter of adapters) {
    hub.registerAdapter(adapter);
  }
  const httpServer = createHubServer(hub);

  await hub.start();
  const { baseUrl } = await httpServer.listen(config.server.port, config.server.host);
  const loaded = adapters.map((a) => a.manifest.id).join(", ") || "none (edge/API only)";
  console.log(`comms-hub listening on ${baseUrl} (db: ${config.server.dbPath}, cloud adapters: ${loaded})`);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`comms-hub shutting down (${signal})...`);
    try {
      await httpServer.close();
      await hub.stop();
    } finally {
      process.exit(0);
    }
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
