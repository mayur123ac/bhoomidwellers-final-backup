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
    const expired = await query<{
      id: number;
      name: string;
      organization_id: string;
      assigned_sourcing_manager_id: number | null;
    }>(
      `UPDATE channel_partners
          SET status = 'expired',
              updated_by = 'system:expiry-cron'
        WHERE status = 'active'
          AND COALESCE(
                (SELECT MAX(w.created_at) FROM walkin_enquiries w
                  WHERE w.channel_partner_id = channel_partners.id
                    AND w.organization_id = channel_partners.organization_id),
                assigned_sourcing_manager_at,
                created_at
              ) < NOW() - (
                COALESCE(
                  (SELECT os.cp_expiry_days FROM organization_settings os
                    WHERE os.organization_id = channel_partners.organization_id),
                  60
                ) || ' days'
              )::interval
    RETURNING id, name, organization_id, assigned_sourcing_manager_id`,
    );

    await Promise.allSettled(
      expired
        .filter((cp) => cp.assigned_sourcing_manager_id)
        .map((cp) =>
          sendPushToUser(cp.assigned_sourcing_manager_id!, cp.organization_id, {
            notificationId: `cp-expired-${cp.id}-${Date.now()}`,
            title: "CP Expired",
            body: `${cp.name} has been expired — no leads generated`,
            deepLink: "/dashboard/sourcing",
          })
        )
    );

    return NextResponse.json({
      success: true,
      expired: expired.length,
      ids: expired.map((r) => r.id),
    });
  } catch (err: any) {
    console.error("[cron:cp-expire]", err);
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
