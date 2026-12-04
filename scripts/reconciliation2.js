const { Pool } = require("pg");
const pool = new Pool({
  host: "13.228.184.177", port: 5432,
  user: "neondb_owner", password: "npg_dLBmKRVy60gY", database: "neondb",
  ssl: { rejectUnauthorized: false, servername: "ep-long-cloud-a1d5t8of.ap-southeast-1.aws.neon.tech" },
  options: "endpoint=ep-long-cloud-a1d5t8of",
  connectionTimeoutMillis: 15000, statement_timeout: 30000,
});
const ORG = "d2f5f87d-1e53-4970-9961-e27dbe94fc9c";

async function main() {
  const c = await pool.connect();
  try {
    // How many leads have a Salesform follow-up?
    const r1 = await c.query(
      `SELECT COUNT(DISTINCT lead_id) as cnt FROM follow_ups
       WHERE organization_id=$1 AND message LIKE '%Detailed Salesform Submitted%'`,
      [ORG]
    );
    console.log("Leads with Salesform follow-up:", r1.rows[0].cnt);

    // How many leads DON'T have one?
    const r2 = await c.query(
      `SELECT COUNT(*) as cnt FROM walkin_enquiries w
       WHERE w.organization_id=$1
       AND NOT EXISTS (
         SELECT 1 FROM follow_ups f
         WHERE f.lead_id=w.id AND f.message LIKE '%Detailed Salesform Submitted%'
       )`,
      [ORG]
    );
    console.log("Leads WITHOUT Salesform follow-up:", r2.rows[0].cnt);

    // Of those without salesform, how many have a budget?
    const r3 = await c.query(
      `SELECT COUNT(*) as cnt FROM walkin_enquiries w
       WHERE w.organization_id=$1
       AND NOT EXISTS (
         SELECT 1 FROM follow_ups f
         WHERE f.lead_id=w.id AND f.message LIKE '%Detailed Salesform Submitted%'
       )
       AND budget IS NOT NULL
       AND UPPER(TRIM(budget)) NOT IN ('PENDING','N/A','NOT DISCLOSED','')`,
      [ORG]
    );
    console.log("Leads WITHOUT salesform BUT with disclosed budget:", r3.rows[0].cnt);
    console.log("(these would have ₹ prefix from formatBudget, causing parseBudgetToLakhs to return 0)");

    // Test the actual parseBudgetToLakhs regex
    const testCases = ["₹50 Lakh", "50 LAKH", "₹2 Crore", "35 LAKH", "NOT DISCLOSED", "₹35-40 Lakh"];
    console.log("\nparseBudgetToLakhs regex test:");
    for (const tc of testCases) {
      const b = tc.trim().toUpperCase();
      const match = b.match(/^([\d.,\s]+)\s*(LAKH|CRORE)/);
      console.log("  " + JSON.stringify(tc) + " → match:", match ? "YES → " + match[1].trim() : "NO → 0");
    }

    // Budget values for leads without salesform
    const r4 = await c.query(
      `SELECT budget, budget_unit, COUNT(*) as cnt FROM walkin_enquiries w
       WHERE w.organization_id=$1
       AND NOT EXISTS (
         SELECT 1 FROM follow_ups f
         WHERE f.lead_id=w.id AND f.message LIKE '%Detailed Salesform Submitted%'
       )
       AND budget IS NOT NULL
       AND UPPER(TRIM(budget)) NOT IN ('PENDING','N/A','NOT DISCLOSED','')
       GROUP BY budget, budget_unit ORDER BY cnt DESC LIMIT 20`,
      [ORG]
    );
    console.log("\nBudget values for leads without salesform:");
    r4.rows.forEach(r => console.log("  budget=" + JSON.stringify(r.budget) + " unit=" + JSON.stringify(r.budget_unit) + ": " + r.cnt));

    // Total budget that would be LOST due to ₹ prefix bug
    // formatBudget("50 LAKH", null) → "₹50 Lakh"
    // formatBudget("50", "lakh") → "₹50 Lakh"
    // Both have ₹ prefix → parseBudgetToLakhs returns 0
    const r5 = await c.query(
      `SELECT
        SUM(
          CASE
            WHEN budget ~ '^[0-9.]+$' AND budget_unit = 'lakh' THEN CAST(budget AS NUMERIC)
            WHEN budget ~ '^[0-9.]+$' AND budget_unit = 'crore' THEN CAST(budget AS NUMERIC) * 100
            WHEN UPPER(budget) ~ '^[0-9., ]+LAKH' THEN CAST(NULLIF(REGEXP_REPLACE(budget, '[^0-9.]', '', 'g'), '') AS NUMERIC)
            WHEN UPPER(budget) ~ '^[0-9., ]+CRORE' THEN CAST(NULLIF(REGEXP_REPLACE(budget, '[^0-9.]', '', 'g'), '') AS NUMERIC) * 100
            WHEN budget ~ '-' AND UPPER(budget) ~ 'LAKH' THEN (
              CAST(NULLIF(REGEXP_REPLACE(SPLIT_PART(budget, '-', 1), '[^0-9.]', '', 'g'), '') AS NUMERIC) +
              CAST(NULLIF(REGEXP_REPLACE(SPLIT_PART(budget, '-', 2), '[^0-9.]', '', 'g'), '') AS NUMERIC)
            ) / 2.0
            ELSE 0
          END
        ) as lost_budget_lakhs,
        COUNT(*) as affected_rows
       FROM walkin_enquiries w
       WHERE w.organization_id=$1
       AND NOT EXISTS (
         SELECT 1 FROM follow_ups f
         WHERE f.lead_id=w.id AND f.message LIKE '%Detailed Salesform Submitted%'
       )
       AND budget IS NOT NULL
       AND UPPER(TRIM(budget)) NOT IN ('PENDING','N/A','NOT DISCLOSED','')`,
      [ORG]
    );
    console.log("\nBudget LOST due to ₹ prefix bug:");
    console.log("  Affected rows:", r5.rows[0].affected_rows);
    console.log("  Lost budget (lakhs):", r5.rows[0].lost_budget_lakhs);

    // Also check: what budget values come from salesform?
    const r6 = await c.query(
      `SELECT SUBSTRING(message FROM '• Budget: (.*)') as sf_budget
       FROM follow_ups
       WHERE organization_id=$1
       AND message LIKE '%Detailed Salesform Submitted%'
       AND message LIKE '%Budget:%'
       LIMIT 10`,
      [ORG]
    );
    console.log("\nSample salesform Budget values:");
    r6.rows.forEach(r => console.log("  " + JSON.stringify(r.sf_budget)));

  } finally { c.release(); await pool.end(); }
}
main().catch(e => { console.error(e.message); process.exit(1); });
