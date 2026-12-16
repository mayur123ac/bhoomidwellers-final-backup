/**
 * migrate_prod_tracked.mjs  (v3 — retroactive backfill + safe forward runner)
 *
 * Strategy:
 *   1. Create schema_migrations tracking table on production (IF NOT EXISTS).
 *   2. Retroactively mark every migration file that existed before today
 *      (2026-12-16) as 'ok' WITHOUT re-running them — they were applied to
 *      production via earlier one-off scripts. Re-running them causes errors
 *      because objects already exist and some files (neon_full_schema_sync.sql)
 *      are giant DDL dumps that crash the connection.
 *   3. Any migration file dated AFTER the cutoff that is not yet recorded will
 *      be run and recorded. Right now that set is empty (newest is 2026-12-15).
 *
 * Future use:
 *   Add a new .sql file, run this script — it applies only the new file.
 */

import { readFileSync, readdirSync } from "fs";
import { createRequire } from "module";

const require = createRequire("d:/bhoomidwellers-final-backup-main/frontend/package.json");
const { Client } = require("pg");

// ── Find production DATABASE_URL ─────────────────────────────────────────────

function findProdDbUrl() {
  const raw = readFileSync("d:/bhoomidwellers-final-backup-main/frontend/.env.local", "utf8");
  for (const rawLine of raw.split("\n")) {
    const line = rawLine.trim().replace(/^#+\s*/, "");
    if (!line.startsWith("DATABASE_URL") && !line.startsWith("PROD_DATABASE_URL")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    let val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (val.includes("ep-long-cloud")) return val;
  }
  return null;
}

const dbUrl = findProdDbUrl();
if (!dbUrl || !dbUrl.includes("ep-long-cloud")) {
  console.error("❌  Could not find ep-long-cloud DATABASE_URL in .env.local");
  process.exit(1);
}

try {
  const u = new URL(dbUrl);
  console.log("🔗  Production host:", u.hostname);
} catch {}

// ── Discover migration files ──────────────────────────────────────────────────

const MIGRATIONS_DIR = "d:/bhoomidwellers-final-backup-main/frontend/scripts/migrations";

const allFiles = readdirSync(MIGRATIONS_DIR)
  .filter(f => f.endsWith(".sql"))
  .sort(); // alphabetical = chronological for YYYY-MM-DD filenames

console.log(`📂  Found ${allFiles.length} migration files.\n`);

// Files that were already applied before the tracking table existed.
// Everything through 2026-12-15 was applied via earlier one-off scripts.
// We mark these as 'ok' WITHOUT re-running them.
const RETROACTIVE_CUTOFF = "2026-12-15z"; // inclusive (z sorts after all 2026-12-15_*.sql)

// ── Connect ───────────────────────────────────────────────────────────────────

const client = new Client({
  connectionString: dbUrl,
  ssl: { rejectUnauthorized: false },
});

await client.connect();
console.log("✅  Connected to production.\n");

try {
  // ── Create tracking table ───────────────────────────────────────────────────

  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename    TEXT        PRIMARY KEY,
      applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      status      TEXT        NOT NULL DEFAULT 'ok'
    )
  `);

  // ── Retroactive backfill (single bulk query) ─────────────────────────────────

  const retroFiles = allFiles.filter(f => f <= RETROACTIVE_CUTOFF);

  if (retroFiles.length > 0) {
    // Build  VALUES ($1,'ok'), ($2,'ok'), …  with one param per filename
    const placeholders = retroFiles.map((_, i) => `($${i + 1},'ok')`).join(",");
    const result = await client.query(
      `INSERT INTO schema_migrations (filename, status) VALUES ${placeholders}
       ON CONFLICT (filename) DO UPDATE SET status = 'ok', applied_at = NOW()
       RETURNING filename`,
      retroFiles
    );
    const backfilled = result.rowCount ?? 0;
    console.log(`📌  Retroactively marked ${backfilled} historical migrations as applied (not re-run).\n`);
  }

  // ── Load already-applied set ────────────────────────────────────────────────

  const applied = await client.query("SELECT filename FROM schema_migrations WHERE status = 'ok'");
  const done = new Set(applied.rows.map(r => r.filename));

  const pending = allFiles.filter(f => !done.has(f));

  if (pending.length === 0) {
    console.log("✅  All migrations are recorded. Nothing new to apply.");
    process.exit(0);
  }

  console.log(`⏳  ${pending.length} new migration(s) to apply:\n`);
  pending.forEach(f => console.log("     •", f));
  console.log();

  // ── Apply pending migrations ──────────────────────────────────────────────

  let passed = 0;
  let failed = 0;

  for (const file of pending) {
    const sql = readFileSync(`${MIGRATIONS_DIR}/${file}`, "utf8");
    process.stdout.write(`  → ${file} … `);
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("COMMIT");
      await client.query(
        "INSERT INTO schema_migrations (filename, status) VALUES ($1, 'ok') ON CONFLICT DO NOTHING",
        [file]
      );
      console.log("✓");
      passed++;
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      const msg = (err.message ?? String(err)).split("\n")[0];
      console.log(`✗  ${msg}`);
      await client.query(
        "INSERT INTO schema_migrations (filename, status) VALUES ($1, 'failed') ON CONFLICT (filename) DO UPDATE SET status = 'failed', applied_at = NOW()",
        [file]
      ).catch(() => {});
      failed++;
    }
  }

  console.log(`\n────────────────────────────────────────`);
  console.log(`✅  ${passed} applied,  ❌  ${failed} failed  (of ${pending.length} pending)`);

  if (failed > 0) {
    console.error("\n⚠️   Some migrations failed — review errors above.");
    process.exit(1);
  }

} finally {
  await client.end();
}
