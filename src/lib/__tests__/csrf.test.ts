// @vitest-environment node
//
// Tests for CSRF Origin validation and middleware integration.

import { describe, expect, it } from "vitest";
import { validateOriginLegacy } from "@/lib/csrf";

function makeReq(overrides: {
  method?: string;
  origin?: string | null;
  referer?: string | null;
  host?: string;
  cookie?: boolean;
  authorization?: string | null;
  contentType?: string | null;
} = {}) {
  const headerMap: Record<string, string | null> = {
    origin: overrides.origin ?? null,
    referer: overrides.referer ?? null,
    host: overrides.host ?? "app.bhoomidwellers.com",
    "x-forwarded-proto": "https",
    authorization: overrides.authorization ?? null,
    "content-type": overrides.contentType !== undefined ? overrides.contentType : "application/json",
  };

  return {
    method: overrides.method ?? "POST",
    headers: { get: (name: string) => headerMap[name.toLowerCase()] ?? null },
    cookies: overrides.cookie !== false
      ? { get: (name: string) => name === "crm_session" ? { value: "mock" } : undefined }
      : { get: () => undefined },
    url: "https://app.bhoomidwellers.com/api/test",
  };
}

describe("validateOriginLegacy", () => {
  // ── Safe methods pass unconditionally ──────────────────────────────────

  it("allows GET regardless of Origin", () => {
    expect(validateOriginLegacy(makeReq({ method: "GET", origin: "https://evil.com" }))).toBeNull();
  });

  it("allows HEAD regardless of Origin", () => {
    expect(validateOriginLegacy(makeReq({ method: "HEAD", origin: "https://evil.com" }))).toBeNull();
  });

  it("allows OPTIONS regardless of Origin", () => {
    expect(validateOriginLegacy(makeReq({ method: "OPTIONS", origin: "https://evil.com" }))).toBeNull();
  });

  // ── No cookie → not vulnerable ─────────────────────────────────────────

  it("allows cross-origin POST when no session cookie is present", () => {
    expect(validateOriginLegacy(makeReq({ origin: "https://evil.com", cookie: false }))).toBeNull();
  });

  // ── Authorization header does NOT bypass when cookie is present ────────

  it("rejects POST with Authorization header AND cookie from evil origin", () => {
    const result = validateOriginLegacy(makeReq({
      origin: "https://evil.com",
      authorization: "Bearer cron-secret",
      cookie: true,
    }));
    expect(result).not.toBeNull();
    expect(result).toContain("evil.com");
  });

  it("allows POST with Authorization header when no cookie is present", () => {
    expect(validateOriginLegacy(makeReq({
      origin: "https://evil.com",
      authorization: "Bearer cron-secret",
      cookie: false,
    }))).toBeNull();
  });

  // ── Same-origin POST is allowed ────────────────────────────────────────

  it("allows POST from same origin", () => {
    expect(validateOriginLegacy(makeReq({
      origin: "https://app.bhoomidwellers.com",
    }))).toBeNull();
  });

  // ── Cross-origin POST is rejected ──────────────────────────────────────

  it("rejects POST from evil.com with cookie", () => {
    const result = validateOriginLegacy(makeReq({
      origin: "https://evil.com",
    }));
    expect(result).not.toBeNull();
    expect(result).toContain("evil.com");
  });

  it("rejects PATCH from cross-origin", () => {
    const result = validateOriginLegacy(makeReq({
      method: "PATCH",
      origin: "https://attacker.io",
    }));
    expect(result).not.toBeNull();
  });

  it("rejects DELETE from cross-origin", () => {
    const result = validateOriginLegacy(makeReq({
      method: "DELETE",
      origin: "https://attacker.io",
    }));
    expect(result).not.toBeNull();
  });

  // ── Referer fallback ───────────────────────────────────────────────────

  it("allows POST with matching Referer when Origin is absent", () => {
    expect(validateOriginLegacy(makeReq({
      origin: null,
      referer: "https://app.bhoomidwellers.com/dashboard/settings",
    }))).toBeNull();
  });

  it("rejects POST with cross-origin Referer when Origin is absent", () => {
    const result = validateOriginLegacy(makeReq({
      origin: null,
      referer: "https://evil.com/attack-page",
    }));
    expect(result).not.toBeNull();
  });

  // ── Missing Origin and Referer ─────────────────────────────────────────

  it("allows JSON POST with no Origin and no Referer (fetch from same-origin or API client)", () => {
    expect(validateOriginLegacy(makeReq({
      origin: null,
      referer: null,
      contentType: "application/json",
    }))).toBeNull();
  });

  it("rejects form-urlencoded POST with no Origin and no Referer", () => {
    const result = validateOriginLegacy(makeReq({
      origin: null,
      referer: null,
      contentType: "application/x-www-form-urlencoded",
    }));
    expect(result).not.toBeNull();
    expect(result).toContain("Missing Origin");
  });

  it("rejects multipart POST with no Origin and no Referer", () => {
    const result = validateOriginLegacy(makeReq({
      origin: null,
      referer: null,
      contentType: "multipart/form-data; boundary=----",
    }));
    expect(result).not.toBeNull();
  });

  it("rejects text/plain POST with no Origin and no Referer", () => {
    // text/plain is a "simple" content type that does NOT trigger CORS preflight,
    // meaning a cross-origin <form> or navigator.sendBeacon can send it. Without
    // Origin/Referer, we cannot verify the request's origin, so it must be rejected.
    const result = validateOriginLegacy(makeReq({
      origin: null,
      referer: null,
      contentType: "text/plain",
    }));
    expect(result).not.toBeNull();
    expect(result).toContain("Missing Origin");
  });

  it("rejects POST with empty Content-Type, no Origin, and no Referer", () => {
    // Note: makeReq defaults contentType to "application/json" via ??,
    // so we pass empty string to simulate a truly missing content-type.
    const result = validateOriginLegacy(makeReq({
      origin: null,
      referer: null,
      contentType: "",
    }));
    expect(result).not.toBeNull();
  });

  // ── Localhost development ──────────────────────────────────────────────

  it("allows POST from localhost:3000", () => {
    expect(validateOriginLegacy(makeReq({
      origin: "http://localhost:3000",
      host: "localhost:3000",
    }))).toBeNull();
  });
});
