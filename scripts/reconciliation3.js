// Verify the parseBudgetToLakhs fix handles all production budget formats correctly
// MUST match the function in AdminDashboardCharts.tsx exactly
function parseBudgetToLakhs(budget) {
  if (!budget) return 0;
  const b = String(budget).trim().replace(/^₹\s*/, "").toUpperCase();
  if (b === "NOT DISCLOSED" || b === "NOT DISCLOSE" || b === "PENDING" || b === "N/A" || !b) return 0;
  // Handle ranges: "40 LAKH - 60 LAKH", "35-40 LAKH", "35 TO 40 LAKH"
  const rangeMatch = b.match(/^([\d.,]+)\s*(?:-|\s+TO\s+)\s*([\d.,]+)\s*(LAKH|LAKHS|LAC|LACS|CRORE|CRORES|CR)?/);
  if (rangeMatch) {
    const lo = parseFloat(rangeMatch[1].replace(/,/g, ""));
    const hi = parseFloat(rangeMatch[2].replace(/,/g, ""));
    if (Number.isFinite(lo) && Number.isFinite(hi)) {
      const unit = rangeMatch[3];
      const mult = unit && (unit === "CRORE" || unit === "CRORES" || unit === "CR") ? 100 : 1;
      const mid = ((lo + hi) / 2) * mult;
      return mid > 50000 ? 0 : mid;
    }
  }
  // Also handle " - " with units on each side: "₹35 Lakh - ₹40 Lakh"
  if (b.includes(" - ")) {
    const parts = b.split(" - ").map(s => parseBudgetToLakhs(s));
    const valid = parts.filter(v => v > 0);
    return valid.length > 0 ? valid.reduce((a, c) => a + c, 0) / valid.length : 0;
  }
  // Match: "50 LAKH", "2 CRORE", "30LAKH", "55LAC", "50LACS"
  const match = b.match(/^([\d.,\s]+)\s*(LAKH|LAKHS|LAC|LACS|CRORE|CRORES|CR)\b/);
  if (match) {
    let num = parseFloat(match[1].replace(/[,\s]/g, ""));
    if (!Number.isFinite(num)) return 0;
    if (num > 500 && match[2].startsWith("CR")) return 0;
    if (num > 50000) return 0;
    const isCrore = match[2] === "CRORE" || match[2] === "CRORES" || match[2] === "CR";
    return isCrore ? num * 100 : num;
  }
  // Bare number without unit
  const bare = parseFloat(b.replace(/[,\s]/g, ""));
  if (Number.isFinite(bare) && bare >= 1 && bare <= 500) return bare;
  return 0;
}

const testCases = [
  ["35 LAKH", 35], ["50 LAKH", 50], ["40 LAKH", 40], ["60 LAKH", 60],
  ["35-40 LAKH", 37.5], ["30-35 LAKH", 32.5], ["50-60 LAKH", 55], ["40 TO 50 LAKH", 45],
  ["₹50 Lakh", 50], ["₹2 Crore", 200], ["₹35-40 Lakh", 37.5], ["₹35 Lakh - ₹40 Lakh", 37.5],
  ["55lac", 55], ["50LAC", 50], ["30lakh", 30],
  ["50", 50], ["35", 35], ["500", 500], ["501", 0],
  ["NOT DISCLOSED", 0], ["NOT DISCLOSE", 0], ["Pending", 0], ["N/A", 0],
  ["500000 LAKH", 0], ["4500000 LAKH", 0],
  ["2 CRORE", 200], ["1.5 CRORE", 150],
];

let passed = 0, failed = 0;
for (const [input, expected] of testCases) {
  const result = parseBudgetToLakhs(input);
  if (result === expected) { passed++; }
  else { console.log(`FAIL: parseBudgetToLakhs(${JSON.stringify(input)}) = ${result}, expected ${expected}`); failed++; }
}
console.log(`\nparseBudgetToLakhs: ${passed}/${passed + failed} passed, ${failed} failed`);

// DB reconciliation
const { Pool } = require("pg");
const pool = new Pool({
  host: "13.228.184.177", port: 5432,
  user: "neondb_owner", password: "npg_dLBmKRVy60gY", database: "neondb",
  ssl: { rejectUnauthorized: false, servername: "ep-long-cloud-a1d5t8of.ap-southeast-1.aws.neon.tech" },
  options: "endpoint=ep-long-cloud-a1d5t8of",
  connectionTimeoutMillis: 15000, statement_timeout: 30000,
});
const ORG = "d2f5f87d-1e53-4970-9961-e27dbe94fc9c";

function simulateFormatBudget(budget, unit) {
  if (!budget) return "";
  const b = String(budget).trim();
  if (!b) return "";
  if (b === "NOT DISCLOSED" || b === "Not Disclosed" || b === "Pending" || b === "N/A") return b;
  if (unit) {
    const u = unit.trim().toLowerCase();
    const label = u === "lakh" ? "Lakh" : u === "crore" ? "Crore" : u === "thousand" ? "Thousand" : null;
    return label ? `₹${b} ${label}` : `₹${b}`;
  }
  const match = b.match(/^([\d\s\-,.]+)\s*(lakh|lakhs|lac|lacs|crore|crores|cr|thousand)\b/i);
  if (match) {
    const amount = match[1].trim();
    const rawUnit = match[2].toLowerCase();
    const label = rawUnit === "lakh" || rawUnit === "lakhs" || rawUnit === "lac" || rawUnit === "lacs" ? "Lakh"
      : rawUnit === "crore" || rawUnit === "crores" || rawUnit === "cr" ? "Crore" : "Thousand";
    return `₹${amount} ${label}`;
  }
  return `₹${b}`;
}

async function main() {
  const c = await pool.connect();
  try {
    const rows = await c.query("SELECT budget, budget_unit FROM walkin_enquiries WHERE organization_id=$1", [ORG]);
    let totalDirect = 0, totalFormatted = 0;
    for (const r of rows.rows) {
      totalDirect += parseBudgetToLakhs(r.budget);
      totalFormatted += parseBudgetToLakhs(simulateFormatBudget(r.budget, r.budget_unit));
    }
    console.log("\n=== BUDGET RECONCILIATION (Parvati Colossal, 784 leads) ===");
    console.log("Client (raw DB budget):", totalDirect.toFixed(1), "lakhs");
    console.log("Client (formatBudget→parse):", totalFormatted.toFixed(1), "lakhs");
    console.log("Difference:", (totalDirect - totalFormatted).toFixed(1), "lakhs");
  } finally { c.release(); await pool.end(); }
}
main().catch(e => { console.error(e.message); process.exit(1); });
