import globals from "globals";
import pluginJs from "@eslint/js";
import pluginReact from "eslint-plugin-react";
import pluginReactHooks from "eslint-plugin-react-hooks";
import pluginUnusedImports from "eslint-plugin-unused-imports";
import tseslint from "typescript-eslint";

export default [
  // TypeScript sources (2026-12-23, review finding 3): the TS port moved
  // the engines to src/lib/**/*.ts, but the JS-only glob silently stopped
  // linting them ("File ignored — no matching configuration"). Same rule
  // set as the JS block below (unused-imports, no-console, hooks rules are
  // JS/JSX-only), minus type-aware checks — a lint hole is worse than a
  // strict config that nobody runs.
  ...tseslint.configs.recommended.map((c) => ({
    ...c,
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/components/ui/**/*"],
  })),
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": "off",
      "unused-imports/no-unused-imports": "error",
      "unused-imports/no-unused-vars": [
        "warn",
        { vars: "all", varsIgnorePattern: "^_", args: "after-used", argsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "off",   // staged port: engines still use `any` liberally
      "@typescript-eslint/no-empty-object-type": "off",
      // Allow console.warn/error (devtools surfacing), flag console.log.
      "no-console": ["warn", { allow: ["warn", "error"] }],
    },
    plugins: {
      "unused-imports": pluginUnusedImports,
    },
  },
  {
    files: [
      "src/**/*.{js,mjs,cjs,jsx}",
    ],
    ignores: ["src/components/ui/**/*"],
    ...pluginJs.configs.recommended,
    ...pluginReact.configs.flat.recommended,
    languageOptions: {
      globals: globals.browser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: "module",
        ecmaFeatures: {
          jsx: true,
        },
      },
    },
    settings: {
      react: {
        version: "detect",
      },
    },
    plugins: {
      react: pluginReact,
      "react-hooks": pluginReactHooks,
      "unused-imports": pluginUnusedImports,
    },
    rules: {
      "no-unused-vars": "off",
      "react/jsx-uses-vars": "error",
      "react/jsx-uses-react": "error",
      "unused-imports/no-unused-imports": "error",
      "unused-imports/no-unused-vars": [
        "warn",
        {
          vars: "all",
          varsIgnorePattern: "^_",
          args: "after-used",
          argsIgnorePattern: "^_",
        },
      ],
      "react/prop-types": "off",
      "react/react-in-jsx-scope": "off",
      "react/no-unknown-property": [
        "error",
        // Audit F-14-g-6 (2026-08-26): removed `cmdk-input-wrapper` from the
        // ignore list — cmdk was removed from package.json (leftover from a
        // removed feature). Keep `toast-close` (used by use-toast.jsx).
        { ignore: ["toast-close"] },
      ],
      "react-hooks/rules-of-hooks": "error",
      "no-undef": "error",
      "no-unreachable": "error",
      // Allow console.warn / console.error (useful for surfacing resolver
      // failures to the devtools console without throwing), but flag
      // console.log which is almost always leftover debugging. Files that
      // genuinely need console.log can use a trailing // eslint-disable-line
      // no-console comment.
      "no-console": ["warn", { allow: ["warn", "error"] }],
    },
  },
];
