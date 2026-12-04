// @vitest-environment node
//
// Tests for the isDbError utility used by API routes to distinguish
// database errors (503) from application errors (500).
//
// Tests:
//  1. isDbError — recognizes pg SQLSTATE codes
//  2. isDbError — recognizes transient connection errors
//  3. isDbError — recognizes DNS/connection refused errors
//  4. isDbError — rejects non-DB errors
//  5. isDbError — rejects null/undefined/primitives
//  6. isDbError — recognizes pool exhaustion
//  7. isDbError — does not match partial substrings in unrelated errors

import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("pg", () => ({
  Pool: vi.fn().mockImplementation(() => ({
    connect: vi.fn(),
    on: vi.fn().mockReturnThis(),
    totalCount: 0,
    idleCount: 0,
    waitingCount: 0,
  })),
}));
vi.mock("@/lib/dnsFallback", () => ({
  createResolvingSocket: vi.fn(() => ({})),
}));

describe("isDbError", () => {
  let isDbError: typeof import("@/lib/db").isDbError;

  beforeEach(async () => {
    const mod = await import("@/lib/db");
    isDbError = mod.isDbError;
  });

  it("recognizes pg SQLSTATE codes", () => {
    expect(isDbError({ code: "42P01", message: "relation does not exist" })).toBe(true);
    expect(isDbError({ code: "23505", message: "unique violation" })).toBe(true);
    expect(isDbError({ code: "08006", message: "connection failure" })).toBe(true);
    expect(isDbError({ code: "57014", message: "canceling statement due to statement timeout" })).toBe(true);
  });

  it("recognizes transient connection errors", () => {
    expect(isDbError(new Error("Connection terminated due to connection timeout"))).toBe(true);
    expect(isDbError(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(isDbError(new Error("read ECONNRESET"))).toBe(true);
    expect(isDbError(new Error("write EPIPE"))).toBe(true);
    expect(isDbError(new Error("terminating connection due to administrator command"))).toBe(true);
  });

  it("recognizes DNS and connection refused errors", () => {
    expect(isDbError(new Error("connect ECONNREFUSED 127.0.0.1:5432"))).toBe(true);
    expect(isDbError(new Error("getaddrinfo ENOTFOUND ep-long-cloud.aws.neon.tech"))).toBe(true);
    expect(isDbError(new Error("Connection refused"))).toBe(true);
  });

  it("recognizes pool exhaustion error", () => {
    expect(isDbError(new Error("Cannot use a pool after calling end on the pool"))).toBe(true);
  });

  it("rejects non-DB errors", () => {
    expect(isDbError(new Error("Cannot read property 'id' of undefined"))).toBe(false);
    expect(isDbError(new Error("Invalid JSON"))).toBe(false);
    expect(isDbError(new TypeError("x is not a function"))).toBe(false);
    expect(isDbError(new Error("fetch failed"))).toBe(false);
  });

  it("rejects null/undefined/primitives", () => {
    expect(isDbError(null)).toBe(false);
    expect(isDbError(undefined)).toBe(false);
    expect(isDbError("string error")).toBe(false);
    expect(isDbError(42)).toBe(false);
  });

  it("does not match partial substrings in unrelated errors", () => {
    // "timeout" substring alone is not enough — must be specific patterns
    expect(isDbError(new Error("Request timeout"))).toBe(false);
    // 5-char string codes that aren't alphanumeric SQLSTATE
    expect(isDbError({ code: "abcde", message: "lower case" })).toBe(false);
  });
});
