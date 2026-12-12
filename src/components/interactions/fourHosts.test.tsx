/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles: request bodies and host props are deliberately loose */
// Each of the four hosts mounts the SAME timeline, scoped to the lead the user selected:
//   1. staff LeadDetailsPanel          2. Sourcing Manager enquiry drawer
//   3. CP Chat (lead tab + enquiry modal)   4. Assigned partners → Follow-ups tab
// For every host: the right lead id reaches the API, switching leads clears the old lead's
// entries at once, and with the feature off the host shows only its legacy UI.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import { FakeInteractionsApi, mkItem } from "./fakeInteractionsApi";
import { __resetInteractionsProbe } from "./useLeadInteractions";

// ── shared fake backend ──────────────────────────────────────────────────────
let apis: Record<string, FakeInteractionsApi>;
let hits: URL[];
const overviewFor = (ids: number[]) => ({
  partner: { id: 5, name: "CP One", company_name: "One Realty", phone: "91••••1111", email: "c•••@cp.test", status: "Active" },
  enquiries: ids.map((id) => ({ id, sr_no: id, client_name: `Client ${id}`, client_phone: "98••••3210", status: "Assigned", created_at: "2026-12-01T10:00:00Z" })),
  siteVisits: [], followUps: [{ id: 1, lead_id: ids[0], message: "LEGACY-FOLLOWUP-ROW", created_by_name: "Asha", created_at: "2026-12-02T10:00:00Z", client_name: "Client", kind: "note", redacted: false }],
  bookings: [], counts: { enquiries: ids.length, siteVisits: 0, followUps: 1, bookings: 0 },
  truncated: { enquiries: false, siteVisits: false, followUps: false, bookings: false },
});
let overview = overviewFor([11, 12]);

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    const m = url.pathname.match(/^\/api\/leads\/(\d+)\/interactions$/);
    if (m) {
      hits.push(url);
      return (apis[m[1]] ?? apis["11"]).handler(input);
    }
    const json = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { "content-type": "application/json" } });
    if (/\/api\/channel-partners\/\d+\/overview$/.test(url.pathname)) return json(overview);
    if (/\/api\/channel-partners\/\d+\/chat$/.test(url.pathname)) return json({ thread: [], items: [], about: { business: { totalLeads: 2 } }, cursor: null, fingerprint: null });
    if (url.pathname === "/api/channel-partners/chat-summary") return json({ items: [] });
    if (url.pathname === "/api/cp-feedback/unread") return json({ total: 0, byCp: {}, byLead: {} });
    return json({});
  }));
}

beforeEach(() => {
  __resetInteractionsProbe();
  hits = [];
  overview = overviewFor([11, 12]);
  apis = {
    "11": Object.assign(new FakeInteractionsApi(), { leadId: "11", items: [mkItem("followup", 1, 1, { leadId: 11, content: "LEAD-ELEVEN-NOTE" })] }),
    "12": Object.assign(new FakeInteractionsApi(), { leadId: "12", items: [mkItem("followup", 2, 1, { leadId: 12, content: "LEAD-TWELVE-NOTE" })] }),
  };
  localStorage.setItem("crm_user", JSON.stringify({ _id: 7, org: "o", role: "sourcing manager" }));
  installFetch();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

const setMode = (mode: FakeInteractionsApi["mode"]) => Object.values(apis).forEach((a) => { a.mode = mode; });
const leadIdsHit = () => [...new Set(hits.filter((u) => !u.pathname.includes("/leads/0/")).map((u) => u.pathname.split("/")[3]))];
const t: any = new Proxy({}, { get: (_o, k) => (/Gl$|Style$|style/i.test(String(k)) ? {} : "") });

// ── host 4: AssignedChannelPartnersView ──────────────────────────────────────
vi.mock("@/lib/hooks/useCpResource", () => ({
  useCpResource: (url: string) => ({
    data:
      String(url).startsWith("/api/cp-enquiries") ? (globalThis as any).__ENQ_ROWS__ ?? [] :
      String(url).startsWith("/api/channel-partners") ? [{ id: 5, name: "CP One", company_name: "One Realty", phone: "91••••1111", status: "Active", lead_count: 2, booking_count: 0 }] : [],
    loading: false, error: null, refetch: () => {},
  }),
  invalidateCpCache: () => {},
}));
vi.mock("@/hooks/usePresenceRefresh", () => ({ usePresenceRefresh: () => {} }));

import AssignedChannelPartnersView from "../AssignedChannelPartnersView";

describe("host 4 — Assigned partners, Follow-ups tab", () => {
  async function openFollowUps() {
    render(<AssignedChannelPartnersView isDark={false} t={t} />);
    fireEvent.click(screen.getByText("One Realty"));
    fireEvent.click(await screen.findByText(/Follow-ups \(1\)/));
  }

  it("unified: the selected lead's timeline, correct lead id, legacy list not shown", async () => {
    await openFollowUps();
    expect(await screen.findByText("LEAD-ELEVEN-NOTE")).toBeTruthy();
    expect(screen.queryByText("LEGACY-FOLLOWUP-ROW")).toBeNull();
    expect(leadIdsHit()).toEqual(["11"]);
  });

  it("switching the lead clears the previous lead's entries immediately", async () => {
    await openFollowUps();
    await screen.findByText("LEAD-ELEVEN-NOTE");
    fireEvent.change(screen.getByLabelText("Lead"), { target: { value: "12" } });
    expect(screen.queryByText("LEAD-ELEVEN-NOTE")).toBeNull(); // no wait: gone in the same render
    expect(await screen.findByText("LEAD-TWELVE-NOTE")).toBeTruthy();
    expect(leadIdsHit()).toEqual(["11", "12"]);
  });

  it("no leads under this partner for the viewer: the empty state, no picker, no request for any lead", async () => {
    overview = overviewFor([]);
    render(<AssignedChannelPartnersView isDark={false} t={t} />);
    fireEvent.click(screen.getByText("One Realty"));
    fireEvent.click(await screen.findByText(/Follow-ups \(1\)/));
    expect((await screen.findByTestId("followups-no-leads")).textContent).toMatch(/No leads assigned to you under this partner\./);
    expect(screen.queryByLabelText("Lead")).toBeNull();
    expect(leadIdsHit()).toEqual([]);
  });

  it("feature off: the original flat list, no timeline", async () => {
    setMode("disabled");
    await openFollowUps();
    expect(await screen.findByText("LEGACY-FOLLOWUP-ROW")).toBeTruthy();
    expect(screen.queryByTestId("lead-interaction-timeline")).toBeNull();
    expect(screen.queryByTestId("followups-timeline-tab")).toBeNull();
  });
});

// ── host 2: ChannelPartnerEnquiriesTable drawer ──────────────────────────────
import ChannelPartnerEnquiriesTable from "../ChannelPartnerEnquiriesTable";

describe("host 2 — Sourcing Manager enquiry drawer", () => {
  const rows = [11, 12].map((id) => ({ id, sr_no: id, client_name: `Client ${id}`, channel_partner_id: 5, partner_name: "CP One", status: "Assigned", created_at: "2026-12-01T10:00:00Z" }));
  const mountTable = () => {
    (globalThis as any).__ENQ_ROWS__ = rows;
    return render(<ChannelPartnerEnquiriesTable user={{ name: "Sam", role: "sourcing manager" }} isDark={false} t={t} />);
  };
  afterEach(() => { delete (globalThis as any).__ENQ_ROWS__; });

  it("opening an enquiry mounts that lead's timeline, read and reply only", async () => {
    mountTable();
    fireEvent.click(await screen.findByText("Client 11"));
    expect(await screen.findByText("LEAD-ELEVEN-NOTE")).toBeTruthy();
    expect(leadIdsHit()).toEqual(["11"]);
    expect(screen.queryByTestId("interaction-composer")).toBeNull();
    expect(screen.queryByTestId("thread-toggle")).toBeNull(); // a Sourcing Manager never creates a message here
  });

  it("an enquiry opened after another (fresh mount) never shows the first lead's entries", async () => {
    mountTable();
    fireEvent.click(await screen.findByText("Client 11"));
    await screen.findByText("LEAD-ELEVEN-NOTE");
    cleanup();
    mountTable();
    fireEvent.click(await screen.findByText("Client 12"));
    expect(await screen.findByText("LEAD-TWELVE-NOTE")).toBeTruthy();
    expect(screen.queryByText("LEAD-ELEVEN-NOTE")).toBeNull();
  });

  it("feature off: the drawer has no timeline at all", async () => {
    setMode("disabled");
    mountTable();
    fireEvent.click(await screen.findByText("Client 11"));
    await screen.findByText(/Enquiry #011/);
    await waitFor(() => expect(hits.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId("lead-interaction-timeline")).toBeNull();
    expect(screen.queryByText("Enquiry activity")).toBeNull();
  });
});

// ── host 3: CpChatPanel ──────────────────────────────────────────────────────
import CpChatPanel from "../CpChatPanel";

describe("host 3 — CP Chat", () => {
  async function openPartner() {
    render(<CpChatPanel user={{ name: "Sam", role: "sourcing manager" }} isDark={false} t={t} />);
    fireEvent.click(await screen.findByText("One Realty"));
  }

  it("the Lead activity tab follows the selected lead, not the partner", async () => {
    await openPartner();
    fireEvent.click(await screen.findByRole("button", { name: /Lead activity/ }));
    expect(await screen.findByText("LEAD-ELEVEN-NOTE")).toBeTruthy();
    expect(leadIdsHit()).toEqual(["11"]);
    fireEvent.change(screen.getByLabelText("Lead"), { target: { value: "12" } });
    expect(screen.queryByText("LEAD-ELEVEN-NOTE")).toBeNull();
    expect(await screen.findByText("LEAD-TWELVE-NOTE")).toBeTruthy();
    expect(leadIdsHit()).toEqual(["11", "12"]);
  });

  it("the CP-wide Feedback tab and the partner Chat tab are still there", async () => {
    await openPartner();
    await screen.findByRole("button", { name: /Lead activity/ });
    expect(screen.getByRole("button", { name: /^Feedback/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Chat/ })).toBeTruthy();
  });

  it("a partner with no leads for the viewer: the tab explains it instead of an access error", async () => {
    overview = overviewFor([]);
    await openPartner();
    fireEvent.click(await screen.findByRole("button", { name: /Lead activity/ }));
    expect(await screen.findByText(/No leads assigned to you under this partner\./)).toBeTruthy();
    expect(screen.queryByTestId("access-lost")).toBeNull();
    expect(leadIdsHit()).toEqual([]);
  });

  it("feature off: no Lead activity tab; the existing tabs are unchanged", async () => {
    setMode("disabled");
    await openPartner();
    await screen.findByRole("button", { name: /^Feedback/ });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("button", { name: /Lead activity/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Enquiries/ })).toBeTruthy();
  });
});

// ── host 1: staff LeadDetailsPanel ───────────────────────────────────────────
vi.mock("../leads/LeadDetailsHeader", () => ({
  default: (p: any) => (
    <div>
      <button onClick={p.onFollowUps}>open-followups</button>
      {p.onFeedbackToSM && <button onClick={p.onFeedbackToSM}>open-feedback</button>}
    </div>
  ),
}));
vi.mock("../leads/LeadPersonalInfo", () => ({ default: () => <div /> }));
vi.mock("../leads/LeadDealStagePanel", () => ({ default: () => <div data-testid="deal-stage" /> }));
vi.mock("../leads/LeadFollowUpPanel", () => ({ default: () => <div data-testid="legacy-followups">LEGACY-FOLLOWUP-PANEL</div> }));
vi.mock("../leads/LeadCpFeedbackPanel", () => ({ default: () => <div data-testid="legacy-feedback">LEGACY-FEEDBACK-PANEL</div> }));
vi.mock("@/components/siteVisitInsights/SiteVisitInsightsForm", () => ({ default: () => <div /> }));
vi.mock("next/dynamic", () => ({ default: () => () => null }));

import LeadDetailsPanel from "../leads/LeadDetailsPanel";

describe("host 1 — staff Lead Details", () => {
  const panel = (leadId: number, role = "admin") => (
    <LeadDetailsPanel
      {...({
        lead: { id: leadId, name: `Lead ${leadId}`, sr_no: leadId, source: "Channel Partner" },
        onLeadUpdate: () => {}, currentUser: { name: "Alex", role, _id: 1 }, permissions: {}, onBack: () => {},
        followUps: [], bookingData: null, loanDealBooking: null, loanDealLatest: null, attView: {},
        onRefetch: () => {}, onShowToast: () => {}, fetchLoanDealData: () => {}, onSendFollowUp: () => {},
        onDeleteFollowUp: () => {}, onRetryFollowUp: () => {}, canDeleteFollowUps: false, deletingFollowUpId: null,
        customNote: "", setCustomNote: () => {}, onOpenBookingView: () => {}, onOpenBookingForm: () => {},
        onOpenReminderModal: () => {}, isDark: false, theme: {}, formatDate: () => "",
      } as any)}
    />
  );

  it("opens the unified timeline for this lead, with the staff composer", async () => {
    render(panel(11));
    fireEvent.click(screen.getByText("open-followups"));
    expect(await screen.findByText("LEAD-ELEVEN-NOTE")).toBeTruthy();
    expect(leadIdsHit()).toEqual(["11"]);
    expect(screen.getByTestId("interaction-composer")).toBeTruthy();
    expect(screen.queryByTestId("legacy-followups")).toBeNull();
  });

  it("the CP Feedback button opens the same timeline", async () => {
    render(panel(11));
    fireEvent.click(screen.getByText("open-feedback"));
    expect(await screen.findByText("LEAD-ELEVEN-NOTE")).toBeTruthy();
    expect(screen.queryByTestId("legacy-feedback")).toBeNull();
  });

  it("another lead's panel never shows the first lead's entries", async () => {
    const v = render(panel(11));
    fireEvent.click(screen.getByText("open-followups"));
    await screen.findByText("LEAD-ELEVEN-NOTE");
    v.rerender(panel(12));
    expect(screen.queryByText("LEAD-ELEVEN-NOTE")).toBeNull();
    expect(await screen.findByText("LEAD-TWELVE-NOTE")).toBeTruthy();
    expect(leadIdsHit()).toEqual(["11", "12"]);
  });

  it("CP lead: the staff composer offers the Sourcing Manager toggle with the server-resolved manager", async () => {
    apis["11"].lead = { id: 11, leadOrigin: "cp", sourcingManager: { id: 7, name: "Priya S." }, noManagerReason: null };
    render(panel(11));
    fireEvent.click(screen.getByText("open-followups"));
    await screen.findByText("LEAD-ELEVEN-NOTE");
    const toggle = (await screen.findByTestId("thread-toggle")) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(screen.getByTestId("destination-label").textContent).toBe("Sending to Sourcing Manager: Priya S.");
  });

  it("generic lead: the same composer has no toggle and no Sourcing Manager wording", async () => {
    apis["11"].lead = { id: 11, leadOrigin: "generic", sourcingManager: null, noManagerReason: null };
    render(panel(11));
    fireEvent.click(screen.getByText("open-followups"));
    await screen.findByText("LEAD-ELEVEN-NOTE");
    expect(screen.getByTestId("interaction-composer")).toBeTruthy();
    expect(screen.queryByTestId("thread-toggle")).toBeNull();
    expect(screen.getByRole("button", { name: /Add Follow-up/ })).toBeTruthy();
  });

  it("switching from a CP lead to a generic lead in the panel removes the toggle at once", async () => {
    apis["11"].lead = { id: 11, leadOrigin: "cp", sourcingManager: { id: 7, name: "Priya S." }, noManagerReason: null };
    apis["12"].lead = { id: 12, leadOrigin: "generic", sourcingManager: null, noManagerReason: null };
    const v = render(panel(11));
    fireEvent.click(screen.getByText("open-followups"));
    await screen.findByTestId("thread-toggle");
    fireEvent.click(screen.getByTestId("thread-toggle"));
    v.rerender(panel(12));
    expect(screen.queryByTestId("thread-toggle")).toBeNull();
    await screen.findByText("LEAD-TWELVE-NOTE");
    expect(screen.queryByTestId("thread-toggle")).toBeNull();
  });

  it("feature off: exactly the legacy panels, nothing of the new UI", async () => {
    setMode("disabled");
    render(panel(11));
    fireEvent.click(screen.getByText("open-followups"));
    expect(await screen.findByTestId("legacy-followups")).toBeTruthy();
    expect(screen.queryByTestId("lead-interaction-timeline")).toBeNull();
    fireEvent.click(screen.getByText("open-feedback"));
    expect(await screen.findByTestId("legacy-feedback")).toBeTruthy();
    expect(within(document.body).queryByTestId("interaction-composer")).toBeNull();
  });

  it("access lost: cleared, an access-lost state, and no legacy fallback", async () => {
    setMode("lost");
    render(panel(11));
    fireEvent.click(screen.getByText("open-followups"));
    expect(await screen.findByTestId("access-lost")).toBeTruthy();
    expect(screen.queryByTestId("legacy-followups")).toBeNull();
  });
});
