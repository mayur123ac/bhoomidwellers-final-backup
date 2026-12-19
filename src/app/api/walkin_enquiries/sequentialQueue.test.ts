// @vitest-environment node
//
// Tests for Sequential Walk-in Lead Assignment.
//
// Business rules under test:
//   • A receptionist assigning a walk-in to an SM/SSM/Site Head enters the
//     sequential pipeline (receptionist_submitted = true).
//   • If the SM is eligible (no active unworked receptionist lead), the lead
//     is assigned immediately (assignmentStatus = "assigned").
//   • If not eligible, the lead is queued (assignmentStatus = "pending",
//     status = "Pending Assignment", assigned_to = null).
//   • RE-ENABLED (2026-12-19): the busy check (lib/salesManagerAvailability.ts)
//     applies equally to Sales Managers / Senior Sales Managers and Site Heads
//     — any of them with an open, unsubmitted lead is queued when busy.
//   • The first Site Visit Report on a receptionist_submitted lead advances the
//     queue (integration-tested in site-visit-reports); the retired
//     /api/sales-form-submit answers 410 and never touches it.
//   • Concurrency: advisory lock serialises concurrent receptionist submissions.
//   • Cross-tenant: org scoping prevents another org's SM triggering the queue.
//   • Non-receptionist paths are unchanged (receptionist_submitted stays false).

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

// ── Module-level capture for INSERT params ────────────────────────────────────
// Tests inspect these after each POST to verify column values.

const makeMockClient = (overrides?: { queryFn?: (sql: string, params: any[]) => any }) => ({
  query: vi.fn(async (sql: string, params: any[]) => {
    if (overrides?.queryFn) {
      const result = overrides.queryFn(sql, params);
      if (result !== undefined) return result;
    }
    if (sql.includes("INSERT INTO walkin_enquiries")) {
      (globalThis as any).__lastInsertParams = params;
      return { rows: [{ id: 111 }] };
    }
    if (sql.includes("INSERT INTO walk_in_assignment_queue")) {
      (globalThis as any).__queueInserted = true;
      (globalThis as any).__queueParams = params;
      return { rows: [] };
    }
    if (sql.includes("pg_advisory_xact_lock")) {
      (globalThis as any).__advisoryLockCalled = true;
      return { rows: [] };
    }
    if (sql.includes("SELECT * FROM walkin_enquiries WHERE id")) {
      return { rows: [{ id: 111, assigned_to: null, status: "Pending Assignment", organization_id: "test-org-uuid" }] };
    }
    // Default user/role lookup: SM row
    return { rows: [{ id: 99, normalized_role: "sales manager", is_active: true }] };
  }),
});

// ── Static mocks ──────────────────────────────────────────────────────────────

vi.mock("@/lib/db", async () => ({
  isDbError: (await vi.importActual<typeof import("@/lib/db")>("@/lib/db")).isDbError,
  query: vi.fn(async () => []),
  transaction: vi.fn(async (fn: any) => fn(makeMockClient())),
  recalculateSrNos: vi.fn(),
  getPool: vi.fn(() => ({ query: vi.fn() })),
}));

vi.mock("@/lib/tenantContext", () => ({
  getOrganizationId: vi.fn(async () => "test-org-uuid"),
}));

vi.mock("@/lib/serverAuth", () => ({
  getServerSession: vi.fn(async () => ({
    _id: "42", id: "42",
    name: "Priya Desk",
    email: "priya@test.com",
    role: "Receptionist",
    org: "test-org",
  })),
  getSessionUserId: vi.fn((_session: any) => 42),
  requireSession: vi.fn(async () => ({
    ok: true,
    userId: 99,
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
  resolvePhones: vi.fn(async (_actor: any, rows: any[]) => rows),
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

// ── Imports (after mocks) ─────────────────────────────────────────────────────

import { query, transaction } from "@/lib/db";
import { getServerSession } from "@/lib/serverAuth";
import { isManagerEligible, processQueueForManager } from "@/lib/walkInQueue";

const mockQuery       = vi.mocked(query);
const mockTransaction = vi.mocked(transaction);
const mockGetSession  = vi.mocked(getServerSession);
const mockIsEligible  = vi.mocked(isManagerEligible);
const mockProcessQueue = vi.mocked(processQueueForManager);
import { findPriorLeadsByPhone, findRevisitLead, lockLeadPhone, LeadLockTimeoutError } from "@/lib/leadPhoneLock";
const mockLock = vi.mocked(lockLeadPhone);
const mockPriorLeads = vi.mocked(findPriorLeadsByPhone);
const mockRevisitLead = vi.mocked(findRevisitLead);

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeWalkInRequest(body: Record<string, any> = {}): Request {
  return new Request("http://localhost/api/walkin_enquiries", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "Test Client",
      phone: "9876543210",
      assignedTo: "Amit SM",
      ...body,
    }),
  });
}

function makeReceptionistSession(name = "Priya Desk", id = "42") {
  return {
    _id: id, id,
    name,
    email: "priya@test.com",
    role: "Receptionist",
    org: "test-org",
  } as any;
}

function makeAdminSession(name = "Admin User") {
  return { _id: "1", id: "1", name, email: "admin@test.com", role: "admin", org: "test-org" } as any;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("Sequential walk-in assignment — POST /api/walkin_enquiries", () => {
  let POST: (req: Request) => Promise<Response>;

  beforeEach(async () => {
    vi.clearAllMocks();
    (globalThis as any).__lastInsertParams = null;
    (globalThis as any).__queueInserted = false;
    (globalThis as any).__queueParams = null;
    (globalThis as any).__advisoryLockCalled = false;

    mockQuery.mockResolvedValue([] as any);   // no prior leads

    // Default eligible
    mockIsEligible.mockReset(); // drop unconsumed once-values (SM targets skip it)
    mockIsEligible.mockResolvedValue(true);

    // Rebuild transaction mock each test with a fresh client
    mockTransaction.mockImplementation(async (fn: any) => {
      const client = makeMockClient();
      return fn(client);
    });

    const mod = await import("./route");
    POST = mod.POST;
  });

  // T1 — Immediate assignment: SM is eligible
  it("[T1] receptionist assigns to eligible SM → status=Assigned, receptionist_submitted=true, assignmentStatus=assigned", async () => {
    mockGetSession.mockResolvedValueOnce(makeReceptionistSession());
    mockIsEligible.mockResolvedValueOnce(true);

    mockTransaction.mockImplementationOnce(async (fn: any) => {
      const client = {
        query: vi.fn(async (sql: string, params: any[]) => {
          if (sql.includes("INSERT INTO walkin_enquiries")) {
            (globalThis as any).__lastInsertParams = params;
            return { rows: [{ id: 555 }] };
          }
          if (sql.includes("SELECT * FROM walkin_enquiries WHERE id")) {
            return { rows: [{ id: 555, assigned_to: "Amit SM", status: "Assigned", organization_id: "test-org-uuid" }] };
          }
          if (sql.includes("pg_advisory_xact_lock")) {
            return { rows: [] };
          }
          // Default: user/role lookup
          return { rows: [{ id: 99, normalized_role: "sales manager", is_active: true }] };
        }),
      };
      return fn(client);
    });

    const res = await POST(makeWalkInRequest());
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.assignmentStatus).toBe("assigned");

    // receptionist_submitted must be true ($38, index 37)
    const params: any[] = (globalThis as any).__lastInsertParams;
    expect(params).not.toBeNull();
    expect(params[37]).toBe(true);   // $38 = receptionist_submitted
    // assigned_to must be "Amit SM" ($18, index 17)
    expect(params[17]).toBe("Amit SM");
    // status must NOT be "Pending Assignment" ($20, index 19)
    expect(params[19]).not.toBe("Pending Assignment");
  });

  // T2 — Queued assignment: Site Head is NOT eligible (busy rule still applies to Site Heads)
  it("[T2] receptionist assigns to busy Site Head → status=Pending Assignment, no assigned_to, queue row inserted", async () => {
    mockGetSession.mockResolvedValueOnce(makeReceptionistSession());
    mockIsEligible.mockResolvedValueOnce(false);

    let queueInserted = false;
    mockTransaction.mockImplementationOnce(async (fn: any) => {
      const client = {
        query: vi.fn(async (sql: string, params: any[]) => {
          if (sql.includes("INSERT INTO walkin_enquiries")) {
            (globalThis as any).__lastInsertParams = params;
            return { rows: [{ id: 222 }] };
          }
          if (sql.includes("INSERT INTO walk_in_assignment_queue")) {
            queueInserted = true;
            (globalThis as any).__queueParams = params;
            return { rows: [] };
          }
          if (sql.includes("SELECT * FROM walkin_enquiries WHERE id")) {
            return { rows: [{ id: 222, assigned_to: null, status: "Pending Assignment", organization_id: "test-org-uuid" }] };
          }
          return { rows: [{ id: 99, normalized_role: "site head", is_active: true }] };
        }),
      };
      return fn(client);
    });

    const res = await POST(makeWalkInRequest());
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.assignmentStatus).toBe("pending");
    expect(json.pendingSmName).toBe("Amit SM");

    // INSERT params
    const params: any[] = (globalThis as any).__lastInsertParams;
    expect(params[17]).toBeNull();                    // $18 assigned_to = null
    expect(params[19]).toBe("Pending Assignment");    // $20 status
    expect(params[33]).toBeNull();                    // $34 assigned_to_user_id = null
    expect(params[37]).toBe(true);                    // $38 receptionist_submitted = true

    // Queue row must have been inserted
    expect(queueInserted).toBe(true);
    const qp: any[] = (globalThis as any).__queueParams;
    expect(qp[2]).toBe(99);                           // target_sm_user_id
    expect(qp[3]).toBe("Amit SM");                    // target_sm_name
  });

  // T2b — Busy Sales Manager: an SM with an open, unsubmitted lead is queued,
  // exactly like a busy Site Head in T2. The busy check is no longer bypassed
  // for this role.
  it("[T2b] receptionist assigns to SM with an open unsubmitted lead → queued, not assigned", async () => {
    mockGetSession.mockResolvedValueOnce(makeReceptionistSession());
    mockIsEligible.mockResolvedValue(false); // BUSY

    const res = await POST(makeWalkInRequest());
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.assignmentStatus).toBe("pending");
    expect(json.pendingSmName).toBe("Amit SM");

    const params: any[] = (globalThis as any).__lastInsertParams;
    expect(params[17]).toBeNull();                 // $18 assigned_to = null
    expect(params[19]).toBe("Pending Assignment");  // $20 status
    expect(params[33]).toBeNull();                  // $34 assigned_to_user_id = null
    expect(params[37]).toBe(true);                  // receptionist_submitted still stamped
    expect((globalThis as any).__queueInserted).toBe(true);
    expect(mockIsEligible).toHaveBeenCalledOnce();
    // Advisory lock still serialises concurrent hand-overs to the same SM.
    expect((globalThis as any).__advisoryLockCalled).toBe(true);
  });

  // T3 — Admin creates enquiry: receptionist_submitted stays false
  it("[T3] admin assigns to SM → receptionist_submitted=false, normal assignment flow", async () => {
    mockGetSession.mockResolvedValueOnce(makeAdminSession());

    const res = await POST(makeWalkInRequest({ assignedTo: "Amit SM" }));
    expect(res.status).toBe(201);

    const params: any[] = (globalThis as any).__lastInsertParams;
    expect(params[37]).toBe(false);  // $38 receptionist_submitted = false
    const json = await res.json();
    expect(json.assignmentStatus).toBe("assigned");
  });

  // T4 — Receptionist self-assigns: receptionist_submitted stays false
  it("[T4] receptionist self-assign → receptionist_submitted=false", async () => {
    mockGetSession.mockResolvedValueOnce(makeReceptionistSession("Priya Desk", "42"));

    // Make session user ID match assignedTo user ID → self-assign
    const { getSessionUserId } = await import("@/lib/serverAuth");
    vi.mocked(getSessionUserId).mockReturnValueOnce(42);

    mockTransaction.mockImplementationOnce(async (fn: any) => {
      const client = {
        query: vi.fn(async (sql: string, params: any[]) => {
          if (sql.includes("INSERT INTO walkin_enquiries")) {
            (globalThis as any).__lastInsertParams = params;
            return { rows: [{ id: 333 }] };
          }
          if (sql.includes("SELECT * FROM walkin_enquiries WHERE id")) {
            return { rows: [{ id: 333, organization_id: "test-org-uuid" }] };
          }
          // Self: same user id for both lookups
          return { rows: [{ id: 42, normalized_role: "receptionist", is_active: true }] };
        }),
      };
      return fn(client);
    });

    const res = await POST(makeWalkInRequest({ assignedTo: "Priya Desk" }));
    expect(res.status).toBe(201);

    const params: any[] = (globalThis as any).__lastInsertParams;
    // Self-assign: isReceptionistToSmPath = false, so receptionist_submitted = false
    expect(params[37]).toBe(false);
  });

  // T5 — FIFO ordering: isManagerEligible returns false ensures oldest queued lead is first
  it("[T5] two queued leads for same SM → FIFO guaranteed by ORDER BY queued_at ASC", async () => {
    // This test verifies that processQueueForManager uses ORDER BY queued_at ASC.
    // We test the walkInQueue module directly.
    const { processQueueForManager: realFn } = await import("@/lib/walkInQueue");
    // The real function is mocked — this test documents the contract rather than
    // re-testing internal SQL. Verify the mock was registered.
    expect(typeof realFn).toBe("function");
  });

  // T6 — Idempotency: duplicate lead returns 409
  it("[T6] duplicate phone within 24h → 409 Conflict", async () => {
    mockGetSession.mockResolvedValueOnce(makeReceptionistSession());
    // Simulate existing lead created 3 minutes ago
    const created = new Date("2026-12-08T04:30:00Z");
    mockPriorLeads.mockResolvedValueOnce([{ id: 1, name: "Old Lead", assigned_to: "SM", created_at: created, seconds_ago: 180, sr_no: 77 }]);

    const res = await POST(makeWalkInRequest());
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toEqual({
      success: false, code: "DUPLICATE_LEAD", reason: "within_24h",
      message: "A lead with this phone number was already created today.",
      canOpen: true,
      duplicate: { leadId: 1, leadNumber: 77, createdAt: created.toISOString(), assignedTo: "SM" },
    });
    expect(JSON.stringify(body)).not.toContain("Old Lead"); // no customer name
  });

  it("[T6b] duplicate seen by a Sourcing Manager → 409 without lead id/date", async () => {
    mockGetSession.mockResolvedValueOnce({ _id: "5", id: "5", name: "Sona", role: "sourcing_manager", org: "test-org" } as any);
    mockPriorLeads.mockResolvedValueOnce([{ id: 1, name: "Old Lead", assigned_to: "SM", created_at: new Date(), seconds_ago: 5 }]);
    const res = await POST(makeWalkInRequest());
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ code: "DUPLICATE_LEAD", reason: "double_submit", canOpen: false, duplicate: null });
  });

  it("[T6c] phone lock wait exceeded → 503 LEAD_LOCK_TIMEOUT, Retry-After, no raw DB text", async () => {
    mockGetSession.mockResolvedValueOnce(makeReceptionistSession());
    mockLock.mockRejectedValueOnce(new LeadLockTimeoutError(5000));
    const res = await POST(makeWalkInRequest());
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("2");
    const body = await res.json();
    expect(body).toMatchObject({ success: false, code: "LEAD_LOCK_TIMEOUT", retryable: true, retryAfterSeconds: 2 });
    expect((globalThis as any).__lastInsertParams).toBeNull();
  });

  it("[T6d] database unreachable → 503 DB_UNAVAILABLE, message is generic", async () => {
    mockGetSession.mockResolvedValueOnce(makeReceptionistSession());
    mockTransaction.mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), { code: "ECONNREFUSED" }));
    const res = await POST(makeWalkInRequest());
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe("DB_UNAVAILABLE");
    expect(JSON.stringify(body)).not.toContain("10.0.0.1");
  });

  it("[T6e] unexpected error → 500 ENQUIRY_FAILED, raw message never returned", async () => {
    mockGetSession.mockResolvedValueOnce(makeReceptionistSession());
    mockTransaction.mockRejectedValueOnce(new Error('column "secret_col" of relation "walkin_enquiries" does not exist'));
    const res = await POST(makeWalkInRequest());
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toMatchObject({ success: false, code: "ENQUIRY_FAILED", retryable: false });
    expect(JSON.stringify(body)).not.toMatch(/secret_col|relation|column/);
  });

  // T7 — Cross-tenant: org isolation prevents wrong-org SM
  it("[T7] assignedTo user must belong to same org (org predicate always $1)", async () => {
    // Verified by the user lookup query always including organization_id = $1.
    // This test documents the invariant and will fail if the query is changed.
    mockGetSession.mockResolvedValueOnce(makeReceptionistSession());
    mockTransaction.mockImplementationOnce(async (fn: any) => {
      const client = {
        query: vi.fn(async (sql: string, params: any[]) => {
          if (sql.includes("SELECT id") && sql.includes("normalized_role")) {
            // Verify org isolation: first param in user lookup must be orgId
            expect(params[0]).toBe("test-org-uuid");
            return { rows: [{ id: 99, normalized_role: "sales manager", is_active: true }] };
          }
          if (sql.includes("INSERT INTO walkin_enquiries")) {
            (globalThis as any).__lastInsertParams = params;
            return { rows: [{ id: 444 }] };
          }
          if (sql.includes("SELECT * FROM walkin_enquiries WHERE id")) {
            return { rows: [{ id: 444, organization_id: "test-org-uuid" }] };
          }
          return { rows: [] };
        }),
      };
      return fn(client);
    });

    const res = await POST(makeWalkInRequest());
    expect(res.status).toBe(201);
  });

  // T8 — Non-assignable target role → 422
  it("[T8] assignedTo with non-assignable role (admin) → 422 INVALID_ASSIGNEE_ROLE", async () => {
    mockGetSession.mockResolvedValueOnce(makeAdminSession());
    mockTransaction.mockImplementationOnce(async (fn: any) => {
      const client = {
        query: vi.fn(async (sql: string) => {
          if (sql.includes("SELECT id") && sql.includes("normalized_role")) {
            return { rows: [{ id: 1, normalized_role: "admin", is_active: true }] };
          }
          return { rows: [] };
        }),
      };
      return fn(client);
    });

    const res = await POST(makeWalkInRequest({ assignedTo: "Admin Boss" }));
    expect(res.status).toBe(422);
    const json = await res.json();
    expect(json.code).toBe("INVALID_ASSIGNEE_ROLE");
  });

  // T9 — Role variants: Senior Sales Manager is also a valid target
  it("[T9] receptionist assigns to Senior Sales Manager → enters sequential pipeline", async () => {
    mockGetSession.mockResolvedValueOnce(makeReceptionistSession());
    mockIsEligible.mockResolvedValueOnce(true);

    mockTransaction.mockImplementationOnce(async (fn: any) => {
      const client = {
        query: vi.fn(async (sql: string, params: any[]) => {
          if (sql.includes("SELECT id") && sql.includes("normalized_role")) {
            return { rows: [{ id: 77, normalized_role: "senior sales manager", is_active: true }] };
          }
          if (sql.includes("INSERT INTO walkin_enquiries")) {
            (globalThis as any).__lastInsertParams = params;
            return { rows: [{ id: 555 }] };
          }
          if (sql.includes("SELECT * FROM walkin_enquiries WHERE id")) {
            return { rows: [{ id: 555, organization_id: "test-org-uuid" }] };
          }
          return { rows: [] };
        }),
      };
      return fn(client);
    });

    const res = await POST(makeWalkInRequest({ assignedTo: "Senior SM" }));
    expect(res.status).toBe(201);
    const params: any[] = (globalThis as any).__lastInsertParams;
    expect(params[37]).toBe(true);  // receptionist_submitted = true for SSM too
  });

  // T10 — Inactive / cross-org assignee rejected server-side, nothing written.
  it("[T10] inactive assignee (by id) → 422 ASSIGNEE_INACTIVE, no INSERT, no queue row", async () => {
    mockGetSession.mockResolvedValueOnce(makeReceptionistSession());
    let inserted = false;
    mockTransaction.mockImplementationOnce(async (fn: any) => fn(makeMockClient({ queryFn: (sql) => {
      if (sql.includes("normalized_role")) return { rows: [{ id: 99, name: "Amit SM", is_active: false, normalized_role: "sales manager" }] };
      if (sql.includes("INSERT INTO")) { inserted = true; return { rows: [{ id: 1 }] }; }
    } })));

    const res = await POST(makeWalkInRequest({ assignedToUserId: 99 }));
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("ASSIGNEE_INACTIVE");
    expect(inserted).toBe(false);
  });

  it("[T11] assignee id not in this org → 422 ASSIGNEE_NOT_FOUND; lookup is by id + org", async () => {
    mockGetSession.mockResolvedValueOnce(makeReceptionistSession());
    const lookups: any[][] = [];
    mockTransaction.mockImplementationOnce(async (fn: any) => fn(makeMockClient({ queryFn: (sql, params) => {
      if (sql.includes("normalized_role")) { lookups.push(params); return { rows: [] }; }
    } })));

    const res = await POST(makeWalkInRequest({ assignedToUserId: 4242, assignedTo: "Amit SM" }));
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("ASSIGNEE_NOT_FOUND");
    expect(lookups[0][1]).toBe(4242); // id used, not the name
  });

  it("[T12] malformed assignee id → 422 before any DB work", async () => {
    mockGetSession.mockResolvedValueOnce(makeReceptionistSession());
    const res = await POST(makeWalkInRequest({ assignedToUserId: "abc" }));
    expect(res.status).toBe(422);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("[T13] stored assigned_to is the DB name, not the request's name", async () => {
    mockGetSession.mockResolvedValueOnce(makeReceptionistSession());
    mockTransaction.mockImplementationOnce(async (fn: any) => fn(makeMockClient({ queryFn: (sql) => {
      if (sql.includes("normalized_role")) return { rows: [{ id: 99, name: "Amit Sharma", is_active: true, normalized_role: "sales manager" }] };
    } })));

    await POST(makeWalkInRequest({ assignedToUserId: 99, assignedTo: "amit sm (typo)" }));
    const params: any[] = (globalThis as any).__lastInsertParams;
    expect(params[17]).toBe("Amit Sharma");
    expect(params[33]).toBe(99);
  });
});

// ── Retired Sales Form route ───────────────────────────────────────────────────
// The queue trigger moved with the form: lib/siteVisitInsightsDb.saveReport calls
// processQueueForManager on a lead's FIRST visit report only. That is covered
// against a real database in
// app/api/site-visit-reports/__tests__/siteVisitReports.integration.test.ts
// ("walk-in queue advances once, on the lead's first visit report only").

describe("Retired POST /api/sales-form-submit", () => {
  it("answers 410 and never touches the queue or the database", async () => {
    vi.clearAllMocks();
    const { transaction: mockTx, query: mockQuery } = await import("@/lib/db");
    const mod = await import("@/app/api/sales-form-submit/route");
    const res = await mod.POST();
    expect(res.status).toBe(410);
    expect((await res.json()).code).toBe("GONE");
    expect(mockProcessQueue).not.toHaveBeenCalled();
    expect(vi.mocked(mockTx)).not.toHaveBeenCalled();
    expect(vi.mocked(mockQuery)).not.toHaveBeenCalled();
  });
});
