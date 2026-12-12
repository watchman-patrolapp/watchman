# SQL isolation tests

Not migrations. Each script opens a transaction, inserts fixture rows, impersonates users, and ends with `RAISE EXCEPTION` so nothing commits.

Run against a database that already has the migrations, not against production if you can avoid it. The scripts roll back, but they still fire triggers inside the transaction.

```bash
psql "$DB_URL" -f platform/supabase/tests/isolation_tests_community.sql
psql "$DB_URL" -f platform/supabase/tests/isolation_tests_intelligence.sql
```

The result you want is an error whose message says all checks passed. A message that lists failed checks is a real failure.

`isolation_tests_intelligence.sql` expects `20261104100000_rls_tenant_isolation_intelligence.sql` to have been applied.

## PGlite suites (offline, run in CI)

The `*_pglite.mjs` scripts build a stub schema in an in-browser/WASM Postgres
([PGlite](https://pglite.dev/)), apply a migration against it, and exit
non-zero on any failed check. They need no database and no secrets:

```bash
cd platform/supabase/tests
npm ci
node run_pglite_tests.mjs     # discovers and runs every *_pglite.mjs, sorted
node check_sql_hygiene.mjs    # static check for migrations >= 20261211000000
```

`check_sql_hygiene.mjs` fails if a newer migration adds
`ALTER TABLE realtime.messages` (42501 on hosted Supabase) or a
`SECURITY DEFINER` function without `SET search_path`. GitHub Actions runs
both via `.github/workflows/sql-and-functions-ci.yml` (job
`sql-pglite-tests`), alongside the Deno Edge Function tests in the
`edge-functions-deno` job. Dependencies for these suites live only in this
folder's `package.json`/`package-lock.json` so `platform/web` installs are
unaffected.
