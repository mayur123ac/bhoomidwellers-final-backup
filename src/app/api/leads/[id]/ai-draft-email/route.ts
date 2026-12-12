// app/api/leads/[id]/ai-draft-email/route.ts
//
// POST — Generate a professional email draft using OpenAI.
//
// The model receives lead context (name, deal stage, budget, source) and
// an email type selected by the staff member, and returns a subject and body.
// Nothing is stored here; the caller reviews and edits before sending.

import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { requireLeadWrite } from "@/lib/leadWriteAccess";
import { MODEL } from "@/app/api/ai-assistant/llm";

export const dynamic = "force-dynamic";

const OPENAI_URL =
  (process.env.OPENAI_BASE_URL?.replace(/\/+$/, "") ?? "https://api.openai.com/v1") +
  "/chat/completions";

const EMAIL_TYPES: Record<string, string> = {
  introduction: "Introduction — first contact, introduce the project",
  followup:     "Follow-up — check in after a site visit or previous call",
  sitevisit:    "Site Visit Invite — invite the lead for a site visit",
  negotiation:  "Negotiation — address pricing concerns, present offers",
  closing:      "Closing — nudge a warm lead to finalise the booking",
  custom:       "Custom — open-ended, use the notes as-is",
};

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
        { success: false, message: "AI email drafting is not configured (OPENAI_API_KEY missing)." },
        { status: 503 }
      );
    }

    let body: any;
    try { body = await req.json(); } catch {
      return NextResponse.json({ success: false, message: "Invalid JSON" }, { status: 400 });
    }

    const emailType: string = (body?.emailType ?? "followup").toLowerCase();
    const extraNotes: string = (body?.notes ?? "").trim().slice(0, 300);

    // Re-read lead from DB for accurate context (never trust the client's copy)
    const leads = await query<{
      name: string | null;
      phone: string | null;
      email: string | null;
      sales_budget: string | null;
      status: string | null;
      lead_interest_status: string | null;
      source: string | null;
      configuration: string | null;
      assigned_to: string | null;
      property_type: string | null;
    }>(
      `SELECT name, phone, email, sales_budget, status, lead_interest_status, source,
              configuration, assigned_to, property_type
         FROM walkin_enquiries WHERE id = $1 AND organization_id = $2`,
      [gate.lead.id, gate.orgId]
    );

    if (!leads.length) {
      return NextResponse.json({ success: false, message: "Lead not found." }, { status: 404 });
    }

    const lead = leads[0];
    const typeLabel = EMAIL_TYPES[emailType] ?? EMAIL_TYPES.followup;
    const senderName = gate.session.name || "the sales team";

    const prompt = `You are a professional real estate sales executive at a premium Indian property developer.

Write a concise, warm and professional email to a prospective buyer.

LEAD DETAILS:
- Name: ${lead.name || "Valued Customer"}
- Budget: ${lead.sales_budget || "not disclosed"}
- Interested in: ${lead.configuration || lead.property_type || "residential unit"}
- Lead status: ${lead.lead_interest_status || lead.status || "new"}
- Source: ${lead.source || "direct enquiry"}
- Assigned sales executive: ${senderName}
${extraNotes ? `\nADDITIONAL NOTES FROM STAFF:\n${extraNotes}` : ""}

EMAIL TYPE: ${typeLabel}

RULES:
- Subject line: short (under 10 words), professional, specific to email type
- Body: 3–4 short paragraphs max, no filler phrases like "I hope this email finds you well"
- Use the lead's first name naturally
- Mention the property interest / budget if relevant
- End with a clear call to action (call, visit, reply)
- Do NOT invent pricing, unit numbers or specific offers unless given
- Write in a friendly but professional tone suited to premium real estate
- Sign off as: ${senderName}

Respond ONLY with valid JSON:
{"subject": "...", "body": "..."}

The body should use plain text with \\n for line breaks. No HTML tags.`;

    let res: Response;
    try {
      res = await fetch(OPENAI_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: MODEL,
          messages: [{ role: "user", content: prompt }],
          temperature: 0.7,
          max_tokens: 600,
          response_format: { type: "json_object" },
        }),
        signal: AbortSignal.timeout(25_000),
      });
    } catch (e: any) {
      const isTimeout = e?.name === "TimeoutError" || e?.name === "AbortError";
      return NextResponse.json(
        { success: false, message: isTimeout ? "AI took too long to respond." : "AI service unreachable." },
        { status: 504 }
      );
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error("[ai-draft-email] OpenAI error", res.status, detail.slice(0, 200));
      return NextResponse.json(
        { success: false, message: "AI service returned an error. Try again." },
        { status: 502 }
      );
    }

    const json = await res.json().catch(() => null);
    const content = json?.choices?.[0]?.message?.content;
    if (!content) {
      return NextResponse.json({ success: false, message: "AI returned an empty response." }, { status: 502 });
    }

    let draft: { subject?: string; body?: string };
    try {
      draft = JSON.parse(content);
    } catch {
      return NextResponse.json({ success: false, message: "AI response could not be parsed." }, { status: 502 });
    }

    if (!draft.subject || !draft.body) {
      return NextResponse.json({ success: false, message: "AI draft was incomplete." }, { status: 502 });
    }

    return NextResponse.json({
      success: true,
      subject: draft.subject.trim(),
      body: draft.body.trim(),
    });

  } catch (err: any) {
    console.error("[ai-draft-email] error:", err);
    return NextResponse.json({ success: false, message: "Failed to generate draft." }, { status: 500 });
  }
}
