import { plugin as shadcn } from "@shadcn/lint";
import { defineConfig } from "eslint/config";
import globals from "globals";

import rootConfig from "../../eslint.config.js";

const shadcnRules = {
  "shadcn/no-restyle": ["warn", { allow: ["layout"] }],
  "shadcn/no-raw-colors": "error",
  "shadcn/no-arbitrary-values": ["warn", { allow: ["layout"] }],
  "shadcn/no-inline-styles": "error",
  "shadcn/require-static-classes": "warn",
  "shadcn/no-unknown-classes": "warn",
};

export default defineConfig(
  { ignores: ["dist", "dist-contractor", "node_modules"] },
  rootConfig,
  {
    files: ["src/**/*.{js,jsx,ts,tsx}"],
    languageOptions: {
      globals: { ...globals.browser },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: { shadcn },
    rules: shadcnRules,
  },
  {
    files: ["src/components/ui/**"],
    rules: {
      "shadcn/no-restyle": "off",
      "shadcn/no-arbitrary-values": "off",
      "shadcn/require-static-classes": "off",
    },
  },
);
