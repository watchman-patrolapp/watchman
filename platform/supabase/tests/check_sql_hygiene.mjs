#!/usr/bin/env node
/**
 * Static hygiene check for newer SQL migrations (>= 20261211000000, i.e.
 * `202612*` and later, in platform/supabase/migrations/).
 *
 * Fails when a migration:
 *   1. contains `ALTER TABLE realtime.messages` — on hosted Supabase that
 *      table is owned by supabase_realtime_admin, so ALTER fails with 42501
 *      (permission denied). This also catches the statement built inside an
 *      EXECUTE '...' string. Comments are stripped first, so prose that
 *      merely mentions the statement does not trigger it.
 *   2. creates a SECURITY DEFINER function without `SET search_path` in its
 *      header (a later `ALTER FUNCTION ... SET search_path` for the same
 *      function in the same file also satisfies this).
 *   3. for migrations >= 20261213170000 only: creates a SECURITY DEFINER
 *      function whose header does not explicitly pin `search_path` to
 *      exactly `public, pg_temp` or `public, extensions, pg_temp`. The
 *      same-file ALTER FUNCTION suppression does NOT satisfy this stricter
 *      rule — the header itself must declare the pin. (This backfill
 *      migration itself is what pins pre-existing functions; older
 *      migrations keep rule 2's looser "any SET search_path" standard and
 *      are never retroactively failed by rule 3.)
 *
 * Defensive comparison rule for NEW code (documented here, intentionally
 * NOT linted — older migrations must not be retroactively failed for it):
 * when comparing a uuid column/expression against `auth.uid()`, write the
 * comparison in text space, i.e. `<expr>::text = auth.uid()::text`, rather
 * than a bare `<expr> = auth.uid()`. The cast keeps the comparison robust
 * when one side arrives as text (e.g. a JWT claim or a text-typed column in
 * a policy/RLS expression) and avoids uuid/text operator errors.
 *
 * Older migrations are out of scope: their history is already applied.
 *
 *   node check_sql_hygiene.mjs
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, "../migrations");
const MIN_VERSION = "20261211000000";
// Migrations at/after the search_path backfill must pin SECURITY DEFINER
// headers to exactly one of the two approved search_path values (rule 3).
const STRICT_SEARCH_PATH_VERSION = "20261213170000";
const STRICT_SEARCH_PATH_RES = [
  /\bSET\s+search_path\s*(?:=|TO)\s+"?public"?\s*,\s+"?pg_temp"?(?!\s*,)/i,
  /\bSET\s+search_path\s*(?:=|TO)\s+"?public"?\s*,\s+"?extensions"?\s*,\s+"?pg_temp"?(?!\s*,)/i,
];

/**
 * Blank out SQL comments (`--` line and block comments) while preserving
 * length/newlines, string literals, quoted identifiers, and dollar-quoted
 * bodies. Comments inside dollar-quoted blocks (e.g. the DO $$ ... $$
 * block that guards realtime.messages in Batch 13) are stripped too, but a
 * `--` inside a single-quoted string is kept, so `EXECUTE 'ALTER TABLE
 * realtime.messages ...'` is still caught.
 */
function stripComments(sql) {
  const out = sql.split("");
  const blank = (i) => {
    if (out[i] !== "\n") out[i] = " ";
  };
  // Stack of modes we return to when the current mode ends.
  const stack = [];
  let mode = "normal"; // normal | single | double | line | block | dollar
  let dollarTag = null;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";
    if (mode === "line") {
      if (ch === "\n") mode = stack.pop() ?? "normal";
      else blank(i);
      i++;
      continue;
    }
    if (mode === "block") {
      if (ch === "*" && next === "/") {
        blank(i);
        blank(i + 1);
        i += 2;
        mode = stack.pop() ?? "normal";
      } else {
        blank(i);
        i++;
      }
      continue;
    }
    if (mode === "single") {
      if (ch === "'") {
        if (next === "'") {
          i += 2; // escaped quote, stay in string
          continue;
        }
        mode = stack.pop() ?? "normal";
      }
      i++;
      continue;
    }
    if (mode === "double") {
      if (ch === '"') {
        if (next === '"') {
          i += 2;
          continue;
        }
        mode = stack.pop() ?? "normal";
      }
      i++;
      continue;
    }
    // normal or dollar: recognise comment/string/dollarquote openers.
    if (ch === "-" && next === "-") {
      stack.push(mode);
      mode = "line";
      blank(i);
      blank(i + 1);
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      stack.push(mode);
      mode = "block";
      blank(i);
      blank(i + 1);
      i += 2;
      continue;
    }
    if (ch === "'") {
      stack.push(mode);
      mode = "single";
      i++;
      continue;
    }
    if (ch === '"') {
      stack.push(mode);
      mode = "double";
      i++;
      continue;
    }
    if (ch === "$") {
      const m = sql.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
      if (m) {
        if (mode === "dollar" && m[0] === dollarTag) {
          mode = stack.pop() ?? "normal";
          dollarTag = null;
        } else if (mode === "normal") {
          stack.push("normal");
          mode = "dollar";
          dollarTag = m[0];
        }
        i += m[0].length;
        continue;
      }
    }
    i++;
  }
  return out.join("");
}

function lineAt(text, index) {
  return text.slice(0, index).split("\n").length;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const files = readdirSync(migrationsDir)
  .filter((name) => {
    if (!name.endsWith(".sql")) return false;
    const version = name.split("_", 1)[0];
    return /^\d{14}$/.test(version) && version >= MIN_VERSION;
  })
  .sort();

const violations = [];

for (const name of files) {
  const raw = readFileSync(join(migrationsDir, name), "utf8");
  const sql = stripComments(raw);

  // 1. ALTER TABLE realtime.messages
  const alterRe =
    /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"realtime"\s*\.\s*"messages"|realtime\s*\.\s*messages)\b/gi;
  for (const m of sql.matchAll(alterRe)) {
    violations.push(
      `${name}:${lineAt(sql, m.index)}: ALTER TABLE realtime.messages ` +
        `fails with 42501 on hosted Supabase (table owned by supabase_realtime_admin)`,
    );
  }

  // 2/3. SECURITY DEFINER without (an approved) SET search_path
  const version = name.split("_", 1)[0];
  const strict = version >= STRICT_SEARCH_PATH_VERSION;
  const fnRe = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([^\s(]+)/gi;
  for (const m of sql.matchAll(fnRe)) {
    const fnName = m[1];
    const rest = sql.slice(m.index);
    // Header runs to the body opener (`AS $$` / `AS $tag$` / `AS '...'`).
    const asMatch = rest.match(/\bAS\s+(?:\$\$|\$[A-Za-z_][A-Za-z0-9_]*\$|')/i);
    const semi = rest.indexOf(";");
    let headerEnd = rest.length;
    if (asMatch && asMatch.index > 0) headerEnd = asMatch.index;
    if (semi !== -1 && semi < headerEnd) headerEnd = semi;
    // Cap the search so a bodiless declaration cannot swallow the next fn.
    headerEnd = Math.min(headerEnd, 2000);
    const header = rest.slice(0, headerEnd);
    if (!/\bSECURITY\s+DEFINER\b/i.test(header)) continue;
    if (strict) {
      if (STRICT_SEARCH_PATH_RES.some((re) => re.test(header))) continue;
      violations.push(
        `${name}:${lineAt(sql, m.index)}: SECURITY DEFINER function ${fnName} ` +
          `must declare SET search_path = public, pg_temp (or public, extensions, pg_temp) in its header`,
      );
      continue;
    }
    if (/\bSET\s+search_path\b/i.test(header)) continue;
    // Suppression: ALTER FUNCTION <name> ... SET search_path in same file.
    const alterFnRe = new RegExp(
      `ALTER\\s+FUNCTION\\s+(?:IF\\s+EXISTS\\s+)?${escapeRegExp(fnName)}[^;]*\\bSET\\s+search_path\\b`,
      "i",
    );
    if (alterFnRe.test(sql)) continue;
    violations.push(
      `${name}:${lineAt(sql, m.index)}: SECURITY DEFINER function ${fnName} ` +
        `has no SET search_path`,
    );
  }
}

if (violations.length > 0) {
  console.error(
    `SQL hygiene check failed (${violations.length} violation(s) in migrations >= ${MIN_VERSION}):`,
  );
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}

console.log(
  `SQL hygiene ok (${files.length} migration(s) >= ${MIN_VERSION} checked, no violations)`,
);
