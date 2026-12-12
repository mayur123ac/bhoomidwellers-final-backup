// api/settings/self-password-change/request-otp/route.ts
//
// Generates a 6-digit OTP, stores its SHA-256 hash in email_change_otps (the
// same hardened table used by forgot-password and admin-password-change), sends
// the plaintext to the user's registered email, and returns a generic success
// message. The OTP is NEVER included in the API response.
//
// Rate limits, attempt caps, expiry, and previous-OTP invalidation all reuse
// the proven helpers in lib/passwordReset.ts.
import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/lib/serverAuth";
import { query } from "@/lib/db";
import { writeAuditLog, requestContext } from "@/lib/auditLog";
import { getPermissions } from "@/lib/permissions";
import { describeDelivery, sendOtpToAllAddresses } from "@/lib/otpDelivery";
import { isMailConfigured } from "@/lib/email/config";
import {
  SELF_PW_CHANGE_PURPOSE,
  RESET_OTP_TTL_MINUTES,
  checkRateLimitForPurpose,
  generateOtp,
  hashOtp,
} from "@/lib/passwordReset";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const gate = await requireSession();
  if (!gate.ok) return gate.response;

  const userId = gate.userId;
  if (!userId) {
    return NextResponse.json(
      { success: false, message: "Session carries no user ID." },
      { status: 400 }
    );
  }

  const { ip, userAgent } = requestContext(req);

  try {
    const rows = await query<{ email: string; name: string }>(
      `SELECT email, name FROM users WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
      [userId]
    );
    if (rows.length === 0) {
      return NextResponse.json(
        { success: false, message: "User not found." },
        { status: 404 }
      );
    }

    const { email, name } = rows[0];
    // The admin's switch lives in user_permissions (lib/permissions.ts); there is
    // no users.permissions column. No row means the role default, which allows it.
    const permissions = await getPermissions(userId);
    if (!permissions.can_change_password) {
      return NextResponse.json(
        { success: false, message: "Password changes are disabled for your account." },
        { status: 403 }
      );
    }

    // ── Pre-flight: require a working mail transport ────────────────────────
    if (!isMailConfigured()) {
      return NextResponse.json(
        {
          success: false,
          message:
            "Email is not configured on this server. " +
            "The verification code cannot be delivered. Please contact your administrator.",
        },
        { status: 503 }
      );
    }

    // ── Rate limit ─────────────────────────────────────────────────────────
    const rate = await checkRateLimitForPurpose(userId, SELF_PW_CHANGE_PURPOSE);
    if (!rate.ok) {
      return NextResponse.json(
        {
          success: false,
          message:
            rate.reason === "cooldown"
              ? `Please wait ${rate.retryAfterSeconds} second(s) before requesting another code.`
              : "Too many requests. Please try again in an hour.",
          retryAfter: rate.retryAfterSeconds,
        },
        { status: 429 }
      );
    }

    // ── Supersede any live code for this user + purpose ─────────────────────
    await query(
      `UPDATE email_change_otps SET consumed_at = now()
        WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL`,
      [userId, SELF_PW_CHANGE_PURPOSE]
    );

    // ── Generate, hash, store ──────────────────────────────────────────────
    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + RESET_OTP_TTL_MINUTES * 60 * 1000);

    await query(
      `INSERT INTO email_change_otps
         (user_id, new_email, sent_to, otp_hash, expires_at, purpose, organization_id)
       VALUES ($1, $2, $2, $3, $4, $5,
               (SELECT organization_id FROM users WHERE id = $1))`,
      [userId, email, hashOtp(otp), expiresAt, SELF_PW_CHANGE_PURPOSE]
    );

    // ── Send the email ─────────────────────────────────────────────────────
    const firstName = (name || "").trim().split(/\s+/)[0] || "there";
    // Sent to the account email AND the verified alternative email.
    const sendResult = await sendOtpToAllAddresses({
      userId,
      accountEmail: email,
      input: {
        name: firstName,
        code: otp,
        purpose: "Password change",
        expiryMinutes: RESET_OTP_TTL_MINUTES,
      },
      context: { userId, ip, userAgent },
    });

    if (!sendResult.delivered) {
      // Consume the code so it cannot be redeemed without email access.
      await query(
        `UPDATE email_change_otps SET consumed_at = now()
          WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL`,
        [userId, SELF_PW_CHANGE_PURPOSE]
      );
      return NextResponse.json(
        {
          success: false,
          message:
            "The verification code could not be delivered to your email address. " +
            "Please check your email configuration or contact support.",
        },
        { status: 503 }
      );
    }

    void writeAuditLog({
      userId,
      actorName: name,
      action: "self_password_change.otp_requested",
      entityType: "user",
      entityId: String(userId),
      ipAddress: ip,
      userAgent,
      newValue: { sentTo: sendResult.deliveredTo, expiresInMinutes: RESET_OTP_TTL_MINUTES },
    });

    return NextResponse.json({
      success: true,
      message: `A verification code has been sent to ${describeDelivery(sendResult.deliveredTo)}. It expires in ${RESET_OTP_TTL_MINUTES} minutes.`,
      mailDelivered: true,
    });
  } catch (err: any) {
    console.error("[POST /api/settings/self-password-change/request-otp]", err?.message);
    return NextResponse.json(
      { success: false, message: "Could not send verification code." },
      { status: 500 }
    );
  }
}
