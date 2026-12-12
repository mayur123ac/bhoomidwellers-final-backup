import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import CpFeedbackThread from "./CpFeedbackThread";
import type { FeedbackEntryDto } from "./useCpFeedback";

const reactions = { up: 0, down: 0, mine: null };
const sender = (role: string, name: string) => ({ role, name, label: `${role} · ${name}`, tone: "neutral", system: false });

function entry(over: Partial<FeedbackEntryDto> = {}): FeedbackEntryDto {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    cp: { id: 7, name: "CP One", companyName: null },
    lead: {
      id: 42, leadNo: "42", name: "Ravi", configuration: "2 BHK", budget: "80 LAKH",
      timeline: null, use: null, interest: null, owner: "Sam", status: "Active", loan: null,
    },
    comment: "Buyer is serious",
    report: null,
    deleted: false,
    edited: false,
    author: { id: 2, ...sender("Sales Manager", "Sam") },
    createdAt: "2026-12-06T09:00:00.000Z",
    mine: false,
    canEdit: false,
    canDelete: false,
    canReply: true,
    reactions,
    replies: [
      {
        id: "22222222-2222-4222-8222-222222222222",
        feedbackId: "11111111-1111-4111-8111-111111111111",
        comment: "Will brief the CP",
        deleted: false, edited: false,
        author: { id: 4, ...sender("Sourcing Manager", "Sona") },
        createdAt: "2026-12-06T09:05:00.000Z",
        quoted: null, mine: true, canEdit: true, canDelete: true, reactions,
      },
    ],
    unread: 0,
    ...over,
  };
}

type Call = { url: string; method: string; body: unknown };
let calls: Call[];

beforeEach(() => {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    const data = method === "GET" ? { items: [entry()], nextCursor: null } : entry();
    return new Response(JSON.stringify({ success: true, data }), { status: method === "POST" ? 201 : 200 });
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe("CpFeedbackThread", () => {
  it("shows the empty state without inventing entries", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ success: true, data: { items: [], nextCursor: null } }))));
    render(<CpFeedbackThread scope={{ cpId: 7 }} isDark={false} />);
    expect(await screen.findByText("No Feedback Yet")).toBeInTheDocument();
  });

  it("reply-only in CP scope: the composer is disabled until a message is tagged", async () => {
    render(<CpFeedbackThread scope={{ cpId: 7 }} isDark={false} showCustomer />);
    await screen.findByText("Buyer is serious");
    expect(screen.getByPlaceholderText("Swipe right on a message to reply")).toBeDisabled();
    expect(screen.getByText(/42 Ravi/)).toBeInTheDocument();
  });

  it("swiping a message right tags it, and the reply quotes it", async () => {
    render(<CpFeedbackThread scope={{ cpId: 7 }} isDark={false} />);
    const msg = await screen.findByText("Will brief the CP");
    const target = msg.closest("[style]")!.parentElement!;
    fireEvent.pointerDown(target, { clientX: 10, clientY: 10, pointerId: 1, pointerType: "touch" });
    fireEvent.pointerMove(target, { clientX: 90, clientY: 12, pointerId: 1, pointerType: "touch" });
    fireEvent.pointerUp(target, { clientX: 90, clientY: 12, pointerId: 1, pointerType: "touch" });

    expect(await screen.findByText(/Replying to Sourcing Manager · Sona/)).toBeInTheDocument();
    const box = screen.getByPlaceholderText("Write a reply…");
    fireEvent.change(box, { target: { value: "Thanks" } });
    await act(async () => { fireEvent.keyDown(box, { key: "Enter" }); });

    const post = calls.find((c) => c.method === "POST" && c.url.endsWith("/replies"));
    expect(post?.body).toEqual({ comment: "Thanks", quotedReplyId: "22222222-2222-4222-8222-222222222222" });
  });

  it("the long-press menu offers Edit/Delete only on your own message", async () => {
    render(<CpFeedbackThread scope={{ cpId: 7 }} isDark={false} />);
    fireEvent.contextMenu(await screen.findByText("Buyer is serious"));
    expect(screen.getByRole("menuitem", { name: "Reply" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.contextMenu(screen.getByText("Will brief the CP"));
    expect(screen.getByRole("menuitem", { name: "Edit" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
  });

  it("thumbs up from the menu sends a reaction for that message", async () => {
    render(<CpFeedbackThread scope={{ cpId: 7 }} isDark={false} />);
    fireEvent.contextMenu(await screen.findByText("Buyer is serious"));
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: "Thumbs up" })); });
    const put = calls.find((c) => c.method === "PUT");
    expect(put?.url).toBe("/api/cp-feedback/11111111-1111-4111-8111-111111111111/reactions");
    expect(put?.body).toEqual({ reaction: "up", replyId: null });
  });

  it("lead scope with create rights posts new feedback for that lead", async () => {
    render(<CpFeedbackThread scope={{ leadId: 42 }} isDark={false} createLeadId={42} />);
    const box = await screen.findByPlaceholderText("Share feedback about this Channel Partner…");
    fireEvent.change(box, { target: { value: "CP followed up well" } });
    await act(async () => { fireEvent.keyDown(box, { key: "Enter" }); });
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url === "/api/cp-feedback")).toBe(true));
    expect(calls.find((c) => c.url === "/api/cp-feedback" && c.method === "POST")?.body)
      .toEqual({ leadId: 42, comment: "CP followed up well" });
  });
});

describe("CpFeedbackThread — live sync and optimistic sends", () => {
  const second = () => entry({
    id: "33333333-3333-4333-8333-333333333333", comment: "Second visit booked",
    createdAt: "2026-12-06T09:10:00.000Z", replies: [],
  });

  it("initial load uses the CP route; new feedback arrives via ?since without a refresh, deduped", async () => {
    let deltaCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push({ url, method: "GET", body: undefined });
      if (url.includes("since=")) {
        deltaCalls++;
        // The overlap window re-sends the first thread too; it must not duplicate.
        return new Response(JSON.stringify({ success: true, data: {
          items: [entry(), second()], cursor: "2026-12-06T10:00:02.000000Z", fingerprint: "f1", truncated: false,
        } }));
      }
      return new Response(JSON.stringify({ success: true, data: {
        items: [entry()], nextCursor: null, cursor: "2026-12-06T10:00:00.000000Z", fingerprint: "f1",
      } }));
    }));
    render(<CpFeedbackThread scope={{ cpId: 7 }} isDark={false} />);
    await screen.findByText("Buyer is serious");
    expect(calls[0].url).toBe("/api/channel-partners/7/feedback");

    expect(await screen.findByText("Second visit booked", {}, { timeout: 4000 })).toBeInTheDocument();
    expect(deltaCalls).toBeGreaterThan(0);
    expect(calls.find((c) => c.url.includes("since="))?.url)
      .toBe("/api/channel-partners/7/feedback?since=2026-12-06T10%3A00%3A00.000000Z");
    expect(screen.getAllByText("Buyer is serious")).toHaveLength(1);
  }, 8000);

  it("a reply shows at once as Sending…, then is replaced by the server copy (no duplicate)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const confirmed = entry({
      replies: [...entry().replies, {
        ...entry().replies[0], id: "44444444-4444-4444-8444-444444444444", comment: "On it", mine: true,
      }],
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && url.endsWith("/replies")) {
        await gate;
        return new Response(JSON.stringify({ success: true, data: confirmed }), { status: 201 });
      }
      return new Response(JSON.stringify({ success: true, data: { items: [entry()], nextCursor: null, cursor: null } }));
    }));
    render(<CpFeedbackThread scope={{ cpId: 7 }} isDark={false} />);
    fireEvent.contextMenu(await screen.findByText("Buyer is serious"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply" }));
    const box = screen.getByPlaceholderText("Write a reply…");
    fireEvent.change(box, { target: { value: "On it" } });
    await act(async () => { fireEvent.keyDown(box, { key: "Enter" }); });

    expect(screen.getByText("Sending…")).toBeInTheDocument();
    expect(screen.getByText("On it")).toBeInTheDocument();
    expect((box as HTMLTextAreaElement).value).toBe(""); // composer cleared optimistically

    await act(async () => { release(); });
    await waitFor(() => expect(screen.queryByText("Sending…")).toBeNull());
    expect(screen.getAllByText("On it")).toHaveLength(1);
  });

  it("a failed send stays on screen with Retry, and Retry resends it", async () => {
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        calls.push({ url, method: "POST", body: JSON.parse(String(init.body)) });
        return fail
          ? new Response(JSON.stringify({ success: false, message: "Service temporarily unavailable." }), { status: 503 })
          : new Response(JSON.stringify({ success: true, data: entry({ id: "55555555-5555-4555-8555-555555555555", comment: "Retry me", replies: [] }) }), { status: 201 });
      }
      return new Response(JSON.stringify({ success: true, data: { items: [], nextCursor: null, cursor: null } }));
    }));
    render(<CpFeedbackThread scope={{ leadId: 42 }} isDark={false} createLeadId={42} />);
    const box = await screen.findByPlaceholderText("Share feedback about this Channel Partner…");
    fireEvent.change(box, { target: { value: "Retry me" } });
    await act(async () => { fireEvent.keyDown(box, { key: "Enter" }); });
    expect(await screen.findByText(/Not sent · Service temporarily unavailable/)).toBeInTheDocument();

    fail = false;
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })); });
    await waitFor(() => expect(screen.queryByText(/Not sent/)).toBeNull());
    expect(screen.getAllByText("Retry me")).toHaveLength(1);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  it("a failed initial load shows an error with Try Again", async () => {
    let ok = false;
    vi.stubGlobal("fetch", vi.fn(async () => ok
      ? new Response(JSON.stringify({ success: true, data: { items: [entry()], nextCursor: null, cursor: null } }))
      : new Response(JSON.stringify({ success: false, message: "Service temporarily unavailable." }), { status: 503 })));
    render(<CpFeedbackThread scope={{ cpId: 7 }} isDark={false} />);
    expect(await screen.findByText("Service temporarily unavailable.")).toBeInTheDocument();
    ok = true;
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try Again" })); });
    expect(await screen.findByText("Buyer is serious")).toBeInTheDocument();
  });
});
