import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig, type Plugin } from "vite";

import base from "./vite.config.ts";

/** The hub serves the page at `/`. The browser waits for the script before it paints, so the theme does not flash. */
function contractorPage(): Plugin {
  return {
    name: "contractor-page",
    enforce: "post",
    transformIndexHtml: (html) => html.replace('<script type="module"', '<script type="module" blocking="render"'),
    generateBundle(_options, bundle) {
      const page = bundle["contractor.html"];
      if (page) page.fileName = "index.html";
    },
  };
}

/** The contractor's app. Its security policy allows no inline code, no other origin and no `data:` scripts. */
export default mergeConfig(
  base,
  defineConfig({
    plugins: [contractorPage()],
    build: {
      outDir: "dist-contractor",
      sourcemap: false,
      rollupOptions: { input: fileURLToPath(new URL("./contractor.html", import.meta.url)) },
    },
  }),
);
