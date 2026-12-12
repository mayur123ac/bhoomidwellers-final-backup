// @vitest-environment jsdom
//
// The Sourcing Manager's partner panel against a PROJECTED overview (0a-1B): masked
// phones and emails, calls as plain text, additive kind/redacted fields, null
// customer address fields. The component must render all of it without a second
// masking pass and without crashing.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

vi.mock("@/lib/hooks/useCpResource", () => ({
  useCpResource: () => ({
    data: [{ id: 5, name: "CP One", company_name: "One Realty", phone: "91••••1111", status: "Active", lead_count: 1, booking_count: 0 }],
    loading: false, error: null, refetch: () => {},
  }),
  invalidateCpCache: () => {},
}));

import AssignedChannelPartnersView from "./AssignedChannelPartnersView";

const t: any = new Proxy({}, { get: (_o, k) => (/Gl$|Style$|style/i.test(String(k)) ? {} : "") });
const overview = {
  partner: { id: 5, name: "CP One", company_name: "One Realty", phone: "91••••1111", email: "c•••@cp.test", status: "Active" },
  enquiries: [{
    id: 1, sr_no: 1, client_name: "Client One", client_phone: "98••••3210", alt_phone: "", email: "a•••@x.com",
    status: "Assigned", created_at: "2026-12-01T10:00:00Z", city: "Pune",
  }],
  siteVisits: [{ id: 1, lead_id: 1, visit_date: "2026-12-02", status: "scheduled", notes: "call 90••••0001", client_name: "Client One" }],
  followUps: [
    { id: 1, lead_id: 1, message: "Call · 2m 5s · recording available", created_by_name: "Asha", created_at: "2026-12-02T10:00:00Z", client_name: "Client One", kind: "call", redacted: true },
    { id: 2, lead_id: 1, message: "🏦 Loan Update: Loan required: Yes · Status: Approved", created_by_name: "Asha", created_at: "2026-12-02T11:00:00Z", client_name: "Client One", kind: "loan", redacted: true },
    { id: 3, lead_id: 1, message: "Typed note, reach on 98••••3210", created_by_name: "Asha", created_at: "2026-12-02T12:00:00Z", client_name: "Client One", kind: "note", redacted: true },
  ],
  bookings: [],
  counts: { enquiries: 1, siteVisits: 1, followUps: 3, bookings: 0 },
  truncated: { enquiries: false, siteVisits: false, followUps: false, bookings: false },
};

beforeEach(() => {
  localStorage.setItem("crm_user", JSON.stringify({ _id: 7, org: "o", role: "sourcing manager" }));
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, data: overview }) })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

async function openPartner() {
  render(<AssignedChannelPartnersView isDark={false} t={t} />);
  fireEvent.click(screen.getByText("One Realty"));
  try {
    await waitFor(() => expect(screen.getByText(/Follow-ups \(3\)/)).toBeTruthy());
  } catch (e) { console.log("DOM>>", document.body.textContent?.slice(0, 700)); throw e; }
}

describe("AssignedChannelPartnersView with a projected overview", () => {
  it("shows the server's masked phone as-is, not masked again", async () => {
    await openPartner();
    fireEvent.click(screen.getByText((c) => c.startsWith("Walk-in Visits") && c.includes("(1)")));
    expect(screen.getByText(/98••••3210/)).toBeTruthy();
    expect(screen.queryByText(/\*{3,}/)).toBeNull();
  });

  it("renders the projected follow-ups, including call and loan summaries, and the counts", async () => {
    await openPartner();
    fireEvent.click(screen.getByText(/Follow-ups \(3\)/));
    expect(screen.getByText("Call · 2m 5s · recording available")).toBeTruthy();
    expect(screen.getByText(/Loan required: Yes · Status: Approved/)).toBeTruthy();
    expect(screen.getByText(/Typed note, reach on 98••••3210/)).toBeTruthy();
  });

  it("renders site-visit notes from the projection", async () => {
    await openPartner();
    fireEvent.click(screen.getByText(/Site Visits \(1\)/));
    expect(screen.getByText(/call 90••••0001/)).toBeTruthy();
  });
});
