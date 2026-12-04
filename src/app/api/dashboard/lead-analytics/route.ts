// GET /api/dashboard/lead-analytics
//
// Server-side aggregation for the DashboardAnalytics component.
// Returns pre-computed KPIs, chart data, and paginated recent leads — all from
// PostgreSQL, with proper org scoping and date filtering in IST.
//
// This eliminates the need to ship all leads to the browser for client-side
// computation and removes the 10,000-lead cap that would silently truncate
// large organizations.

import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { getOrganizationId } from "@/lib/tenantContext";
import { requireRoles } from "@/lib/serverAuth";

export const dynamic = "force-dynamic";

// ── Helpers ──────────────────────────────────────────────────────────────────

/** IST-aware timestamp expressions */
const IST = `(NOW() AT TIME ZONE 'Asia/Kolkata')`;

function istStartOfWeek(): string {
  // JS-compatible Sunday-start week
  return `(${IST}::date - EXTRACT(DOW FROM ${IST})::int)`;
}

function istStartOfMonth(): string {
  return `date_trunc('month', ${IST})::date`;
}

/**
 * Budget → lakhs, in SQL. Handles:
 *   - "50 LAKH", "2 CRORE" (normalized from budget-normalization migration)
 *   - bare number + budget_unit = "lakh" (newer write path)
 *   - ranges like "35-40 LAKH" (midpoint)
 *   - "55LAC", "30LACS" (salesform shorthand)
 *   - caps outliers > 50,000 lakhs (data entry errors)
 */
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

/** Normalize source in SQL to match the client-side getSource() output */
const SOURCE_EXPR = `
  CASE
    WHEN w.source = 'Channel Partner' THEN 'CP'
    WHEN w.source IN ('Walk In','Walk-in','Direct Walk-in','Direct Walk In') THEN 'Walk-in'
    WHEN w.source = 'Others' THEN 'Other'
    WHEN w.source IS NULL OR w.source IN ('Unknown','N/A') THEN 'Other'
    ELSE TRIM(w.source)
  END`;

/** Normalize configuration in SQL */
const CONFIG_EXPR = `
  CASE
    WHEN w.configuration IS NULL OR TRIM(w.configuration) IN ('N/A','Pending','') THEN 'Other'
    WHEN UPPER(TRIM(w.configuration)) ~ '^[0-9]\\s*BHK$'
         THEN SUBSTRING(TRIM(w.configuration) FROM '^([0-9])') || ' BHK'
    WHEN UPPER(w.configuration) ~ 'BHK' AND w.configuration ~ '[/&+-]|and'
         THEN 'Other'
    ELSE TRIM(w.configuration)
  END`;

/** Budget segment in SQL */
const BUDGET_SEGMENT_EXPR = `
  CASE
    WHEN (${BUDGET_LAKHS_EXPR}) <= 0 THEN 'Not Disclosed'
    WHEN (${BUDGET_LAKHS_EXPR}) < 25 THEN 'Below 25L'
    WHEN (${BUDGET_LAKHS_EXPR}) < 50 THEN '25L - 50L'
    WHEN (${BUDGET_LAKHS_EXPR}) < 75 THEN '50L - 75L'
    WHEN (${BUDGET_LAKHS_EXPR}) < 100 THEN '75L - 1 Cr'
    ELSE 'Above 1 Cr'
  END`;

/** Normalized status in SQL */
const STATUS_EXPR = `
  CASE
    WHEN COALESCE(w.is_lost_lead, false) = true THEN 'Lost'
    WHEN w.status IN ('Closing','Closed','Booked') THEN 'Closing'
    WHEN w.status IN ('Visit Scheduled','Site Visit Done') THEN 'Site Visit'
    WHEN w.status IN ('Follow-up','Contacted','Interested') THEN 'Follow-up'
    WHEN w.status IN ('ASSIGNED','Assigned','Pending Assignment') THEN 'New'
    ELSE COALESCE(w.status, 'New')
  END`;

export async function GET(req: Request) {
  // Auth: admin, site head
  const gate = await requireRoles(["admin", "site head", "site_head"]);
  if (!gate.ok) return gate.response;

  const orgId = await getOrganizationId();
  const sp = new URL(req.url).searchParams;

  // Date mode
  const dateMode = sp.get("dateMode") || "month";
  const customStart = sp.get("customStart") || "";
  const customEnd = sp.get("customEnd") || "";

  // Build date WHERE clause
  let dateWhere: string;
  let prevDateWhere: string;
  const params: any[] = [orgId];

  if (dateMode === "week") {
    dateWhere = `w.created_at >= (${istStartOfWeek()} AT TIME ZONE 'Asia/Kolkata')`;
    prevDateWhere = `w.created_at >= ((${istStartOfWeek()} - 7) AT TIME ZONE 'Asia/Kolkata') AND w.created_at < (${istStartOfWeek()} AT TIME ZONE 'Asia/Kolkata')`;
  } else if (dateMode === "custom" && customStart && customEnd) {
    params.push(customStart, customEnd);
    dateWhere = `w.created_at >= ($${params.length - 1} || 'T00:00:00+05:30')::timestamptz AND w.created_at <= ($${params.length} || 'T23:59:59+05:30')::timestamptz`;
    // Previous period = same duration before customStart
    prevDateWhere = `w.created_at >= (($${params.length - 1} || 'T00:00:00+05:30')::timestamptz - (($${params.length} || 'T23:59:59+05:30')::timestamptz - ($${params.length - 1} || 'T00:00:00+05:30')::timestamptz)) AND w.created_at < ($${params.length - 1} || 'T00:00:00+05:30')::timestamptz`;
  } else {
    // This month
    dateWhere = `w.created_at >= (${istStartOfMonth()} AT TIME ZONE 'Asia/Kolkata')`;
    prevDateWhere = `w.created_at >= ((${istStartOfMonth()} - INTERVAL '1 month') AT TIME ZONE 'Asia/Kolkata') AND w.created_at < (${istStartOfMonth()} AT TIME ZONE 'Asia/Kolkata')`;
  }

  const baseWhere = `w.organization_id = $1`;

  try {
    // Run all aggregation queries in parallel
    const [
      kpiRow,
      prevKpiRow,
      trendRows,
      configRows,
      sourceRows,
      budgetRows,
      cpRows,
      configAnalyticsRows,
      recentRows,
      totalRow,
    ] = await Promise.all([
      // 0. KPIs for current period
      query<Record<string, string>>(`
        SELECT
          COUNT(*) as total_leads,
          SUM(${BUDGET_LAKHS_EXPR}) as total_budget_lakhs,
          COUNT(*) FILTER (WHERE (${SOURCE_EXPR}) = 'CP') as cp_leads,
          MODE() WITHIN GROUP (ORDER BY (${CONFIG_EXPR})) as top_config
        FROM walkin_enquiries w
        WHERE ${baseWhere} AND ${dateWhere}
      `, params),

      // 1. KPIs for previous period
      query<Record<string, string>>(`
        SELECT
          COUNT(*) as total_leads,
          SUM(${BUDGET_LAKHS_EXPR}) as total_budget_lakhs,
          COUNT(*) FILTER (WHERE (${SOURCE_EXPR}) = 'CP') as cp_leads
        FROM walkin_enquiries w
        WHERE ${baseWhere} AND ${prevDateWhere}
      `, params),

      // 2. Lead trend (daily counts)
      query<{ date: string; leads: string }>(`
        SELECT
          (w.created_at AT TIME ZONE 'Asia/Kolkata')::date::text as date,
          COUNT(*) as leads
        FROM walkin_enquiries w
        WHERE ${baseWhere} AND ${dateWhere}
        GROUP BY 1 ORDER BY 1
      `, params),

      // 3. Config donut
      query<{ name: string; value: string }>(`
        SELECT (${CONFIG_EXPR}) as name, COUNT(*) as value
        FROM walkin_enquiries w
        WHERE ${baseWhere} AND ${dateWhere}
        GROUP BY 1 ORDER BY value DESC
      `, params),

      // 4. Source donut
      query<{ name: string; value: string }>(`
        SELECT (${SOURCE_EXPR}) as name, COUNT(*) as value
        FROM walkin_enquiries w
        WHERE ${baseWhere} AND ${dateWhere}
        GROUP BY 1 ORDER BY value DESC
      `, params),

      // 5. Budget segments
      query<{ segment: string; count: string }>(`
        SELECT (${BUDGET_SEGMENT_EXPR}) as segment, COUNT(*) as count
        FROM walkin_enquiries w
        WHERE ${baseWhere} AND ${dateWhere}
        GROUP BY 1
      `, params),

      // 6. CP performance (top 5)
      query<Record<string, string>>(`
        SELECT
          COALESCE(NULLIF(TRIM(w.cp_name), ''), 'Unknown CP') as name,
          COUNT(*) as leads,
          SUM(${BUDGET_LAKHS_EXPR}) as budget_lakhs,
          COUNT(*) FILTER (WHERE COALESCE(w.is_lost_lead, false) = false AND w.status IN ('Closing','Closed','Booked')) as bookings
        FROM walkin_enquiries w
        WHERE ${baseWhere} AND ${dateWhere} AND (${SOURCE_EXPR}) = 'CP'
          AND w.cp_name IS NOT NULL AND TRIM(w.cp_name) != '' AND TRIM(w.cp_name) != 'N/A'
        GROUP BY 1 ORDER BY leads DESC LIMIT 5
      `, params),

      // 7. Config analytics
      query<Record<string, string>>(`
        SELECT
          (${CONFIG_EXPR}) as name,
          COUNT(*) as leads,
          SUM(${BUDGET_LAKHS_EXPR}) as budget_lakhs,
          COUNT(*) FILTER (WHERE COALESCE(w.is_lost_lead, false) = false AND w.status IN ('Closing','Closed','Booked')) as bookings
        FROM walkin_enquiries w
        WHERE ${baseWhere} AND ${dateWhere}
        GROUP BY 1 ORDER BY leads DESC
      `, params),

      // 8. Recent leads (top 50)
      query<Record<string, any>>(`
        SELECT
          w.id, w.sr_no, w.name, w.phone, w.budget, w.budget_unit,
          (${CONFIG_EXPR}) as configuration,
          (${SOURCE_EXPR}) as source,
          w.assigned_to, w.cp_name,
          w.created_at,
          (${STATUS_EXPR}) as status,
          COALESCE(w.is_lost_lead, false) as is_lost_lead
        FROM walkin_enquiries w
        WHERE ${baseWhere} AND ${dateWhere}
        ORDER BY w.created_at DESC LIMIT 50
      `, params),

      // 9. Total leads in org (for truncation detection)
      query<{ cnt: string }>(`SELECT COUNT(*) as cnt FROM walkin_enquiries w WHERE ${baseWhere}`, params),
    ]);

    // Process KPIs
    const kpi = kpiRow[0] || {};
    const prevKpi = prevKpiRow[0] || {};
    const totalLeads = Number(kpi.total_leads || 0);
    const prevTotal = Number(prevKpi.total_leads || 0);
    const totalBudgetLakhs = Number(kpi.total_budget_lakhs || 0);
    const prevBudget = Number(prevKpi.total_budget_lakhs || 0);
    const cpLeads = Number(kpi.cp_leads || 0);
    const prevCp = Number(prevKpi.cp_leads || 0);

    // Top config: also need count
    const topConfigName = kpi.top_config || "N/A";
    const topConfigEntry = configRows.find(r => r.name === topConfigName);
    const topConfigCount = Number(topConfigEntry?.value || 0);

    function pctChange(curr: number, prev: number): number {
      return prev > 0 ? Math.round(((curr - prev) / prev) * 100) : 0;
    }

    // Format budget
    function formatBudgetFull(lakhs: number): string {
      if (lakhs >= 100) {
        const cr = lakhs / 100;
        return cr % 1 === 0 ? `₹${cr} Crore` : `₹${cr.toFixed(2)} Crore`;
      }
      return lakhs % 1 === 0 ? `₹${lakhs} Lakh` : `₹${lakhs.toFixed(1)} Lakh`;
    }

    // Build trend data with day labels
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const trend = trendRows.map(r => {
      const d = new Date(r.date + "T00:00:00");
      return {
        date: r.date,
        label: `${months[d.getMonth()]} ${d.getDate()}`,
        leads: Number(r.leads),
      };
    });

    // Budget segments in display order
    const segmentOrder = ["Above 1 Cr", "75L - 1 Cr", "50L - 75L", "25L - 50L", "Below 25L", "Not Disclosed"];
    const budgetMap = new Map(budgetRows.map(r => [r.segment, Number(r.count)]));
    const budgetBars = segmentOrder.map(s => ({
      segment: s === "Above 1 Cr" ? "Above ₹1 Cr"
        : s === "75L - 1 Cr" ? "₹75L - ₹1 Cr"
        : s === "50L - 75L" ? "₹50L - ₹75L"
        : s === "25L - 50L" ? "₹25L - ₹50L"
        : s === "Below 25L" ? "Below ₹25L"
        : s,
      count: budgetMap.get(s) || 0,
    }));

    // CP performance
    const cpPerformance = cpRows.map(r => {
      const leads = Number(r.leads);
      const bookings = Number(r.bookings);
      return {
        name: r.name,
        leads,
        budget: formatBudgetFull(Number(r.budget_lakhs || 0)),
        bookings,
        convRate: leads > 0 ? ((bookings / leads) * 100).toFixed(1) + "%" : "0%",
      };
    });

    // Config analytics
    const configAnalytics = configAnalyticsRows.map(r => {
      const leads = Number(r.leads);
      const bookings = Number(r.bookings);
      return {
        name: r.name,
        leads,
        budget: formatBudgetFull(Number(r.budget_lakhs || 0)),
        bookings,
        convRate: leads > 0 ? ((bookings / leads) * 100).toFixed(1) + "%" : "0%",
      };
    });

    return NextResponse.json({
      success: true,
      data: {
        kpis: {
          totalLeads,
          pctChange: pctChange(totalLeads, prevTotal),
          totalBudgetLakhs,
          budgetPctChange: pctChange(totalBudgetLakhs, prevBudget),
          cpLeads,
          cpPctChange: pctChange(cpLeads, prevCp),
          topConfig: {
            name: topConfigName,
            count: topConfigCount,
            pct: totalLeads > 0 ? Math.round((topConfigCount / totalLeads) * 100) : 0,
          },
        },
        trend,
        configDonut: configRows.map(r => ({ name: r.name, value: Number(r.value) })),
        sourceDonut: sourceRows.map(r => ({ name: r.name, value: Number(r.value) })),
        budgetBars,
        cpPerformance,
        configAnalytics,
        recentLeads: recentRows,
        meta: {
          orgTotalLeads: Number(totalRow[0]?.cnt || 0),
          periodLeads: totalLeads,
          dateMode,
        },
      },
    });
  } catch (err: unknown) {
    console.error("[GET /api/dashboard/lead-analytics]", err);
    const message = err instanceof Error ? err.message : "Lead analytics fetch failed";
    return NextResponse.json({ success: false, message }, { status: 500 });
  }
}
