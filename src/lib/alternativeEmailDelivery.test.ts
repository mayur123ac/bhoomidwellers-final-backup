// @vitest-environment node
//
// Every CRM email — including password reset / change codes — goes to the
// account email AND the verified alternative email.

import { beforeEach, describe, expect, it, vi } from "vitest";

let prefsRow: any = null;
const sent: string[] = [];
let failFor = new Set<string>();

vi.mock("@/lib/db", () => ({
  query: vi.fn(async (sql: string) => {
    if (sql.includes("FROM users u") && sql.includes("notification_preferences")) {
      return prefsRow ? [prefsRow] : [];
    }
    return [];
  }),
}));

vi.mock("@/lib/tenantContext", () => ({ getOrganizationId: vi.fn(async () => "org-1") }));

vi.mock("@/lib/notificationPreferenceService", () => ({
  isNotificationEnabled: vi.fn(async () => true),
}));

vi.mock("@/lib/email/provider", () => ({
  dispatch: vi.fn(async (msg: { to: string }) => {
    sent.push(msg.to);
    return failFor.has(msg.to)
      ? { delivered: false, provider: "test", error: { kind: "unknown", message: "x", retryable: false } }
      : { delivered: true, provider: "test" };
  }),
}));

vi.mock("@/lib/email/EmailService", () => ({
  EmailService: {
    sendOTP: vi.fn(async (to: string) => {
      sent.push(to);
      return { delivered: !failFor.has(to), provider: "test" };
    }),
  },
}));

import { resolveRecipients, sendToUser, type RoutingPreferences } from "@/lib/emailRouting";
import { otpDeliveryAddresses, sendOtpToAllAddresses } from "@/lib/otpDelivery";

const base: RoutingPreferences = {
  userId: 7,
  sendCurrentEmail: false,
  sendAlternativeEmail: false,
  currentEmail: "main@example.com",
  alternativeEmail: "alt@example.com",
  alternativeEmailVerified: true,
  fallbackEnabled: false,
};

beforeEach(() => {
  sent.length = 0;
  failFor = new Set();
  prefsRow = {
    user_id: 7,
    email: "main@example.com",
    send_current_email: true,
    send_alternative_email: false, // old default — must no longer matter
    alternative_email: "alt@example.com",
    alternative_email_verified: true,
    fallback_enabled: true,
  };
});

describe("resolveRecipients", () => {
  it("sends to main AND verified alternative even when both toggles are off", () => {
    expect(resolveRecipients(base).addresses).toEqual(["main@example.com", "alt@example.com"]);
  });

  it("never sends to an unverified alternative", () => {
    const r = resolveRecipients({ ...base, alternativeEmailVerified: false });
    expect(r.addresses).toEqual(["main@example.com"]);
    expect(r.notes.join(" ")).toMatch(/not verified/);
  });

  it("main only, with no note, when no alternative is set", () => {
    const r = resolveRecipients({ ...base, alternativeEmail: null });
    expect(r.addresses).toEqual(["main@example.com"]);
    expect(r.notes).toEqual([]);
  });

  it("de-duplicates when the alternative equals the main address", () => {
    const r = resolveRecipients({ ...base, alternativeEmail: "MAIN@example.com" });
    expect(r.addresses).toEqual(["main@example.com"]);
  });
});

describe("sendToUser (every routed CRM notification)", () => {
  it("delivers to both addresses although send_alternative_email is false", async () => {
    const r = await sendToUser(7, "password.changed", { subject: "s", text: "t", html: "h" });
    expect(r.delivered).toBe(true);
    expect(sent.sort()).toEqual(["alt@example.com", "main@example.com"]);
  });
});

describe("password OTP delivery", () => {
  it("sends the code to the account email and the verified alternative", async () => {
    const r = await sendOtpToAllAddresses({
      userId: 7,
      accountEmail: "main@example.com",
      input: { name: "A", code: "123456", purpose: "change your password", expiryMinutes: 10 },
      context: {},
    });
    expect(r.delivered).toBe(true);
    expect(sent).toEqual(["main@example.com", "alt@example.com"]);
    expect(r.deliveredTo).toEqual(["main@example.com", "alt@example.com"]);
  });

  it("succeeds when only the alternative accepts the code", async () => {
    failFor = new Set(["main@example.com"]);
    const r = await sendOtpToAllAddresses({
      userId: 7,
      accountEmail: "main@example.com",
      input: { name: "A", code: "123456", purpose: "x", expiryMinutes: 10 },
      context: {},
    });
    expect(r.delivered).toBe(true);
    expect(r.deliveredTo).toEqual(["alt@example.com"]);
  });

  it("excludes an unverified alternative", async () => {
    prefsRow.alternative_email_verified = false;
    expect(await otpDeliveryAddresses(7, "main@example.com")).toEqual(["main@example.com"]);
  });

  it("still sends to the account email when preferences cannot be loaded", async () => {
    prefsRow = null;
    expect(await otpDeliveryAddresses(7, "main@example.com")).toEqual(["main@example.com"]);
  });
});
