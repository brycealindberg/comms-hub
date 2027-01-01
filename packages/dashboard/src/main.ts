#!/usr/bin/env node
import { resolve } from "node:path";
import { createDashboardServer } from "./server.ts";

interface CliArgs {
  readonly host: string;
  readonly port: number;
  readonly hubUrl: string | null;
  readonly hubToken: string | null;
  readonly publicDir?: string;
  readonly spaFallback: boolean;
  readonly livekitPublicUrl: string | null;
}

function parseArgs(argv: readonly string[], env: NodeJS.ProcessEnv): CliArgs {
  let host = env.COMMS_DASHBOARD_HOST ?? "127.0.0.1";
  let port = Number.parseInt(env.COMMS_DASHBOARD_PORT ?? env.PORT ?? "4741", 10);
  if (!Number.isFinite(port) || port < 0 || port > 65535) {
    port = 4741;
  }

  let proxyEnabled = env.COMMS_DASHBOARD_PROXY !== "false";
  let hubUrl: string | null = env.COMMS_HUB_URL ?? "http://127.0.0.1:4740";
  const hubToken = env.COMMS_HUB_TOKEN?.trim() ? env.COMMS_HUB_TOKEN.trim() : null;
  let publicDir = env.COMMS_DASHBOARD_PUBLIC_DIR?.trim()
    ? resolve(env.COMMS_DASHBOARD_PUBLIC_DIR.trim())
    : undefined;
  let spaFallback = env.COMMS_DASHBOARD_SPA?.trim() === "true";
  let livekitPublicUrl: string | null =
    env.COMMS_LIVEKIT_PUBLIC_URL?.trim() || env.LIVEKIT_PUBLIC_URL?.trim() || null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--host" && argv[i + 1]) {
      host = argv[i + 1]!;
      i += 1;
    } else if (arg === "--port" && argv[i + 1]) {
      const parsed = Number.parseInt(argv[i + 1]!, 10);
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 65535) {
        port = parsed;
      }
      i += 1;
    } else if (arg === "--hub-url" && argv[i + 1]) {
      hubUrl = argv[i + 1]!;
      proxyEnabled = true;
      i += 1;
    } else if (arg === "--public-dir" && argv[i + 1]) {
      publicDir = resolve(argv[i + 1]!);
      i += 1;
    } else if (arg === "--spa") {
      spaFallback = true;
    } else if (arg === "--livekit-url" && argv[i + 1]) {
      livekitPublicUrl = argv[i + 1]!;
      i += 1;
    } else if (arg === "--no-proxy") {
      proxyEnabled = false;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        [
          "Usage: comms-dashboard [options]",
          "",
          "Options:",
          "  --host <addr>       Bind host (default: COMMS_DASHBOARD_HOST or 127.0.0.1)",
          "  --port <num>        Bind port (default: COMMS_DASHBOARD_PORT or 4741)",
          "  --hub-url <url>     Upstream comms-hub URL (default: COMMS_HUB_URL or http://127.0.0.1:4740)",
          "  --public-dir <path> Directory of built static assets (default: COMMS_DASHBOARD_PUBLIC_DIR or built-in UI)",
          "  --spa               Enable SPA fallback to index.html for extensionless routes",
          "  --livekit-url <url> Public LiveKit WebSocket URL to allow in CSP connect-src",
          "  --no-proxy          Serve static dashboard assets only (disable /api/* proxy)",
          "",
          "Environment:",
          "  COMMS_HUB_URL              Upstream comms-hub base URL",
          "  COMMS_HUB_TOKEN            Bearer token injected server-side (never sent to browser)",
          "  COMMS_DASHBOARD_PUBLIC_DIR Directory of built static assets to serve",
          "  COMMS_DASHBOARD_SPA        Set to 'true' to enable SPA fallback",
          "  COMMS_LIVEKIT_PUBLIC_URL   Public LiveKit WebSocket URL for CSP connect-src",
        ].join("\n") + "\n",
      );
      process.exit(0);
    }
  }

  return {
    host,
    port,
    hubUrl: proxyEnabled && hubUrl ? hubUrl : null,
    hubToken,
    ...(publicDir ? { publicDir } : {}),
    spaFallback,
    livekitPublicUrl,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2), process.env);
  const dashboard = createDashboardServer({
    host: args.host,
    port: args.port,
    hubUrl: args.hubUrl,
    hubToken: args.hubToken,
    ...(args.publicDir ? { publicDir: args.publicDir } : {}),
    spaFallback: args.spaFallback,
    livekitPublicUrl: args.livekitPublicUrl,
  });

  const info = await dashboard.listen(args.port, args.host);
  const notes = [
    args.hubUrl
      ? `proxying /api/* -> ${args.hubUrl} (auth token ${args.hubToken ? "configured" : "not set"})`
      : "static-only mode (/api/* proxy disabled)",
  ];
  if (args.publicDir) {
    notes.push(`serving ${args.publicDir}`);
  }
  if (args.spaFallback) {
    notes.push("SPA fallback enabled");
  }

  process.stdout.write(`comms-hub dashboard listening on ${info.baseUrl} (${notes.join("; ")})\n`);

  const shutdown = async () => {
    await dashboard.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((err: unknown) => {
  process.stderr.write(`Fatal dashboard error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
