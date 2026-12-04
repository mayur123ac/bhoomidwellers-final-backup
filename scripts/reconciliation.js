// scripts/reconciliation.js — Database vs Dashboard reconciliation
// Run: node scripts/reconciliation.js

const { Pool } = require("pg");
const pool = new Pool({
  host: "13.228.184.177",
  port: 5432,
  user: "neondb_owner",
  password: "npg_dLBmKRVy60gY",
  database: "neondb",
  ssl: {
    rejectUnauthorized: false,
    servername: "ep-long-cloud-a1d5t8of.ap-southeast-1.aws.neon.tech",
  },
  options: "endpoint=ep-long-cloud-a1d5t8of",
  connectionTimeoutMillis: 15000,
  statement_timeout: 30000,
});

const ORG = "d2f5f87d-1e53-4970-9961-e27dbe94fc9c"; // Parvati Colossal (784 leads)
const IST = "(NOW() AT TIME ZONE 'Asia/Kolkata')";
const MONTH_START = `(date_trunc('month', ${IST}) AT TIME ZONE 'Asia/Kolkata')`;

async function main() {
  const c = await pool.connect();
  try {
    console.log("===== PARVATI COLOSSAL — FULL RECONCILIATION =====");
    console.log("Date:", new Date().toISOString());

    // 1. Total leads
    const r1 = (await c.query("SELECT COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1", [ORG])).rows[0].cnt;
    console.log("\n[1] Total leads:", r1);

    // 2. This month leads (IST)
    const r2 = (await c.query(`SELECT COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 AND created_at >= ${MONTH_START}`, [ORG])).rows[0].cnt;
    console.log("[2] This month leads:", r2);

    // 3. This week leads (Sunday start in JS, Monday start in PG)
    // The dashboard uses JS getWeekBounds() which starts on Sunday
    const now = new Date();
    const day = now.getDay();
    const start = new Date(now);
    start.setDate(now.getDate() - day);
    start.setHours(0, 0, 0, 0);
    const r3 = (await c.query("SELECT COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 AND created_at >= $2", [ORG, start.toISOString()])).rows[0].cnt;
    console.log("[3] This week leads (Sun start):", r3);

    // 4. CP leads
    const r4 = (await c.query("SELECT COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 AND source='Channel Partner'", [ORG])).rows[0].cnt;
    console.log("[4] CP leads:", r4);

    // 5. Direct Walk-in
    const r5 = (await c.query("SELECT COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 AND source='Direct Walk-in'", [ORG])).rows[0].cnt;
    console.log("[5] Direct Walk-in leads:", r5);

    // 6. Others source
    const r6 = (await c.query("SELECT COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 AND source='Others'", [ORG])).rows[0].cnt;
    console.log("[6] 'Others' source leads:", r6);

    // 7. Budget aggregation (SQL)
    const r7 = await c.query(`
      SELECT
        SUM(
          CASE
            WHEN UPPER(TRIM(budget)) IN ('NOT DISCLOSED','PENDING','N/A','') OR budget IS NULL THEN 0
            WHEN budget ~ '^[0-9.]+$' AND budget_unit = 'lakh' THEN CAST(budget AS NUMERIC)
            WHEN budget ~ '^[0-9.]+$' AND budget_unit = 'crore' THEN CAST(budget AS NUMERIC) * 100
            WHEN budget ~ '^[0-9.]+$' AND budget_unit IS NULL THEN 0
            WHEN UPPER(budget) ~ '^[0-9., ]+LAKH$' THEN CAST(REGEXP_REPLACE(budget, '[^0-9.]', '', 'g') AS NUMERIC)
            WHEN UPPER(budget) ~ '^[0-9., ]+CRORE$' THEN CAST(REGEXP_REPLACE(budget, '[^0-9.]', '', 'g') AS NUMERIC) * 100
            WHEN budget ~ '-' AND UPPER(budget) ~ 'LAKH' THEN (
              CAST(NULLIF(REGEXP_REPLACE(SPLIT_PART(budget, '-', 1), '[^0-9.]', '', 'g'), '') AS NUMERIC) +
              CAST(NULLIF(REGEXP_REPLACE(SPLIT_PART(budget, '-', 2), '[^0-9.]', '', 'g'), '') AS NUMERIC)
            ) / 2.0
            ELSE 0
          END
        ) as total_lakhs,
        COUNT(*) FILTER (WHERE budget IS NOT NULL AND UPPER(TRIM(budget)) NOT IN ('NOT DISCLOSED','PENDING','N/A','')) as disclosed_count,
        COUNT(*) FILTER (WHERE budget IS NULL OR UPPER(TRIM(budget)) IN ('NOT DISCLOSED','PENDING','N/A','')) as undisclosed_count
      FROM walkin_enquiries WHERE organization_id = $1
    `, [ORG]);
    console.log("[7] Total budget (lakhs, SQL):", r7.rows[0].total_lakhs);
    console.log("[8] Disclosed budget leads:", r7.rows[0].disclosed_count);
    console.log("[9] Undisclosed budget leads:", r7.rows[0].undisclosed_count);

    // 10. Lost leads
    const r10 = (await c.query("SELECT COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 AND is_lost_lead=true", [ORG])).rows[0].cnt;
    console.log("[10] Lost leads:", r10);

    // 11. Closing status
    const r11 = (await c.query("SELECT COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 AND status IN ('Closing','Closed')", [ORG])).rows[0].cnt;
    console.log("[11] Closing/Closed status:", r11);

    // 12. Confirmed bookings
    const r12 = (await c.query("SELECT COUNT(*) as cnt FROM booking_applications WHERE organization_id=$1 AND LOWER(COALESCE(booking_status,'')) IN ('confirmed','approved')", [ORG])).rows[0].cnt;
    console.log("[12] Confirmed bookings:", r12);

    // 13. Unique leads with bookings
    const r13 = (await c.query("SELECT COUNT(DISTINCT lead_id) as cnt FROM booking_applications WHERE organization_id=$1 AND LOWER(COALESCE(booking_status,'')) IN ('confirmed','approved')", [ORG])).rows[0].cnt;
    console.log("[13] Unique booked leads:", r13);

    // 14. Site visits from site_visits table
    const r14all = (await c.query("SELECT COUNT(*) as cnt FROM site_visits WHERE organization_id=$1", [ORG])).rows[0].cnt;
    const r14status = (await c.query("SELECT status, COUNT(*) as cnt FROM site_visits WHERE organization_id=$1 GROUP BY status ORDER BY cnt DESC", [ORG])).rows;
    console.log("[14] Total site visit records:", r14all);
    r14status.forEach(r => console.log("      status=" + r.status + ":", r.cnt));

    // 15. Unique leads with site visits
    const r15 = (await c.query("SELECT COUNT(DISTINCT lead_id) as cnt FROM site_visits WHERE organization_id=$1", [ORG])).rows[0].cnt;
    console.log("[15] Unique leads in site_visits table:", r15);

    // 16. Follow-ups
    const r16 = (await c.query("SELECT COUNT(*) as cnt FROM follow_ups WHERE organization_id=$1", [ORG])).rows[0].cnt;
    console.log("[16] Total follow-ups:", r16);

    // 17. Follow-ups with site_visit_date
    const r17 = (await c.query("SELECT COUNT(*) as cnt FROM follow_ups WHERE organization_id=$1 AND site_visit_date IS NOT NULL AND site_visit_date != ''", [ORG])).rows[0].cnt;
    console.log("[17] Follow-ups with site_visit_date:", r17);

    // 18. Unique leads with follow-up site_visit_date
    const r18 = (await c.query("SELECT COUNT(DISTINCT lead_id) as cnt FROM follow_ups WHERE organization_id=$1 AND site_visit_date IS NOT NULL AND site_visit_date != ''", [ORG])).rows[0].cnt;
    console.log("[18] Unique leads with follow-up visit date:", r18);

    // 19. Bare number budgets
    const r19 = (await c.query("SELECT budget, budget_unit, COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 AND budget ~ '^[0-9]+$' GROUP BY budget, budget_unit ORDER BY cnt DESC LIMIT 10", [ORG])).rows;
    console.log("\n[19] Bare number budgets (parseBudgetToLakhs would miss these):");
    r19.forEach(r => console.log("     budget=" + r.budget + " unit=" + r.budget_unit + " count=" + r.cnt));

    // 20. Leads by month
    const r20 = (await c.query("SELECT date_trunc('month', created_at AT TIME ZONE 'Asia/Kolkata')::date as month, COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 GROUP BY 1 ORDER BY 1 DESC LIMIT 12", [ORG])).rows;
    console.log("\n[20] Leads by month (IST):");
    r20.forEach(r => console.log("     ", r.month, ":", r.cnt));

    // 21. Configuration normalization issues
    const r21 = (await c.query("SELECT configuration, COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 GROUP BY configuration ORDER BY cnt DESC", [ORG])).rows;
    console.log("\n[21] All configuration values:");
    r21.forEach(r => console.log("     ", JSON.stringify(r.configuration), ":", r.cnt));

    // 22. Status distribution including case variants
    const r22 = (await c.query("SELECT status, is_lost_lead, COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 GROUP BY status, is_lost_lead ORDER BY cnt DESC", [ORG])).rows;
    console.log("\n[22] Status + is_lost_lead distribution:");
    r22.forEach(r => console.log("     status=" + JSON.stringify(r.status) + " lost=" + r.is_lost_lead + ":", r.cnt));

    // 23. Budget values that parseBudgetToLakhs would treat as 0 but are actually disclosed
    // These are bare numbers without 'LAKH'/'CRORE' in the string AND budget_unit IS NULL
    const r23 = (await c.query("SELECT budget, budget_unit, COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 AND budget ~ '^[0-9]+$' AND budget_unit IS NULL GROUP BY budget, budget_unit ORDER BY cnt DESC LIMIT 10", [ORG])).rows;
    console.log("\n[23] Bare numbers WITHOUT budget_unit (would be miscounted as undisclosed):");
    r23.forEach(r => console.log("     budget=" + r.budget + " unit=" + r.budget_unit + " count=" + r.cnt));

    // 24. How the enrichment pipeline handles budget
    // The enrichment sets: salesBudget = extractField("Budget") !== "Pending" ? extractField("Budget") : formatBudget(lead.budget, lead.budget_unit)
    // Then parseBudgetToLakhs(salesBudget || budget) is called
    // Test: what does formatBudget("50", "lakh") produce? => "₹50 Lakh"
    // Then parseBudgetToLakhs("₹50 Lakh") => matches "50 LAKH" after uppercase => 50
    // So the enrichment pipeline handles bare numbers correctly IF budget_unit is set.
    // But if budget_unit is NULL and budget is "50", formatBudget returns "₹50" (no unit)
    // Then parseBudgetToLakhs("₹50") => no match => 0 ← BUG
    console.log("\n[24] Budget parsing chain analysis:");
    console.log("     Bare numbers WITH budget_unit='lakh': enrichment produces '₹N Lakh' → parseBudgetToLakhs handles correctly");
    console.log("     Bare numbers WITHOUT budget_unit: enrichment produces '₹N' → parseBudgetToLakhs returns 0 ← MISCOUNTED");
    console.log("     Rows affected:", r23.reduce((s, r) => s + parseInt(r.cnt), 0));

  } finally {
    c.release();
    await pool.end();
  }
}

main().catch(e => {
  console.error(e.message);
  process.exit(1);
});
