// app/api/leads/[id]/send-email/route.ts
//
// POST — Send a manual email to a lead and log it as a follow-up.
//
// The email is dispatched via the existing provider stack (SMTP / Resend /
// console) and the outcome is stored as a follow_up row with
// follow_up_type = 'customer_email' so the Email tab can replay the history.

import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { requireLeadWrite } from "@/lib/leadWriteAccess";
import { dispatch } from "@/lib/email/provider";
import { isValidRecipient, hasHeaderInjection, sanitiseHeader } from "@/lib/email/types";

export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  ctx?: { params: Promise<{ id: string }> }
) {
  try {
    const rawId = ctx?.params ? (await ctx.params).id : undefined;
    const gate = await requireLeadWrite(rawId);
    if (!gate.ok) return gate.response;

    let body: any;
    try { body = await req.json(); } catch {
      return NextResponse.json({ success: false, message: "Invalid JSON" }, { status: 400 });
    }

    const to: string = (body?.to ?? "").trim();
    const subject: string = (body?.subject ?? "").trim();
    const emailBody: string = (body?.body ?? "").trim();

    if (!isValidRecipient(to)) {
      return NextResponse.json({ success: false, message: "Invalid recipient email address." }, { status: 400 });
    }
    if (!subject) {
      return NextResponse.json({ success: false, message: "Subject is required." }, { status: 400 });
    }
    if (!emailBody) {
      return NextResponse.json({ success: false, message: "Email body is required." }, { status: 400 });
    }
    if (hasHeaderInjection(to) || hasHeaderInjection(subject)) {
      return NextResponse.json({ success: false, message: "Invalid characters in email fields." }, { status: 400 });
    }

    const safeSubject = sanitiseHeader(subject);

    // Dispatch via the active provider
    const outcome = await dispatch({
      to,
      subject: safeSubject,
      text: emailBody,
      html: emailBody.replace(/\n/g, "<br>"),
    });

    // Store the sent email as a follow-up regardless of delivery outcome —
    // the staff member will see whether it was delivered from the UI.
    const message = JSON.stringify({
      to,
      subject: safeSubject,
      body: emailBody,
      delivered: outcome.delivered,
      provider: outcome.provider,
      messageId: outcome.messageId ?? null,
      error: outcome.error?.message ?? null,
    });

    const rows = await query(
      `INSERT INTO follow_ups
         (lead_id, message, created_by_name, created_by_id, created_by_role, follow_up_type, organization_id)
       VALUES ($1, $2, $3, $4, $5, 'customer_email', $6)
       RETURNING id, created_at`,
      [
        gate.lead.id,
        message,
        gate.session.name || gate.session.email || "staff",
        gate.userId,
        gate.role,
        gate.orgId,
      ]
    );

    const row = rows[0];

    return NextResponse.json({
      success: true,
      delivered: outcome.delivered,
      message: outcome.delivered
        ? "Email sent successfully."
        : `Email queued but delivery uncertain: ${outcome.error?.message ?? "unknown error"}`,
      followUp: {
        _id: String(row.id),
        createdAt: row.created_at,
        followUpType: "customer_email",
        message,
      },
    });

  } catch (err: any) {
    console.error("[send-email] error:", err);
    return NextResponse.json({ success: false, message: "Failed to send email." }, { status: 500 });
  }
}
