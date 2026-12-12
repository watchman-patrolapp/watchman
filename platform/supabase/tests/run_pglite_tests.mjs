#!/usr/bin/env node
/**
 * Discover and run every `*_pglite.mjs` suite in this directory (sorted
 * alphabetically), in its own Node process. Prints a summary and exits
 * non-zero if no suites are found or any suite fails.
 *
 *   node run_pglite_tests.mjs
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const suites = readdirSync(here)
  .filter((name) => name.endsWith("_pglite.mjs"))
  .sort((a, b) => a.localeCompare(b));

if (suites.length === 0) {
  console.error("No *_pglite.mjs suites found in platform/supabase/tests/");
  process.exit(1);
}

console.log(`Found ${suites.length} PGlite suite(s):`);
for (const name of suites) console.log(`  - ${name}`);
console.log("");

const results = [];
for (const name of suites) {
  console.log(`=== ${name} ===`);
  const child = spawnSync(process.execPath, [join(here, name)], {
    cwd: here,
    stdio: "inherit",
  });
  const ok = child.status === 0;
  results.push({ name, ok, status: child.status, error: child.error });
  console.log(`--- ${ok ? "PASS" : "FAIL"} ${name} (exit ${child.status ?? "null"}) ---\n`);
}

console.log("=== Summary ===");
for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.error ? ` (${r.error.message})` : ""}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} suite(s) passed`);
if (failed.length > 0) {
  console.error(`${failed.length} suite(s) failed`);
  process.exit(1);
}
console.log("All PGlite suites passed");
