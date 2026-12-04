// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";

// Mock framer-motion to avoid animation timing issues in jsdom
vi.mock("framer-motion", () => {
  const React = require("react");
  const motion = new Proxy({}, {
    get: (_target: any, prop: string) => {
      return React.forwardRef((props: any, ref: any) => {
        const { initial, animate, exit, variants, custom, whileHover, whileTap,
                transition, layout, ...rest } = props;
        return React.createElement(prop, { ...rest, ref });
      });
    },
  });
  return {
    motion,
    AnimatePresence: ({ children }: any) => children,
  };
});

// Mock fetch globally
const fetchSpy = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ success: true }))));
vi.stubGlobal("fetch", fetchSpy);

import OnboardingOverlay from "../OnboardingOverlay";

beforeEach(() => {
  localStorage.clear();
  fetchSpy.mockClear();
});
afterEach(cleanup);

describe("OnboardingOverlay", () => {
  const defaultProps = {
    userName: "Rahul Sharma",
    userRole: "Sales Manager",
    organizationName: "Bhoomi Dwellers",
    onComplete: vi.fn(),
  };

  it("renders welcome screen with user name", () => {
    render(<OnboardingOverlay {...defaultProps} />);
    expect(screen.getByText(/Welcome, Rahul/)).toBeTruthy();
  });

  it("shows organization name", () => {
    render(<OnboardingOverlay {...defaultProps} />);
    expect(screen.getByText("Bhoomi Dwellers")).toBeTruthy();
  });

  it("shows role badge", () => {
    render(<OnboardingOverlay {...defaultProps} />);
    expect(screen.getByText("Sales Manager")).toBeTruthy();
  });

  it("navigates forward with Let's Go button", () => {
    render(<OnboardingOverlay {...defaultProps} />);
    fireEvent.click(screen.getByText("Let's Go"));
    expect(screen.getByText("Your Sales Dashboard")).toBeTruthy();
  });

  it("navigates back with Back button", () => {
    render(<OnboardingOverlay {...defaultProps} />);
    fireEvent.click(screen.getByText("Let's Go"));
    expect(screen.getByText("Your Sales Dashboard")).toBeTruthy();
    fireEvent.click(screen.getByText("Back"));
    expect(screen.getByText(/Welcome, Rahul/)).toBeTruthy();
  });

  it("navigates through all steps to ready screen", () => {
    render(<OnboardingOverlay {...defaultProps} />);
    // Welcome -> step 1
    fireEvent.click(screen.getByText("Let's Go"));
    expect(screen.getByText("Your Sales Dashboard")).toBeTruthy();
    // step 1 -> step 2
    fireEvent.click(screen.getByText("Next"));
    expect(screen.getByText("Working with Leads")).toBeTruthy();
    // step 2 -> step 3
    fireEvent.click(screen.getByText("Next"));
    expect(screen.getByText("Quick Actions")).toBeTruthy();
    // step 3 -> ready
    fireEvent.click(screen.getByText("Next"));
    expect(screen.getByText("You're All Set!")).toBeTruthy();
    expect(screen.getByText("Go to Dashboard")).toBeTruthy();
  });

  it("calls onComplete and posts to API when finishing", async () => {
    const onComplete = vi.fn();
    render(<OnboardingOverlay {...defaultProps} onComplete={onComplete} />);
    // Navigate to last step
    fireEvent.click(screen.getByText("Let's Go"));
    fireEvent.click(screen.getByText("Next"));
    fireEvent.click(screen.getByText("Next"));
    fireEvent.click(screen.getByText("Next"));
    fireEvent.click(screen.getByText("Go to Dashboard"));

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith("/api/auth/onboarding-complete", { method: "POST" });
      expect(onComplete).toHaveBeenCalled();
    });
  });

  it("Skip button calls onComplete and posts to API", async () => {
    const onComplete = vi.fn();
    render(<OnboardingOverlay {...defaultProps} onComplete={onComplete} />);
    fireEvent.click(screen.getByText("Skip"));

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith("/api/auth/onboarding-complete", { method: "POST" });
      expect(onComplete).toHaveBeenCalled();
    });
  });

  it("saves current step to localStorage", () => {
    render(<OnboardingOverlay {...defaultProps} />);
    fireEvent.click(screen.getByText("Let's Go"));
    expect(localStorage.getItem("crm_onboarding_step")).toBe("1");
  });

  it("clears localStorage on completion", async () => {
    localStorage.setItem("crm_onboarding_step", "2");
    const onComplete = vi.fn();
    render(<OnboardingOverlay {...defaultProps} onComplete={onComplete} />);
    fireEvent.click(screen.getByText("Skip"));
    await waitFor(() => {
      expect(localStorage.getItem("crm_onboarding_step")).toBeNull();
    });
  });

  it("resumes from saved step on mount", () => {
    localStorage.setItem("crm_onboarding_step", "1");
    render(<OnboardingOverlay {...defaultProps} />);
    // Should show step 1 content, not welcome
    expect(screen.getByText("Your Sales Dashboard")).toBeTruthy();
  });

  it("handles keyboard ArrowRight to advance", () => {
    render(<OnboardingOverlay {...defaultProps} />);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByText("Your Sales Dashboard")).toBeTruthy();
  });

  it("handles keyboard ArrowLeft to go back", () => {
    render(<OnboardingOverlay {...defaultProps} />);
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByText("Your Sales Dashboard")).toBeTruthy();
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByText(/Welcome, Rahul/)).toBeTruthy();
  });

  it("handles keyboard Escape to skip", async () => {
    const onComplete = vi.fn();
    render(<OnboardingOverlay {...defaultProps} onComplete={onComplete} />);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(onComplete).toHaveBeenCalled();
    });
  });

  it("step indicator dots match total step count (5 for sales manager)", () => {
    render(<OnboardingOverlay {...defaultProps} />);
    // welcome + 3 role steps + ready = 5
    const dots = screen.getAllByRole("tab");
    expect(dots.length).toBe(5);
  });

  it("clicking a step indicator dot navigates to that step", () => {
    render(<OnboardingOverlay {...defaultProps} />);
    const dots = screen.getAllByRole("tab");
    fireEvent.click(dots[2]); // step 2 (1-indexed role step)
    expect(screen.getByText("Working with Leads")).toBeTruthy();
  });

  it("renders with admin role content", () => {
    render(<OnboardingOverlay {...defaultProps} userRole="Admin" />);
    fireEvent.click(screen.getByText("Let's Go"));
    expect(screen.getByText("Admin Dashboard")).toBeTruthy();
  });

  it("renders with unknown role (uses default content)", () => {
    render(<OnboardingOverlay {...defaultProps} userRole="Unknown" />);
    fireEvent.click(screen.getByText("Let's Go"));
    expect(screen.getByText("Your Dashboard")).toBeTruthy();
  });

  it("has accessible dialog role", () => {
    render(<OnboardingOverlay {...defaultProps} />);
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("works without organizationName", () => {
    render(<OnboardingOverlay {...defaultProps} organizationName={undefined} />);
    expect(screen.getByText(/Welcome, Rahul/)).toBeTruthy();
    // Should not crash, org name simply not shown
    expect(screen.queryByText("Bhoomi Dwellers")).toBeNull();
  });
});
