/**
 * UI behaviour of the Site Visit & Customer Insights form (the Sales Form
 * replacement). The server rules (RBAC, tenant isolation, transactions, price
 * history) are covered by the real-Postgres suite in
 * src/app/api/site-visit-reports/__tests__; this file covers only what the
 * browser does.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, within, waitFor, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import SiteVisitInsightsForm from "../SiteVisitInsightsForm";

type Json = Record<string, unknown>;

function listPayload(over: { canSeeFinancials?: boolean; canSeeInternal?: boolean; canCreate?: boolean; locked?: boolean; reports?: unknown[] } = {}) {
  return {
    success: true,
    data: {
      lead: { id: 7, name: "Asha Patil", enquirySource: "Walk-in", preferredLocation: "Baner", locked: !!over.locked },
      reports: over.reports ?? [],
      permissions: {
        canCreate: over.canCreate ?? true,
        canSeeFinancials: over.canSeeFinancials ?? true,
        canSeeInternal: over.canSeeInternal ?? true,
      },
      suggestedVisitCount: 1,
    },
  };
}
const optionsPayload = { success: true, data: { projects: [], units: [], employees: [] } };
let optionsReply: { status: number; body: unknown } = { status: 200, body: optionsPayload };

let calls: { url: string; method: string; body: Json | null }[] = [];
let postResponse: { status: number; body: Json } = { status: 200, body: {} };

function mockFetch(list: ReturnType<typeof listPayload>) {
  calls = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    const reply = (status: number, body: unknown) =>
      ({ ok: status < 400, status, json: async () => body }) as Response;
    if (url.endsWith("/site-visit-reports/options")) return reply(optionsReply.status, optionsReply.body);
    if (method === "GET") return reply(200, list);
    return reply(postResponse.status, postResponse.body);
  }) as typeof fetch;
}

const theme = { chatPanel: "", btnPrimary: "", btnSecondary: "", inputBg: "", inputFocus: "", text: "", textMuted: "" };

async function renderForm(list = listPayload(), props: Partial<React.ComponentProps<typeof SiteVisitInsightsForm>> = {}) {
  mockFetch(list);
  const onClose = vi.fn();
  const onSubmitted = vi.fn();
  render(<SiteVisitInsightsForm leadId={7} currentUserId={11} isDark={false} theme={theme} onClose={onClose} onSubmitted={onSubmitted} {...props} />);
  await screen.findByText(/Site Visit & Customer Insights/);
  return { onClose, onSubmitted, user: userEvent.setup() };
}

/** Opens the optional detail groups by clicking "Add more details". */
const openOptional = async (user: ReturnType<typeof userEvent.setup>) => {
  const btn = screen.queryByRole("button", { name: /Add more details/ });
  if (btn) await user.click(btn);
};

beforeEach(() => { postResponse = { status: 200, body: {} }; optionsReply = { status: 200, body: optionsPayload }; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("SiteVisitInsightsForm", () => {
  it("uses the new module name, not 'Sales Form'", async () => {
    await renderForm();
    expect(screen.getByRole("heading", { name: /Site Visit & Customer Insights/ })).toBeInTheDocument();
    expect(screen.queryByText(/sales ?form/i)).not.toBeInTheDocument();
  });

  it("shows the lead name as a subtitle", async () => {
    await renderForm();
    expect(screen.getByText("Asha Patil")).toBeInTheDocument();
  });

  it("radio groups are single-select and tapping again clears", async () => {
    const { user } = await renderForm();
    const group = screen.getByRole("radiogroup", { name: "Flat 1 configuration" });
    const two = within(group).getByRole("radio", { name: "2 BHK" });
    const three = within(group).getByRole("radio", { name: "3 BHK" });
    await user.click(two);
    expect(two).toHaveAttribute("aria-checked", "true");
    await user.click(three);
    expect(three).toHaveAttribute("aria-checked", "true");
    expect(two).toHaveAttribute("aria-checked", "false");
    await user.click(three);
    expect(three).toHaveAttribute("aria-checked", "false");
  });

  it("checkbox groups allow several values", async () => {
    const { user } = await renderForm();
    const group = screen.getByRole("group", { name: "Flat 1 preferences" });
    await user.click(within(group).getByRole("checkbox", { name: "Higher Floor" }));
    await user.click(within(group).getByRole("checkbox", { name: "Corner Flat" }));
    expect(within(group).getByRole("checkbox", { name: "Higher Floor" })).toHaveAttribute("aria-checked", "true");
    expect(within(group).getByRole("checkbox", { name: "Corner Flat" })).toHaveAttribute("aria-checked", "true");
  });

  it("'No Preference' in Direction & Vastu excludes the compass directions", async () => {
    const { user } = await renderForm();
    await openOptional(user);
    const group = screen.getByRole("group", { name: "Direction and vastu" });
    const east = within(group).getByRole("checkbox", { name: "East" });
    const none = within(group).getByRole("checkbox", { name: "No Preference" });
    await user.click(east);
    await user.click(none);
    expect(none).toHaveAttribute("aria-checked", "true");
    expect(east).toHaveAttribute("aria-checked", "false");
    await user.click(east);
    expect(east).toHaveAttribute("aria-checked", "true");
    expect(none).toHaveAttribute("aria-checked", "false");
  });

  it("shows the planned-visit date only when a next visit is planned", async () => {
    const { user } = await renderForm();
    expect(screen.queryByLabelText("Planned visit date")).not.toBeInTheDocument();
    const group = screen.getByRole("radiogroup", { name: "Next visit planned" });
    await user.click(within(group).getByRole("radio", { name: "Yes" }));
    expect(screen.getByLabelText("Planned visit date")).toBeInTheDocument();
    await user.click(within(group).getByRole("radio", { name: "No" }));
    expect(screen.queryByLabelText("Planned visit date")).not.toBeInTheDocument();
  });

  it("next visit has separate date and time inputs; the time is disabled until a date is picked", async () => {
    const { user } = await renderForm();
    await user.click(within(screen.getByRole("radiogroup", { name: "Next visit planned" })).getByRole("radio", { name: "Yes" }));
    const time = screen.getByLabelText("Planned visit time") as HTMLInputElement;
    expect(time).toBeDisabled();
    await user.type(screen.getByLabelText("Planned visit date"), "2099-01-15");
    expect(time).not.toBeDisabled();
  });

  it("purchase intent fields are in the optional group", async () => {
    const { user } = await renderForm(listPayload({ canSeeFinancials: false }));
    // Not present before toggling optional
    expect(screen.queryByRole("radiogroup", { name: "Use type" })).not.toBeInTheDocument();
    await openOptional(user);
    expect(within(screen.getByRole("radiogroup", { name: "Use type" })).getAllByRole("radio").map((r) => r.textContent))
      .toEqual(["Self-use", "Investment"]);
    expect(within(screen.getByRole("radiogroup", { name: "Planning to purchase" })).getAllByRole("radio").map((r) => r.textContent))
      .toEqual(["Immediately", "Within 3 months", "3-6 months", "After 6 months", "Just looking"]);
  });

  it("without financial access, Loan Planned is in the preferences group not the financial group", async () => {
    const { user } = await renderForm(listPayload({ canSeeFinancials: false }));
    await openOptional(user);
    // Loan planned appears in the preferences group
    const loanGroup = screen.getByRole("radiogroup", { name: "Loan planned" });
    expect(within(loanGroup).getAllByRole("radio").map((r) => r.textContent)).toEqual(["Yes", "No", "Not Decided", "Not Disclosed"]);
  });

  it("Add Another Flat adds a second flat card that can be removed", async () => {
    const { user } = await renderForm();
    expect(screen.queryByRole("button", { name: "Remove flat 1" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Add Another Flat/ }));
    expect(screen.getByRole("radiogroup", { name: "Flat 2 configuration" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove flat 2" }));
    expect(screen.queryByRole("radiogroup", { name: "Flat 2 configuration" })).not.toBeInTheDocument();
  });

  it("hides the financial profile from roles the server says cannot see it", async () => {
    const { user } = await renderForm(listPayload({ canSeeFinancials: false }));
    await openOptional(user);
    expect(screen.queryByText("Financial profile")).not.toBeInTheDocument();
    expect(screen.getByText(/Customer preferences/)).toBeInTheDocument();
  });

  it("shows the financial profile when allowed", async () => {
    const { user } = await renderForm(listPayload({ canSeeFinancials: true }));
    await openOptional(user);
    expect(screen.getByText("Financial profile")).toBeInTheDocument();
  });

  it("has no Save Draft button — only Submit Visit Report", async () => {
    await renderForm();
    expect(screen.queryByRole("button", { name: /save draft/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Submit Visit Report" })).toBeInTheDocument();
  });

  it("Submit opens a confirmation modal that summarises the visit", async () => {
    const { user } = await renderForm();
    await user.click(within(screen.getByRole("radiogroup", { name: "Flat 1 configuration" })).getByRole("radio", { name: "2 BHK" }));
    // Client-side pre-validation for submit requires a visitDate. The form pre-fills todayIso().
    await user.click(screen.getByRole("button", { name: "Submit Visit Report" }));
    // If client validation passes, we see the ConfirmModal
    expect(await screen.findByRole("button", { name: "Confirm & Submit" })).toBeInTheDocument();
    expect(screen.getByText("Once submitted, the report cannot be changed.")).toBeInTheDocument();
  });

  it("Cancel in the confirmation modal goes back to the form without submitting", async () => {
    const { user } = await renderForm();
    await user.click(within(screen.getByRole("radiogroup", { name: "Flat 1 configuration" })).getByRole("radio", { name: "2 BHK" }));
    await user.click(screen.getByRole("button", { name: "Submit Visit Report" }));
    await screen.findByRole("button", { name: "Confirm & Submit" });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Confirm & Submit" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Submit Visit Report" })).toBeInTheDocument();
  });

  it("Confirm & Submit POSTs with action=submit and calls onSubmitted", async () => {
    const { user, onSubmitted } = await renderForm();
    postResponse = { status: 200, body: { success: true, data: { id: 91, status: "submitted", report: {} } } };
    // Reload GET after submit returns a submitted report list
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
      const reply = (s: number, b: unknown) => ({ ok: s < 400, status: s, json: async () => b }) as Response;
      if (url.endsWith("/site-visit-reports/options")) return reply(200, optionsPayload);
      if (method === "POST") return reply(200, postResponse.body);
      return reply(200, listPayload());
    }) as typeof fetch;
    await user.click(within(screen.getByRole("radiogroup", { name: "Flat 1 configuration" })).getByRole("radio", { name: "2 BHK" }));
    await user.click(screen.getByRole("button", { name: "Submit Visit Report" }));
    await screen.findByRole("button", { name: "Confirm & Submit" });
    await user.click(screen.getByRole("button", { name: "Confirm & Submit" }));
    await waitFor(() => expect(onSubmitted).toHaveBeenCalledWith("Visit report submitted."));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("/api/leads/7/site-visit-reports");
    expect(post.body?.action).toBe("submit");
  });

  it("shows server validation errors and keeps the user's input", async () => {
    const { user } = await renderForm();
    postResponse = { status: 400, body: { success: false, message: "Please fix the highlighted fields.", errors: { smAssessment: "Choose an assessment." } } };
    await user.click(within(screen.getByRole("radiogroup", { name: "Flat 1 configuration" })).getByRole("radio", { name: "3 BHK" }));
    await user.click(screen.getByRole("button", { name: "Submit Visit Report" }));
    // If client validation passes, confirm modal shows; then submit
    const confirmBtn = screen.queryByRole("button", { name: "Confirm & Submit" });
    if (confirmBtn) {
      // override fetch to return error
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        if (method === "POST") return { ok: false, status: 400, json: async () => postResponse.body } as Response;
        return { ok: true, status: 200, json: async () => listPayload() } as Response;
      }) as typeof fetch;
      await user.click(confirmBtn);
    }
    expect(await screen.findByText("Please fix the highlighted fields.")).toBeInTheDocument();
    expect(within(screen.getByRole("radiogroup", { name: "Flat 1 configuration" })).getByRole("radio", { name: "3 BHK" }))
      .toHaveAttribute("aria-checked", "true");
  });

  it("asks before closing with unsaved changes", async () => {
    const { user, onClose } = await renderForm();
    await user.click(within(screen.getByRole("radiogroup", { name: "Flat 1 configuration" })).getByRole("radio", { name: "1 BHK" }));
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog", { name: "Unsaved changes" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Keep Editing" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("closes straight away when nothing changed", async () => {
    const { user, onClose } = await renderForm();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("is read-only with no Submit button when the lead is locked", async () => {
    await renderForm(listPayload({ locked: true }));
    expect(screen.getByText(/read-only/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Submit Visit Report" })).not.toBeInTheDocument();
  });

  it("F5: when the dropdown options fail it shows an error and Retry reloads them", async () => {
    optionsReply = { status: 503, body: { success: false, message: "Service temporarily unavailable." } };
    const { user } = await renderForm();
    expect(screen.getByRole("alert")).toHaveTextContent(/Service temporarily unavailable/);
    optionsReply = { status: 200, body: { success: true, data: { projects: [{ id: 1, name: "Skyline" }], units: [], employees: [] } } };
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith("/options"))).toHaveLength(2));
  });

  it("Customer response and Internal notes are hidden when server withholds canSeeInternal", async () => {
    const list = listPayload({ canSeeInternal: false });
    await renderForm(list);
    expect(screen.queryByText("Customer response")).not.toBeInTheDocument();
    expect(screen.queryByText("Next step")).not.toBeInTheDocument();
    expect(screen.getByText("Follow-up")).toBeInTheDocument();
  });

  it("Customer response and Internal notes are shown when canSeeInternal is true", async () => {
    await renderForm(listPayload({ canSeeInternal: true }));
    expect(screen.getByText("Customer response")).toBeInTheDocument();
    expect(screen.getByText("Next step")).toBeInTheDocument();
  });

  it("'Add more details' toggle expands and hides optional groups", async () => {
    const { user } = await renderForm();
    expect(screen.queryByText(/Customer preferences/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Add more details/ }));
    expect(screen.getByText(/Customer preferences/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Hide additional details/ }));
    expect(screen.queryByText(/Customer preferences/)).not.toBeInTheDocument();
  });

  it("submitted report view shows all groups (read-only) without needing the toggle", async () => {
    const submittedReport = {
      id: 5, status: "submitted", createdBy: { id: 11, name: "Sam Sales" }, supervisorName: null,
      updatedAt: "2026-12-10T05:30:00.000Z", submittedAt: "2026-12-10T05:30:00.000Z",
      canEdit: false, financialsVisible: true, internalVisible: true,
      report: {
        visitDate: "2026-12-10", projectId: null, projectName: "", duration: { value: 30, unit: "minutes" },
        visitPlannedBy: null, otherProjectVisited: null, projectCodeName: "",
        flats: [{ id: null, inventoryUnitId: null, wing: "", flatNo: "101", configuration: "2bhk", configurationOther: "",
          flatPreferences: [], flatPreferencesOther: "", quotedPrice: { amount: null, unit: "lakh" }, customerOffer: { amount: null, unit: "lakh" },
          offeredUnitId: null, offeredWing: "", offeredFlatNo: "", customerComments: "" }],
        customerBudget: { amount: null, unit: "lakh" }, ownContribution: { amount: null, unit: "lakh" },
        registrationPlan: null, specialOffers: "", smAssessment: "interested", objections: [], objectionOther: "",
        nextAction: "revisit", nextVisitPlanned: false, nextVisitAt: null, nextVisitPlannedBy: null,
        followupRemarks: "", directionVastu: [], buildingPreferences: [], buildingPreferencesOther: "",
        preferredView: "", futurePreferredLocation: "", previousSiteVisits: "", developerConnection: null,
        competitorPlans: [], competitorDetails: "", decisionMakerName: "", familyMembers: null,
        currentResidence: null, desiredConfigurations: [], useType: null, planningPurchase: null,
        loanPlanned: null, supervisorUserId: null, smComments: "",
        financials: { notDisclosed: false, workProfile: null, jobLocation: "", monthlyIncome: { amount: null, unit: "thousand" },
          cibilScore: null, preferredBank: null, loanEligibility: null },
      },
      priceHistory: [],
    };
    await renderForm(listPayload({ reports: [submittedReport] }));
    // Clicking the report pill switches to read-only view
    const { user } = { user: userEvent.setup() };
    await user.click(screen.getByRole("button", { name: /Dec/ }));
    // All groups visible including optional ones — no toggle needed
    expect(screen.getByText(/Customer preferences/)).toBeInTheDocument();
    expect(screen.getByText("Financial profile")).toBeInTheDocument();
    expect(screen.getByText("Internal notes")).toBeInTheDocument();
    // No Submit button in read-only
    expect(screen.queryByRole("button", { name: "Submit Visit Report" })).not.toBeInTheDocument();
  });

  it("shows a retry state when loading fails", async () => {
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 503, json: async () => ({ success: false, message: "Setup pending." }) }) as Response) as typeof fetch;
    render(<SiteVisitInsightsForm leadId={7} currentUserId={11} isDark={false} theme={theme} onClose={() => {}} />);
    expect(await screen.findByText("Setup pending.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try Again" })).toBeInTheDocument();
  });
});
