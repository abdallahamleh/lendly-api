import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

export default tseslint.config(
  // Build output and generated files; specs and test helpers are not linted.
  { ignores: ["dist/", "coverage/", "drizzle/", "uploads/", "public/", ".deploy/", "src/**/*.spec.ts", "src/test-helpers/"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: { project: ["./tsconfig.json"], tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // A leading underscore marks a parameter that the signature requires but the body ignores.
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      // The provider interfaces return promises, so the in-memory fakes are async without awaiting.
      "@typescript-eslint/require-await": "off",
    },
  },
  // Formatting is Prettier's job; this turns off the rules that would overlap.
  prettier,
);
