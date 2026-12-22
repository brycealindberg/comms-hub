import { defineConfig } from "eslint/config";
import globals from "globals";

import rootConfig from "../../eslint.config.js";

export default defineConfig(
  { ignores: ["dist", "node_modules"] },
  rootConfig,
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
);
