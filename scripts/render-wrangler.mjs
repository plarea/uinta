#!/usr/bin/env node
// render-wrangler.mjs — render a wrangler config from a template.
//
//   node scripts/render-wrangler.mjs <template> <output> KEY=VALUE... [--forbid=STRING]
//
// Substitutes ${KEY} placeholders with the given values and writes the
// result. Fails when any ${...} placeholder is left unresolved, so a
// template/config mismatch breaks the pipeline instead of deploying a
// config with a literal placeholder in it.
//
// --forbid=STRING fails the render when STRING appears in the output.
// The deploy pipeline renders production with --forbid=TEST_OUTBOX:
// the test outbox (issue #23) is a staging-only capability, and this
// makes it impossible by construction for the var to reach a
// production deploy through the template.
//
// Used by .github/workflows/deploy.yml for both the production and
// staging renders, and by tests/staging.test.js for the guard checks.

import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function renderTemplate(text, vars, { forbid = null } = {}) {
  let out = text;
  for (const [key, value] of Object.entries(vars)) {
    out = out.split("${" + key + "}").join(value);
  }
  const leftover = out.match(/\$\{[A-Za-z0-9_]+\}/);
  if (leftover) {
    throw new Error(`unresolved placeholder ${leftover[0]} in template`);
  }
  if (forbid && out.includes(forbid)) {
    throw new Error(`forbidden string "${forbid}" present in rendered config`);
  }
  return out;
}

function main(argv) {
  const [templatePath, outputPath, ...rest] = argv;
  if (!templatePath || !outputPath) {
    console.error("usage: render-wrangler.mjs <template> <output> KEY=VALUE... [--forbid=STRING]");
    process.exit(2);
  }
  const vars = {};
  let forbid = null;
  for (const arg of rest) {
    if (arg.startsWith("--forbid=")) {
      forbid = arg.slice("--forbid=".length);
    } else {
      const eq = arg.indexOf("=");
      if (eq < 1) {
        console.error(`bad argument (expected KEY=VALUE): ${arg}`);
        process.exit(2);
      }
      vars[arg.slice(0, eq)] = arg.slice(eq + 1);
    }
  }
  for (const [key, value] of Object.entries(vars)) {
    if (!value) {
      console.error(`value for ${key} is empty`);
      process.exit(1);
    }
  }
  const rendered = renderTemplate(readFileSync(templatePath, "utf8"), vars, { forbid });
  writeFileSync(outputPath, rendered);
  console.log(`rendered ${outputPath} from ${templatePath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`render-wrangler: ${err.message}`);
    process.exit(1);
  }
}
