import { defineConfig, globalIgnores } from "eslint/config";
import js from "@eslint/js";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import prettier from "eslint-config-prettier/flat";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores([
    "**/node_modules/**",
    "**/dist/**",
    "**/.next/**",
    "**/out/**",
    "**/build/**",
    "**/coverage/**",
    "apps/web/next-env.d.ts",
  ]),
  {
    files: ["apps/server/**/*.ts", "packages/shared/**/*.ts", "scripts/**/*.ts", "*.{js,mjs,ts}"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: ["apps/web/public/audio-processor.js"],
    languageOptions: {
      globals: {
        AudioWorkletProcessor: "readonly",
        registerProcessor: "readonly",
        sampleRate: "readonly",
      },
    },
  },
  {
    files: ["apps/web/**/*.{js,jsx,mjs,ts,tsx}"],
    ignores: ["apps/web/public/audio-processor.js"],
    extends: [nextVitals, nextTs],
    rules: {
      "react/no-danger": "error",
    },
    settings: {
      next: {
        rootDir: "apps/web/",
      },
    },
  },
  prettier,
]);
