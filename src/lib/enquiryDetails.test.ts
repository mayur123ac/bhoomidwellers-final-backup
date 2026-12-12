// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  parseLeadBudget, composeLeadBudget, leadEnquiryValues, normalizeEnquiryCorrections, enquiryLeadColumns,
  displayEnquiryValue, sameEnquiryValue, emptyBudget, auditText, CONFIG_OPTIONS,
} from "./enquiryDetails";
import { formatBudget } from "./formatBudget";

describe("budget: stored string ⇄ min / max", () => {
  it.each([
    ["40 LAKH", { min: { amount: 40, unit: "lakh" }, max: { amount: null, unit: "lakh" } }],
    ["40 LAKH - 1 CRORE", { min: { amount: 40, unit: "lakh" }, max: { amount: 1, unit: "crore" } }],
    ["1.5 CRORE", { min: { amount: 1.5, unit: "crore" }, max: { amount: null, unit: "lakh" } }],
    ["60 Lakh - 80 Lakh", { min: { amount: 60, unit: "lakh" }, max: { amount: 80, unit: "lakh" } }],
  ])("%s", (raw, b) => {
    const p = parseLeadBudget(raw);
    expect(p.parsed).toBe(true);
    expect(p.budget).toEqual({ notDisclosed: false, ...b });
  });

  it("Not Disclosed (either casing) is its own state, not empty", () => {
    for (const s of ["Not Disclosed", "NOT DISCLOSED"]) expect(parseLeadBudget(s).budget.notDisclosed).toBe(true);
    expect(parseLeadBudget("Pending").budget).toEqual(emptyBudget());
    expect(parseLeadBudget(null).budget).toEqual(emptyBudget());
  });

  it("legacy free text is reported unparsed, never guessed", () => {
    expect(parseLeadBudget("approx 50-60L flexible")).toMatchObject({ parsed: false, raw: "approx 50-60L flexible" });
  });

  it("composes exactly what the walk-in form stores, and formatBudget still reads it", () => {
    expect(composeLeadBudget({ notDisclosed: false, min: { amount: 40, unit: "lakh" }, max: { amount: 1, unit: "crore" } })).toBe("40 LAKH - 1 CRORE");
    expect(composeLeadBudget({ notDisclosed: false, min: { amount: 40, unit: "lakh" }, max: { amount: 40, unit: "lakh" } })).toBe("40 LAKH");
    expect(composeLeadBudget({ ...emptyBudget(), notDisclosed: true })).toBe("Not Disclosed");
    expect(composeLeadBudget(emptyBudget())).toBe("Pending");
    expect(formatBudget("40 LAKH - 1 CRORE", null)).toBe("₹40 Lakh - ₹1 Crore");
  });

  it("round-trips", () => {
    for (const s of ["40 LAKH", "40 LAKH - 1 CRORE", "1.25 CRORE - 2 CRORE"]) expect(composeLeadBudget(parseLeadBudget(s).budget)).toBe(s);
  });
});

describe("lead row → form values", () => {
  it("walk-in placeholders read as empty", () => {
    const v = leadEnquiryValues({ name: " Asha ", email: "N/A", address: "N/A", occupation: "N/A", budget: "Pending",
      configuration: "N/A", purpose: "N/A", loan_planned: "Pending", pin_code: null, city: "Pune", preferred_location: "" });
    expect(v).toEqual({ name: "Asha", email: "", address: "", pinCode: "", city: "Pune", occupation: "", budget: emptyBudget(),
      configuration: "", preferredLocation: "", purpose: "", loanPlanned: "" });
  });
  it("Not provided vs Not disclosed", () => {
    expect(displayEnquiryValue("budget", emptyBudget())).toBe("Not provided");
    expect(displayEnquiryValue("budget", { ...emptyBudget(), notDisclosed: true })).toBe("Not disclosed");
    expect(displayEnquiryValue("city", "")).toBe("Not provided");
  });
});

describe("normalizeEnquiryCorrections", () => {
  const ok = (raw: unknown) => {
    const r = normalizeEnquiryCorrections(raw);
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    return r.value;
  };
  const bad = (raw: unknown) => {
    const r = normalizeEnquiryCorrections(raw);
    if (r.ok) throw new Error("expected errors");
    return r.errors;
  };

  it("drops no-ops and keeps real changes", () => {
    expect(ok({ city: { from: "Pune", to: " Pune " }, email: { from: "", to: "a@b.in" } })).toEqual({ email: { from: "", to: "a@b.in" } });
    expect(ok(undefined)).toEqual({});
  });

  it("max must be at least min, compared across units", () => {
    const e = bad({ budget: { from: emptyBudget(), to: { notDisclosed: false, min: { amount: 2, unit: "crore" }, max: { amount: 90, unit: "lakh" } } } });
    expect(e["enquiry.budget.max"]).toMatch(/at least the minimum/);
    expect(ok({ budget: { from: emptyBudget(), to: { notDisclosed: false, min: { amount: 90, unit: "lakh" }, max: { amount: 1, unit: "crore" } } } }).budget)
      .toBeTruthy();
  });

  it("budget amounts: positive, ≤ 999, two decimals", () => {
    const b = (amount: unknown) => ({ budget: { from: emptyBudget(), to: { notDisclosed: false, min: { amount, unit: "lakh" }, max: { amount: null, unit: "lakh" } } } });
    expect(bad(b(0))["enquiry.budget.min"]).toBeTruthy();
    expect(bad(b(1000))["enquiry.budget.min"]).toBeTruthy();
    expect(bad(b(1.234))["enquiry.budget.min"]).toBeTruthy();
    expect(ok(b(1.25)).budget).toBeTruthy();
  });

  it("Not Disclosed clears any amounts", () => {
    const v = ok({ budget: { from: emptyBudget(), to: { notDisclosed: true, min: { amount: 50, unit: "lakh" } } } });
    expect(v.budget!.to).toEqual({ ...emptyBudget(), notDisclosed: true });
  });

  it("choices follow the walk-in form's lists", () => {
    expect(bad({ occupation: { from: "", to: "Astronaut" } })["enquiry.occupation"]).toBe("Invalid choice.");
    expect(bad({ loanPlanned: { from: "", to: "Maybe" } })["enquiry.loanPlanned"]).toBe("Invalid choice.");
    expect(bad({ configuration: { from: "", to: "9 BHK" } })["enquiry.configuration"]).toBe("Invalid choice.");
    expect(ok({ configuration: { from: "", to: CONFIG_OPTIONS[4] } }).configuration!.to).toBe("2 BHK");
  });

  it("rejects fields that are not correctable here (phone, source, assignee)", () => {
    for (const k of ["phone", "alt_phone", "source", "assigned_to", "cp_phone", "organization_id"]) {
      expect(bad({ [k]: { from: "", to: "x" } })[`enquiry.${k}`]).toMatch(/cannot be corrected/);
    }
  });

  it("text rules: name required, email shape, 6-digit PIN, length limits", () => {
    expect(bad({ name: { from: "A", to: "  " } })["enquiry.name"]).toBeTruthy();
    expect(bad({ email: { from: "", to: "nope" } })["enquiry.email"]).toBeTruthy();
    expect(bad({ pinCode: { from: "", to: "41104" } })["enquiry.pinCode"]).toBeTruthy();
    expect(bad({ address: { from: "", to: "x".repeat(501) } })["enquiry.address"]).toBeTruthy();
    expect(bad({ city: { from: "", to: 42 } })["enquiry.city"]).toBe("Must be text.");
  });

  it("malformed payloads", () => {
    expect(bad([])).toHaveProperty("enquiry");
    expect(bad({ city: "Pune" })["enquiry.city"]).toBe("Invalid correction.");
  });
});

describe("lead columns written for a correction", () => {
  it("uses the walk-in POST's stored formats (N/A, Pending, NULL)", () => {
    expect(enquiryLeadColumns({
      email: { from: "a@b.in", to: "" }, occupation: { from: "Salaried", to: "" }, loanPlanned: { from: "Yes", to: "" },
      city: { from: "Pune", to: "" }, budget: { from: emptyBudget(), to: { notDisclosed: false, min: { amount: 40, unit: "lakh" }, max: { amount: 1, unit: "crore" } } },
      name: { from: "A", to: "Asha P" },
    })).toEqual({
      email: "N/A", occupation: "N/A", loan_planned: "Pending", city: null, budget: "40 LAKH - 1 CRORE", budget_unit: null, name: "Asha P",
    });
  });
  it("never writes sales_budget or any report-owned column", () => {
    const cols = Object.keys(enquiryLeadColumns({ budget: { from: emptyBudget(), to: { ...emptyBudget(), notDisclosed: true } }, purpose: { from: "", to: "Investment" }, loanPlanned: { from: "", to: "No" }, configuration: { from: "", to: "3 BHK" } }));
    for (const c of ["sales_budget", "use_type", "loan_planned_confirmed", "property_type", "phone", "source"]) expect(cols).not.toContain(c);
  });
  it("audit text", () => {
    expect(auditText("budget", emptyBudget())).toBeNull();
    expect(auditText("budget", { ...emptyBudget(), notDisclosed: true })).toBe("Not Disclosed");
    expect(auditText("city", " ")).toBeNull();
  });
  it("sameEnquiryValue: budgets compare by meaning", () => {
    expect(sameEnquiryValue("budget", parseLeadBudget("40 LAKH").budget, { notDisclosed: false, min: { amount: 40, unit: "lakh" }, max: { amount: 40, unit: "lakh" } })).toBe(true);
  });
});
