// @vitest-environment node
//
// Pure rules behind CP Feedback, plus the separation guarantee: CP Feedback is
// its own data, and must never read follow-ups, site-visit notes, reminders or
// CP chat messages (see docs/cp-feedback/architecture.md).
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  canReadThread,
  canCreateOnLead,
  decodeCursor,
  encodeCursor,
  makeViewer,
  validateComment,
  CP_FEEDBACK_MAX_LEN,
  type ThreadAccessRow,
} from "@/lib/cpFeedback";

const ORG = "c0ffee00-0000-4000-8000-00000000000a";
const row = (over: Partial<ThreadAccessRow> = {}): ThreadAccessRow => ({
  author_user_id: 1,
  lead_assigned_to_user_id: 10,
  lead_assigned_receptionist_user_id: null,
  lead_overseeing_site_head_user_id: null,
  lead_assigned_to: "Sam",
  lead_assigned_receptionist: null,
  lead_overseeing_site_head: null,
  lead_sourcing_manager_id: null,
  cp_assigned_sourcing_manager_id: 20,
  ...over,
});
const viewer = (role: string, id: number, name = "x") => makeViewer({ role, name }, id, ORG);

describe("canReadThread", () => {
  it("org-wide roles read everything", () => {
    expect(canReadThread(viewer("admin", 99), row())).toBe(true);
    expect(canReadThread(viewer("Site Head", 99), row())).toBe(true);
  });
  it("the author always reads their own thread", () => {
    expect(canReadThread(viewer("sales manager", 1), row({ lead_assigned_to_user_id: 5 }))).toBe(true);
  });
  it("Sourcing Manager: CP-level or enquiry-level assignment only", () => {
    expect(canReadThread(viewer("sourcing_manager", 20), row())).toBe(true);
    expect(canReadThread(viewer("sourcing manager", 30), row({ lead_sourcing_manager_id: 30 }))).toBe(true);
    expect(canReadThread(viewer("sourcing manager", 31), row())).toBe(false);
  });
  it("Sales Manager: only the lead they own, ID first", () => {
    expect(canReadThread(viewer("sales manager", 10), row())).toBe(true);
    // Name match does not apply when the FK is set to someone else.
    expect(canReadThread(viewer("sales manager", 11, "Sam"), row())).toBe(false);
  });
  it("roles outside the feature read nothing", () => {
    expect(canReadThread(viewer("receptionist", 10), row())).toBe(false);
  });
});

describe("canCreateOnLead", () => {
  it("Sourcing Managers reply but never start a thread", () => {
    expect(canCreateOnLead(viewer("sourcing manager", 20), row())).toBe(false);
  });
  it("Sales Manager on their own lead, Admin on any (D1)", () => {
    expect(canCreateOnLead(viewer("sales manager", 10), row())).toBe(true);
    expect(canCreateOnLead(viewer("sales manager", 11), row())).toBe(false);
    expect(canCreateOnLead(viewer("admin", 99), row())).toBe(true);
  });
});

describe("cursor", () => {
  it("round-trips and rejects junk", () => {
    const c = { t: "2026-12-06 09:30:00.123456+00", id: "c0ffee00-0000-4000-8000-000000000001" };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
    expect(decodeCursor(null)).toBeNull();
    expect(decodeCursor("garbage")).toBe("invalid");
    expect(decodeCursor(Buffer.from('{"t":"x","id":"not-a-uuid"}').toString("base64url"))).toBe("invalid");
  });
});

describe("validateComment", () => {
  it("trims, and enforces 1..max characters", () => {
    expect(validateComment("  hi  ")).toEqual({ ok: true, value: "hi" });
    expect(validateComment("   ").ok).toBe(false);
    expect(validateComment(42).ok).toBe(false);
    expect(validateComment("x".repeat(CP_FEEDBACK_MAX_LEN)).ok).toBe(true);
    expect(validateComment("x".repeat(CP_FEEDBACK_MAX_LEN + 1)).ok).toBe(false);
  });
});

describe("separation from follow-ups and routine activity", () => {
  const root = path.resolve(__dirname, "../../../../..");
  const files = [
    "src/lib/cpFeedback.ts",
    "src/lib/cpFeedbackSync.ts",
    "src/lib/cpFeedbackReport.ts",
    "scripts/migrations/2026-12-09_cp_feedback_site_visit_report.sql",
    "src/app/api/channel-partners/[id]/feedback/route.ts",
    "src/components/cpFeedback/useCpFeedback.ts",
    ...fs.readdirSync(path.join(root, "src/app/api/cp-feedback"), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith("route.ts"))
      .map((f) => `src/app/api/cp-feedback/${f.replace(/\\/g, "/")}`),
    "scripts/migrations/2026-12-06_cp_feedback.sql",
    "scripts/migrations/2026-12-06_cp_feedback_activity.sql",
  ];
  it.each(files)("%s never touches follow-up / visit / reminder / chat tables", (f) => {
    const src = fs.readFileSync(path.join(root, f), "utf8")
      // comments may name the excluded tables to explain the exclusion
      .replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1").replace(/--.*$/gm, "");
    for (const t of ["follow_ups", "site_visits", "lead_reminders", "cp_chat_messages", "cp_visits"]) {
      expect(src).not.toMatch(new RegExp(`\\b${t}\\b`));
    }
  });
});
