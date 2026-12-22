import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

const dashboardUrl = process.env.COMMS_DASHBOARD_URL ?? "http://127.0.0.1:4741";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: {
      "@comms-hub/contracts": here("../contracts/src/index.ts"),
      "@comms-hub/react": here("../react/src/index.ts"),
      react: here("./node_modules/react"),
      "react-dom": here("./node_modules/react-dom"),
      "@": here("./src"),
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: dashboardUrl,
        changeOrigin: true,
        ws: false,
        configure: (proxy) => {
          proxy.on("proxyRes", (proxyRes) => {
            const type = proxyRes.headers["content-type"] ?? "";
            if (type.includes("text/event-stream")) {
              proxyRes.headers["cache-control"] = "no-cache, no-transform";
              proxyRes.headers["x-accel-buffering"] = "no";
              delete proxyRes.headers["content-length"];
            }
          });
        },
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
    rollupOptions: {
      output: {
        manualChunks: {
          react: ["react", "react-dom"],
          "base-ui": ["@base-ui/react"],
          icons: ["lucide-react"],
        },
      },
    },
  },
});
