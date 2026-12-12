// lib/otpDelivery.ts — send a password-reset / password-change code to every
// address a user owns: the account email AND the verified alternative email.
//
// The code is stored once (one hashed row in email_change_otps); every inbox
// receives the same code, so the user can read whichever one they can reach.
//
// The account email passed in by the caller is always included, even if the
// preferences row cannot be read. That address is the one the OTP row was
// issued against, and a lookup failure must not stop the code from going out.
//
// Only a VERIFIED alternative is added. A password code sent to an address
// nobody has proven they control would hand the account to whoever typed it.

import { EmailService } from "@/lib/email/EmailService";
import { getPreferences, isValidEmail } from "@/lib/emailRouting";
import type { OtpTemplateInput } from "@/lib/email/templates";

/** The account email followed by the verified alternative, de-duplicated. */
export async function otpDeliveryAddresses(
  userId: number,
  accountEmail: string | null | undefined
): Promise<string[]> {
  const addresses: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | null | undefined) => {
    if (!isValidEmail(value)) return;
    const trimmed = (value as string).trim();
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    addresses.push(trimmed);
  };

  add(accountEmail);

  try {
    const prefs = await getPreferences(userId);
    if (prefs) {
      add(prefs.currentEmail);
      if (prefs.alternativeEmailVerified) add(prefs.alternativeEmail);
    }
  } catch (err) {
    console.error(
      "[otpDelivery] could not load alternative address:",
      err instanceof Error ? err.message : String(err)
    );
  }

  return addresses;
}

export interface OtpFanOutResult {
  /** True when at least one address accepted the code. */
  delivered: boolean;
  addresses: string[];
  deliveredTo: string[];
}

/** Send the same OTP to the account email and the verified alternative. */
export async function sendOtpToAllAddresses(params: {
  userId: number;
  accountEmail: string | null | undefined;
  input: OtpTemplateInput;
  context: { userId?: number | null; ip?: string | null; userAgent?: string | null };
}): Promise<OtpFanOutResult> {
  const addresses = await otpDeliveryAddresses(params.userId, params.accountEmail);

  const results = await Promise.all(
    addresses.map(async (to) => {
      try {
        return await EmailService.sendOTP(to, params.input, params.context);
      } catch {
        return { delivered: false };
      }
    })
  );

  const deliveredTo = addresses.filter((_, i) => results[i]?.delivered);
  return { delivered: deliveredTo.length > 0, addresses, deliveredTo };
}

/** "your email (a@x.com)" or "your email addresses (a@x.com, b@y.com)". */
export function describeDelivery(deliveredTo: string[]): string {
  return deliveredTo.length > 1
    ? `your email addresses (${deliveredTo.join(", ")})`
    : `your email (${deliveredTo[0] ?? ""})`;
}
