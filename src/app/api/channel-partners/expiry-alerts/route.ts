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
      expiry_days: number;
    }>(
      `SELECT cp.id, cp.name, cp.organization_id, cp.assigned_sourcing_manager_id,
              EXTRACT(DAY FROM NOW() - COALESCE(
                (SELECT MAX(w.created_at) FROM walkin_enquiries w
                  WHERE w.channel_partner_id = cp.id
                    AND w.organization_id = cp.organization_id),
                cp.assigned_sourcing_manager_at,
                cp.created_at
              ))::int AS days_since,
              COALESCE(
                (SELECT os.cp_expiry_days FROM organization_settings os
                  WHERE os.organization_id = cp.organization_id),
                60
              ) AS expiry_days
         FROM channel_partners cp
        WHERE cp.status = 'active'
          AND EXTRACT(DAY FROM NOW() - COALESCE(
                (SELECT MAX(w.created_at) FROM walkin_enquiries w
                  WHERE w.channel_partner_id = cp.id
                    AND w.organization_id = cp.organization_id),
                cp.assigned_sourcing_manager_at,
                cp.created_at
              )) IN (
                COALESCE(
                  (SELECT os.cp_expiry_days FROM organization_settings os
                    WHERE os.organization_id = cp.organization_id),
                  60
                ) - 10,
                COALESCE(
                  (SELECT os.cp_expiry_days FROM organization_settings os
                    WHERE os.organization_id = cp.organization_id),
                  60
                ) - 5
              )`,
    );

    let sent = 0;
    await Promise.allSettled(
      alerts
        .filter((cp) => cp.assigned_sourcing_manager_id)
        .map((cp) => {
          const daysLeft = cp.expiry_days - cp.days_since;
          sent++;
          return sendPushToUser(cp.assigned_sourcing_manager_id!, cp.organization_id, {
            notificationId: `cp-expiry-alert-${cp.id}-d${cp.days_since}`,
            title: "\u26A0\uFE0F CP Expiring Soon",
            body: `${cp.name} will expire in ${daysLeft} days — no leads generated`,
            deepLink: "/dashboard/sourcing",
          });
        })
    );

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
