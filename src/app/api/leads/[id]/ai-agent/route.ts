// app/api/leads/[id]/ai-agent/route.ts
//
// POST — Lead-scoped AI assistant with CRM context + optional web search.
//
// Context provided to the model:
//   • Full walkin_enquiries row (lead details)
//   • All follow-up notes, calls, emails, internal messages
//   • Submitted site visit reports (SM feedback)
//   • Loan / deal data (if present)
//
// Cross-lead queries: if the question mentions a name that could be a different
// lead, the backend searches the org and injects found leads so the model can
// generate a redirect link. SMs only see leads they own; for others the response
// is "no lead found".
//
// Web search: uses OpenAI Responses API with web_search_preview when available,
// falls back to Chat Completions without web search.

import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { requireLeadWrite } from "@/lib/leadWriteAccess";
import { canEditLead } from "@/lib/leadAuth";
import { MODEL } from "@/app/api/ai-assistant/llm";

export const dynamic = "force-dynamic";

const OPENAI_BASE = process.env.OPENAI_BASE_URL?.replace(/\/+$/, "") ?? "https://api.openai.com/v1";
const CHAT_URL   = `${OPENAI_BASE}/chat/completions`;
const RESP_URL   = `${OPENAI_BASE}/responses`;

// ─── Types ───────────────────────────────────────────────────────────────────

type ChatTurn = { role: "user" | "assistant"; content: string };

// ─── Helpers ─────────────────────────────────────────────────────────────────

const val = (v: unknown) => {
  const s = String(v ?? "").trim();
  return s === "" || s.toLowerCase() === "n/a" ? null : s;
};
const orDash = (v: unknown) => val(v) ?? "—";

function summarizeFollowUp(f: any): string {
  const type = f.follow_up_type || "note";
  const date = f.created_at ? new Date(f.created_at).toLocaleDateString("en-IN", { day:"2-digit", month:"short", year:"numeric" }) : "—";
  const by   = f.created_by_name || "staff";

  if (type === "call" || type === "customer_call") {
    let parsed: any = null;
    try { parsed = JSON.parse(f.message ?? ""); } catch {}
    const dur = parsed?.duration_seconds
      ? `${Math.round(parsed.duration_seconds / 60)}m ${parsed.duration_seconds % 60}s`
      : null;
    return `[CALL · ${date} by ${by}${dur ? ` · ${dur}` : ""}]`;
  }
  if (type === "customer_email") {
    let parsed: any = null;
    try { parsed = JSON.parse(f.message ?? ""); } catch {}
    const to = parsed?.to ?? "?";
    const subj = parsed?.subject ?? "";
    const ok = parsed?.delivered ? "delivered" : "not delivered";
    return `[EMAIL · ${date} by ${by} · to: ${to} · "${subj}" · ${ok}]`;
  }
  if (type === "internal_message" || type === "sm_reply") {
    return `[INTERNAL · ${date} by ${by}]: ${String(f.message ?? "").slice(0, 200)}`;
  }
  // regular note
  return `[NOTE · ${date} by ${by}]: ${String(f.message ?? "").slice(0, 300)}`;
}

function summarizeReport(r: any): string {
  const rp = r.report ?? {};
  const date = rp.visitDate ?? r.visit_date ?? "—";
  const proj = rp.projectName ?? r.project_name ?? "—";
  const by   = r.createdBy?.name ?? r.created_by_name ?? "staff";
  const lines: string[] = [`  Site Visit Report · ${date} · ${proj} · by ${by}:`];
  if (rp.duration?.value) lines.push(`    Duration: ${rp.duration.value} ${rp.duration.unit ?? ""}`);
  if (rp.projectVisitCount) lines.push(`    Visit count: ${rp.projectVisitCount}`);
  if (rp.customerBudget?.amount) {
    const b = rp.customerBudget;
    lines.push(`    Customer budget: ${b.amount} ${b.unit ?? ""}`);
  }
  if (rp.loanPlanned) lines.push(`    Loan planned: ${rp.loanPlanned}`);
  if (rp.planningPurchase) lines.push(`    Purchase timeline: ${rp.planningPurchase}`);
  if (rp.assessmentByStaff) lines.push(`    Staff assessment: ${rp.assessmentByStaff}`);
  if (rp.mainObjection) lines.push(`    Main objection: ${rp.mainObjection}`);
  if (rp.nextAction) lines.push(`    Next action: ${rp.nextAction}`);
  if (rp.staffComments) lines.push(`    Staff comments: ${rp.staffComments.slice(0, 300)}`);
  if (rp.supervisorComments) lines.push(`    Supervisor comments: ${rp.supervisorComments.slice(0, 200)}`);
  return lines.join("\n");
}

// ─── Cross-lead search ────────────────────────────────────────────────────────

async function findLeadsByNameFragment(
  orgId: string,
  fragment: string,
  gate: any,
): Promise<Array<{ id: number; name: string; accessible: boolean }>> {
  if (fragment.length < 3) return [];
  const rows = await query<{ id: number; name: string; assigned_to_user_id: number | null; assigned_to: string | null; overseeing_site_head_user_id: number | null; assigned_receptionist_user_id: number | null; assigned_receptionist: string | null; overseeing_site_head: string | null }>(
    `SELECT id, name, assigned_to_user_id, assigned_to,
            overseeing_site_head_user_id, assigned_receptionist_user_id,
            assigned_receptionist, overseeing_site_head
       FROM walkin_enquiries
      WHERE organization_id = $1 AND LOWER(name) ILIKE LOWER('%' || $2 || '%')
      LIMIT 5`,
    [orgId, fragment]
  );
  return rows.map((r) => {
    let accessible = true;
    if (gate.role === "sales manager") {
      accessible = canEditLead({
        sessionRole: gate.role,
        sessionUserId: gate.userId,
        sessionName: gate.session.name ?? "",
        lead: r,
      });
    }
    return { id: r.id, name: r.name ?? "Unnamed", accessible };
  });
}

// Extract potential other-lead names from the question using simple heuristics.
// Returns an array of name fragments to search for.
function extractNameFragments(question: string, currentLeadName: string): string[] {
  // Strip the current lead's first name so we don't match it
  const currentFirst = (currentLeadName ?? "").split(/\s+/)[0].toLowerCase();

  // Look for capitalized words / name-like phrases that aren't the current lead
  const words = question.match(/[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})?/g) ?? [];
  const fragments = words
    .map((w) => w.trim())
    .filter((w) => w.toLowerCase() !== currentFirst && w.length >= 3);

  // Also look for explicit "lead [name]" / "about [name]" patterns
  const patterns = [
    /(?:lead|customer|client|buyer|about|for)\s+([A-Z][a-zA-Z\s]{2,20})/g,
  ];
  for (const p of patterns) {
    let m: RegExpExecArray | null;
    while ((m = p.exec(question)) !== null) {
      const fragment = m[1].trim();
      if (!fragments.includes(fragment) && fragment.toLowerCase() !== currentFirst) {
        fragments.push(fragment);
      }
    }
  }

  return [...new Set(fragments)].slice(0, 3);
}

// ─── Digest builder ───────────────────────────────────────────────────────────

function buildLeadContext(lead: any, followUps: any[], reports: any[]): string {
  const lines: string[] = [];

  lines.push("═══ CURRENT LEAD (answer only about this lead unless asked otherwise) ═══");
  lines.push(`Name:            ${orDash(lead.name)}`);
  lines.push(`Phone:           ${orDash(lead.phone)}${lead.alt_phone ? ` / ${lead.alt_phone}` : ""}`);
  lines.push(`Email:           ${orDash(lead.email)}`);
  lines.push(`Address:         ${orDash(lead.address)}`);
  lines.push(`City:            ${orDash(lead.city)}`);
  lines.push(`Occupation:      ${orDash(lead.occupation)}`);
  lines.push(`Purpose:         ${orDash(lead.purpose)}`);
  lines.push(`Budget:          ${orDash(lead.sales_budget ?? lead.budget)}`);
  lines.push(`Configuration:   ${orDash(lead.configuration ?? lead.property_type)}`);
  lines.push(`Status:          ${orDash(lead.status)}`);
  lines.push(`Interest status: ${orDash(lead.lead_interest_status)}`);
  lines.push(`Source:          ${orDash(lead.source)}`);
  lines.push(`Assigned SM:     ${orDash(lead.assigned_to)}`);
  lines.push(`Site Head:       ${orDash(lead.overseeing_site_head)}`);
  lines.push(`Enquiry date:    ${orDash(lead.enquiry_date_text ?? lead.created_at)}`);
  lines.push(`Loan planned:    ${orDash(lead.loan_planned)}`);
  if (lead.is_lost_lead) {
    lines.push(`LOST:            YES — reason: ${orDash(lead.lost_lead_reason)}`);
  }

  lines.push("");
  lines.push(`═══ FOLLOW-UP HISTORY (${followUps.length} records) ═══`);
  if (followUps.length === 0) {
    lines.push("  No follow-ups logged.");
  } else {
    for (const f of followUps.slice(-40)) { // most recent 40
      lines.push(summarizeFollowUp(f));
    }
  }

  lines.push("");
  lines.push(`═══ SITE VISIT REPORTS / SM FEEDBACK (${reports.length} submitted) ═══`);
  if (reports.length === 0) {
    lines.push("  No submitted site visit reports.");
  } else {
    for (const r of reports) {
      lines.push(summarizeReport(r));
    }
  }

  return lines.join("\n");
}

// ─── OpenAI calls ─────────────────────────────────────────────────────────────

function buildSystemPrompt(leadContext: string, crossLeadContext: string): string {
  return `You are an AI CRM assistant for a real estate sales team in India.
You have been given full details of ONE specific lead and their history in the CRM.

YOUR JOB:
- Answer questions about THIS lead using the data below
- Use web search when asked about external information (the customer's company, market trends, area prices, news about a person/company, etc.)
- When asked about ANOTHER lead by name and that lead is listed in CROSS-LEAD RESULTS below, respond with:
  "I found that lead in the CRM: [LEAD:id:name]" (use that exact format for the link)
- If a lead is asked about and not found or marked NOT ACCESSIBLE, say exactly: "No lead found with that name"
- Never mix up data between different leads

${leadContext}

${crossLeadContext ? `═══ CROSS-LEAD RESULTS ═══\n${crossLeadContext}` : ""}

IMPORTANT: Keep answers concise and practical. For follow-up advice, consider the lead's current status and history.`;
}

async function callWithWebSearch(
  apiKey: string,
  systemPrompt: string,
  history: ChatTurn[],
  question: string
): Promise<string> {
  // Try OpenAI Responses API (supports web_search_preview natively)
  try {
    const res = await fetch(RESP_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: MODEL,
        tools: [{ type: "web_search_preview" }],
        input: [
          { role: "system", content: systemPrompt },
          ...history.slice(-10),
          { role: "user", content: question },
        ],
        max_output_tokens: 900,
      }),
      signal: AbortSignal.timeout(30_000),
    });

    if (res.ok) {
      const json = await res.json().catch(() => null);
      // Responses API returns output[] array
      const msgBlock = (json?.output ?? []).find((o: any) => o.type === "message");
      const text = (msgBlock?.content ?? []).find((c: any) => c.type === "output_text")?.text?.trim();
      if (text) return text;
    }
  } catch {
    // fall through to chat completions
  }

  // Fallback: standard Chat Completions (no live web search)
  const res = await fetch(CHAT_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: "system", content: systemPrompt },
        ...history.slice(-10),
        { role: "user", content: question },
      ],
      temperature: 0.4,
      max_tokens: 900,
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    console.error("[ai-agent] OpenAI error", res.status, detail.slice(0, 200));
    throw new Error("AI service returned an error. Try again.");
  }

  const json = await res.json().catch(() => null);
  const answer = json?.choices?.[0]?.message?.content?.trim();
  if (!answer) throw new Error("AI returned an empty response.");
  return answer;
}

// ─── Route handler ────────────────────────────────────────────────────────────

export async function POST(
  req: Request,
  ctx?: { params: Promise<{ id: string }> }
) {
  try {
    const rawId = ctx?.params ? (await ctx.params).id : undefined;
    const gate = await requireLeadWrite(rawId);
    if (!gate.ok) return gate.response;

    const apiKey = (process.env.OPENAI_API_KEY || "").trim();
    if (!apiKey) {
      return NextResponse.json(
        { success: false, message: "AI assistant is not configured (OPENAI_API_KEY missing)." },
        { status: 503 }
      );
    }

    let body: any;
    try { body = await req.json(); } catch {
      return NextResponse.json({ success: false, message: "Invalid JSON" }, { status: 400 });
    }

    const question: string = (body?.question ?? "").trim().slice(0, 1000);
    if (!question) {
      return NextResponse.json({ success: false, message: "Question is required." }, { status: 400 });
    }
    const history: ChatTurn[] = Array.isArray(body?.history) ? body.history : [];

    // ── Load lead ──────────────────────────────────────────────────────────
    const leads = await query<any>(
      `SELECT w.*,
              to_char(w.created_at, 'YYYY-MM-DD') AS enquiry_date_text
         FROM walkin_enquiries w
        WHERE w.id = $1 AND w.organization_id = $2`,
      [gate.lead.id, gate.orgId]
    );
    const lead = leads[0];
    if (!lead) {
      return NextResponse.json({ success: false, message: "Lead not found." }, { status: 404 });
    }

    // ── Load follow-ups ────────────────────────────────────────────────────
    const followUps = await query<any>(
      `SELECT id, follow_up_type, message, created_by_name, created_at
         FROM follow_ups
        WHERE lead_id = $1 AND organization_id = $2
        ORDER BY created_at ASC`,
      [gate.lead.id, gate.orgId]
    );

    // ── Load site visit reports ────────────────────────────────────────────
    let reports: any[] = [];
    try {
      const rRows = await query<any>(
        `SELECT svr.*,
                u.name AS created_by_name,
                to_char(svr.visit_date, 'YYYY-MM-DD') AS visit_date_text
           FROM site_visit_reports svr
           LEFT JOIN users u ON u.id = svr.created_by_id
          WHERE svr.lead_id = $1 AND svr.organization_id = $2
            AND svr.status = 'submitted'
          ORDER BY svr.created_at ASC`,
        [gate.lead.id, gate.orgId]
      );
      reports = rRows;
    } catch {
      // Table might not exist on all environments; skip gracefully
    }

    // ── Cross-lead search ──────────────────────────────────────────────────
    const fragments = extractNameFragments(question, lead.name ?? "");
    let crossLeadContext = "";
    if (fragments.length > 0) {
      const allFound: string[] = [];
      for (const frag of fragments) {
        const found = await findLeadsByNameFragment(gate.orgId, frag, gate);
        for (const f of found) {
          if (f.id === gate.lead.id) continue; // skip current lead
          if (f.accessible) {
            allFound.push(`FOUND: id=${f.id} name="${f.name}" ACCESSIBLE`);
          } else {
            allFound.push(`FOUND: id=${f.id} name="${f.name}" NOT ACCESSIBLE (not assigned to this user)`);
          }
        }
      }
      if (allFound.length > 0) {
        crossLeadContext = allFound.join("\n");
      }
    }

    // ── Build context ──────────────────────────────────────────────────────
    const leadContext = buildLeadContext(lead, followUps, reports);
    const systemPrompt = buildSystemPrompt(leadContext, crossLeadContext);

    // ── Call AI ────────────────────────────────────────────────────────────
    let answer: string;
    try {
      answer = await callWithWebSearch(apiKey, systemPrompt, history, question);
    } catch (err: any) {
      return NextResponse.json(
        { success: false, message: err?.message || "AI service unavailable." },
        { status: 502 }
      );
    }

    return NextResponse.json({ success: true, answer });

  } catch (err: any) {
    console.error("[ai-agent] error:", err);
    return NextResponse.json({ success: false, message: "Failed to process request." }, { status: 500 });
  }
}
