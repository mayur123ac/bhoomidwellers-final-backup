/** Site Visit Report cards in Follow-ups and CP Feedback: what the browser shows. */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import FollowUpSiteVisitReports from "../FollowUpSiteVisitReports";
import ReportMessage from "@/components/cpFeedback/ReportMessage";
import { buildReportSections } from "@/lib/siteVisitReportView";
import { emptyReport, emptyFlat, emptyFinancials } from "@/lib/siteVisitInsights";

const full = () => ({
  ...emptyReport(), visitDate: "2026-12-07", projectName: "Skyline",
  flats: [{ ...emptyFlat(), wing: "A", flatNo: "501", quotedPrice: { amount: 85, unit: "lakh" } }],
  ownContribution: { amount: 17, unit: "lakh" },
  financials: { ...emptyFinancials(), cibilScore: 763, preferredBank: "hdfc" },
});
const dto = (id: number, status: string, over: Record<string, unknown> = {}) => ({
  id, status, createdBy: { id: 1, name: "Sam Sales" }, submittedAt: "2026-12-07T08:00:00Z", supervisorName: null,
  report: { ...full(), ...over },
});

function stub(status: number, reports: unknown[] = []) {
  const fn = vi.fn(async () => ({ ok: status < 400, status, json: async () => ({ success: status < 400, data: { reports } }) }) as Response);
  vi.stubGlobal("fetch", fn);
  return fn;
}
const draw = (refreshKey = 0) =>
  render(<FollowUpSiteVisitReports leadId={7} refreshKey={refreshKey} theme={{}} formatDate={(d) => d.slice(0, 10)} />);
const card = () => screen.queryByTestId("followup-site-visit-report");

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("report rows", () => {
  it("omits empty fields, and leaves no empty sections", () => {
    const sections = buildReportSections({ visitDate: "2026-12-07" }, { audience: "staff" });
    expect(sections).toEqual([{ title: "Site Visit Details", rows: [{ label: "Visit date", value: "7 Dec 2026" }] }]);
  });
  it("the cp audience drops own contribution and the financial profile even if given them", () => {
    expect(JSON.stringify(buildReportSections(full(), { audience: "staff" }))).toMatch(/Own contribution.*₹17 Lakh.*763.*HDFC/);
    expect(JSON.stringify(buildReportSections(full(), { audience: "cp" }))).not.toMatch(/Own contribution|₹17|763|HDFC/);
  });
});

describe("Follow-ups card", () => {
  it.each([["no report", []], ["a draft only", [dto(1, "draft")]]])("shows nothing for %s", async (_n, reports) => {
    const fn = stub(200, reports);
    draw();
    await waitFor(() => expect(fn).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(card()).toBeNull();
  });

  it("shows the latest submitted report, with no picker when there is only one", async () => {
    stub(200, [dto(3, "draft", { projectName: "Secret draft" }), dto(1, "submitted")]);
    draw();
    expect(await screen.findByText("Skyline")).toBeInTheDocument();
    expect(screen.queryByText("Secret draft")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText(/Submitted by Sam Sales/)).toBeInTheDocument();
  });

  it("lets earlier submitted reports be viewed", async () => {
    stub(200, [dto(2, "submitted", { projectName: "Newer" }), dto(1, "submitted", { projectName: "Older", visitDate: "2026-12-01" })]);
    draw();
    expect(await screen.findByText("Newer")).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole("combobox"), "1");
    expect(screen.getByText("Older")).toBeInTheDocument();
    expect(screen.queryByText("Newer")).toBeNull();
  });

  it("stays hidden when the role has no access; a server error offers Retry", async () => {
    const denied = stub(403);
    draw();
    await waitFor(() => expect(denied).toHaveBeenCalled());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(card()).toBeNull();
    cleanup();
    stub(500);
    draw();
    expect(await screen.findByRole("alert")).toHaveTextContent("Retry");
  });

  it("re-reads when the timeline changes", async () => {
    const fn = stub(200, []);
    const view = draw(1);
    await waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
    view.rerender(<FollowUpSiteVisitReports leadId={7} refreshKey={2} theme={{}} formatDate={(d) => d} />);
    await waitFor(() => expect(fn).toHaveBeenCalledTimes(2));
  });
});

describe("CP Feedback report message", () => {
  const entry: any = {
    lead: { leadNo: "#7", name: "Ravi" },
    report: {
      reportId: 1, submittedBy: "Sam Sales", submittedAt: "2026-12-07T08:00:00Z", updatedAt: null,
      summary: [{ label: "Project", value: "Skyline" }],
      sections: [{ title: "Next Visit", rows: [{ label: "Another visit planned", value: "Yes" }] }],
    },
  };
  it("is tagged, names the lead and sender, and opens the full report on demand", async () => {
    render(<ReportMessage entry={entry} isDark={false} />);
    expect(screen.getByText("Site Visit Report")).toBeInTheDocument();
    expect(screen.getByText("#7 Ravi")).toBeInTheDocument();
    expect(screen.getByText(/Submitted by Sam Sales/)).toBeInTheDocument();
    expect(screen.queryByText("Another visit planned")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "View full report" }));
    expect(screen.getByText("Another visit planned")).toBeInTheDocument();
    expect(screen.getByText("#7 Ravi")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.queryByText("Another visit planned")).toBeNull();
  });
});
