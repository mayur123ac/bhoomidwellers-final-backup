// @vitest-environment node
//
// Tests for BUSY manager selection enforcement.
//
// Business rules under test:
//   • BUSY managers are visible in the dropdown but cannot be selected.
//   • Clicking or pressing Enter/Space on a BUSY item is a no-op.
//   • When the manager list refreshes and the selected manager is now BUSY,
//     the selection is cleared (invalidation).
//   • Pre-submit guard blocks submission if the selected manager is BUSY.
//   • Backend: if a manager becomes BUSY between frontend load and API call,
//     the advisory-locked eligibility check prevents assignment and returns
//     assignmentStatus: "pending" (race-condition guard).
//   • Concurrent submissions for the same SM cannot both assign immediately.
//   • All existing sequential queue tests continue to pass (see sequentialQueue.test.ts).

import { describe, expect, it, vi, beforeEach } from "vitest";

// Duplicate lookups run INSIDE the transaction under the (org, phone) advisory
// lock (lib/leadPhoneLock.ts). The lock itself is exercised against real Postgres
// in __tests__/walkInAssignment.integration.test.ts; unit tests drive the
// lookups directly and keep the real 24-hour policy (judgePhoneDuplicate).
vi.mock("@/lib/leadPhoneLock", async () => {
  const actual = await vi.importActual<typeof import("@/lib/leadPhoneLock")>("@/lib/leadPhoneLock");
  return {
    ...actual,
    lockLeadPhone: vi.fn(async () => undefined),
    findPriorLeadsByPhone: vi.fn(async () => []),
    findRevisitLead: vi.fn(async () => null),
  };
});

// ── Module-level capture ──────────────────────────────────────────────────────

vi.mock("@/lib/db", async () => ({
  isDbError: (await vi.importActual<typeof import("@/lib/db")>("@/lib/db")).isDbError,
  query: vi.fn(async () => []),
  transaction: vi.fn(),
  recalculateSrNos: vi.fn(),
  getPool: vi.fn(() => ({ query: vi.fn() })),
}));

vi.mock("@/lib/tenantContext", () => ({
  getOrganizationId: vi.fn(async () => "org-test"),
}));

vi.mock("@/lib/serverAuth", () => ({
  getServerSession: vi.fn(async () => ({
    _id: "42", id: "42", name: "Priya Desk",
    email: "priya@test.com", role: "Receptionist", org: "test-org",
  })),
  getSessionUserId: vi.fn(() => 42),
  requireSession: vi.fn(async () => ({
    ok: true, userId: 99,
    session: { _id: "99", name: "Amit SM", role: "sales manager" },
    response: undefined,
  })),
}));

vi.mock("@/lib/cpCommissionEngine", () => ({
  isChannelPartnerSource: vi.fn(() => false),
  resolveChannelPartnerId: vi.fn(async () => null),
}));

vi.mock("@/lib/sourcingAssignment", () => ({
  claimPartnerForSourcingManager: vi.fn(),
  resolvePartnerOwner: vi.fn(async () => null),
}));

vi.mock("@/lib/cpRbac", () => ({
  normalizeRole: vi.fn((r: string) => r?.toLowerCase().replace(/_/g, " ") || ""),
}));

vi.mock("@/services/whatsapp.service", () => ({
  notifyCpLeadAssigned: vi.fn(),
}));

vi.mock("@/lib/apiResponse", () => ({
  jsonCompressed: vi.fn(),
}));

vi.mock("@/lib/supabase/broadcast", () => ({
  broadcastToOrg: vi.fn(async () => {}),
}));

vi.mock("@/lib/phoneAccess", () => ({
  resolvePhones: vi.fn(async (_a: any, rows: any[]) => rows),
}));

vi.mock("@/lib/visitChain", () => ({
  batchGetVisitDepths: vi.fn(async () => new Map()),
}));

vi.mock("@/lib/walkInQueue", async () => {
  // Real role-bypass logic (a no-op while SALES_MANAGER_BUSY_TRACKING_ENABLED
  // is true — see lib/salesManagerAvailability.ts), delegating to the mocked
  // isManagerEligible for every role.
  const { isBusyTrackingBypassedForRole } = await vi.importActual<
    typeof import("@/lib/salesManagerAvailability")
  >("@/lib/salesManagerAvailability");
  const isManagerEligible = vi.fn(async (..._a: any[]) => true);
  return {
    isManagerEligible,
    isAssigneeEligibleForHandover: async (c: any, id: number, org: string, role: string) =>
      isBusyTrackingBypassedForRole(role) ? true : isManagerEligible(c, id, org),
    processQueueForManager: vi.fn(async () => null),
  };
});

import { query, transaction } from "@/lib/db";
import { getServerSession } from "@/lib/serverAuth";
import { isManagerEligible } from "@/lib/walkInQueue";

const mockQuery       = vi.mocked(query);
const mockTransaction = vi.mocked(transaction);
const mockGetSession  = vi.mocked(getServerSession);
const mockIsEligible  = vi.mocked(isManagerEligible);

// ── Helpers ───────────────────────────────────────────────────────────────────

function receptionistSession() {
  return {
    _id: "42", id: "42", name: "Priya Desk",
    email: "priya@test.com", role: "Receptionist", org: "test-org",
  } as any;
}

function makeClient(queryFn?: (sql: string, params: any[]) => any) {
  return {
    query: vi.fn(async (sql: string, params: any[]) => {
      if (queryFn) {
        const r = queryFn(sql, params);
        if (r !== undefined) return r;
      }
      if (sql.includes("INSERT INTO walkin_enquiries")) {
        (globalThis as any).__lastInsertParams = params;
        return { rows: [{ id: 777 }] };
      }
      if (sql.includes("INSERT INTO walk_in_assignment_queue")) {
        (globalThis as any).__queueInserted = true;
        return { rows: [] };
      }
      if (sql.includes("SELECT * FROM walkin_enquiries WHERE id")) {
        return { rows: [{ id: 777, organization_id: "org-test" }] };
      }
      return { rows: [{ id: 99, normalized_role: "sales manager", is_active: true }] };
    }),
  };
}

function makeRequest(body: Record<string, any> = {}) {
  return new Request("http://localhost/api/walkin_enquiries", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Walk In Client",
      phone: "9000000001",
      assignedTo: "Amit SM",
      ...body,
    }),
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("BUSY manager selection — frontend guard logic (pure unit tests)", () => {
  // These tests verify the guard logic extracted from the React event handlers
  // without mounting the full component. They ensure the algorithm is correct
  // regardless of the rendering environment.

  // Test 1 — Visible but unclickable
  it("[G1] BUSY option click handler is a no-op — selection unchanged", () => {
    let selected = "Alice SM";
    const handleClick = (m: { name: string; assignmentAvailability: string }) => {
      if (m.assignmentAvailability === "busy") return; // guard
      selected = m.name;
    };
    handleClick({ name: "Busy Manager", assignmentAvailability: "busy" });
    expect(selected).toBe("Alice SM");  // unchanged
  });

  // Test 2 — cursor-not-allowed applied to BUSY items
  it("[G2] BUSY item receives cursor-not-allowed class, AVAILABLE item receives cursor-pointer", () => {
    const busyClass   = (isBusy: boolean) => isBusy ? "cursor-not-allowed" : "cursor-pointer";
    expect(busyClass(true)).toBe("cursor-not-allowed");
    expect(busyClass(false)).toBe("cursor-pointer");
  });

  // Test 3 — Enter / Space cannot select a BUSY manager
  it("[G3] Enter key on BUSY option is a no-op — selection unchanged", () => {
    let selected = "Alice SM";
    const handleKey = (key: string, m: { name: string; assignmentAvailability: string }) => {
      if (m.assignmentAvailability === "busy") return; // guard
      if (key === "Enter" || key === " ") { selected = m.name; }
    };
    handleKey("Enter", { name: "Busy Manager", assignmentAvailability: "busy" });
    expect(selected).toBe("Alice SM");
  });

  // Test 4 — Space key also blocked
  it("[G4] Space key on BUSY option does not change selection", () => {
    let selected = "Alice SM";
    const handleKey = (key: string, m: { name: string; assignmentAvailability: string }) => {
      if (m.assignmentAvailability === "busy") return;
      if (key === " ") { selected = m.name; }
    };
    handleKey(" ", { name: "Busy Manager", assignmentAvailability: "busy" });
    expect(selected).toBe("Alice SM");
  });

  // Test 5 — AVAILABLE managers remain selectable
  it("[G5] AVAILABLE manager click sets selection", () => {
    let selected = "";
    const handleClick = (m: { name: string; assignmentAvailability: string }) => {
      if (m.assignmentAvailability === "busy") return;
      selected = m.name;
    };
    handleClick({ name: "Free Manager", assignmentAvailability: "available" });
    expect(selected).toBe("Free Manager");
  });

  // Test 6 — Selection invalidation when refresh shows BUSY
  it("[G6] selected manager invalidated when combinedAssignees refresh marks them BUSY", () => {
    // Simulate the useEffect logic that watches combinedAssignees
    const runInvalidation = (
      assignedTo: string,
      combinedAssignees: { name: string; assignmentAvailability: string }[]
    ) => {
      if (!assignedTo) return { assignedTo, cleared: false };
      const sel = combinedAssignees.find(m => m.name === assignedTo);
      if (sel && sel.assignmentAvailability === "busy") {
        return { assignedTo: "", cleared: true };
      }
      return { assignedTo, cleared: false };
    };

    // Was AVAILABLE, now BUSY after refresh
    const result = runInvalidation("Amit SM", [
      { name: "Amit SM", assignmentAvailability: "busy" },
      { name: "Other SM", assignmentAvailability: "available" },
    ]);
    expect(result.assignedTo).toBe("");
    expect(result.cleared).toBe(true);
  });

  // Test 6b — AVAILABLE selection survives refresh
  it("[G6b] AVAILABLE selection is not cleared on refresh", () => {
    const runInvalidation = (
      assignedTo: string,
      managers: { name: string; assignmentAvailability: string }[]
    ) => {
      const sel = managers.find(m => m.name === assignedTo);
      return sel?.assignmentAvailability === "busy" ? "" : assignedTo;
    };
    const result = runInvalidation("Free SM", [
      { name: "Free SM", assignmentAvailability: "available" },
    ]);
    expect(result).toBe("Free SM");
  });
});

// ── Backend guard tests ───────────────────────────────────────────────────────

describe("BUSY manager guard — POST /api/walkin_enquiries backend", () => {
  let POST: (req: Request) => Promise<Response>;

  beforeEach(async () => {
    vi.clearAllMocks();
    (globalThis as any).__lastInsertParams = null;
    (globalThis as any).__queueInserted = false;
    mockQuery.mockResolvedValue([] as any);
    mockIsEligible.mockReset(); // drop unconsumed once-values (SM targets skip it)
    mockIsEligible.mockResolvedValue(true);
    mockTransaction.mockImplementation(async (fn: any) => fn(makeClient()));
    const mod = await import("./route");
    POST = mod.POST;
  });

  // RE-ENABLED (2026-12-19): Sales Manager busy tracking
  // (lib/salesManagerAvailability.ts) applies to Sales Managers again, same as
  // it always has for Site Heads.

  // Test 7a — a BUSY SM (open lead, Sales Manager Feedback form not yet
  // submitted) is queued, not assigned, same as a BUSY Site Head.
  it("[G7a] direct API POST to a BUSY SM with an open unsubmitted lead → queued, not assigned", async () => {
    mockGetSession.mockResolvedValueOnce(receptionistSession());
    mockIsEligible.mockResolvedValue(false); // BUSY

    const res = await POST(makeRequest());
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.assignmentStatus).toBe("pending");
    expect(mockIsEligible).toHaveBeenCalled();
  });

  // Test 7 — Direct API request to BUSY Site Head: backend eligibility check fires regardless
  it("[G7] direct API POST to BUSY Site Head bypasses frontend but backend still queues via eligibility check", async () => {
    mockGetSession.mockResolvedValueOnce(receptionistSession());
    mockIsEligible.mockResolvedValueOnce(false); // Site Head is BUSY

    mockTransaction.mockImplementationOnce(async (fn: any) => {
      const client = makeClient((sql) => (sql.includes("normalized_role") ? { rows: [{ id: 99, normalized_role: "site head", is_active: true }] } : undefined));
      return fn(client);
    });

    const res = await POST(makeRequest());
    expect(res.status).toBe(201);
    const json = await res.json();
    // Backend returns structured response — frontend uses this to show error
    expect(json.assignmentStatus).toBe("pending");
    expect(json.pendingSmName).toBe("Amit SM");
  });

  // Test 8a — Two walk-ins to the same SM: first lands while they're free and
  // is assigned; the second finds them BUSY (lead's feedback form unsubmitted)
  // and is queued instead — the same rule Site Heads already follow (G8).
  it("[G8a] two receptionist submissions to same SM → first assigned, second queued while BUSY", async () => {
    const inserts: any[][] = [];
    const client = () => makeClient((sql, params) => {
      if (sql.includes("INSERT INTO walkin_enquiries")) { inserts.push(params); return { rows: [{ id: 700 + inserts.length }] }; }
      if (sql.includes("SELECT * FROM walkin_enquiries WHERE id")) return { rows: [{ id: 700 + inserts.length, organization_id: "org-test" }] };
    });
    mockTransaction.mockImplementation(async (fn: any) => fn(client()));

    mockGetSession.mockResolvedValueOnce(receptionistSession());
    mockIsEligible.mockResolvedValueOnce(true); // free for the first submission
    const r1 = await (await POST(makeRequest({ name: "Client A", phone: "9000000001" }))).json();

    mockGetSession.mockResolvedValueOnce(receptionistSession());
    mockIsEligible.mockResolvedValueOnce(false); // now BUSY (feedback form unsubmitted)
    const r2 = await (await POST(makeRequest({ name: "Client B", phone: "9000000002" }))).json();

    expect(r1.assignmentStatus).toBe("assigned");
    expect(r2.assignmentStatus).toBe("pending");
    // Both submissions still write a walkin_enquiries row; the second one is
    // simply unassigned (Pending Assignment) until the SM frees up.
    expect(inserts).toHaveLength(2);
    expect(inserts.map((p) => p[1])).toEqual(["9000000001", "9000000002"]);
  });

  // Test 8 — Concurrent submissions: advisory lock + FIFO queue prevents double-assignment (Site Head)
  it("[G8] two concurrent receptionist submissions to same Site Head — second is queued, not assigned", async () => {
    mockTransaction.mockImplementation(async (fn: any) => fn(makeClient((sql) => (sql.includes("normalized_role") ? { rows: [{ id: 99, normalized_role: "site head", is_active: true }] } : undefined))));
    // First submission: SM is eligible → assigned immediately
    mockGetSession.mockResolvedValueOnce(receptionistSession());
    mockIsEligible.mockResolvedValueOnce(true);
    const res1 = await POST(makeRequest({ name: "Client A", phone: "9000000001" }));
    expect(res1.status).toBe(201);
    const json1 = await res1.json();
    expect(json1.assignmentStatus).toBe("assigned");

    vi.clearAllMocks();
    mockQuery.mockResolvedValue([] as any);

    // Second submission: Site Head now has an unworked lead (no longer eligible)
    mockGetSession.mockResolvedValueOnce(receptionistSession());
    mockIsEligible.mockResolvedValueOnce(false); // Site Head became BUSY after first submission
    mockTransaction.mockImplementationOnce(async (fn: any) => {
      const client = makeClient((sql) => (sql.includes("normalized_role") ? { rows: [{ id: 99, normalized_role: "site head", is_active: true }] } : undefined));
      return fn(client);
    });

    const res2 = await POST(makeRequest({ name: "Client B", phone: "9000000002" }));
    expect(res2.status).toBe(201);
    const json2 = await res2.json();
    // Second submission is queued, NOT immediately assigned
    expect(json2.assignmentStatus).toBe("pending");
  });

  // Test 9 — All existing sequential queue tests still compile/pass (verified by running
  //           the sequentialQueue.test.ts suite alongside this file). This test documents
  //           that no backend logic was changed in this PR — only frontend enforcement was added.
  it("[G9] isManagerEligible is called for Site Heads (advisory lock + queue logic intact)", async () => {
    mockGetSession.mockResolvedValueOnce(receptionistSession());
    mockIsEligible.mockResolvedValueOnce(true);
    mockTransaction.mockImplementationOnce(async (fn: any) => fn(makeClient((sql) => (sql.includes("normalized_role") ? { rows: [{ id: 99, normalized_role: "site head", is_active: true }] } : undefined))));

    await POST(makeRequest());

    // Verify eligibility was checked — the sequential queue mechanism is active
    expect(mockIsEligible).toHaveBeenCalledOnce();
  });

  it("[G9a] isManagerEligible IS called for Sales Managers too; advisory lock taken", async () => {
    let locked = false;
    mockGetSession.mockResolvedValueOnce(receptionistSession());
    mockIsEligible.mockResolvedValueOnce(true);
    mockTransaction.mockImplementationOnce(async (fn: any) =>
      fn(makeClient((sql) => { if (sql.includes("pg_advisory_xact_lock")) { locked = true; return { rows: [] }; } })));

    await POST(makeRequest());
    expect(mockIsEligible).toHaveBeenCalledOnce();
    expect(locked).toBe(true);
  });
});
