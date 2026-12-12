// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  buildDuplicateLeadBody,
  buildLockTimeoutBody,
  buildDbUnavailableBody,
  buildFailedBody,
  canOpenOrgLead,
  interpretEnquirySubmitError,
} from "./enquirySubmitOutcome";

const existing = { id: 812, created_at: new Date("2026-12-08T04:30:00Z"), sr_no: 640, assigned_to: "Sam Sales" };

describe("buildDuplicateLeadBody — server 409", () => {
  it("receptionist: structured body with id, lead number, ISO date and manager", () => {
    expect(buildDuplicateLeadBody({ reason: "within_24h", message: "A lead with this phone number was already created today.", existing, sessionRole: "Receptionist" }))
      .toEqual({
        success: false, code: "DUPLICATE_LEAD", reason: "within_24h",
        message: "A lead with this phone number was already created today.",
        canOpen: true,
        duplicate: { leadId: 812, leadNumber: 640, createdAt: "2026-12-08T04:30:00.000Z", assignedTo: "Sam Sales" },
      });
  });

  it("never carries customer name / phone / email even if the row has them", () => {
    const body = buildDuplicateLeadBody({
      reason: "double_submit", message: "m", sessionRole: "admin",
      existing: { ...existing, name: "Ravi Kumar", phone: "9876543210", email: "r@x.in" } as any,
    });
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/Ravi|9876543210|r@x\.in/);
  });

  it("Sourcing Manager (no org-wide lead list) → message only, no id or date", () => {
    const body = buildDuplicateLeadBody({ reason: "within_24h", message: "m", existing, sessionRole: "sourcing_manager" });
    expect(body.canOpen).toBe(false);
    expect(body.duplicate).toBeNull();
  });

  it("missing/invalid created_at does not throw", () => {
    const body = buildDuplicateLeadBody({ reason: "within_24h", message: "m", existing: { id: 1, created_at: "nope" }, sessionRole: "admin" });
    expect(body.duplicate?.createdAt).toBeNull();
  });

  it.each([
    ["receptionist", true], ["Admin", true], ["sales_manager", true], ["Senior Sales Manager", true],
    ["site head", true], ["Sourcing Manager", false], ["", false], [null, false],
  ])("canOpenOrgLead(%s) = %s", (role, ok) => expect(canOpenOrgLead(role)).toBe(ok));
});

describe("retryable / failure bodies — no raw database text", () => {
  it("lock timeout and DB unavailable are retryable 503 payloads", () => {
    expect(buildLockTimeoutBody()).toMatchObject({ code: "LEAD_LOCK_TIMEOUT", retryable: true, retryAfterSeconds: 2 });
    expect(buildDbUnavailableBody()).toMatchObject({ code: "DB_UNAVAILABLE", retryable: true, retryAfterSeconds: 5 });
    expect(buildFailedBody()).toMatchObject({ code: "ENQUIRY_FAILED", retryable: false });
    for (const b of [buildLockTimeoutBody(), buildDbUnavailableBody(), buildFailedBody()]) {
      expect(b.message).not.toMatch(/SQL|relation|column|constraint|canceling|55P03|pg_/i);
    }
  });
});

describe("interpretEnquirySubmitError — client side", () => {
  it("409 with an openable lead → duplicate outcome with the lead", () => {
    const body = buildDuplicateLeadBody({ reason: "within_24h", message: "already today", existing, sessionRole: "receptionist" });
    expect(interpretEnquirySubmitError(409, body)).toEqual({
      kind: "duplicate", message: "already today", reason: "within_24h", canOpen: true,
      lead: { leadId: 812, leadNumber: 640, createdAt: "2026-12-08T04:30:00.000Z", assignedTo: "Sam Sales" },
    });
  });

  it("409 without authorization → duplicate outcome, nothing to open", () => {
    const body = buildDuplicateLeadBody({ reason: "within_24h", message: "m", existing, sessionRole: "sourcing manager" });
    expect(interpretEnquirySubmitError(409, body)).toMatchObject({ kind: "duplicate", canOpen: false, lead: null });
  });

  it("409 from an older server (plain message) still reads as a duplicate", () => {
    expect(interpretEnquirySubmitError(409, { success: false, message: "Enquiry has already been submitted." }))
      .toEqual({ kind: "duplicate", message: "Enquiry has already been submitted.", reason: "unknown", canOpen: false, lead: null });
  });

  it("409 with canOpen but a bogus id is not openable", () => {
    expect(interpretEnquirySubmitError(409, { canOpen: true, duplicate: { leadId: "abc" } })).toMatchObject({ canOpen: false, lead: null });
  });

  it("503 lock timeout → retry, wait from body", () => {
    expect(interpretEnquirySubmitError(503, buildLockTimeoutBody(), "2")).toEqual({
      kind: "retry", message: buildLockTimeoutBody().message, retryAfterSeconds: 2,
    });
  });

  it("503 without a body → retry using Retry-After header, then a default", () => {
    expect(interpretEnquirySubmitError(503, null, "7")).toMatchObject({ kind: "retry", retryAfterSeconds: 7 });
    expect(interpretEnquirySubmitError(503, "not json")).toMatchObject({ kind: "retry", retryAfterSeconds: 3 });
  });

  it("500 → plain error, falls back to a generic message", () => {
    expect(interpretEnquirySubmitError(500, buildFailedBody())).toEqual({ kind: "error", message: buildFailedBody().message });
    expect(interpretEnquirySubmitError(500, {})).toEqual({ kind: "error", message: "The enquiry could not be saved (error 500)." });
  });
});
