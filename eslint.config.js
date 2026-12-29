import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig([
  {
    files: ["src/**/*.{ts,tsx}", "scripts/**/*.ts", "tests/**/*.{ts,tsx}"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { "@typescript-eslint": tseslint.plugin },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    // ponytail: these Promise rules need types; don't type-check every .mjs for them.
    rules: {
      "@typescript-eslint/no-floating-promises": ["error", {
        ignoreVoid: false,
        allowForKnownSafeCalls: [{ from: "package", name: ["test", "describe"], package: "node:test" }],
      }],
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
    },
  },
  {
    files: ["scripts/**/*.ts", "tests/**/*.{ts,tsx}"],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    rules: { "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", ignoreRestSiblings: true }] },
  },
  {
    files: ["tests/**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-floating-promises": ["error", {
        ignoreVoid: false,
        allowForKnownSafeCalls: [{ from: "package", name: ["test", "describe"], package: "node:test" }],
      }],
      "no-restricted-syntax": ["error", {
        selector: "ExpressionStatement > CallExpression[callee.type='MemberExpression'][callee.property.name='test']",
        message: "Await or return t.test() so the parent observes its Promise.",
      }],
    },
  },
  {
    files: ["scripts/**/*.{js,mjs,cjs}", "tests/**/*.{js,mjs,cjs}", "src/cas/worker.js"],
    extends: [js.configs.recommended],
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: { "no-unused-vars": ["error", { argsIgnorePattern: "^_", ignoreRestSiblings: true }] },
  },
  {
    files: ["scripts/**/*.{js,mjs,cjs}"],
    languageOptions: { globals: globals.node },
  },
  {
    files: ["tests/**/*.{js,mjs,cjs}"],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      "no-restricted-syntax": ["error", {
        selector: "ExpressionStatement > CallExpression[callee.object.name='assert'][callee.property.name=/^(rejects|doesNotReject)$/]",
        message: "Await or return assert.rejects()/doesNotReject() so the test observes its Promise.",
      }],
    },
  },
  {
    files: ["src/cas/worker.js"],
    languageOptions: { globals: globals.worker },
  },
]);
