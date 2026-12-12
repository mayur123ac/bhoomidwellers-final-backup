/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles: request bodies and host props are deliberately loose */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, cleanup } from "@testing-library/react";
import LeadInteractionTimeline from "./LeadInteractionTimeline";
import { __resetInteractionsFlagMemory } from "./useLeadInteractions";
import { FakeInteractionsApi, mkItem, T0 } from "./fakeInteractionsApi";

type Write = { url: string; method: string; body: any };
let api: FakeInteractionsApi;
let writes: Write[];
let writeResponder: (w: Write) => { status: number; json: unknown } | Promise<{ status: number; json: unknown }>;

const sendBtn = () => screen.getByRole("button", { name: /Add Follow-up|Send to Sourcing Manager|Retry upload/ });
const okWrite = (w: Write) => ({
  status: 200,
  json: w.url === "/api/followups" ? { success: true, data: { _id: 77 } } : { success: true, data: {} },
});

beforeEach(() => {
  __resetInteractionsFlagMemory();
  api = new FakeInteractionsApi();
  writes = [];
  writeResponder = okWrite;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/interactions")) return api.handler(input);
    let body: any = init?.body ?? null;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch { /* keep text */ } }
    const w = { url, method: init?.method ?? "GET", body };
    writes.push(w);
    const r = await writeResponder(w);
    return new Response(JSON.stringify(r.json), { status: r.status, headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const admin = { name: "Alex Admin", role: "admin" };
const mount = (props: Partial<React.ComponentProps<typeof LeadInteractionTimeline>> = {}) =>
  render(<LeadInteractionTimeline leadId={1} currentUser={admin} pollMs={0} {...props} />);
const ready = async () => { await screen.findByTestId("lead-interaction-timeline"); await waitFor(() => expect(screen.queryByTestId("timeline-skeleton")).toBeNull()); };

const threadMeta = (over: Record<string, unknown> = {}) => ({
  cp: { id: 3, name: "Prime Realty", companyName: null }, deleted: false, edited: false, mine: false,
  canReply: true, canEdit: false, canDelete: false, reactions: { up: 1, down: 0, mine: null }, unread: 0,
  reportId: null, report: null, replies: [], ...over,
});
const reply = (over: Record<string, unknown> = {}) => ({
  id: "r1", feedbackId: "t1", comment: "Will share the documents", deleted: false, edited: false,
  author: { name: "Sam Sourcing", label: "Sourcing Manager · Sam", role: "sourcing manager" }, createdAt: new Date().toISOString(),
  quoted: null, mine: false, canEdit: false, canDelete: false, reactions: { up: 0, down: 0, mine: null }, ...over,
});
const card = { reportId: 7, submittedBy: "Alex Admin", submittedAt: new Date().toISOString(), updatedAt: null, summary: [{ label: "Interest", value: "High" }], sections: [{ title: "Visit", rows: [{ label: "Budget", value: "90 LAKH" }] }] };

describe("item types", () => {
  it("renders a follow-up note with its author", async () => {
    api.items = [mkItem("followup", 1, 1, { content: "Customer asked for a revised quote", meta: { followUpType: "note", attachments: [] } })];
    mount(); await ready();
    expect(screen.getByText("Customer asked for a revised quote")).toBeTruthy();
    expect(screen.getByText("Alex Writer")).toBeTruthy();
  });

  it("staff call: the call bubble with its duration", async () => {
    api.items = [mkItem("followup", 2, 1, { type: "call", content: JSON.stringify({ duration_seconds: 125, note: "Spoke about parking" }), meta: { followUpType: "call", attachments: [] } })];
    mount(); await ready();
    expect(screen.getByText(/02:05/)).toBeTruthy();
    expect(screen.getByText(/Spoke about parking/)).toBeTruthy();
  });

  it("voice call and internal message get their own labels", async () => {
    api.items = [
      mkItem("followup", 3, 1, { type: "voice_call", content: "AI summary: wants a 3 BHK", meta: { followUpType: "voice_call", attachments: [] } }),
      mkItem("followup", 4, 2, { type: "internal_message", content: "Please call back", meta: { followUpType: "internal_message", attachments: [] } }),
    ];
    mount(); await ready();
    expect(screen.getByText("AI summary: wants a 3 BHK")).toBeTruthy();
    expect(screen.getByText(/Voice call/)).toBeTruthy();
    expect(screen.getByText(/Internal message/)).toBeTruthy();
  });

  it("Sourcing Manager call: projected summary, no keys, no player", async () => {
    api.items = [mkItem("followup", 5, 1, { type: "call", content: "Call · 2m 5s · recording available", meta: { kind: "call", attachmentCount: 0 }, author: { id: null, name: "Alex Writer", role: null } })];
    mount({ currentUser: { name: "Sam", role: "sourcing manager" } }); await ready();
    expect(screen.getByText("Call · 2m 5s · recording available")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /play/i })).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/recording_r2_key|r2\.|https?:\/\/[^"']*recording/i);
  });

  it("staff see attachment metadata; a Sourcing Manager sees a count only", async () => {
    const att = [{ id: 5, fileName: "brochure.pdf", mimeType: "application/pdf", fileSize: 2048 }];
    api.items = [mkItem("followup", 6, 1, { content: "See attached", meta: { followUpType: "note", attachments: att } })];
    const a = mount(); await ready();
    expect(await screen.findByText(/brochure\.pdf/)).toBeTruthy();
    a.unmount();
    api.items = [mkItem("followup", 6, 1, { content: "See attached", meta: { kind: "note", attachmentCount: 2 } })];
    mount({ currentUser: { name: "Sam", role: "sourcing manager" } }); await ready();
    expect(screen.getByTestId("interaction-attachment-count").textContent).toMatch(/2 attachments/);
    expect(screen.queryByText(/brochure\.pdf/)).toBeNull();
  });

  it("a redacted follow-up says so without showing the hidden part", async () => {
    api.items = [mkItem("followup", 7, 1, { content: "🏦 Loan Update: Loan required: Yes · Status: Approved", redacted: true, meta: { kind: "loan", attachmentCount: 0 } })];
    mount({ currentUser: { name: "Sam", role: "sourcing manager" } }); await ready();
    expect(screen.getByText(/Some details are hidden for your role/)).toBeTruthy();
  });

  it("CP Feedback thread: comment, nested replies, reactions, no unread badge when read", async () => {
    api.items = [mkItem("cp_feedback", "t1", 1, { content: "Buyer is serious", type: "cp_feedback", meta: threadMeta({ replies: [reply()] }) })];
    mount(); await ready();
    const thread = screen.getByTestId("thread-card");
    expect(within(thread).getByText("Buyer is serious")).toBeTruthy();
    expect(within(thread).getAllByTestId("thread-reply")).toHaveLength(1);
    expect(within(thread).getByText("Will share the documents")).toBeTruthy();
    expect(within(thread).getAllByRole("button", { name: "Thumbs up" })[0].textContent).toContain("1");
    expect(screen.queryByTestId("unread-badge")).toBeNull();
  });

  it("an unread thread shows its badge, and is marked read through the existing API", async () => {
    api.items = [mkItem("cp_feedback", "t1", 1, { content: "New message", meta: threadMeta({ unread: 2 }) })];
    const onUnread = vi.fn();
    mount({ onUnreadChange: onUnread }); await ready();
    expect(screen.getByTestId("unread-badge").textContent).toMatch(/2 new/);
    expect(onUnread).toHaveBeenLastCalledWith(2);
    await waitFor(() => expect(writes.some((w) => w.url === "/api/cp-feedback/read" && w.body.feedbackIds[0] === "t1")).toBe(true));
  });

  it("markRead=false leaves unread alone", async () => {
    api.items = [mkItem("cp_feedback", "t1", 1, { meta: threadMeta({ unread: 1 }) })];
    mount({ markRead: false }); await ready();
    await new Promise((r) => setTimeout(r, 50));
    expect(writes.filter((w) => w.url === "/api/cp-feedback/read")).toHaveLength(0);
  });

  it("a thread that carries a Site Visit Report shows the card", async () => {
    api.items = [mkItem("cp_feedback", "t2", 1, { type: "cp_feedback_report", content: "Shared the report", meta: threadMeta({ reportId: 7, report: card }) })];
    mount(); await ready();
    expect(screen.getByTestId("report-card")).toBeTruthy();
    expect(screen.getByText("High")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /view full report/i }));
    expect(screen.getByText("90 LAKH")).toBeTruthy();
  });

  it("a standalone Site Visit Report card renders from the authorised projection", async () => {
    api.items = [mkItem("site_visit_report", 7, 1, { meta: { reportId: 7, card } })];
    mount(); await ready();
    expect(screen.getByTestId("report-card")).toBeTruthy();
    expect(screen.getByText(/Submitted by Alex Admin/)).toBeTruthy();
  });

  it("a deleted thread shows a tombstone, not its text", async () => {
    api.items = [mkItem("cp_feedback", "t3", 1, { content: null, meta: threadMeta({ deleted: true }) })];
    mount(); await ready();
    expect(screen.getByText(/This message was deleted/)).toBeTruthy();
  });
});

describe("upcoming reminders", () => {
  const rem = (id: number, over: Record<string, unknown> = {}) => ({
    id: `reminder:${id}`, source: "reminder" as const, sourceId: String(id), leadId: 1, reminderType: "call_back",
    remindAt: new Date(Date.now() + id * 3600_000).toISOString(), status: "pending", version: "1", ...over,
  });
  it("is a distinct section above the history, not part of it", async () => {
    api.items = [mkItem("followup", 1, 1, { content: "history entry" })]; api.reminders = [rem(2, { note: "Bring the brochure" })];
    mount(); await ready();
    const section = screen.getByTestId("upcoming-reminders");
    const history = screen.getAllByTestId("interaction-item")[0];
    expect(section.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(section).getByText(/Bring the brochure/)).toBeTruthy();
    expect(screen.queryAllByTestId("interaction-item").some((e) => e.textContent?.includes("Bring the brochure"))).toBe(false);
  });
  it("orders by the next reminder date and marks a notified one", async () => {
    api.items = [mkItem("followup", 1, 1)];
    api.reminders = [rem(5, { reminderType: "visit" }), rem(1, { status: "notified" }), rem(3, { reminderType: "email" })];
    mount(); await ready();
    const rows = screen.getAllByTestId("reminder").map((r) => r.textContent);
    expect(rows[0]).toMatch(/call back/); expect(rows[1]).toMatch(/email/); expect(rows[2]).toMatch(/visit/);
    expect(within(screen.getAllByTestId("reminder")[0]).getByTestId("reminder-notified")).toBeTruthy();
    expect(within(screen.getAllByTestId("reminder")[1]).queryByTestId("reminder-notified")).toBeNull();
  });
  it("cancelled, completed and deleted reminders never show", async () => {
    api.items = [mkItem("followup", 1, 1)];
    api.reminders = [rem(1, { status: "cancelled" }), rem(2, { status: "completed" }), rem(3, { status: "deleted" }), rem(4)];
    mount(); await ready();
    expect(screen.getAllByTestId("reminder")).toHaveLength(1);
  });
  it("a Sourcing Manager sees date and type only — never a note, and no controls", async () => {
    api.items = [mkItem("followup", 1, 1)]; api.reminders = [rem(9)];
    mount({ currentUser: { name: "Sam", role: "sourcing manager" } }); await ready();
    expect(screen.getByTestId("reminder").textContent).toMatch(/call back/);
    const section = screen.getByTestId("upcoming-reminders");
    expect(section.textContent).not.toMatch(/Bring/);
    expect(within(section).queryAllByRole("button")).toHaveLength(0);
  });
  it("shows an empty state when there are none", async () => {
    api.items = [mkItem("followup", 1, 1)];
    mount(); await ready();
    expect(screen.getByTestId("reminders-empty").textContent).toMatch(/No upcoming reminders/);
  });
  it("a change through the existing API refreshes the section without duplicating or touching history", async () => {
    api.items = [mkItem("followup", 1, 1, { content: "stays" })]; api.reminders = [rem(1)];
    mount(); await ready();
    expect(screen.getAllByTestId("reminder")).toHaveLength(1);
    api.reminders = [rem(1, { remindAt: new Date(Date.now() + 99 * 3600_000).toISOString(), version: "2" }), rem(2)];
    window.dispatchEvent(new CustomEvent("interactions:changed", { detail: { leadId: 1 } }));
    await waitFor(() => expect(screen.getAllByTestId("reminder")).toHaveLength(2), { timeout: 3000 });
    expect(screen.getAllByText("stays")).toHaveLength(1);
  });
});

describe("unread badge sync", () => {
  const thread = (id: string, unread: number, over: Record<string, unknown> = {}) =>
    mkItem("cp_feedback", id, id === "t1" ? 1 : 2, { content: `msg ${id}`, meta: threadMeta({ unread, ...over }) });
  const reads = () => writes.filter((w) => w.url === "/api/cp-feedback/read");

  it("marks one thread read, clears its badge only after the server acknowledges, then refreshes the header count", async () => {
    let release: (() => void) | null = null;
    writeResponder = (w) => w.url === "/api/cp-feedback/read" ? new Promise((res) => { release = () => res(okWrite(w)); }) : okWrite(w);
    const changed = vi.fn();
    window.addEventListener("cp-feedback:changed", changed);
    api.items = [thread("t1", 2)];
    mount(); await ready();
    await waitFor(() => expect(reads()).toHaveLength(1));
    expect(screen.getByTestId("unread-badge")).toBeTruthy(); // not acknowledged yet: still unread
    expect(changed).not.toHaveBeenCalled();
    (release as (() => void) | null)?.();
    await waitFor(() => expect(screen.queryByTestId("unread-badge")).toBeNull());
    expect(changed).toHaveBeenCalled();
    window.removeEventListener("cp-feedback:changed", changed);
  });

  it("several threads are marked in one request", async () => {
    api.items = [thread("t1", 1), thread("t2", 3)];
    mount(); await ready();
    await waitFor(() => expect(reads()).toHaveLength(1));
    expect(reads()[0].body.feedbackIds.sort()).toEqual(["t1", "t2"]);
    await waitFor(() => expect(screen.queryAllByTestId("unread-badge")).toHaveLength(0));
  });

  it("a failed mark-read leaves the thread unread and does not announce a change", async () => {
    writeResponder = (w) => w.url === "/api/cp-feedback/read" ? { status: 500, json: { success: false } } : okWrite(w);
    const changed = vi.fn();
    window.addEventListener("cp-feedback:changed", changed);
    api.items = [thread("t1", 1)];
    mount(); await ready();
    await waitFor(() => expect(reads().length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByTestId("unread-badge")).toBeTruthy();
    expect(changed).not.toHaveBeenCalled();
    window.removeEventListener("cp-feedback:changed", changed);
  });

  it("a new unread reply while the timeline is open brings the badge back, then is marked read again", async () => {
    api.items = [thread("t1", 1)];
    mount(); await ready();
    await waitFor(() => expect(screen.queryByTestId("unread-badge")).toBeNull());
    expect(reads()).toHaveLength(1);
    api.items = [{ ...thread("t1", 1), version: "after-new-reply", meta: threadMeta({ unread: 1, replies: [reply()] }) }];
    window.dispatchEvent(new CustomEvent("interactions:changed", { detail: { leadId: 1 } }));
    await waitFor(() => expect(reads()).toHaveLength(2), { timeout: 4000 });
    await waitFor(() => expect(screen.queryByTestId("unread-badge")).toBeNull());
  });

  it("duplicate change signals do not mark the same thread twice", async () => {
    api.items = [thread("t1", 1)];
    mount(); await ready();
    await waitFor(() => expect(reads()).toHaveLength(1));
    for (let i = 0; i < 5; i++) window.dispatchEvent(new CustomEvent("interactions:changed", { detail: { leadId: 1 } }));
    await new Promise((r) => setTimeout(r, 700));
    expect(reads()).toHaveLength(1);
  });

  it("switching leads never carries the old lead's unread state across", async () => {
    api.items = [thread("t1", 1)];
    const v = render(<LeadInteractionTimeline leadId={1} currentUser={admin} pollMs={0} markRead={false} />);
    await ready();
    expect(screen.getByTestId("unread-badge")).toBeTruthy();
    api.leadId = "2"; api.items = [mkItem("followup", 7, 1, { content: "other lead" })];
    v.rerender(<LeadInteractionTimeline leadId={2} currentUser={admin} pollMs={0} markRead={false} />);
    expect(screen.queryByTestId("unread-badge")).toBeNull();
    await screen.findByText("other lead");
    expect(reads()).toHaveLength(0);
  });

  it("access lost reconciles the header: a change event fires and the timeline is empty", async () => {
    api.items = [thread("t1", 0)];
    const changed = vi.fn();
    mount({ markRead: false }); await ready();
    window.addEventListener("cp-feedback:changed", changed);
    api.mode = "lost";
    window.dispatchEvent(new CustomEvent("interactions:changed", { detail: { leadId: 1 } }));
    await screen.findByTestId("access-lost");
    expect(changed).toHaveBeenCalled();
    window.removeEventListener("cp-feedback:changed", changed);
  });
});

describe("states", () => {
  it("shows a skeleton while loading", async () => {
    api.items = [mkItem("followup", 1, 1)];
    mount();
    expect(screen.getByTestId("timeline-skeleton")).toBeTruthy();
    await ready();
  });
  it("empty", async () => {
    mount(); await ready();
    expect(screen.getByTestId("timeline-empty")).toBeTruthy();
  });
  it("error with retry", async () => {
    api.mode = "error";
    mount();
    const err = await screen.findByTestId("timeline-error");
    api.mode = "ok"; api.items = [mkItem("followup", 1, 1, { content: "Recovered" })];
    fireEvent.click(within(err).getByRole("button", { name: /try again/i }));
    expect(await screen.findByText("Recovered")).toBeTruthy();
  });
  it("partial failure: one source unavailable is named, the rest stays", async () => {
    api.items = [mkItem("followup", 1, 1, { content: "Still here" }), mkItem("cp_feedback", "t1", 2, { meta: threadMeta() })];
    api.sources.cpFeedback = "unavailable";
    mount(); await ready();
    expect(screen.getByTestId("source-unavailable").textContent).toMatch(/CP Feedback/);
    expect(screen.getByText("Still here")).toBeTruthy();
  });
  it("access lost: the timeline is gone and an access-lost state is shown, with no legacy fallback", async () => {
    api.items = [mkItem("followup", 1, 1, { content: "Private" })];
    api.mode = "lost";
    mount({ legacy: <div data-testid="legacy">legacy</div> });
    expect(await screen.findByTestId("access-lost")).toBeTruthy();
    expect(screen.queryByText("Private")).toBeNull();
    expect(screen.queryByTestId("legacy")).toBeNull();
  });
  it("feature disabled: only the legacy UI renders", async () => {
    api.mode = "disabled";
    mount({ legacy: <div data-testid="legacy">old follow-up panel</div> });
    expect(await screen.findByTestId("legacy")).toBeTruthy();
    expect(screen.queryByTestId("lead-interaction-timeline")).toBeNull();
    expect(screen.queryByTestId("interaction-composer")).toBeNull();
  });
  it("load more appends older activity", async () => {
    api.items = Array.from({ length: 5 }, (_, i) => mkItem("followup", i + 1, i + 1, { content: `note ${i + 1}` }));
    mount({ pageSize: 2 }); await ready();
    expect(screen.queryByText("note 5")).toBeNull();
    fireEvent.click(screen.getByTestId("load-more"));
    await screen.findByText("note 3");
    fireEvent.click(screen.getByTestId("load-more"));
    await screen.findByText("note 5");
    expect(screen.queryByTestId("load-more")).toBeNull();
  });
  it("groups entries by day in chat order: oldest day first, today at the bottom", async () => {
    // Anchored on the real clock (local noon of today / yesterday / five days ago), so the labels never depend on the date the suite runs.
    const noon = (daysAgo: number) => { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - daysAgo); return d.getTime(); };
    const at = (id: number, daysAgo: number, content: string) =>
      mkItem("followup", id, 0, { content, createdAt: new Date(noon(daysAgo)).toISOString(), sort: { createdMs: noon(daysAgo), activityMs: noon(daysAgo) } });
    api.items = [at(1, 0, "today"), at(2, 1, "yesterday"), at(3, 5, "older")];
    mount(); await ready();
    const labels = screen.getAllByTestId("interaction-group").map((g) => g.getAttribute("aria-label"));
    expect(labels.length).toBe(3);
    expect(labels[1]).toBe("Yesterday");
    expect(labels[2]).toBe("Today");
    const order = screen.getAllByTestId("interaction-item").map((e) => e.textContent);
    expect(order[0]).toContain("older"); expect(order[2]).toContain("today");
  });

});

describe("composer", () => {
  const typeAndSend = async (text: string) => {
    fireEvent.change(screen.getByLabelText(/follow-up|message to sourcing manager/i, { selector: "textarea" }), { target: { value: text } });
    fireEvent.click(sendBtn());
  };
  const attach = (name = "plan.pdf") => {
    const file = new File(["x"], name, { type: "application/pdf" });
    fireEvent.change(screen.getByTestId("file-input"), { target: { files: [file] } });
  };

  it("sends a follow-up through POST /api/followups and clears the text", async () => {
    mount(); await ready();
    await typeAndSend("Called, will visit Sunday");
    await waitFor(() => expect(writes.some((w) => w.url === "/api/followups")).toBe(true));
    const w = writes.find((x) => x.url === "/api/followups")!;
    expect(w.method).toBe("POST");
    expect(w.body).toMatchObject({ leadId: "1", message: "Called, will visit Sunday", hasAttachments: false });
    await waitFor(() => expect((screen.getByLabelText(/follow-up/i, { selector: "textarea" }) as HTMLTextAreaElement).value).toBe(""));
  });

  it("attachment-only: empty message with hasAttachments: true, then the existing upload route", async () => {
    mount(); await ready();
    attach();
    expect(sendBtn().hasAttribute("disabled")).toBe(false);
    fireEvent.click(sendBtn());
    await waitFor(() => expect(writes.some((w) => w.url === "/api/followups/attachments")).toBe(true));
    const post = writes.find((w) => w.url === "/api/followups")!;
    expect(post.body.message).toBe("");
    expect(post.body.hasAttachments).toBe(true);
    const up = writes.find((w) => w.url === "/api/followups/attachments")!;
    expect((up.body as FormData).get("follow_up_id")).toBe("77");
    await waitFor(() => expect(screen.queryByRole("list", { name: /attachments to send/i })).toBeNull());
  });

  it("empty text and no files cannot be sent", async () => {
    mount(); await ready();
    expect(sendBtn().hasAttribute("disabled")).toBe(true);
  });

  it("a failed send keeps the text and the files, and shows the reason", async () => {
    writeResponder = () => ({ status: 403, json: { success: false, message: "You cannot post here" } });
    mount(); await ready();
    attach();
    await typeAndSend("keep me");
    expect((await screen.findByRole("alert")).textContent).toMatch(/cannot post here/);
    expect((screen.getByLabelText(/follow-up/i, { selector: "textarea" }) as HTMLTextAreaElement).value).toBe("keep me");
    expect(screen.getByText("plan.pdf")).toBeTruthy();
  });

  it("an upload failure after a saved message is reported, files are kept for retry, and the message is not re-sent", async () => {
    writeResponder = (w) => w.url === "/api/followups/attachments" ? { status: 500, json: { success: false, message: "disk full" } } : okWrite(w);
    mount(); await ready();
    attach();
    await typeAndSend("with a file");
    expect((await screen.findByRole("alert")).textContent).toMatch(/attachments could not be uploaded/i);
    expect(screen.getByText("plan.pdf")).toBeTruthy();
    writeResponder = okWrite;
    fireEvent.click(sendBtn());
    await waitFor(() => expect(writes.filter((w) => w.url === "/api/followups/attachments")).toHaveLength(2));
    expect(writes.filter((w) => w.url === "/api/followups")).toHaveLength(1);
  });

  it("prevents a duplicate submit while one is in flight", async () => {
    let release: (() => void) | null = null;
    writeResponder = (w) => new Promise((res) => { release = () => res(okWrite(w)); });
    mount(); await ready();
    await typeAndSend("once");
    fireEvent.click(sendBtn());
    fireEvent.submit(screen.getByTestId("interaction-composer"));
    await waitFor(() => expect(writes.length).toBe(1));
    (release as (() => void) | null)?.();
    await waitFor(() => expect((screen.getByLabelText(/follow-up/i, { selector: "textarea" }) as HTMLTextAreaElement).value).toBe(""));
    expect(writes.filter((w) => w.url === "/api/followups")).toHaveLength(1);
  });

  it.each(["admin", "site_head"])("%s: the thread toggle posts a CP Feedback thread, then resets to OFF", async (role) => {
    mount({ currentUser: { name: "Alex", role } }); await ready();
    const toggle = screen.getByTestId("thread-toggle") as HTMLInputElement;
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    await typeAndSend("Great partner support");
    await waitFor(() => expect(writes.some((w) => w.url === "/api/cp-feedback")).toBe(true));
    expect(writes.find((w) => w.url === "/api/cp-feedback")!.body).toEqual({ leadId: 1, comment: "Great partner support", expectSourcingManagerId: 7 });
    expect(writes.some((w) => w.url === "/api/followups")).toBe(false);
    await waitFor(() => expect((screen.getByTestId("thread-toggle") as HTMLInputElement).checked).toBe(false));
    expect((screen.getByLabelText(/follow-up/i, { selector: "textarea" }) as HTMLTextAreaElement).value).toBe("");
  });

  it("a failed thread send keeps the toggle ON and the text", async () => {
    writeResponder = () => ({ status: 400, json: { success: false, message: "This lead has no Channel Partner" } });
    mount(); await ready();
    fireEvent.click(screen.getByTestId("thread-toggle"));
    await typeAndSend("hello");
    expect((await screen.findByRole("alert")).textContent).toMatch(/no Channel Partner/);
    expect((screen.getByTestId("thread-toggle") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/message to sourcing manager/i, { selector: "textarea" }) as HTMLTextAreaElement).value).toBe("hello");
  });

  it("the toggle also resets after an ordinary follow-up send", async () => {
    mount(); await ready();
    await typeAndSend("plain follow-up");
    await waitFor(() => expect(writes.some((w) => w.url === "/api/followups")).toBe(true));
    expect((screen.getByTestId("thread-toggle") as HTMLInputElement).checked).toBe(false);
  });

  it("Sales Manager and Receptionist: follow-up composer, no thread toggle", async () => {
    for (const role of ["sales manager", "receptionist"]) {
      const v = mount({ currentUser: { name: "X", role } }); await ready();
      expect(screen.getByTestId("interaction-composer")).toBeTruthy();
      expect(screen.queryByTestId("thread-toggle")).toBeNull();
      v.unmount();
    }
  });

  it("Sourcing Manager: no generic composer, no toggle, no reminder control", async () => {
    api.items = [mkItem("followup", 1, 1, { meta: { kind: "note", attachmentCount: 0 } })];
    mount({ currentUser: { name: "Sam", role: "sourcing manager" } }); await ready();
    expect(screen.queryByTestId("interaction-composer")).toBeNull();
    expect(screen.queryByTestId("thread-toggle")).toBeNull();
    expect(screen.queryByRole("button", { name: /reminder/i })).toBeNull();
  });

  it("there is no reply box under a thread any more", async () => {
    api.items = [mkItem("cp_feedback", "t1", 1, { content: "Question", meta: threadMeta({ canReply: true, replies: [reply()] }) })];
    mount(); await ready();
    expect(screen.queryByTestId("thread-reply-box")).toBeNull();
    expect(screen.queryByLabelText(/reply to this thread/i)).toBeNull();
  });

  it("Sourcing Manager: no box at all until a message is tagged; then it replies through the existing reply API", async () => {
    api.items = [mkItem("cp_feedback", "t1", 1, { content: "Question", meta: threadMeta({ canReply: true }) })];
    mount({ currentUser: { name: "Sam", role: "sourcing manager" } }); await ready();
    expect(screen.queryByTestId("interaction-composer")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Reply to / }));
    expect(screen.getByTestId("interaction-composer").getAttribute("data-destination")).toBe("reply");
    expect(screen.getByTestId("reply-tag").textContent).toMatch(/Question/);
    expect(screen.queryByTestId("thread-toggle")).toBeNull();
    fireEvent.change(screen.getByLabelText("Reply", { selector: "textarea" }), { target: { value: "On it" } });
    fireEvent.click(screen.getByRole("button", { name: /Send reply/ }));
    await waitFor(() => expect(writes.some((w) => w.url === "/api/cp-feedback/t1/replies")).toBe(true));
    expect(writes.find((w) => w.url === "/api/cp-feedback/t1/replies")!.body).toEqual({ comment: "On it", quotedReplyId: null });
    await waitFor(() => expect(screen.queryByTestId("interaction-composer")).toBeNull()); // tag consumed, box gone again
    expect(writes.filter((w) => w.url === "/api/followups")).toHaveLength(0);
  });

  it("no Reply button when the server says the viewer cannot reply; a failed reply keeps its text and its tag", async () => {
    api.items = [mkItem("cp_feedback", "t1", 1, { content: "No reply here", meta: threadMeta({ canReply: false }) }), mkItem("cp_feedback", "t2", 2, { content: "Reply here", meta: threadMeta({ canReply: true }) })];
    writeResponder = () => ({ status: 403, json: { success: false, message: "Not allowed" } });
    mount({ currentUser: { name: "Sam", role: "sourcing manager" } }); await ready();
    expect(screen.getAllByRole("button", { name: /^Reply to / })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /^Reply to / }));
    const box = screen.getByLabelText("Reply", { selector: "textarea" }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: /Send reply/ }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Not allowed/);
    expect(box.value).toBe("draft");
    expect(screen.getByTestId("reply-tag")).toBeTruthy();
  });

  it("a send makes the timeline refetch through the API (no realtime needed)", async () => {
    mount(); await ready();
    const before = api.calls.length;
    await typeAndSend("refetch please");
    await waitFor(() => expect(api.calls.length).toBeGreaterThan(before), { timeout: 3000 });
  });
});

// ── One chatbox, one destination per message, chosen by the lead's REAL origin ──────────────────
describe("composer routing by lead origin", () => {
  const cpLead = (over: Record<string, unknown> = {}) => ({
    id: 1, leadNumber: "#1", name: "Lead", leadOrigin: "cp", sourcingManager: { id: 7, name: "Priya S." }, noManagerReason: null, ...over,
  });
  const genericLead = (over: Record<string, unknown> = {}) => ({
    id: 1, leadNumber: "#1", name: "Lead", leadOrigin: "generic", sourcingManager: null, noManagerReason: null, ...over,
  });
  const type = (v: string) => fireEvent.change(screen.getByLabelText(/follow-up|message to sourcing manager/i, { selector: "textarea" }), { target: { value: v } });
  const toggle = () => screen.getByTestId("thread-toggle") as HTMLInputElement;
  const feedbackWrites = () => writes.filter((w) => w.url === "/api/cp-feedback");
  const followUpWrites = () => writes.filter((w) => w.url === "/api/followups");
  const submit = () => fireEvent.click(sendBtn());

  describe("CP-originated lead", () => {
    it("shows the toggle (OFF) with the generic label and the Add Follow-up button", async () => {
      api.lead = cpLead(); mount(); await ready();
      expect(toggle().checked).toBe(false);
      expect(screen.getByTestId("destination-label").textContent).toBe("Generic Follow-up");
      expect(sendBtn().textContent).toMatch(/Add Follow-up/);
      expect(screen.getByTestId("interaction-composer").getAttribute("data-destination")).toBe("follow-up");
    });

    it("OFF: exactly one generic follow-up, no CP Feedback request of any kind", async () => {
      api.lead = cpLead(); mount(); await ready();
      type("ordinary note"); submit();
      await waitFor(() => expect(followUpWrites()).toHaveLength(1));
      expect(feedbackWrites()).toHaveLength(0);
      expect(writes.filter((w) => w.url.startsWith("/api/cp-feedback"))).toHaveLength(0); // no thread, reply, reaction, read
      expect(followUpWrites()[0].body).toMatchObject({ leadId: "1", message: "ordinary note" });
    });

    it("ON: names the manager, relabels the button, and sends exactly one CP Feedback thread — no follow-up", async () => {
      api.lead = cpLead(); mount(); await ready();
      fireEvent.click(toggle());
      expect(screen.getByTestId("destination-label").textContent).toBe("Sending to Sourcing Manager: Priya S.");
      expect(sendBtn().textContent).toMatch(/Send to Sourcing Manager/);
      expect(screen.getByTestId("interaction-composer").getAttribute("data-destination")).toBe("sourcing-manager");
      type("question for Priya"); submit();
      await waitFor(() => expect(feedbackWrites()).toHaveLength(1));
      expect(feedbackWrites()[0].body).toEqual({ leadId: 1, comment: "question for Priya", expectSourcingManagerId: 7 });
      await new Promise((r) => setTimeout(r, 50));
      expect(followUpWrites()).toHaveLength(0);
      await waitFor(() => expect(toggle().checked).toBe(false));
      expect((screen.getByLabelText(/follow-up/i, { selector: "textarea" }) as HTMLTextAreaElement).value).toBe("");
    });

    it("shows whichever manager the SERVER resolved (lead-level assignment or the partner fallback)", async () => {
      api.lead = cpLead({ sourcingManager: { id: 9, name: "Lena Lead-level" } }); mount(); await ready();
      fireEvent.click(toggle());
      expect(screen.getByTestId("destination-label").textContent).toMatch(/Lena Lead-level/);
      type("hello"); submit();
      await waitFor(() => expect(feedbackWrites()).toHaveLength(1));
      expect(feedbackWrites()[0].body.expectSourcingManagerId).toBe(9);
    });

    it("no active Sourcing Manager: the toggle is disabled with an explanation, and the message still goes as a follow-up", async () => {
      api.lead = cpLead({ sourcingManager: null, noManagerReason: "unassigned" }); mount(); await ready();
      expect(toggle().disabled).toBe(true);
      expect(screen.getByTestId("no-manager").textContent).toMatch(/No Sourcing Manager is assigned/);
      type("still useful"); submit();
      await waitFor(() => expect(followUpWrites()).toHaveLength(1));
      expect(feedbackWrites()).toHaveLength(0);
    });

    it("an inactive manager says so", async () => {
      api.lead = cpLead({ sourcingManager: null, noManagerReason: "inactive" }); mount(); await ready();
      expect(screen.getByTestId("no-manager").textContent).toMatch(/no longer active/);
    });

    it("reassignment while the toggle is ON: it drops to OFF and the old recipient is never used", async () => {
      api.lead = cpLead(); mount(); await ready();
      fireEvent.click(toggle());
      type("for Priya");
      api.lead = cpLead({ sourcingManager: { id: 8, name: "Nikhil New" } });
      window.dispatchEvent(new CustomEvent("interactions:changed", { detail: { leadId: 1 } }));
      await waitFor(() => expect(toggle().checked).toBe(false), { timeout: 3000 });
      expect(screen.getByRole("status").textContent).toMatch(/changed/);
      expect((screen.getByLabelText(/follow-up/i, { selector: "textarea" }) as HTMLTextAreaElement).value).toBe("for Priya"); // text kept
      submit();
      await waitFor(() => expect(writes.length).toBeGreaterThan(0));
      expect(feedbackWrites()).toHaveLength(0);                       // not to Priya, not to Nikhil
      expect(followUpWrites()).toHaveLength(1);
    });

    it("the server refusing a stale recipient (409) keeps the text, resets the toggle and refreshes the destination", async () => {
      api.lead = cpLead(); mount(); await ready();
      writeResponder = (w) => w.url === "/api/cp-feedback" ? { status: 409, json: { success: false, message: "The Sourcing Manager for this lead has changed." } } : okWrite(w);
      fireEvent.click(toggle()); type("keep this");
      const before = api.calls.length;
      submit();
      expect((await screen.findByRole("alert")).textContent).toMatch(/has changed/);
      await waitFor(() => expect(toggle().checked).toBe(false));
      expect((screen.getByLabelText(/follow-up/i, { selector: "textarea" }) as HTMLTextAreaElement).value).toBe("keep this");
      await waitFor(() => expect(api.calls.length).toBeGreaterThan(before), { timeout: 3000 });
      expect(followUpWrites()).toHaveLength(0);
    });

    it("a failed thread send keeps the text and never falls back to a follow-up", async () => {
      api.lead = cpLead();
      writeResponder = (w) => w.url === "/api/cp-feedback" ? { status: 500, json: { success: false, message: "down" } } : okWrite(w);
      mount(); await ready();
      fireEvent.click(toggle()); type("do not lose me"); submit();
      expect((await screen.findByRole("alert")).textContent).toMatch(/down/);
      expect((screen.getByLabelText(/message to sourcing manager/i, { selector: "textarea" }) as HTMLTextAreaElement).value).toBe("do not lose me");
      expect(followUpWrites()).toHaveLength(0);
    });

    it("Site Head gets the toggle too; Sales Manager and Receptionist never do and send follow-ups", async () => {
      api.lead = cpLead();
      const sh = mount({ currentUser: { name: "Sia", role: "site head" } }); await ready();
      expect(screen.getByTestId("thread-toggle")).toBeTruthy();
      sh.unmount();
      for (const role of ["sales manager", "receptionist"]) {
        writes.length = 0;
        const v = mount({ currentUser: { name: "X", role } }); await ready();
        expect(screen.queryByTestId("thread-toggle")).toBeNull();
        expect(screen.queryByTestId("destination-label")).toBeNull();
        type("generic only"); submit();
        await waitFor(() => expect(followUpWrites()).toHaveLength(1));
        expect(feedbackWrites()).toHaveLength(0);
        v.unmount();
      }
    });
  });

  describe("generic lead", () => {
    it("has no toggle, no destination label, and the Add Follow-up button", async () => {
      api.lead = genericLead(); mount(); await ready();
      expect(screen.queryByTestId("thread-toggle")).toBeNull();
      expect(screen.queryByTestId("destination-label")).toBeNull();
      expect(screen.queryByText(/Sourcing Manager/)).toBeNull();
      expect(sendBtn().textContent).toMatch(/Add Follow-up/);
    });

    it("always posts a follow-up, never a CP Feedback thread", async () => {
      api.lead = genericLead(); mount(); await ready();
      type("plain"); submit();
      await waitFor(() => expect(followUpWrites()).toHaveLength(1));
      expect(writes.filter((w) => w.url.startsWith("/api/cp-feedback"))).toHaveLength(0);
    });

    it("even a generic lead that a Sourcing Manager is assigned to stays generic", async () => {
      api.lead = genericLead({ sourcingManager: { id: 7, name: "Priya S." } }); mount(); await ready();
      expect(screen.queryByTestId("thread-toggle")).toBeNull();
      type("still generic"); submit();
      await waitFor(() => expect(followUpWrites()).toHaveLength(1));
      expect(feedbackWrites()).toHaveLength(0);
    });

    it("attachment-only still works on a generic lead (empty message, hasAttachments: true)", async () => {
      api.lead = genericLead(); mount(); await ready();
      fireEvent.change(screen.getByTestId("file-input"), { target: { files: [new File(["x"], "plan.pdf", { type: "application/pdf" })] } });
      submit();
      await waitFor(() => expect(followUpWrites()).toHaveLength(1));
      expect(followUpWrites()[0].body).toMatchObject({ message: "", hasAttachments: true });
    });

    it("a lead whose origin is not known yet offers only the follow-up", async () => {
      api.lead = { id: 1 }; mount(); await ready();
      expect(screen.queryByTestId("thread-toggle")).toBeNull();
    });
  });

  describe("roles that get no composer", () => {
    it("HR and unsupported roles cannot submit; a Sourcing Manager has no generic composer", async () => {
      for (const role of ["hr", "caller", "closing manager", "super_admin", "sourcing manager"]) {
        const v = mount({ currentUser: { name: "X", role }, composer: "staff" }); await ready();
        expect(screen.queryByTestId("interaction-composer"), role).toBeNull();
        v.unmount();
      }
    });
  });

  describe("switching leads", () => {
    const tl = (leadId: number) => <LeadInteractionTimeline leadId={leadId} currentUser={admin} pollMs={0} />;
    it("CP lead (toggle ON) → generic lead: the toggle is gone; → another CP lead: OFF, with the NEW manager", async () => {
      api.lead = cpLead();
      const v = render(tl(1)); await ready();
      fireEvent.click(toggle());
      expect(screen.getByTestId("destination-label").textContent).toMatch(/Priya S\./);

      api.leadId = "2"; api.lead = genericLead({ id: 2 }); api.items = [mkItem("followup", 5, 1, { content: "generic lead note" })];
      v.rerender(tl(2));
      expect(screen.queryByTestId("thread-toggle")).toBeNull();          // nothing inherited from the CP lead
      await screen.findByText("generic lead note");
      expect(screen.queryByTestId("thread-toggle")).toBeNull();

      api.leadId = "3"; api.lead = cpLead({ id: 3, sourcingManager: { id: 11, name: "Meera M." } }); api.items = [mkItem("followup", 6, 1, { content: "third lead note" })];
      v.rerender(tl(3));
      await screen.findByText("third lead note");
      expect(toggle().checked).toBe(false);                                // default OFF for every new selection
      expect(screen.getByTestId("destination-label").textContent).toBe("Generic Follow-up");
      fireEvent.click(toggle());
      expect(screen.getByTestId("destination-label").textContent).toMatch(/Meera M\./);
      expect(screen.getByTestId("destination-label").textContent).not.toMatch(/Priya/);
    });

    it("typed text does not follow the user to another lead", async () => {
      api.lead = cpLead();
      const v = render(tl(1)); await ready();
      type("half-written");
      api.leadId = "2"; api.items = [mkItem("followup", 5, 1, { content: "lead two" })];
      v.rerender(tl(2));
      await screen.findByText("lead two");
      expect((screen.getByLabelText(/follow-up/i, { selector: "textarea" }) as HTMLTextAreaElement).value).toBe("");
    });
  });
});

// ── chat layout: newest at the bottom, and the scroll position behaves like a chat ─────────────────
describe("chat order and scrolling", () => {
  let height = 1000;
  const defs: Array<[string, PropertyDescriptor | undefined]> = [];
  beforeEach(() => {
    height = 1000;
    for (const [name, get] of [["scrollHeight", () => height], ["clientHeight", () => 400]] as const) {
      defs.push([name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)]);
      Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get });
    }
  });
  afterEach(() => { for (const [name, d] of defs.splice(0)) { if (d) Object.defineProperty(HTMLElement.prototype, name, d); else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name]; } });
  const box = () => screen.getByTestId("timeline-scroll");
  const ids = () => screen.getAllByTestId("interaction-item").map((e) => e.getAttribute("data-id"));

  it("shows the conversation oldest to newest: the newest message is the last one, next to the composer", async () => {
    api.items = [mkItem("followup", 1, 1), mkItem("followup", 2, 2), mkItem("followup", 3, 3)];
    mount(); await ready();
    expect(ids()).toEqual(["followup:3", "followup:2", "followup:1"]);
  });

  it("opens scrolled to the latest message", async () => {
    api.items = [mkItem("followup", 1, 1), mkItem("followup", 2, 2)];
    mount(); await ready();
    expect(box().scrollTop).toBe(1000);
  });

  it("puts 'Load older activity' above the messages, not below them", async () => {
    api.items = Array.from({ length: 5 }, (_, i) => mkItem("followup", i + 1, i + 1));
    mount({ pageSize: 2 }); await ready();
    const btn = screen.getByTestId("load-more");
    const first = screen.getAllByTestId("interaction-item")[0];
    expect(btn.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("loading older messages keeps the reader where they were", async () => {
    api.items = Array.from({ length: 5 }, (_, i) => mkItem("followup", i + 1, i + 1, { content: `m${i + 1}` }));
    mount({ pageSize: 2 }); await ready();
    box().scrollTop = 0; fireEvent.scroll(box());      // the reader went to the top to ask for older ones
    height = 1600;                                        // 600px of older messages appear above
    fireEvent.click(screen.getByTestId("load-more"));
    await screen.findByText("m3");
    expect(box().scrollTop).toBe(600);                    // still looking at the same message
  });

  it("a new message scrolls to the bottom only while the reader is at the bottom", async () => {
    api.items = [mkItem("followup", 1, 5), mkItem("followup", 2, 6)];
    mount(); await ready();
    expect(box().scrollTop).toBe(1000);
    // at the bottom → follows
    height = 1200;
    api.items = [mkItem("followup", 9, 0, { sort: { createdMs: T0 + 60_000, activityMs: T0 + 60_000 }, content: "fresh one" }), ...api.items];
    api.now = T0 + 60_000;
    window.dispatchEvent(new CustomEvent("interactions:changed", { detail: { leadId: 1 } }));
    await screen.findByText("fresh one");
    expect(box().scrollTop).toBe(1200);
    // scrolled up → stays put
    box().scrollTop = 100; fireEvent.scroll(box());
    height = 1400;
    api.items = [mkItem("followup", 10, 0, { sort: { createdMs: T0 + 120_000, activityMs: T0 + 120_000 }, content: "while reading" }), ...api.items];
    api.now = T0 + 120_000;
    window.dispatchEvent(new CustomEvent("interactions:changed", { detail: { leadId: 1 } }));
    await screen.findByText("while reading");
    expect(box().scrollTop).toBe(100);
  });

  it("another lead opens at its own bottom", async () => {
    api.items = [mkItem("followup", 1, 1)];
    const v = render(<LeadInteractionTimeline leadId={1} currentUser={admin} pollMs={0} />); await ready();
    box().scrollTop = 0; fireEvent.scroll(box());
    api.leadId = "2"; api.items = [mkItem("followup", 5, 1, { content: "lead two" })];
    v.rerender(<LeadInteractionTimeline leadId={2} currentUser={admin} pollMs={0} />);
    await screen.findByText("lead two");
    expect(box().scrollTop).toBe(1000);
  });
});

// ── tag to reply, and role colours ─────────────────────────────────────────────────────────────
describe("tag a message to reply, and who-said-it colours", () => {
  const authorOf = (role: string | null, name = "Someone") => ({ id: 1, name, role });
  const withReplies = () => mkItem("cp_feedback", "t1", 1, {
    content: "Thread starter", author: authorOf("admin", "Ava Admin"),
    meta: threadMeta({ canReply: true, replies: [reply({ id: "r1", comment: "Sourcing answer", author: { name: "Sol Sourcing", label: "Sourcing Manager · Sol", role: "sourcing manager" } }), reply({ id: "r2", comment: "Sales note", author: { name: "Sam Sales", label: "x", role: "sales manager" } })] }),
  });

  it("tagging a reply quotes THAT reply: one CP Feedback reply, no follow-up, and the box returns to normal", async () => {
    api.items = [withReplies()]; mount(); await ready();
    const replyBtn = screen.getAllByRole("button", { name: /^Reply to Sol Sourcing/ })[0];
    fireEvent.click(replyBtn);
    expect(screen.getByTestId("reply-tag").textContent).toMatch(/Sol Sourcing/);
    expect(screen.getByTestId("reply-tag").textContent).toMatch(/Sourcing answer/);
    expect(screen.queryByTestId("thread-toggle")).toBeNull(); // the toggle is irrelevant while replying
    fireEvent.change(screen.getByLabelText("Reply", { selector: "textarea" }), { target: { value: "Thanks Sol" } });
    fireEvent.click(screen.getByRole("button", { name: /Send reply/ }));
    await waitFor(() => expect(writes.some((w) => /\/replies$/.test(w.url))).toBe(true));
    expect(writes.find((w) => /\/replies$/.test(w.url))!.body).toEqual({ comment: "Thanks Sol", quotedReplyId: "r1" });
    expect(writes.filter((w) => w.url === "/api/followups" || w.url === "/api/cp-feedback")).toHaveLength(0);
    await waitFor(() => expect(screen.queryByTestId("reply-tag")).toBeNull());
    expect(screen.getByTestId("interaction-composer").getAttribute("data-destination")).toBe("follow-up");
  });

  it("the tag can be cancelled with the button or Escape, and never survives a lead switch", async () => {
    api.items = [withReplies()];
    const v = render(<LeadInteractionTimeline leadId={1} currentUser={admin} pollMs={0} />); await ready();
    fireEvent.click(screen.getAllByRole("button", { name: /^Reply to / })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel reply" }));
    expect(screen.queryByTestId("reply-tag")).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: /^Reply to / })[0]);
    fireEvent.keyDown(screen.getByLabelText("Reply", { selector: "textarea" }), { key: "Escape" });
    expect(screen.queryByTestId("reply-tag")).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: /^Reply to / })[0]);
    api.leadId = "2"; api.items = [mkItem("followup", 5, 1, { content: "other lead" })];
    v.rerender(<LeadInteractionTimeline leadId={2} currentUser={admin} pollMs={0} />);
    await screen.findByText("other lead");
    expect(screen.queryByTestId("reply-tag")).toBeNull();
  });

  it("dragging a message to the right tags it (swipe), but a short drag or a vertical scroll does not", async () => {
    api.items = [mkItem("cp_feedback", "t1", 1, { content: "Swipe me", meta: threadMeta({ canReply: true }) })];
    mount(); await ready();
    const target = () => (screen.getByText("Swipe me").closest("[data-tagged]") as HTMLElement).lastElementChild as HTMLElement;
    const drag = (dx: number, dy = 0) => {
      fireEvent.pointerDown(target(), { clientX: 10, clientY: 10, pointerId: 1, pointerType: "touch" });
      fireEvent.pointerMove(target(), { clientX: 10 + dx, clientY: 10 + dy, pointerId: 1, pointerType: "touch" });
      fireEvent.pointerUp(target(), { clientX: 10 + dx, clientY: 10 + dy, pointerId: 1, pointerType: "touch" });
    };
    drag(25); expect(screen.queryByTestId("reply-tag")).toBeNull();          // too short
    drag(30, 90); expect(screen.queryByTestId("reply-tag")).toBeNull();      // mostly vertical: a scroll
    drag(90); expect(screen.getByTestId("reply-tag").textContent).toMatch(/Swipe me/);
  });

  it("the bubble is coloured by the author's ROLE; the panel is not", async () => {
    api.items = [
      mkItem("followup", 1, 1, { content: "from admin", author: authorOf("admin", "Ava") }),
      mkItem("followup", 2, 2, { content: "from sourcing", author: authorOf("sourcing manager", "Sol") }),
      mkItem("followup", 3, 3, { content: "from sales", author: authorOf("sales manager", "Sam") }),
      mkItem("followup", 4, 4, { content: "from site head", author: authorOf("site_head", "Sia") }),
      mkItem("followup", 5, 5, { content: "from reception", author: authorOf("receptionist", "Rae") }),
      mkItem("followup", 6, 6, { content: "from a caller", author: authorOf("caller", "Cal") }),
    ];
    mount(); await ready();
    const tagFor = (text: string) => (screen.getByText(text).closest('[data-testid="interaction-item"]') as HTMLElement).querySelector('[data-testid="role-tag"]') as HTMLElement;
    const bubbleOf = (text: string) => screen.getByText(text).closest("div.rounded-2xl") as HTMLElement;
    expect(tagFor("from admin").getAttribute("data-role")).toBe("admin");
    expect(tagFor("from sourcing").getAttribute("data-role")).toBe("sourcing manager");
    expect(tagFor("from sales").getAttribute("data-role")).toBe("sales manager");
    expect(tagFor("from site head").getAttribute("data-role")).toBe("site head");
    expect(tagFor("from reception").getAttribute("data-role")).toBe("receptionist");
    expect(tagFor("from a caller").getAttribute("data-role")).toBe("employee");
    const classes = ["from admin", "from sourcing", "from sales", "from site head", "from reception", "from a caller"].map((x) => bubbleOf(x).className.match(/bg-(violet|emerald|sky|amber|rose|slate)-\d+/)?.[1]);
    expect(new Set(classes).size).toBe(6);                                   // six roles, six different bubble colours
    expect(screen.getByTestId("lead-interaction-timeline").className).not.toMatch(/bg-(violet|emerald|sky|amber|rose)-/); // the panel stays neutral
  });

  it("shows the name and the role as separate pieces (no 'Admin · Admin')", async () => {
    api.items = [mkItem("followup", 1, 1, { content: "hello", author: authorOf("admin", "Ava Admin") })];
    mount(); await ready();
    const item = screen.getByTestId("interaction-item");
    expect(item.textContent).toMatch(/Ava Admin/);
    expect(within(item).getByTestId("role-tag").textContent).toBe("Admin");
    expect(item.textContent).not.toMatch(/Admin\s*·\s*Admin/);
  });

  it("thread replies are coloured by their own author's role", async () => {
    api.items = [withReplies()]; mount(); await ready();
    const roles = screen.getAllByTestId("thread-reply").map((r) => r.querySelector('[data-testid="role-tag"]')!.getAttribute("data-role"));
    expect(roles).toEqual(["sourcing manager", "sales manager"]);
  });
});
