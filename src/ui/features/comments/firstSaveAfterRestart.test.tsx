// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CommentsPort } from "@/ports/comments/CommentsPort";

beforeEach(() => window.localStorage.clear());
afterEach(() => { document.body.innerHTML = ""; });

const thread = { id: "t1", alias: "TH-1", state: "open", title: null, subjectAlias: "T-1", entryCount: 1, createdAt: 1, closedAt: null };
const entry = { id: "e1", alias: "TH-1#1", number: 1, threadId: "t1", author: { kind: "user", label: "User" }, provenance: "local", body: "Do they add up?", createdAt: 1, delivery: [] };

/** Lens started anew, with the same storage, and the comments of one ticket open. */
async function lens(open: NonNullable<CommentsPort["openWithEntry"]>) {
  vi.resetModules();
  const [{ createElement }, { fireEvent, render, screen, waitFor }, { CommentThreads }] = await Promise.all([
    import("react"), import("@testing-library/react"), import("./CommentThreads")]);
  const port = { subjectKey: () => "a", listThreads: async () => ({ threads: [], olderThreads: null }), listEntries: vi.fn(), openThread: vi.fn(),
    appendComment: vi.fn(), closeThread: vi.fn(), reopenThread: vi.fn(), listRecipients: async () => [], addRecipient: vi.fn(), removeRecipient: vi.fn(),
    subscribe: () => () => undefined, openWithEntry: open } as unknown as CommentsPort;
  const view = render(createElement(CommentThreads, { subject: { kind: "task", taskId: "a" }, port }));
  const field = await screen.findByRole<HTMLTextAreaElement>("textbox");
  return { field, waitFor,
    write: (text: string) => fireEvent.change(field, { target: { value: text } }),
    save: () => fireEvent.click(screen.getByRole("button", { name: "Send first comment of a new comment thread" })),
    quit: () => view.unmount() };
}

it("saves an unchanged text under its ID after Lens was started again, and a changed one under another", async () => {
  const lost = vi.fn<NonNullable<CommentsPort["openWithEntry"]>>().mockRejectedValue(new Error("Nexus did not answer"));
  const first = await lens(lost);
  first.write("Do they add up?");
  first.save();
  await first.waitFor(() => expect(lost).toHaveBeenCalledTimes(1));
  await first.waitFor(() => expect(first.field.disabled).toBe(false));
  first.quit();

  const second = await lens(lost);
  await second.waitFor(() => expect(second.field.value).toBe("Do they add up?"));
  second.save();
  await second.waitFor(() => expect(lost).toHaveBeenCalledTimes(2));
  expect(lost.mock.calls[1]![2]).toBe(lost.mock.calls[0]![2]);
  await second.waitFor(() => expect(second.field.disabled).toBe(false));
  second.write("Do they add up now?");
  second.save();
  await second.waitFor(() => expect(lost).toHaveBeenCalledTimes(3));
  expect(lost.mock.calls[2]![2]).not.toBe(lost.mock.calls[0]![2]);
  second.quit();
});

it("gives the same words a new ID once they were saved", async () => {
  const saved = vi.fn<NonNullable<CommentsPort["openWithEntry"]>>().mockResolvedValue({ thread, entry } as never);
  const first = await lens(saved);
  first.write("Do they add up?");
  first.save();
  await first.waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
  await first.waitFor(() => expect(JSON.stringify({ ...window.localStorage })).not.toContain("Do they add up?"));
  first.quit();
  const second = await lens(saved);
  second.write("Do they add up?");
  second.save();
  await second.waitFor(() => expect(saved).toHaveBeenCalledTimes(2));
  expect(saved.mock.calls[1]![2]).not.toBe(saved.mock.calls[0]![2]);
  second.quit();
});
