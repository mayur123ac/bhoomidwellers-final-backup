// Duplicate-conflict and retry experience in the walk-in enquiry form.
import { describe, expect, it, vi, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import EnquirySubmitNotice, { formatLeadCreatedAt } from "./EnquirySubmitNotice";
import {
  buildDuplicateLeadBody,
  buildLockTimeoutBody,
  interpretEnquirySubmitError,
} from "@/lib/enquirySubmitOutcome";

const existing = { id: 812, created_at: "2026-12-08T04:30:00Z", sr_no: 640, assigned_to: "Sam Sales" };
const dup = (role: string) =>
  interpretEnquirySubmitError(409, buildDuplicateLeadBody({
    reason: "within_24h", message: "A lead with this phone number was already created today.", existing, sessionRole: role,
  }));

afterEach(() => vi.useRealTimers());

describe("EnquirySubmitNotice — duplicate", () => {
  it("shows what already exists and opens it by id", () => {
    const onOpenLead = vi.fn();
    render(<EnquirySubmitNotice outcome={dup("receptionist")} onOpenLead={onOpenLead} />);
    expect(screen.getByRole("alert")).toHaveAttribute("data-kind", "duplicate");
    expect(screen.getByText("A lead with this phone number was already created today.")).toBeInTheDocument();
    const details = screen.getByTestId("duplicate-lead-details").textContent!;
    expect(details).toContain("Lead #640");
    expect(details).toContain("8 Dec 2026");       // IST date
    expect(details).toContain("assigned to Sam Sales");
    fireEvent.click(screen.getByRole("button", { name: "Open existing lead" }));
    expect(onOpenLead).toHaveBeenCalledWith(812);
  });

  it("role without org-wide lead access: message only, no details, no open button", () => {
    render(<EnquirySubmitNotice outcome={dup("sourcing manager")} onOpenLead={vi.fn()} />);
    expect(screen.queryByTestId("duplicate-lead-details")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open existing lead" })).toBeNull();
  });

  it("dismiss calls back", () => {
    const onDismiss = vi.fn();
    render(<EnquirySubmitNotice outcome={dup("admin")} onDismiss={onDismiss} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("formats created time in IST", () => {
    expect(formatLeadCreatedAt("2026-12-08T04:30:00Z")).toMatch(/10:00\s?am/i); // 04:30Z = 10:00 IST
    expect(formatLeadCreatedAt(null)).toBeNull();
    expect(formatLeadCreatedAt("garbage")).toBeNull();
  });
});

describe("EnquirySubmitNotice — lock timeout / retry", () => {
  it("says nothing was saved, enables Try again after Retry-After", () => {
    vi.useFakeTimers();
    const onRetry = vi.fn();
    const outcome = interpretEnquirySubmitError(503, buildLockTimeoutBody(), "2");
    render(<EnquirySubmitNotice outcome={outcome} onRetry={onRetry} />);
    expect(screen.getByRole("alert")).toHaveAttribute("data-kind", "retry");
    expect(screen.getByText(/still being processed/)).toBeInTheDocument();
    expect(screen.getByText(/not saved/)).toBeInTheDocument();
    const btn = screen.getByRole("button", { name: "Try again" });
    expect(btn).toBeDisabled();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(btn).toBeDisabled();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(btn).toBeEnabled();
    fireEvent.click(btn);
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("generic error has no action buttons besides dismiss", () => {
    render(<EnquirySubmitNotice outcome={{ kind: "error", message: "The enquiry could not be saved." }} onRetry={vi.fn()} onOpenLead={vi.fn()} />);
    expect(screen.getByRole("alert")).toHaveAttribute("data-kind", "error");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open existing lead" })).toBeNull();
  });
});
