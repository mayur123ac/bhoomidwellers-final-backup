import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db";
import { sendPushToUser } from "@/lib/fcm/sendPush";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function authorized(req: NextRequest): boolean {
  const authHeader = req.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET;
  return !!(authHeader && cronSecret && authHeader === `Bearer ${cronSecret}`);
}

export async function GET(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const alerts = await query<{
      id: number;
      name: string;
      organization_id: string;
      assigned_sourcing_manager_id: number | null;
      days_since: number;
    }>(
      `SELECT cp.id, cp.name, cp.organization_id, cp.assigned_sourcing_manager_id,
              EXTRACT(DAY FROM NOW() - COALESCE(
                (SELECT MAX(w.created_at) FROM walkin_enquiries w
                  WHERE w.channel_partner_id = cp.id
                    AND w.organization_id = cp.organization_id),
                cp.assigned_sourcing_manager_at,
                cp.created_at
              ))::int AS days_since
         FROM channel_partners cp
        WHERE cp.status = 'active'
          AND EXTRACT(DAY FROM NOW() - COALESCE(
                (SELECT MAX(w.created_at) FROM walkin_enquiries w
                  WHERE w.channel_partner_id = cp.id
                    AND w.organization_id = cp.organization_id),
                cp.assigned_sourcing_manager_at,
                cp.created_at
              )) IN (50, 55)`,
    );

    let sent = 0;
    for (const cp of alerts) {
      if (!cp.assigned_sourcing_manager_id) continue;
      const daysLeft = 60 - cp.days_since;
      sendPushToUser(cp.assigned_sourcing_manager_id, cp.organization_id, {
        notificationId: `cp-expiry-alert-${cp.id}-d${cp.days_since}`,
        title: "\u26A0\uFE0F CP Expiring Soon",
        body: `${cp.name} will expire in ${daysLeft} days — no leads generated`,
        deepLink: "/dashboard/sourcing",
      });
      sent++;
    }

    return NextResponse.json({
      success: true,
      alerted: sent,
      cps: alerts.map((r) => ({ id: r.id, name: r.name, days_since: r.days_since })),
    });
  } catch (err: any) {
    console.error("[cron:cp-expiry-alerts]", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
