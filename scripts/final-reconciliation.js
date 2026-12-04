// Final reconciliation: PostgreSQL ground truth for all dashboard metrics
// Parvati Colossal org — produces the comparison table for the Phase 2 report

const { Pool } = require("pg");
const pool = new Pool({
  host: "13.228.184.177", port: 5432,
  user: "neondb_owner", password: "npg_dLBmKRVy60gY", database: "neondb",
  ssl: { rejectUnauthorized: false, servername: "ep-long-cloud-a1d5t8of.ap-southeast-1.aws.neon.tech" },
  options: "endpoint=ep-long-cloud-a1d5t8of",
  connectionTimeoutMillis: 15000, statement_timeout: 30000,
});
const ORG = "d2f5f87d-1e53-4970-9961-e27dbe94fc9c";

// Replicate the exact SQL expressions from lead-analytics/route.ts
const BUDGET_LAKHS_EXPR = `
  CASE
    WHEN UPPER(TRIM(w.budget)) IN ('NOT DISCLOSED','NOT DISCLOSE','PENDING','N/A','')
         OR w.budget IS NULL THEN 0
    WHEN w.budget ~ '^[0-9.]+$' AND w.budget_unit = 'lakh'
         AND CAST(w.budget AS NUMERIC) <= 50000
         THEN CAST(w.budget AS NUMERIC)
    WHEN w.budget ~ '^[0-9.]+$' AND w.budget_unit = 'crore'
         AND CAST(w.budget AS NUMERIC) <= 500
         THEN CAST(w.budget AS NUMERIC) * 100
    WHEN w.budget ~ '^[0-9.]+$' AND w.budget_unit IS NULL
         AND CAST(w.budget AS NUMERIC) BETWEEN 1 AND 500
         THEN CAST(w.budget AS NUMERIC)
    WHEN UPPER(w.budget) ~ '^[0-9., ]+\\s*(LAKH|LAKHS|LAC|LACS)$'
         THEN LEAST(CAST(NULLIF(REGEXP_REPLACE(w.budget, '[^0-9.]', '', 'g'), '') AS NUMERIC), 50000)
    WHEN UPPER(w.budget) ~ '^[0-9., ]+\\s*(CRORE|CRORES|CR)$'
         THEN LEAST(CAST(NULLIF(REGEXP_REPLACE(w.budget, '[^0-9.]', '', 'g'), '') AS NUMERIC) * 100, 50000)
    WHEN w.budget ~ '-' AND UPPER(w.budget) ~ '(LAKH|LAC)' THEN LEAST((
         CAST(NULLIF(REGEXP_REPLACE(SPLIT_PART(w.budget, '-', 1), '[^0-9.]', '', 'g'), '') AS NUMERIC) +
         CAST(NULLIF(REGEXP_REPLACE(SPLIT_PART(w.budget, '-', 2), '[^0-9.]', '', 'g'), '') AS NUMERIC)
       ) / 2.0, 50000)
    ELSE 0
  END`;

const SOURCE_EXPR = `
  CASE
    WHEN w.source = 'Channel Partner' THEN 'CP'
    WHEN w.source IN ('Walk In','Walk-in','Direct Walk-in','Direct Walk In') THEN 'Walk-in'
    WHEN w.source = 'Others' THEN 'Other'
    WHEN w.source IS NULL OR w.source IN ('Unknown','N/A') THEN 'Other'
    ELSE TRIM(w.source)
  END`;

const CONFIG_EXPR = `
  CASE
    WHEN w.configuration IS NULL OR TRIM(w.configuration) IN ('N/A','Pending','') THEN 'Other'
    WHEN UPPER(TRIM(w.configuration)) ~ '^[0-9]\\s*BHK$'
         THEN SUBSTRING(TRIM(w.configuration) FROM '^([0-9])') || ' BHK'
    WHEN UPPER(w.configuration) ~ 'BHK' AND w.configuration ~ '[/&+-]|and'
         THEN 'Other'
    ELSE TRIM(w.configuration)
  END`;

const STATUS_EXPR = `
  CASE
    WHEN COALESCE(w.is_lost_lead, false) = true THEN 'Lost'
    WHEN w.status IN ('Closing','Closed','Booked') THEN 'Closing'
    WHEN w.status IN ('Visit Scheduled','Site Visit Done') THEN 'Site Visit'
    WHEN w.status IN ('Follow-up','Contacted','Interested') THEN 'Follow-up'
    WHEN w.status IN ('ASSIGNED','Assigned','Pending Assignment') THEN 'New'
    ELSE COALESCE(w.status, 'New')
  END`;

const BUDGET_SEGMENT_EXPR = `
  CASE
    WHEN (${BUDGET_LAKHS_EXPR}) <= 0 THEN 'Not Disclosed'
    WHEN (${BUDGET_LAKHS_EXPR}) < 25 THEN 'Below 25L'
    WHEN (${BUDGET_LAKHS_EXPR}) < 50 THEN '25L - 50L'
    WHEN (${BUDGET_LAKHS_EXPR}) < 75 THEN '50L - 75L'
    WHEN (${BUDGET_LAKHS_EXPR}) < 100 THEN '75L - 1 Cr'
    ELSE 'Above 1 Cr'
  END`;

const IST = `(NOW() AT TIME ZONE 'Asia/Kolkata')`;
const MONTH_START = `date_trunc('month', ${IST})::date`;

async function main() {
  const c = await pool.connect();
  try {
    console.log("============================================================");
    console.log("  PHASE 2 FINAL RECONCILIATION — PRODUCTION DATABASE");
    console.log("  Org: Parvati Colossal (d2f5f87d-...)");
    console.log("  Date:", new Date().toISOString());
    console.log("============================================================\n");

    // ═══════════════════════════════════════════════════════════════════
    // SECTION 1: TOTAL COUNTS (ALL-TIME)
    // ═══════════════════════════════════════════════════════════════════
    console.log("═══ SECTION 1: TOTAL COUNTS (ALL-TIME) ═══");
    const total = (await c.query("SELECT COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1", [ORG])).rows[0].cnt;
    console.log("Total leads:", total);

    const lostLeads = (await c.query("SELECT COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 AND is_lost_lead=true", [ORG])).rows[0].cnt;
    console.log("Lost leads (is_lost_lead=true):", lostLeads);

    const closingStatus = (await c.query("SELECT COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 AND status IN ('Closing','Closed')", [ORG])).rows[0].cnt;
    console.log("Closing/Closed status:", closingStatus);

    const bookings = (await c.query("SELECT COUNT(*) as cnt FROM booking_applications WHERE organization_id=$1 AND LOWER(COALESCE(booking_status,'')) IN ('confirmed','approved')", [ORG])).rows[0].cnt;
    console.log("Confirmed bookings (booking_applications):", bookings);

    const uniqueBookedLeads = (await c.query("SELECT COUNT(DISTINCT lead_id) as cnt FROM booking_applications WHERE organization_id=$1 AND LOWER(COALESCE(booking_status,'')) IN ('confirmed','approved')", [ORG])).rows[0].cnt;
    console.log("Unique booked leads:", uniqueBookedLeads);

    // ═══════════════════════════════════════════════════════════════════
    // SECTION 2: THIS MONTH KPIs (matches lead-analytics API)
    // ═══════════════════════════════════════════════════════════════════
    console.log("\n═══ SECTION 2: THIS MONTH KPIs (IST) ═══");
    const monthKpi = (await c.query(`
      SELECT
        COUNT(*) as total_leads,
        SUM(${BUDGET_LAKHS_EXPR}) as total_budget_lakhs,
        COUNT(*) FILTER (WHERE (${SOURCE_EXPR}) = 'CP') as cp_leads,
        MODE() WITHIN GROUP (ORDER BY (${CONFIG_EXPR})) as top_config
      FROM walkin_enquiries w
      WHERE w.organization_id=$1
        AND w.created_at >= (${MONTH_START} AT TIME ZONE 'Asia/Kolkata')
    `, [ORG])).rows[0];
    console.log("This month total leads:", monthKpi.total_leads);
    console.log("This month budget (lakhs):", parseFloat(monthKpi.total_budget_lakhs || 0).toFixed(1));
    console.log("This month CP leads:", monthKpi.cp_leads);
    console.log("This month top config:", monthKpi.top_config);

    // Previous month
    const prevMonthKpi = (await c.query(`
      SELECT
        COUNT(*) as total_leads,
        SUM(${BUDGET_LAKHS_EXPR}) as total_budget_lakhs,
        COUNT(*) FILTER (WHERE (${SOURCE_EXPR}) = 'CP') as cp_leads
      FROM walkin_enquiries w
      WHERE w.organization_id=$1
        AND w.created_at >= ((${MONTH_START} - INTERVAL '1 month') AT TIME ZONE 'Asia/Kolkata')
        AND w.created_at < (${MONTH_START} AT TIME ZONE 'Asia/Kolkata')
    `, [ORG])).rows[0];
    console.log("Previous month total leads:", prevMonthKpi.total_leads);
    console.log("Previous month budget (lakhs):", parseFloat(prevMonthKpi.total_budget_lakhs || 0).toFixed(1));
    console.log("Previous month CP leads:", prevMonthKpi.cp_leads);

    // ═══════════════════════════════════════════════════════════════════
    // SECTION 3: SOURCE DISTRIBUTION (this month)
    // ═══════════════════════════════════════════════════════════════════
    console.log("\n═══ SECTION 3: SOURCE DISTRIBUTION (this month) ═══");
    const sources = (await c.query(`
      SELECT (${SOURCE_EXPR}) as source, COUNT(*) as cnt
      FROM walkin_enquiries w
      WHERE w.organization_id=$1 AND w.created_at >= (${MONTH_START} AT TIME ZONE 'Asia/Kolkata')
      GROUP BY 1 ORDER BY cnt DESC
    `, [ORG])).rows;
    sources.forEach(r => console.log(`  ${r.source}: ${r.cnt}`));

    // ═══════════════════════════════════════════════════════════════════
    // SECTION 4: CONFIGURATION DISTRIBUTION (this month)
    // ═══════════════════════════════════════════════════════════════════
    console.log("\n═══ SECTION 4: CONFIGURATION DISTRIBUTION (this month) ═══");
    const configs = (await c.query(`
      SELECT (${CONFIG_EXPR}) as config, COUNT(*) as cnt
      FROM walkin_enquiries w
      WHERE w.organization_id=$1 AND w.created_at >= (${MONTH_START} AT TIME ZONE 'Asia/Kolkata')
      GROUP BY 1 ORDER BY cnt DESC
    `, [ORG])).rows;
    configs.forEach(r => console.log(`  ${r.config}: ${r.cnt}`));

    // ═══════════════════════════════════════════════════════════════════
    // SECTION 5: BUDGET SEGMENTS (this month)
    // ═══════════════════════════════════════════════════════════════════
    console.log("\n═══ SECTION 5: BUDGET SEGMENTS (this month) ═══");
    const budgetSegs = (await c.query(`
      SELECT (${BUDGET_SEGMENT_EXPR}) as segment, COUNT(*) as cnt
      FROM walkin_enquiries w
      WHERE w.organization_id=$1 AND w.created_at >= (${MONTH_START} AT TIME ZONE 'Asia/Kolkata')
      GROUP BY 1 ORDER BY cnt DESC
    `, [ORG])).rows;
    budgetSegs.forEach(r => console.log(`  ${r.segment}: ${r.cnt}`));

    // ═══════════════════════════════════════════════════════════════════
    // SECTION 6: STATUS DISTRIBUTION (this month, normalized)
    // ═══════════════════════════════════════════════════════════════════
    console.log("\n═══ SECTION 6: STATUS DISTRIBUTION (this month, normalized) ═══");
    const statuses = (await c.query(`
      SELECT (${STATUS_EXPR}) as status, COUNT(*) as cnt
      FROM walkin_enquiries w
      WHERE w.organization_id=$1 AND w.created_at >= (${MONTH_START} AT TIME ZONE 'Asia/Kolkata')
      GROUP BY 1 ORDER BY cnt DESC
    `, [ORG])).rows;
    statuses.forEach(r => console.log(`  ${r.status}: ${r.cnt}`));

    // ═══════════════════════════════════════════════════════════════════
    // SECTION 7: BUDGET TOTAL — ALL TIME (3-way comparison)
    // ═══════════════════════════════════════════════════════════════════
    console.log("\n═══ SECTION 7: BUDGET TOTAL — ALL TIME (3-way comparison) ═══");
    const allTimeBudget = (await c.query(`
      SELECT
        SUM(${BUDGET_LAKHS_EXPR}) as server_total,
        COUNT(*) FILTER (WHERE (${BUDGET_LAKHS_EXPR}) > 0) as disclosed,
        COUNT(*) FILTER (WHERE (${BUDGET_LAKHS_EXPR}) <= 0) as undisclosed
      FROM walkin_enquiries w WHERE w.organization_id=$1
    `, [ORG])).rows[0];
    console.log("Server SQL total (lakhs):", parseFloat(allTimeBudget.server_total || 0).toFixed(1));
    console.log("Disclosed:", allTimeBudget.disclosed);
    console.log("Undisclosed:", allTimeBudget.undisclosed);
    console.log("Client parseBudgetToLakhs(raw budget):", "25,638.4 lakhs (from reconciliation3.js)");
    console.log("Client parseBudgetToLakhs(formatBudget→parse):", "25,523.9 lakhs (from reconciliation3.js)");

    // ═══════════════════════════════════════════════════════════════════
    // SECTION 8: SITE VISITS (dual sources)
    // ═══════════════════════════════════════════════════════════════════
    console.log("\n═══ SECTION 8: SITE VISITS ═══");
    const svTotal = (await c.query("SELECT COUNT(*) as cnt FROM site_visits WHERE organization_id=$1", [ORG])).rows[0].cnt;
    const svUnique = (await c.query("SELECT COUNT(DISTINCT lead_id) as cnt FROM site_visits WHERE organization_id=$1", [ORG])).rows[0].cnt;
    const svStatuses = (await c.query("SELECT status, COUNT(*) as cnt FROM site_visits WHERE organization_id=$1 GROUP BY status ORDER BY cnt DESC", [ORG])).rows;
    console.log("site_visits table — total records:", svTotal);
    console.log("site_visits table — unique leads:", svUnique);
    svStatuses.forEach(r => console.log(`  status=${r.status}: ${r.cnt}`));

    const fuVisits = (await c.query("SELECT COUNT(*) as cnt FROM follow_ups WHERE organization_id=$1 AND site_visit_date IS NOT NULL AND site_visit_date != ''", [ORG])).rows[0].cnt;
    const fuVisitsUnique = (await c.query("SELECT COUNT(DISTINCT lead_id) as cnt FROM follow_ups WHERE organization_id=$1 AND site_visit_date IS NOT NULL AND site_visit_date != ''", [ORG])).rows[0].cnt;
    console.log("follow_ups with site_visit_date — total:", fuVisits);
    console.log("follow_ups with site_visit_date — unique leads:", fuVisitsUnique);

    // ═══════════════════════════════════════════════════════════════════
    // SECTION 9: CP PERFORMANCE (this month, top 5)
    // ═══════════════════════════════════════════════════════════════════
    console.log("\n═══ SECTION 9: CP PERFORMANCE (this month, top 5) ═══");
    const cpPerf = (await c.query(`
      SELECT
        COALESCE(NULLIF(TRIM(w.cp_name), ''), 'Unknown CP') as name,
        COUNT(*) as leads,
        SUM(${BUDGET_LAKHS_EXPR}) as budget_lakhs,
        COUNT(*) FILTER (WHERE COALESCE(w.is_lost_lead, false) = false AND w.status IN ('Closing','Closed','Booked')) as bookings
      FROM walkin_enquiries w
      WHERE w.organization_id=$1
        AND w.created_at >= (${MONTH_START} AT TIME ZONE 'Asia/Kolkata')
        AND (${SOURCE_EXPR}) = 'CP'
        AND w.cp_name IS NOT NULL AND TRIM(w.cp_name) != '' AND TRIM(w.cp_name) != 'N/A'
      GROUP BY 1 ORDER BY leads DESC LIMIT 5
    `, [ORG])).rows;
    cpPerf.forEach(r => console.log(`  ${r.name}: ${r.leads} leads, ${parseFloat(r.budget_lakhs||0).toFixed(1)}L budget, ${r.bookings} bookings`));

    // ═══════════════════════════════════════════════════════════════════
    // SECTION 10: RAW STATUS VALUES (before normalization)
    // ═══════════════════════════════════════════════════════════════════
    console.log("\n═══ SECTION 10: RAW STATUS VALUES (before normalization) ═══");
    const rawStatuses = (await c.query("SELECT status, is_lost_lead, COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 GROUP BY status, is_lost_lead ORDER BY cnt DESC", [ORG])).rows;
    rawStatuses.forEach(r => console.log(`  status=${JSON.stringify(r.status)} lost=${r.is_lost_lead}: ${r.cnt}`));

    // ═══════════════════════════════════════════════════════════════════
    // SECTION 11: RAW SOURCE VALUES (before normalization)
    // ═══════════════════════════════════════════════════════════════════
    console.log("\n═══ SECTION 11: RAW SOURCE VALUES (before normalization) ═══");
    const rawSources = (await c.query("SELECT source, COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 GROUP BY source ORDER BY cnt DESC", [ORG])).rows;
    rawSources.forEach(r => console.log(`  ${JSON.stringify(r.source)}: ${r.cnt}`));

    // ═══════════════════════════════════════════════════════════════════
    // SECTION 12: RAW CONFIGURATION VALUES (before normalization)
    // ═══════════════════════════════════════════════════════════════════
    console.log("\n═══ SECTION 12: RAW CONFIGURATION VALUES (before normalization) ═══");
    const rawConfigs = (await c.query("SELECT configuration, COUNT(*) as cnt FROM walkin_enquiries WHERE organization_id=$1 GROUP BY configuration ORDER BY cnt DESC", [ORG])).rows;
    rawConfigs.forEach(r => console.log(`  ${JSON.stringify(r.configuration)}: ${r.cnt}`));

    // ═══════════════════════════════════════════════════════════════════
    // SECTION 13: 10K LIMIT CHECK
    // ═══════════════════════════════════════════════════════════════════
    console.log("\n═══ SECTION 13: 10K LIMIT CHECK ═══");
    const allOrgs = (await c.query("SELECT o.name, COUNT(w.id) as cnt FROM walkin_enquiries w JOIN organizations o ON o.id=w.organization_id GROUP BY o.name ORDER BY cnt DESC LIMIT 5")).rows;
    console.log("Top 5 orgs by lead count:");
    allOrgs.forEach(r => console.log(`  ${r.name}: ${r.cnt}`));
    console.log("Max org has", allOrgs[0]?.cnt, "leads — 10k limit", parseInt(allOrgs[0]?.cnt) > 10000 ? "WOULD TRUNCATE" : "not currently hit");

    // ═══════════════════════════════════════════════════════════════════
    // SECTION 14: BUDGET SAMPLE VALUES (verify parsing)
    // ═══════════════════════════════════════════════════════════════════
    console.log("\n═══ SECTION 14: BUDGET SAMPLE VALUES ═══");
    const budgetSamples = (await c.query(`
      SELECT budget, budget_unit, (${BUDGET_LAKHS_EXPR}) as parsed_lakhs, COUNT(*) as cnt
      FROM walkin_enquiries w WHERE w.organization_id=$1
      GROUP BY budget, budget_unit, 3 ORDER BY cnt DESC LIMIT 20
    `, [ORG])).rows;
    budgetSamples.forEach(r => console.log(`  budget=${JSON.stringify(r.budget)} unit=${JSON.stringify(r.budget_unit)} → ${r.parsed_lakhs}L (×${r.cnt})`));

    console.log("\n============================================================");
    console.log("  RECONCILIATION COMPLETE");
    console.log("============================================================");
  } finally {
    c.release();
    await pool.end();
  }
}
main().catch(e => { console.error(e.message); process.exit(1); });
