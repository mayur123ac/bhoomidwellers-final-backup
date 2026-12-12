/**
 * Walk-in enquiry details inside Site Visit & Customer Insights: what the
 * browser shows and what it sends. The server side (authorization, stale
 * checks, the lead update, audit rows, snapshot) is covered by the real-Postgres
 * suite in src/app/api/site-visit-reports/__tests__.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, within, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import SiteVisitInsightsForm from "../SiteVisitInsightsForm";
import { emptyBudget, type EnquiryEditable } from "@/lib/enquiryDetails";
import { emptyReport } from "@/lib/siteVisitInsights";

type Json = Record<string, any>;

const values = (over: Partial<EnquiryEditable> = {}): EnquiryEditable => ({
  name: "Asha Patil", email: "asha@example.test", address: "12 MG Road", pinCode: "411045", city: "Pune",
  occupation: "Salaried",
  budget: { notDisclosed: false, min: { amount: 60, unit: "lakh" }, max: { amount: 80, unit: "lakh" } },
  configuration: "2 BHK", preferredLocation: "Baner", purpose: "Personal use", loanPlanned: "Yes", ...over,
});

function listPayload(over: { enquiry?: Json | null; locked?: boolean; reports?: unknown[] } = {}) {
  const enquiry = over.enquiry === null ? undefined : {
    values: values(), budgetUnparsed: null, canCorrect: true, corrections: [],
    context: {
      mobile: "98••••3210", altMobile: null, siteLocation: "Baner Site Office", source: "Channel Partner", sourceOther: null,
      referralName: null, cpName: "Ravi Realty", cpCompany: "RR Pvt Ltd", cpPhone: "91••••0000",
      enquiryDate: "2026-12-01", assignedTo: "Sam Sales", assignedBy: "Rita Reception", assignedAt: "2026-12-01T05:00:00.000Z",
    },
    ...(over.enquiry ?? {}),
  };
  return {
    success: true,
    data: {
      lead: { id: 7, name: "Asha Patil", enquirySource: "Channel Partner", preferredLocation: "Baner", locked: !!over.locked },
      reports: over.reports ?? [],
      permissions: { canCreate: true, canSeeFinancials: true },
      suggestedVisitCount: 1,
      ...(enquiry ? { enquiry } : {}),
    },
  };
}

let calls: { url: string; method: string; body: Json | null }[] = [];
let postResponse: { status: number; body: Json } = { status: 200, body: {} };
function mockFetch(list: ReturnType<typeof listPayload>) {
  calls = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as Response;
    if (url.endsWith("/site-visit-reports/options")) return reply(200, { success: true, data: { projects: [], units: [], employees: [] } });
    if (method === "GET") return reply(200, list);
    return reply(postResponse.status, postResponse.body);
  }) as typeof fetch;
}

const theme = { chatPanel: "", btnPrimary: "", btnSecondary: "", text: "" };
async function renderForm(list = listPayload()) {
  mockFetch(list);
  render(<SiteVisitInsightsForm leadId={7} currentUserId={11} isDark={false} theme={theme} onClose={vi.fn()} />);
  await screen.findByText("Site Visit Details");
  return userEvent.setup();
}
const openEnquiry = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: /Walk-in Enquiry Details/ }));
  return screen.getByTestId("enquiry-details");
};
const submit = async (user: ReturnType<typeof userEvent.setup>) => {
  // Minimum the report itself needs, so the request is sent.
  await user.click(within(screen.getByRole("radiogroup", { name: "Flat 1 configuration" })).getByRole("radio", { name: "2 BHK" }));
  await user.click(within(screen.getByRole("radiogroup", { name: "Sales manager assessment" })).getByRole("radio", { name: "Interested" }));
  await user.click(within(screen.getByRole("radiogroup", { name: "Next action required" })).getByRole("radio", { name: "Follow-up" }));
  await user.click(screen.getByRole("button", { name: "Submit Visit Report" }));
  await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
  return calls.find((c) => c.method === "POST")!.body!;
};

beforeEach(() => { postResponse = { status: 400, body: { success: false, message: "stop" } }; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("Walk-in enquiry details in the feedback form", () => {
  it("is the first, collapsed section and shows the lead's details with masked phones read-only", async () => {
    const user = await renderForm();
    const header = screen.getByRole("button", { name: /Walk-in Enquiry Details/ });
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(within(header).getByText("1")).toBeInTheDocument();
    expect(within(screen.getByRole("button", { name: /Site Visit Details/ })).getByText("2")).toBeInTheDocument();
    const box = await openEnquiry(user);
    expect(within(box).getByLabelText("Customer Name")).toHaveValue("Asha Patil");
    expect(within(box).getByLabelText("PIN Code")).toHaveValue("411045");
    expect(within(box).getByText("98••••3210")).toBeInTheDocument();         // masked, and not an input
    expect(within(box).queryByDisplayValue("98••••3210")).toBeNull();
    expect(within(box).getByText("Sam Sales")).toBeInTheDocument();
    expect(within(box).getByText("Rita Reception")).toBeInTheDocument();
    expect(within(box).getByText("Ravi Realty")).toBeInTheDocument();
    expect(within(box).getByText("Baner Site Office")).toBeInTheDocument();
    expect(within(within(box).getByRole("radiogroup", { name: "Occupation" })).getByRole("radio", { name: "Salaried" }))
      .toHaveAttribute("aria-checked", "true");
  });

  it("an unchanged enquiry sends no corrections", async () => {
    const user = await renderForm();
    const body = await submit(user);
    expect(body.enquiry).toEqual({ corrections: {} });
  });

  it("a correction is marked against the original value and sent as { from, to }", async () => {
    const user = await renderForm();
    const box = await openEnquiry(user);
    const city = within(box).getByLabelText("City");
    await user.clear(city);
    await user.type(city, "Mumbai");
    expect(within(box).getByTestId("enquiry-corrected-city")).toHaveTextContent("was Pune");
    expect(screen.getByRole("button", { name: /Walk-in Enquiry Details/ })).toHaveTextContent("1 correction");
    await user.clear(within(box).getByLabelText("Budget maximum"));
    await user.type(within(box).getByLabelText("Budget maximum"), "1");
    await user.selectOptions(within(box).getByLabelText("Budget maximum unit"), "crore");
    const body = await submit(user);
    expect(Object.keys(body.enquiry.corrections).sort()).toEqual(["budget", "city"]);
    expect(body.enquiry.corrections.city).toEqual({ from: "Pune", to: "Mumbai" });
    expect(body.enquiry.corrections.budget.to).toEqual({ notDisclosed: false, min: { amount: 60, unit: "lakh" }, max: { amount: 1, unit: "crore" } });
  });

  it("Undo restores the lead's value", async () => {
    const user = await renderForm();
    const box = await openEnquiry(user);
    await user.click(within(within(box).getByRole("radiogroup", { name: "Purpose" })).getByRole("radio", { name: "Investment" }));
    await user.click(within(box).getByRole("button", { name: "Undo Purpose correction" }));
    expect(within(box).queryByTestId("enquiry-corrected-purpose")).toBeNull();
    expect((await submit(user)).enquiry.corrections).toEqual({});
  });

  it("Not Disclosed is shown distinctly from Not provided", async () => {
    let user = await renderForm(listPayload({ enquiry: { values: values({ budget: { ...emptyBudget(), notDisclosed: true } }) } }));
    let box = await openEnquiry(user);
    expect(within(box).getByRole("switch")).toHaveAttribute("aria-checked", "true");
    expect(within(box).getByText("The customer chose not to share a budget.")).toBeInTheDocument();
    expect(within(box).queryByTestId("budget-not-provided")).toBeNull();
    cleanup();
    user = await renderForm(listPayload({ enquiry: { values: values({ budget: emptyBudget(), email: "" }) } }));
    box = await openEnquiry(user);
    expect(within(box).getByRole("switch")).toHaveAttribute("aria-checked", "false");
    expect(within(box).getByTestId("budget-not-provided")).toBeInTheDocument();
    expect(within(box).queryByText("The customer chose not to share a budget.")).toBeNull();
  });

  it("switching a stated budget to Not Disclosed is a correction", async () => {
    const user = await renderForm();
    const box = await openEnquiry(user);
    await user.click(within(box).getByRole("switch"));
    expect(within(box).getByTestId("enquiry-corrected-budget")).toHaveTextContent("was 60 LAKH - 80 LAKH");
    const body = await submit(user);
    expect(body.enquiry.corrections.budget.to.notDisclosed).toBe(true);
  });

  it("server validation errors land on the field and open the section", async () => {
    postResponse = { status: 400, body: { success: false, message: "Please check the highlighted fields.", errors: { "enquiry.budget.max": "Maximum budget must be at least the minimum." } } };
    const user = await renderForm();
    await submit(user);
    expect(await screen.findByText("Maximum budget must be at least the minimum.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Walk-in Enquiry Details/ })).toHaveAttribute("aria-expanded", "true");
  });

  it("is read-only when the lead is locked or the server says it cannot be corrected", async () => {
    let user = await renderForm(listPayload({ locked: true }));
    let box = await openEnquiry(user);
    expect(within(box).getByLabelText("Customer Name")).toBeDisabled();
    cleanup();
    user = await renderForm(listPayload({ enquiry: { canCorrect: false } }));
    box = await openEnquiry(user);
    expect(within(box).getByLabelText("City")).toBeDisabled();
    expect((await submit(user)).enquiry).toBeUndefined();
  });

  it("a draft's pending corrections come back, unless the lead changed underneath", async () => {
    const draft = (snapshotCorrections: Json) => ({
      id: 5, status: "draft", createdBy: { id: 11, name: "Sam" }, supervisorName: null, updatedAt: "2026-12-08T05:00:00Z",
      submittedAt: null, canEdit: true, financialsVisible: true, internalVisible: true, priceHistory: [],
      report: { ...emptyReport(), visitDate: "2026-12-08" },
      enquirySnapshot: { schemaVersion: 1, revision: 1, capturedAt: "x", original: values(), pending: true, corrections: snapshotCorrections },
    });
    let user = await renderForm(listPayload({ reports: [draft({ city: { from: "Pune", to: "Thane", at: "x", by: "Sam" } })] }));
    let box = await openEnquiry(user);
    expect(within(box).getByLabelText("City")).toHaveValue("Thane");
    cleanup();
    user = await renderForm(listPayload({ reports: [draft({ city: { from: "Nashik", to: "Thane", at: "x", by: "Sam" } })] }));
    box = await openEnquiry(user);
    expect(within(box).getByLabelText("City")).toHaveValue("Pune");
  });

  it("an older server without the enquiry block: no section, numbering unchanged", async () => {
    await renderForm(listPayload({ enquiry: null }));
    expect(screen.queryByRole("button", { name: /Walk-in Enquiry Details/ })).toBeNull();
    expect(within(screen.getByRole("button", { name: /Site Visit Details/ })).getByText("1")).toBeInTheDocument();
    expect(calls.length).toBeGreaterThan(0);
  });
});
