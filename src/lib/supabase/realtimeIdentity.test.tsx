// @vitest-environment jsdom
//
// Realtime identity (Stage 0a-1B): one canonical storage key, server-signed identity
// checked before any private channel is joined, logout tears subscriptions down.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

const h = vi.hoisted(() => ({
  channelNames: [] as string[],
  removed: 0,
  token: null as null | { token: string; expires_in: number; sub?: string; org?: string | null },
}));

vi.mock("./client", () => ({
  supabase: {
    channel: (name: string) => {
      h.channelNames.push(name);
      const ch: any = { on: () => ch, subscribe: () => ch };
      return ch;
    },
    removeChannel: () => { h.removed++; },
    realtime: { setAuth: () => {} },
  },
}));
vi.mock("./realtimeTokenManager", async () => {
  const actual = await vi.importActual<typeof import("./realtimeTokenManager")>("./realtimeTokenManager");
  return {
    ...actual, // the real tokenMatches
    subscribe: vi.fn(async () => h.token),
    unsubscribe: vi.fn(),
    refreshNow: vi.fn(async () => h.token),
  };
});

import { useRealtimeUser } from "./useRealtimeUser";
import { useRealtimeOrg } from "./useRealtimeOrg";
import { readCrmIdentity, useCrmIdentity } from "../useCrmIdentity";
import { tokenMatches } from "./realtimeTokenManager";

const ORG = "11111111-1111-4111-8111-111111111111";
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

beforeEach(() => {
  localStorage.clear();
  h.channelNames.length = 0;
  h.removed = 0;
  h.token = { token: "t", expires_in: 60, sub: "42", org: ORG };
});

describe("canonical storage key", () => {
  it("reads crm_user, the key login writes", () => {
    localStorage.setItem("crm_user", JSON.stringify({ _id: "42", org: ORG, role: "sourcing manager", name: "Sol" }));
    expect(readCrmIdentity()).toEqual({ org: ORG, userId: 42, role: "sourcing manager", name: "Sol" });
  });
  it("ignores the old crmUser key, which nothing writes", () => {
    localStorage.setItem("crmUser", JSON.stringify({ _id: "42", org: ORG }));
    expect(readCrmIdentity().userId).toBeNull();
  });
  it("missing, corrupt or id-less storage is nobody", () => {
    expect(readCrmIdentity().userId).toBeNull();
    localStorage.setItem("crm_user", "{not json");
    expect(readCrmIdentity().userId).toBeNull();
    localStorage.setItem("crm_user", JSON.stringify({ org: ORG }));
    expect(readCrmIdentity().userId).toBeNull();
  });
});

describe("useCrmIdentity", () => {
  it("drops to nobody when the session is cleared on logout", () => {
    localStorage.setItem("crm_user", JSON.stringify({ _id: 42, org: ORG }));
    const { result } = renderHook(() => useCrmIdentity());
    expect(result.current.userId).toBe(42);
    act(() => { localStorage.removeItem("crm_user"); window.dispatchEvent(new Event("attendance-reset")); });
    expect(result.current.userId).toBeNull();
    expect(result.current.org).toBeNull();
  });
  it("follows a different user signing in", () => {
    localStorage.setItem("crm_user", JSON.stringify({ _id: 42, org: ORG }));
    const { result } = renderHook(() => useCrmIdentity());
    act(() => { localStorage.setItem("crm_user", JSON.stringify({ _id: 43, org: ORG })); window.dispatchEvent(new Event("focus")); });
    expect(result.current.userId).toBe(43);
  });
});

describe("the server-signed identity gates the private channel", () => {
  it("joins org:<org>:user:<id> when the token is for exactly that user", async () => {
    renderHook(() => useRealtimeUser({ organizationId: ORG, userId: 42, events: { x: () => {} } }));
    await flush();
    expect(h.channelNames).toEqual([`org:${ORG}:user:42`]);
  });
  it("does not join another user's channel when storage was edited", async () => {
    renderHook(() => useRealtimeUser({ organizationId: ORG, userId: 99, events: { x: () => {} } }));
    await flush();
    expect(h.channelNames).toEqual([]);
  });
  it("does not join another organization's channel", async () => {
    renderHook(() => useRealtimeUser({ organizationId: "22222222-2222-4222-8222-222222222222", userId: 42, events: {} }));
    renderHook(() => useRealtimeOrg({ organizationId: "22222222-2222-4222-8222-222222222222", events: {} }));
    await flush();
    expect(h.channelNames).toEqual([]);
  });
  it("a stale session (no token from the server) subscribes to nothing", async () => {
    h.token = null;
    renderHook(() => useRealtimeUser({ organizationId: ORG, userId: 42, events: {} }));
    renderHook(() => useRealtimeOrg({ organizationId: ORG, events: {} }));
    await flush();
    expect(h.channelNames).toEqual([]);
  });
  it("no identity, no channel", async () => {
    renderHook(() => useRealtimeUser({ organizationId: null, userId: null, events: {} }));
    await flush();
    expect(h.channelNames).toEqual([]);
  });
  it("logout removes the subscription", async () => {
    localStorage.setItem("crm_user", JSON.stringify({ _id: 42, org: ORG }));
    renderHook(() => {
      const id = useCrmIdentity();
      useRealtimeUser({ organizationId: id.org, userId: id.userId, events: { x: () => {} } });
    });
    await flush();
    expect(h.channelNames).toEqual([`org:${ORG}:user:42`]);
    act(() => { localStorage.removeItem("crm_user"); window.dispatchEvent(new Event("attendance-reset")); });
    await flush();
    expect(h.removed).toBeGreaterThan(0);
    expect(h.channelNames).toHaveLength(1); // nothing rejoined
  });
  it("tokenMatches: an older token without identity is accepted, a mismatch is not", () => {
    expect(tokenMatches({ token: "t", expires_in: 1 }, ORG, 1)).toBe(true);
    expect(tokenMatches({ token: "t", expires_in: 1, sub: "1", org: ORG }, ORG, 1)).toBe(true);
    expect(tokenMatches({ token: "t", expires_in: 1, sub: "2", org: ORG }, ORG, 1)).toBe(false);
    expect(tokenMatches({ token: "t", expires_in: 1, sub: "1", org: null }, ORG, 1)).toBe(false);
  });
});
