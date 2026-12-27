// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RunNote } from "./designRunNotes";
import { WaitingNotes } from "./WaitingNotes";

const fixture = vi.hoisted(() => ({ runtime: null as unknown, owner: null as unknown, send: vi.fn() }));
vi.mock("@/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/runtime")>(), useLensRuntimeOptional: () => fixture.runtime,
}));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({ useRuntimeCommentsPort: () => ({ sendEntryToRecipient: () => {} }) }));
vi.mock("@/ui/features/comments/sendComment", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/ui/features/comments/sendComment")>(), canSend: () => true,
}));
vi.mock("../useMockupOwner", () => ({ useMockupOwner: () => fixture.owner }));
vi.mock("@/ui/features/explorer/review/sendReviewNote", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/ui/features/explorer/review/sendReviewNote")>(),
  sendReviewItems: async ({ api, path, items }: { api: { open(path: string): Promise<{ versions: { number: number }[] }>; sendEntry(...args: unknown[]): unknown }; path: string;
    items: { mark: { thread: { id: string }; number: number }; entry: { id: string } }[] }) => {
    const version = (await api.open(path)).versions.at(-1)!.number;
    return fixture.send({ notes: items.map(({ mark, entry }) => ({ threadId: mark.thread.id, number: mark.number, entryId: entry.id })),
      entryFor: ({ threadId, entryId }: { threadId: string; entryId: string }) => api.sendEntry(path, threadId, version, entryId) });
  },
}));
vi.mock("@/ui/features/explorer/review/reviewMentions", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/ui/features/explorer/review/reviewMentions")>(),
  reviewSendRoutes: (items: { mark: { thread: { id: string } } }[]) => ({
    routes: [{ key: "builder", label: "builder", seed: "builder", noteIds: items.map(({ mark }) => mark.thread.id) }], unrouted: [],
  }),
}));

const mark = (id: string, number: number, sent: boolean) => ({
  number, thread: { id, state: "open", project_id: null }, version: 1, page: 1, rect: [0, 0, 0, 0], sent, quote: "",
  entries: [{ id: `e-${id}`, number: 1, kind: "note", author: { type: "user", id: "user", label: "Director" }, body: "Wider",
    recipients: sent ? [{ delivery: { state: "accepted_by_bus" } }] : [] }],
});
const note = (id: string, path: string, sent = false, resolved = false) => ({
  threadId: id, path, projectId: null, comments: [], number: 1, boards: [{ revision: path, screen: "page", state: "default", viewport: "desktop" }],
  author: "Director", authorType: "user", body: "Wider", replies: [], quote: "", resolved, sent, unsent: sent ? [] : ["e-" + id], version: 1, rect: [0, 0, 0, 0],
}) as RunNote;
let sent: Record<string, boolean>;
const onSent = vi.fn();
const show = (notes: RunNote[], islandPath: string | null) =>
  <WaitingNotes notes={notes} islandPath={islandPath} labelOf={(n) => n.path.slice(1)} sourceAgent={null} onSent={onSent} />;

beforeEach(() => {
  sent = {};
  onSent.mockReset();
  fixture.send.mockReset().mockImplementation(async ({ notes }: { notes: { threadId: string }[] }) => {
    for (const { threadId } of notes) sent[threadId] = true;
    return { sent: ["builder"], failed: [], notices: [] };
  });
  fixture.owner = { project: null, standalone: true, ownership: { saving: false, loading: false }, target: null,
    delivery: { loading: false, targets: [{}], unavailableReason: "" } };
  fixture.runtime = { comments: { review: {
    open: vi.fn(async (path: string) => ({ path, versions: [{ number: 1 }, { number: 3 }], marks: [mark(path, 1, !!sent[path])] })),
    sendEntry: vi.fn(async () => ({ id: "entry" })),
  } } };
});
afterEach(cleanup);

it("keeps Send for a note on an earlier version while a newer one is shown", async () => {
  const view = render(show([note("/first", "/first")], "/first"));
  // The shown board has its own Send.
  expect(screen.queryByRole("button")).toBeNull();
  view.rerender(show([note("/first", "/first")], "/second"));
  const send = await screen.findByRole("button", { name: "Send 1 to builder" });
  expect(screen.getByText("first")).toBeTruthy();
  act(() => {
    send.click();
    send.click();
  });
  await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
  expect(fixture.send).toHaveBeenCalledTimes(1);
  const call = fixture.send.mock.calls[0]![0];
  expect(call.notes).toEqual([{ threadId: "/first", number: 1, entryId: "e-/first" }]);
  await call.entryFor(call.notes[0]);
  const review = (fixture.runtime as { comments: { review: { sendEntry: ReturnType<typeof vi.fn> } } }).comments.review;
  expect(review.sendEntry).toHaveBeenCalledWith("/first", "/first", 3, "e-/first");
  // The answer stays readable after the last note stops waiting.
  view.rerender(show([note("/first", "/first", true)], "/second"));
  expect(await screen.findByText(/Sent to/)).toBeTruthy();
});

it("has one line per version, and none when nothing waits or a note is resolved", async () => {
  const view = render(show([note("/first", "/first"), note("/second", "/second"), note("/third", "/third", false, true)], null));
  expect(await screen.findAllByRole("button", { name: "Send 1 to builder" })).toHaveLength(2);
  sent = { "/first": true, "/second": true };
  view.rerender(show([note("/first", "/first", true), note("/second", "/second", true)], null));
  await act(async () => {});
  expect(screen.queryByRole("button")).toBeNull();
});

it("says why it cannot send, and keeps the note when sending fails", async () => {
  fixture.owner = { ...(fixture.owner as object), delivery: null };
  const view = render(show([note("/first", "/first")], null));
  expect(await screen.findByText("Agent delivery is unavailable")).toBeTruthy();
  expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(true);
  view.unmount();
  fixture.owner = { ...(fixture.owner as object), delivery: { loading: false, targets: [{}], unavailableReason: "" } };
  fixture.send.mockRejectedValueOnce(new Error("The agent is offline."));
  render(show([note("/first", "/first")], null));
  fireEvent.click(await screen.findByRole("button", { name: "Send 1 to builder" }));
  expect((await screen.findByRole("alert")).textContent).toContain("The agent is offline.");
  expect(screen.getByRole("button", { name: "Send 1 to builder" })).toBeTruthy();
});

it("counts and sends every comment of a note, not only its newest", async () => {
  const several = { ...mark("/first", 1, false) };
  several.entries = [1, 2, 3].map((number) => ({ ...several.entries[0]!, id: "e" + number, number, body: "Comment " + number }));
  (fixture.runtime as { comments: { review: { open: ReturnType<typeof vi.fn> } } }).comments.review.open
    .mockResolvedValue({ path: "/first", versions: [{ number: 1 }], marks: [several] });
  const waiting = note("/first", "/first");
  waiting.unsent = ["e1", "e2", "e3"];
  render(show([waiting], null));
  fireEvent.click(await screen.findByRole("button", { name: "Send 3 to builder" }));
  await waitFor(() => expect(fixture.send).toHaveBeenCalledTimes(1));
  expect(fixture.send.mock.calls[0]![0].notes.map(({ entryId }: { entryId: string }) => entryId)).toEqual(["e1", "e2", "e3"]);
});
