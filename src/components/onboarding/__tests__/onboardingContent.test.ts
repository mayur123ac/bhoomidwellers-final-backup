// @vitest-environment node
import { describe, it, expect } from "vitest";
import { getOnboardingConfig, sharedSteps } from "../onboardingContent";

describe("onboardingContent", () => {
  const knownRoles = [
    "receptionist",
    "sales manager",
    "site head",
    "admin",
    "caller",
    "sourcing manager",
    "hr",
  ];

  it("returns config for every known role", () => {
    for (const role of knownRoles) {
      const config = getOnboardingConfig(role);
      expect(config.welcomeSubtitle).toBeTruthy();
      expect(config.steps.length).toBe(3);
      for (const step of config.steps) {
        expect(step.title).toBeTruthy();
        expect(step.subtitle).toBeTruthy();
        expect(step.points.length).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it("normalizes underscored and uppercased roles", () => {
    expect(getOnboardingConfig("Sales_Manager")).toEqual(getOnboardingConfig("sales manager"));
    expect(getOnboardingConfig("SITE HEAD")).toEqual(getOnboardingConfig("site head"));
    expect(getOnboardingConfig("  Admin  ")).toEqual(getOnboardingConfig("admin"));
  });

  it("returns default config for unknown roles", () => {
    const config = getOnboardingConfig("unknown_role");
    expect(config.welcomeSubtitle).toBeTruthy();
    expect(config.steps.length).toBe(3);
  });

  it("sharedSteps has welcome and ready", () => {
    expect(sharedSteps.welcome.title).toContain("Welcome");
    expect(sharedSteps.ready.title).toContain("All Set");
    expect(sharedSteps.ready.points.length).toBe(3);
  });

  it("each role config has distinct content (not sharing references)", () => {
    const admin = getOnboardingConfig("admin");
    const sales = getOnboardingConfig("sales manager");
    expect(admin.welcomeSubtitle).not.toBe(sales.welcomeSubtitle);
    expect(admin.steps[0].title).not.toBe(sales.steps[0].title);
  });
});
