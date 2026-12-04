import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { getServerSession } from "@/lib/serverAuth";

export async function POST() {
  try {
    const session = await getServerSession();
    if (!session?._id) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    const userId = Number(session._id);
    if (!Number.isFinite(userId)) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    await query(
      `UPDATE users SET onboarding_completed_at = NOW() WHERE id = $1 AND onboarding_completed_at IS NULL`,
      [userId],
    );

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[POST /api/auth/onboarding-complete]", err);
    return NextResponse.json({ success: false, message: "Server error" }, { status: 500 });
  }
}
