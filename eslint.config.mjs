import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FlatCompat } from "@eslint/eslintrc";

const compat = new FlatCompat({ baseDirectory: dirname(fileURLToPath(import.meta.url)) });

const config = [
  {
    ignores: [
      ".next/**",
      ".next-verify/**",
      // Vercel build output is generated JavaScript, not maintained source.
      ".vercel/**",
      "node_modules/**",
      "tmp-verify/**",
      "storage/**",
      "storage-test/**",
      "test-results/**",
      "playwright-report/**",
      "prisma/migrations/**",
      "next-env.d.ts",
      "**/*.d.ts",
    ],
  },
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    rules: {
      // Server actions and integrations deliberately accept provider-shaped data.
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "@next/next/no-img-element": "off",
    },
  },
  {
    // CommonJS scripts (plain node tooling) must use require(); the ESM rule does
    // not apply to them.
    files: ["**/*.cjs"],
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
];

export default config;
