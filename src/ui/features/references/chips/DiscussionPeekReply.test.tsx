// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import PeekCard from "./peekCards";
import { resetAgentPeekDraftsForTests } from "./agentPeekDrafts";

const { latest, threadState, delivery, phone } = vi.hoisted(() => ({
  latest: vi.fn(), threadState: vi.fn(), delivery: vi.fn(), phone: { value: false },
}));
vi.mock("./discussionReference", () => ({
  loadDiscussionRecent: latest,
  loadDiscussionThreadState: threadState,
  takesReply: ({ ownerKind }: { ownerKind: string }) => ownerKind === "task" || ownerKind === "decision",
}));
vi.mock("@/stores/extensions/commentDelivery", () => ({ useProjectCommentDelivery: delivery }));
vi.mock("@/ui/design/utils/phonePeek", async original => ({
  ...await original<object>(), usePhoneLayout: () => phone.value,
}));

const discussion = Object.freeze({
  ownerKind: "task", ownerId: "task-7", ownerRef: "T-7", ownerTitle: "Ship report", projectId: "project",
  threadId: "thread-42", threadRef: "TH-42", threadTitle: "Review the report", assigneeId: "agent-navigator", decisionAsker: null,
}) as never;

const append = vi.fn();
const listThreads = vi.fn();

function storedEntry(body: string) {
  return {
    id: "entry-3", ref: "TH-42#3", number: 3, thread_id: "thread-42", kind: "note", body,
    created_at: Date.now(), author: { type: "user", id: "user", label: "You" },
  };
}

// Stored rows as the store returns them: an agent's relayed reply, then the user's note.
function twoAuthors() {
  const now = Date.now();
  return [
    { id: "entry-3", ref: "TH-42#3", number: 3, thread_id: "thread-42", kind: "reply", body: "Should the totals include late orders?",
      source: "relay", relay: { provider_id: "nexus", message_id: "m-3" }, author: { type: "agent", id: "agent-navigator", label: "Navigator" },
      created_at: now - 8 * 60_000 },
    { id: "entry-5", ref: "TH-42#5", number: 5, thread_id: "thread-42", kind: "note", body: "Yes, mark them as late.",
      source: "local_user", author: { type: "user", label: "Host" }, created_at: now - 4 * 60_000 },
  ];
}

beforeEach(() => {
  resetAgentPeekDraftsForTests();
  phone.value = false;
  latest.mockReset().mockResolvedValue({ status: "entries", entries: twoAuthors(), replies: 3 });
  threadState.mockReset().mockResolvedValue({ state: "open", closedReason: null });
  delivery.mockReset().mockReturnValue(null);
  append.mockReset().mockImplementation(async (_id: string, input: { body: string }) => storedEntry(input.body));
  // The subject's newest thread is a different one: the reply must not follow it.
  listThreads.mockReset().mockResolvedValue({ threads: [], threads_before: null, last_sent: null, subject_closed: null });
  installLensRuntime(createTestRuntime({
    comments: { append, listThreads, listEntries: vi.fn(), latestEntryId: async () => null },
  } as never));
});
afterEach(cleanup);

function renderPeek() {
  const open = vi.fn();
  const onClose = vi.fn();
  const view = render(<PeekCard target={{ kind: "discussion", discussion }} actions={{ label: "Open discussion", open }}
    expanded={false} onExpand={() => undefined} onClose={onClose} />);
  return { ...view, open, onClose };
}

async function replyField() {
  return await screen.findByRole("textbox", { name: "Reply to Review the report" }) as HTMLInputElement;
}

describe("replying from a discussion reference's peek", () => {
  it("posts the reply to exactly the referenced thread through the comment path", async () => {
    renderPeek();
    const field = await replyField();
    expect(field.placeholder).toBe("Reply…");
    fireEvent.change(field, { target: { value: "  Published, thanks.  " } });
    fireEvent.click(screen.getByRole("button", { name: "Post reply" }));
    await waitFor(() => expect(append).toHaveBeenCalledTimes(1));
    expect(append).toHaveBeenCalledWith("thread-42", { kind: "note", body: "Published, thanks." });
    await waitFor(() => expect(field.value).toBe(""));
    expect(screen.queryByRole("alert")).toBeNull();
    // Delivery is resolved for the thread's own ticket owner, as every comment surface does.
    expect(delivery).toHaveBeenCalledWith({ projectId: "project", assigneeId: "agent-navigator" });
  });

  it("keeps the draft and shows the error when posting fails", async () => {
    append.mockRejectedValueOnce(new Error("store is busy"));
    const first = renderPeek();
    const field = await replyField();
    fireEvent.change(field, { target: { value: "Please re-run it." } });
    fireEvent.submit(field.closest("form")!);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBeTruthy();
    expect(field.value).toBe("Please re-run it.");
    // The draft outlives the peek: closing and reopening it shows the same text.
    first.unmount();
    renderPeek();
    expect((await replyField()).value).toBe("Please re-run it.");
    fireEvent.click(screen.getByRole("button", { name: "Post reply" }));
    await waitFor(() => expect(append).toHaveBeenCalledTimes(2));
    expect(append).toHaveBeenLastCalledWith("thread-42", { kind: "note", body: "Please re-run it." });
  });

  it.each([
    ["a closed thread", () => threadState.mockResolvedValue({ state: "closed", closedReason: "ticket done" })],
    ["a closed ticket", () => listThreads.mockResolvedValue({ threads: [], threads_before: null, last_sent: null, subject_closed: "closed" })],
  ])("offers no reply on %s and keeps the open action", async (_label, close) => {
    close();
    const { open } = renderPeek();
    expect(await screen.findByText("Discussion closed")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /Post reply|Save comment|Send to/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open discussion" }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(append).not.toHaveBeenCalled();
  });

  it("offers no reply until the thread's state is known", async () => {
    threadState.mockResolvedValue(null);
    renderPeek();
    await screen.findByText("Yes, mark them as late.");
    await act(async () => undefined);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Open discussion" })).toBeTruthy();
  });

  it("keeps opening the thread as its own action beside the reply", async () => {
    const { open, onClose } = renderPeek();
    const field = await replyField();
    fireEvent.change(field, { target: { value: "draft" } });
    const action = screen.getByRole("button", { name: "Open discussion" });
    expect(action.textContent).toBe("");
    expect(action.closest("form")).toBeNull();
    // Drawn after the reply, in the same foot row.
    const foot = action.parentElement!;
    expect(foot.className).toContain("lens-discussion-foot");
    expect(foot.firstElementChild?.tagName).toBe("FORM");
    fireEvent.click(action);
    expect(open).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(field.value).toBe("draft");
  });

  it("lays the reply out for a phone: no header tools, sheet closes before opening, 44px targets", async () => {
    phone.value = true;
    const { open, onClose } = renderPeek();
    const field = await replyField();
    expect(screen.queryByRole("button", { name: "Expand" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    const foot = field.closest(".lens-discussion-foot") as HTMLElement;
    expect(within(foot).getByRole("button", { name: "Post reply" })).toBeTruthy();
    fireEvent.click(within(foot).getByRole("button", { name: "Open discussion" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
    expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(open.mock.invocationCallOrder[0]);
    const css = readFileSync(resolve(__dirname, "chips.css"), "utf8");
    expect(css).toMatch(/\.lens-phone-sheet \.lens-discussion-reply button \{ width: 44px; height: 44px; \}/);
    expect(css).toMatch(/\.lens-phone-sheet \.lens-discussion-reply input \{ height: 44px;/);
  });
});

describe("the discussion peek's header and latest comments", () => {
  it("shows the stored reply count and the latest two comments oldest first with resolved authors and avatars", async () => {
    const { container } = renderPeek();
    const list = await screen.findByRole("list", { name: "Latest comments" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map(row => row.querySelector("b")?.textContent)).toEqual(["Navigator", "Host"]);
    expect(rows.map(row => row.querySelector("p")?.textContent)).toEqual(["Should the totals include late orders?", "Yes, mark them as late."]);
    expect(rows[0].querySelector(".lens-comments-avatar")?.getAttribute("data-avatar")).toBe("identicon");
    expect(rows[1].querySelector(".lens-comments-avatar")?.getAttribute("data-avatar")).toBe("user");
    expect(screen.getByText("3 replies")).toBeTruthy();
    expect(container.textContent).not.toMatch(/\b(T|TH)-\d/);
  });

  it("omits the count when it is not available, and says nothing about replies", async () => {
    latest.mockResolvedValue({ status: "entries", entries: twoAuthors(), replies: null });
    const { container } = renderPeek();
    await screen.findByText("Yes, mark them as late.");
    expect(container.textContent).not.toMatch(/repl(y|ies)\b/i);
    expect(container.textContent).not.toMatch(/\b(T|TH)-\d/);
  });

  it("omits the count when the comments cannot be read", async () => {
    latest.mockResolvedValue({ status: "unavailable" });
    const { container } = renderPeek();
    await screen.findByText("Latest comments unavailable.");
    expect(container.textContent).not.toMatch(/\d+ repl|No replies/);
  });

  it.each([[0, "No replies"], [1, "1 reply"]])("words a count of %i as %s", async (replies, words) => {
    latest.mockResolvedValue({ status: "entries", entries: twoAuthors().slice(1), replies });
    renderPeek();
    expect(await screen.findByText(words)).toBeTruthy();
  });
});
