import { existsSync } from "node:fs";
import { loadConfig } from "./config.ts";
import { createHubServer } from "./server/http.ts";
import { CommsHub } from "./supervisor/hub.ts";

async function main(): Promise<void> {
  const argPath = process.argv[2];
  const defaultPath = existsSync("./comms.config.json") ? "./comms.config.json" : undefined;
  const configPath = argPath ?? process.env.COMMS_HUB_CONFIG ?? defaultPath;
  const config = loadConfig(configPath, process.env);

  const hub = new CommsHub({ config });
  const httpServer = createHubServer(hub);

  await hub.start();
  const { baseUrl } = await httpServer.listen(config.server.port, config.server.host);
  console.log(`comms-hub listening on ${baseUrl} (db: ${config.server.dbPath})`);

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
