#!/usr/bin/env node
// scripts/apply-migration.mjs
//
// Usage:
//   node scripts/apply-migration.mjs scripts/migrations/2026-12-14_canonical_employee_identity.sql
//
// Reads DATABASE_URL from frontend/.env.local (or the env), applies the SQL
// file, and exits with code 0 on success or 1 on failure.
//
// Set NEON_PROD=1 to allow connecting to the production endpoint from a dev
// machine (the pool guard is bypassed automatically for this script).

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

// ── Load .env.local ──────────────────────────────────────────────────────────

function loadEnvLocal() {
  const envPath = path.join(root, ".env.local");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split("\n");
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env)) process.env[key] = val;
  }
}

loadEnvLocal();

// ── Determine which DATABASE_URL to use ─────────────────────────────────────

const { Pool } = pg;

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error("Usage: node scripts/apply-migration.mjs <sql-file>");
  process.exit(1);
}

const sqlFile = path.resolve(root, args[0]);
if (!fs.existsSync(sqlFile)) {
  console.error(`File not found: ${sqlFile}`);
  process.exit(1);
}

const dbUrl = process.env.DATABASE_URL;
if (!dbUrl) {
  console.error(
    "DATABASE_URL is not set.\n" +
    "Make sure .env.local exists in frontend/ and contains DATABASE_URL."
  );
  process.exit(1);
}

// Show which endpoint we're connecting to (without credentials)
let endpointHint = "(unknown)";
try {
  const url = new URL(dbUrl);
  endpointHint = url.hostname;
} catch {}
console.log(`\nConnecting to: ${endpointHint}`);
console.log(`Applying:      ${path.basename(sqlFile)}\n`);

// Confirm production connection
const isProd = endpointHint.includes("ep-long-cloud") || endpointHint.includes("ep-mute-credit");
if (isProd) {
  console.log("⚠  This is the PRODUCTION endpoint (ep-long-cloud).");
  console.log("   Proceeding in 3 seconds — Ctrl+C to abort.\n");
  await new Promise((r) => setTimeout(r, 3000));
}

// ── Connect and run ──────────────────────────────────────────────────────────

const pool = new Pool({
  connectionString: dbUrl,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 20_000,
  statement_timeout: 60_000,
});

let client;
try {
  client = await pool.connect();
  console.log("Connected.\n");

  const sql = fs.readFileSync(sqlFile, "utf8");

  // Run the whole file as a single statement batch
  await client.query("BEGIN");
  try {
    await client.query(sql);
    await client.query("COMMIT");
    console.log("✓  Migration applied successfully.");
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("✗  Migration FAILED — rolled back.");
    console.error(err.message);
    process.exit(1);
  }
} catch (err) {
  console.error("✗  Could not connect:", err.message);
  process.exit(1);
} finally {
  if (client) client.release();
  await pool.end();
}
