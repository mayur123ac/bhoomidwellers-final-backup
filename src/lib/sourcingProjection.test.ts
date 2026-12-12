import { describe, it, expect } from "vitest";
import {
  maskEmailAddress, maskPhoneFixed, projectBooking, projectEnquiry, projectFollowUp, projectPartner,
  projectSiteVisit, redactCpEnquiryRow, redactFreeText,
} from "./sourcingProjection";

const fu = (message: string, follow_up_type?: string | null, extra: Record<string, unknown> = {}) =>
  projectFollowUp({ id: 1, lead_id: 9, message, follow_up_type, created_by_name: "Asha", created_at: "2026-12-01T10:00:00Z", client_name: "C", ...extra });

describe("contact masking", () => {
  it("phone: first two and last four", () => {
    expect(maskPhoneFixed("9876543210")).toBe("98••••3210");
    expect(maskPhoneFixed("+91 98765 43210")).toBe("98••••3210");
    expect(maskPhoneFixed("")).toBe("");
    expect(maskPhoneFixed("N/A")).toBe("N/A");
    expect(maskPhoneFixed(null)).toBe("");
  });
  it("email has its own mask and never the phone one", () => {
    expect(maskEmailAddress("client.one@example.test")).toBe("c•••@example.test");
    expect(maskEmailAddress("N/A")).toBe("N/A");
    expect(maskEmailAddress("no-at-sign")).toBe("•••");
  });
  it("free text: numbers and emails masked, dates and short numbers kept", () => {
    const out = redactFreeText("Call 98765 43210 or a.b@x.com on 2026-12-01 about 2 BHK, floor 12");
    expect(out).not.toContain("98765 43210");
    expect(out).not.toContain("a.b@x.com");
    expect(out).toContain("98••••3210");
    expect(out).toContain("2026-12-01");
    expect(out).toContain("2 BHK, floor 12");
  });
});

describe("follow-up projection", () => {
  it("keeps ordinary typed notes, with author, time and date fields", () => {
    const r = fu("Client liked the 3 BHK, wants a revisit", "note", { followup_date: "2026-12-05", site_visit_date: null })!;
    expect(r.message).toBe("Client liked the 3 BHK, wants a revisit");
    expect(r.kind).toBe("note");
    expect(r.redacted).toBe(false);
    expect(r.created_by_name).toBe("Asha");
    expect(r.followup_date).toBe("2026-12-05");
  });
  it("a missing type is an ordinary note", () => {
    expect(fu("hello", null)!.kind).toBe("note");
    expect(fu("hello", undefined)!.kind).toBe("note");
  });
  it.each(["internal_message", "sm_reply", "whatsapp", "anything_new", "Internal_Message"])("type %s is excluded", (t) => {
    expect(fu("secret", t)).toBeNull();
  });
  it("a call: duration and recording flag, never the number, key or session", () => {
    const r = fu(JSON.stringify({ call_session_id: 7, duration_seconds: 125, phone_number: "9876543210", recording_r2_key: "recs/abc.mp3", note: "ring me on 9123456789" }), "call")!;
    expect(r.kind).toBe("call");
    expect(r.message).toBe("Call · 2m 5s · recording available · ring me on 91••••6789");
    const wire = JSON.stringify(r);
    for (const bad of ["9876543210", "recs/abc.mp3", "call_session_id", "phone_number", "9123456789"]) expect(wire).not.toContain(bad);
  });
  it("a malformed call payload degrades to a bare label", () => {
    expect(fu("{not json", "call")!.message).toBe("Call");
  });
  it("a voice-call AI summary keeps the header and drops the content (D31 safe default)", () => {
    const r = fu("Customer said budget is 90 lakh and phone 9876543210", "voice_call")!;
    expect(r.kind).toBe("voice_call");
    expect(r.redacted).toBe(true);
    expect(JSON.stringify(r)).not.toContain("90 lakh");
  });
  it("a loan update is reduced to required and status from fixed vocabularies", () => {
    const msg = "🏦 Loan Update:\n• Loan Required: Yes\n• Status: Approved\n• Bank Name: HDFC\n• Amount Approved: 50,00,000\n• CIBIL Score: 780\n• Monthly Income: 2,00,000\n• Notes: owes 5 lakh";
    const r = fu(msg, "note")!;
    expect(r.kind).toBe("loan");
    expect(r.message).toBe("🏦 Loan Update: Loan required: Yes · Status: Approved");
    for (const bad of ["HDFC", "50,00,000", "780", "2,00,000", "owes"]) expect(r.message).not.toContain(bad);
  });
  it("loan values outside the vocabulary become a dash, so injected text cannot ride through", () => {
    const r = fu("🏦 Loan Update:\n• Loan Required: 9876543210\n• Status: pay me", "note")!;
    expect(r.message).toBe("🏦 Loan Update: Loan required: — · Status: —");
  });
  it("a booking submission loses its amount line only", () => {
    const r = fu("📋 Booking Application Submitted by Vinesh (Sales Manager)\n• Booking No: B-1\n• Flat: 12, Floor: 3\n• Amount: 9500000\n• Date: 2026-12-01", "note")!;
    expect(r.kind).toBe("booking");
    expect(r.message).not.toContain("9500000");
    expect(r.message).toContain("Booking No: B-1");
    expect(r.redacted).toBe(true);
  });
  it.each([
    ["✅ Reminder completed: call about the loan sanction", "✅ Reminder completed"],
    ["❌ Reminder cancelled: never mind", "❌ Reminder cancelled"],
  ])("reminder notes keep the header only: %s", (msg, header) => {
    const r = fu(msg, "note")!;
    expect(r.kind).toBe("reminder");
    expect(r.message).toBe(header);
  });
  it("only the allow-listed keys leave the projection", () => {
    const r = fu("x", "note", { recording_r2_key: "k", phone_number: "9", loan_json: "{}" })!;
    expect(Object.keys(r).sort()).toEqual(["client_name", "created_at", "created_by_name", "followup_date", "id", "kind", "lead_id", "message", "redacted", "site_visit_date"]);
  });
});

describe("record projections are allow-lists", () => {
  it("enquiry: contact masked, address / occupation / employer and unknown columns dropped", () => {
    const r = projectEnquiry({
      id: 1, client_name: "C", client_phone: "9876543210", alt_phone: "9123456789", email: "a.b@x.com",
      address: "12 Main Rd", occupation: "Engineer", organization: "Acme", pan: "ABCDE1234F", new_secret_column: "s",
      city: "Pune", budget: "80 LAKH",
    });
    expect(r).toMatchObject({ client_phone: "98••••3210", alt_phone: "91••••6789", email: "a•••@x.com", city: "Pune", budget: "80 LAKH" });
    for (const k of ["address", "occupation", "organization", "pan", "new_secret_column"]) expect(r).not.toHaveProperty(k);
  });
  it("site visit notes are masked; bookings carry no figure; partners drop unknown columns", () => {
    expect(projectSiteVisit({ id: 1, lead_id: 2, notes: "call 9876543210", extra: 1 })).toEqual({ id: 1, lead_id: 2, notes: "call 98••••3210" });
    expect(projectBooking({ id: 1, booking_number: "B", consideration_value: 5000000, lead_id: 2 })).toEqual({ id: 1, booking_number: "B", lead_id: 2 });
    expect(projectPartner({ id: 1, name: "CP", assigned_sales_manager_id: 4, internal_rating: 9 })).toEqual({ id: 1, name: "CP" });
  });
  it("a wide CP enquiry row: contact masked, sensitive customer columns nulled, keys kept", () => {
    const r = redactCpEnquiryRow({ id: 1, client_phone: "9876543210", email: "a@b.co", address: "x", occupation: "y", organization: "z", city: "Pune" });
    expect(r).toEqual({ id: 1, client_phone: "98••••3210", email: "a•••@b.co", address: null, occupation: null, organization: null, city: "Pune" });
  });
});
