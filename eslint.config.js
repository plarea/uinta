// ESLint flat config (issue #63, K4 — config-first landing).
//
// Scope of this first landing: the recommended rule set plus the rules
// issue #63 names (eqeqeq, no-unused-vars, no-implicit-globals), tuned
// so `npm run check` passes on the current tree. This is deliberately
// NOT the mass cleanup: rule families whose existing violations are
// numerous are set to "warn" below with their measured counts, and the
// follow-up cleanup PR (the held half of #63) fixes the code and
// ratchets them to "error". Do not reformat the codebase to satisfy
// this config.
import js from "@eslint/js";
import globals from "globals";

export default [
  {
    // Generated files (built by scripts/build-docs.mjs and
    // scripts/build-page-assets.mjs) and build output are not linted.
    ignores: [
      "node_modules/**",
      "dist/**",
      "src/core/agents-guide-content.js",
      "src/core/page-assets-content.js",
    ],
  },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: {
        ...globals.node,
        ...globals.serviceworker,
      },
    },
    rules: {
      eqeqeq: ["error", "always"],
      "no-implicit-globals": "error",
      // Deferred to the held cleanup half of #63 (measured 2026-12-04):
      // no-unused-vars has 5 real hits once unused catch bindings are
      // excluded (src/app.js, src/core/validate.js, 3 in tests); the
      // cleanup fixes them and ratchets this back to "error".
      "no-unused-vars": ["warn", { caughtErrors: "none" }],
      // One intentional hit each, all in files owned by the auth/
      // routing area; the cleanup fixes them in place:
      //   no-useless-assignment x3 (src/app.js x2, core/magic-links.js)
      //   no-control-regex x1 (core/docs-page.js, deliberate \x00)
      //   no-useless-escape x1 (core/flags.js)
      "no-useless-assignment": "warn",
      "no-control-regex": "warn",
      "no-useless-escape": "warn",
    },
  },
  {
    // src/page-scripts/** are standalone classic scripts served as
    // static assets into the browser (see src/core/page-assets.js).
    // They navigate by assigning `location` and use DOM globals; the
    // module-oriented global rules do not apply to them.
    files: ["src/page-scripts/**/*.js"],
    languageOptions: {
      sourceType: "script",
      globals: { ...globals.browser },
    },
    rules: {
      "no-global-assign": "off",
      "no-implicit-globals": "off",
      // One empty catch block (admin-invites.js) at landing time.
      "no-empty": "warn",
    },
  },
];
