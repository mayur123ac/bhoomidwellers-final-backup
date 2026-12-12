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

function listPayload(over: { canSeeFinancials?: boolean; canCreate?: boolean; locked?: boolean; reports?: unknown[] } = {}) {
  return {
    success: true,
    data: {
      lead: { id: 7, name: "Asha Patil", enquirySource: "Walk-in", preferredLocation: "Baner", locked: !!over.locked },
      reports: over.reports ?? [],
      permissions: { canCreate: over.canCreate ?? true, canSeeFinancials: over.canSeeFinancials ?? true },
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

const theme = { chatPanel: "", btnPrimary: "", btnSecondary: "", inputBg: "", inputFocus: "", text: "" };

async function renderForm(list = listPayload(), props: Partial<React.ComponentProps<typeof SiteVisitInsightsForm>> = {}) {
  mockFetch(list);
  const onClose = vi.fn();
  const onSubmitted = vi.fn();
  render(<SiteVisitInsightsForm leadId={7} currentUserId={11} isDark={false} theme={theme} onClose={onClose} onSubmitted={onSubmitted} {...props} />);
  await screen.findByText("Site Visit Details");
  return { onClose, onSubmitted, user: userEvent.setup() };
}

const openSection = async (user: ReturnType<typeof userEvent.setup>, title: string) => {
  const btn = screen.getByRole("button", { name: new RegExp(title) });
  if (btn.getAttribute("aria-expanded") !== "true") await user.click(btn);
};

beforeEach(() => { postResponse = { status: 200, body: {} }; optionsReply = { status: 200, body: optionsPayload }; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("SiteVisitInsightsForm", () => {
  it("uses the new module name, not 'Sales Form'", async () => {
    await renderForm();
    expect(screen.getByRole("heading", { name: /Site Visit & Customer Insights/ })).toBeInTheDocument();
    expect(screen.queryByText(/sales ?form/i)).not.toBeInTheDocument();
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
    await openSection(user, "Customer Feedback");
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
    await openSection(user, "Follow-up & Next Visit");
    expect(screen.queryByLabelText("Planned visit date")).not.toBeInTheDocument();
    const group = screen.getByRole("radiogroup", { name: "Next site visit planned" });
    await user.click(within(group).getByRole("radio", { name: "Yes" }));
    expect(screen.getByLabelText("Planned visit date")).toBeInTheDocument();
    await user.click(within(group).getByRole("radio", { name: "No" }));
    expect(screen.queryByLabelText("Planned visit date")).not.toBeInTheDocument();
  });

  it("next visit has separate date and time inputs; the time pre-fills once a date is picked", async () => {
    const { user } = await renderForm();
    await openSection(user, "Follow-up & Next Visit");
    await user.click(within(screen.getByRole("radiogroup", { name: "Next site visit planned" })).getByRole("radio", { name: "Yes" }));
    const time = screen.getByLabelText("Planned visit time") as HTMLInputElement;
    expect(time).toBeDisabled();
    await user.type(screen.getByLabelText("Planned visit date"), "2099-01-15");
    expect(time).not.toBeDisabled();
    expect(time.value).toBe("11:00");
  });

  it("purchase intent: Use Type and Planning to Purchase in Section 5, Loan Planned in the financial section", async () => {
    const { user } = await renderForm(listPayload({ canSeeFinancials: true }));
    await openSection(user, "Customer Background & Purchase Intent");
    expect(within(screen.getByRole("radiogroup", { name: "Use type" })).getAllByRole("radio").map((r) => r.textContent))
      .toEqual(["Self-use", "Investment"]);
    expect(within(screen.getByRole("radiogroup", { name: "Planning to purchase" })).getAllByRole("radio").map((r) => r.textContent))
      .toEqual(["Immediately", "Within 3 months", "3-6 months", "After 6 months", "Just looking"]);
    expect(screen.queryByRole("radiogroup", { name: "Loan planned" })).not.toBeInTheDocument(); // section 4 closed
    await openSection(user, "Customer Financial Profile");
    expect(screen.getByRole("radiogroup", { name: "Loan planned" })).toBeInTheDocument();
  });

  it("without financial access, Loan Planned is asked in Section 5 instead", async () => {
    const { user } = await renderForm(listPayload({ canSeeFinancials: false }));
    await openSection(user, "Customer Background & Purchase Intent");
    const g = screen.getByRole("radiogroup", { name: "Loan planned" });
    expect(within(g).getAllByRole("radio").map((r) => r.textContent)).toEqual(["Yes", "No", "Not Decided", "Not Disclosed"]);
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
    await renderForm(listPayload({ canSeeFinancials: false }));
    expect(screen.queryByText("Customer Financial Profile")).not.toBeInTheDocument();
    // Sections renumber so the sequence has no gap.
    expect(screen.getByText("Customer Background & Purchase Intent")).toBeInTheDocument();
  });

  it("shows the financial profile when allowed", async () => {
    await renderForm(listPayload({ canSeeFinancials: true }));
    expect(screen.getByText("Customer Financial Profile")).toBeInTheDocument();
  });

  it("Save Draft POSTs action=draft with the form and does not call onSubmitted", async () => {
    const { user, onSubmitted } = await renderForm();
    postResponse = { status: 200, body: { success: true, data: { id: 91, status: "draft", report: {} } } };
    await user.click(within(screen.getByRole("radiogroup", { name: "Flat 1 configuration" })).getByRole("radio", { name: "2 BHK" }));
    await user.click(screen.getByRole("button", { name: "Save Draft" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("/api/leads/7/site-visit-reports");
    expect(post.body?.action).toBe("draft");
    expect((post.body?.report as Json & { flats: { configuration: string }[] }).flats[0].configuration).toBe("2bhk");
    expect(onSubmitted).not.toHaveBeenCalled();
  });

  it("shows server validation errors and keeps the user's input", async () => {
    const { user } = await renderForm();
    postResponse = { status: 400, body: { success: false, message: "Please fix the highlighted fields.", errors: { smAssessment: "Choose an assessment." } } };
    await user.click(within(screen.getByRole("radiogroup", { name: "Flat 1 configuration" })).getByRole("radio", { name: "3 BHK" }));
    await user.click(screen.getByRole("button", { name: "Submit Visit Report" }));
    expect(await screen.findByText("Please fix the highlighted fields.")).toBeInTheDocument();
    expect(screen.getByText("Choose an assessment.")).toBeInTheDocument();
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

  it("is read-only with no Save/Submit when the lead is locked", async () => {
    await renderForm(listPayload({ locked: true }));
    expect(screen.getByText(/read-only/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save Draft" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Submit Visit Report" })).not.toBeInTheDocument();
  });

  it("F5: when the dropdown options fail it says so and Retry reloads them", async () => {
    optionsReply = { status: 503, body: { success: false, message: "Service temporarily unavailable." } };
    const { user } = await renderForm();
    expect(screen.getByRole("alert")).toHaveTextContent(/Service temporarily unavailable/);
    expect(screen.getByRole("option", { name: "Projects unavailable" })).toBeInTheDocument();
    optionsReply = { status: 200, body: { success: true, data: { projects: [{ id: 1, name: "Skyline" }], units: [], employees: [] } } };
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("option", { name: "Skyline" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(calls.filter((c) => c.url.endsWith("/options"))).toHaveLength(2);
  });

  it("Section 6 is not rendered when the server withholds internal feedback (receptionist)", async () => {
    const list = listPayload();
    (list.data.permissions as Record<string, unknown>).canSeeInternal = false;
    await renderForm(list);
    expect(screen.queryByRole("button", { name: /Internal Sales Feedback/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Follow-up & Next Visit/ })).toBeInTheDocument();
    cleanup();
    await renderForm();
    expect(screen.getByRole("button", { name: /Internal Sales Feedback/ })).toBeInTheDocument();
  });

  it("F3: changing the project clears flats picked from the previous project's inventory", async () => {
    optionsReply = { status: 200, body: { success: true, data: {
      projects: [{ id: 1, name: "Skyline" }, { id: 2, name: "Harbour" }],
      units: [
        { id: 11, project_id: 1, wing: "A", tower: "", flat_no: "501", unit_type: "2 BHK", status: "available" },
        { id: 21, project_id: 2, wing: "C", tower: "", flat_no: "301", unit_type: "2 BHK", status: "available" },
      ],
      employees: [],
    } } };
    const { user } = await renderForm();
    await user.selectOptions(screen.getByLabelText("Project"), "1");
    await user.selectOptions(screen.getByLabelText("Flat 1 number"), "11");
    expect(screen.getByLabelText("Flat 1 number")).toHaveValue("11");
    await user.selectOptions(screen.getByLabelText("Project"), "2");
    expect(screen.getByLabelText("Flat 1 number")).toHaveValue("");
    expect(screen.getByLabelText("Flat 1 wing")).toHaveValue("");
    expect(within(screen.getByLabelText("Flat 1 number")).queryByRole("option", { name: /501/ })).not.toBeInTheDocument();
  });

  it("shows a retry state when loading fails", async () => {
    globalThis.fetch = vi.fn(async () => ({ ok: false, status: 503, json: async () => ({ success: false, message: "Setup pending." }) }) as Response) as typeof fetch;
    render(<SiteVisitInsightsForm leadId={7} currentUserId={11} isDark={false} theme={theme} onClose={() => {}} />);
    expect(await screen.findByText("Setup pending.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try Again" })).toBeInTheDocument();
  });
});
