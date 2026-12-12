// @vitest-environment node
// The realtime token is minted from the validated session only: a client cannot
// choose the subject or organization it is signed for.
import { describe, it, expect, vi, beforeAll } from "vitest";
import { jwtVerify } from "jose";

const h = vi.hoisted(() => ({ gate: null as any }));
vi.mock("@/lib/serverAuth", () => ({
  requireSession: async () => h.gate,
  getSessionUserId: (s: any) => (s?._id != null ? Number(s._id) : null),
}));

const SECRET = "x".repeat(40);
beforeAll(() => { process.env.SUPABASE_JWT_SECRET = SECRET; });

describe("POST /api/auth/realtime-token", () => {
  it("signs sub and org from the session and echoes them", async () => {
    h.gate = { ok: true, session: { _id: "42", org: "org-1", role: "sourcing manager" } };
    const { POST } = await import("./route");
    const res = await POST();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.sub).toBe("42");
    expect(body.org).toBe("org-1");
    const { payload } = await jwtVerify(body.token, new TextEncoder().encode(SECRET));
    expect(payload.sub).toBe("42");
    expect(payload.org).toBe("org-1");
  });
  it("a stale or revoked session gets no token", async () => {
    const { NextResponse } = await import("next/server");
    h.gate = { ok: false, response: NextResponse.json({ success: false }, { status: 401 }) };
    const { POST } = await import("./route");
    const res = await POST();
    expect(res.status).toBe(401);
    expect((await res.json()).token).toBeUndefined();
  });
});
