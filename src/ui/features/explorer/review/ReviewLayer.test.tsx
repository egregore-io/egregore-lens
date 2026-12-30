// @vitest-environment jsdom
import { reviewEntry } from "./reviewEntryTestKit";
import { useEffect } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CommentMentionControl } from "@/ui/features/comments/CommentMentions";
import { useToasts } from "@/stores/toasts";
import { ReviewLayer } from "./ReviewLayer";
import { ReviewNoteDraftContext, type ReviewNoteDraft } from "./reviewDraftContext";
import type {
  ReviewAnchor,
  ReviewCanvasRenderProps,
  ReviewLayerProps,
  ReviewNote,
  ReviewTextEdit,
} from "./reviewTypes";

afterEach(cleanup);

const anchor: ReviewAnchor = {
  page: 2,
  x: 0.2,
  y: 0.3,
  width: 0.4,
  height: 0.2,
};
const edit: ReviewTextEdit = {
  key: "p2-text1",
  page: 2,
  before: "First",
  after: "Revised",
  anchor,
};

function TestCanvas(props: ReviewCanvasRenderProps) {
  useEffect(() => {
    props.onPageCount(3);
  }, [props.onPageCount]);
  return (
    <div>
      <button onClick={() => props.onAnchor(anchor)}>Select region</button>
      <button onClick={() => props.onTextEdit(edit)}>Edit paragraph</button>
      <button onClick={() => props.onOpenNote("a")}>Toggle note a</button>
      <button onClick={() => props.onOpenNote("b")}>Toggle note b</button>
      <output>
        {props.jumpTo?.id} {props.tool} {props.zoom}{" "}
        {props.cardMinimized ? "minimized" : "expanded"}
      </output>
      {props.card}
    </div>
  );
}

function note(
  id: string,
  number: number,
  author: string,
  resolved = false,
): ReviewNote {
  return {
    id,
    number,
    anchor,
    version: 1,
    resolved,
    state: "unsent",
    entries: [reviewEntry({ author, body: "Comment " + id, time: "10:00" })],
  };
}
const a = note("a", 1, "Host");
const b = note("b", 2, "Bot", true);
function setup(overrides: Partial<ReviewLayerProps> = {}) {
  const props: ReviewLayerProps = {
    fileName: "brief.pdf",
    kind: "pdf",
    versions: [{ number: 1, author: "Host" }],
    version: 1,
    notes: [a, b],
    recipientLabel: "Triage",
    renderCanvas: (p) => <TestCanvas {...p} />,
    onVersionChange: vi.fn(),
    onCreateNote: vi.fn().mockResolvedValue("new"),
    onReply: vi.fn().mockResolvedValue(undefined),
    onResolve: vi.fn().mockResolvedValue(undefined),
    onDelete: vi.fn().mockResolvedValue(undefined),
    onKeep: vi.fn().mockResolvedValue(undefined),
    onSend: vi.fn().mockResolvedValue(undefined),
    // slice 1: the host says who each waiting note goes to (the Send island's chips).
    sendRoutes: [{ key: "triage", label: "Triage", seed: "triage", noteIds: ["a", "b"] }],
    onSaveEdits: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  const view = render(<ReviewLayer {...props} />);
  return { props, view };
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });

it.each(["desktop", "phone"] as const)("docks mock-up notes on %s, orients pin and row selections and marks missing targets", (mockupDock) => {
  const { view, props } = setup({
    mockupDock,
    onNotesOpenChange: vi.fn(),
    notesLayout: "floating",
    notesOpen: true,
    hideFloatingCardWhenNotesOpen: true,
    renderCanvas: (p) => <>
      <TestCanvas {...p} />
      <button onClick={() => p.onMissingNotes?.(["a"])}>Report missing</button>
      <button onClick={() => p.onMissingNotes?.([])}>Report found</button>
    </>,
  });
  const layer = view.container.querySelector(".review-layer")!;
  expect(layer.getAttribute("data-mockup-dock")).toBe(mockupDock);
  if (mockupDock === "phone") expect(screen.queryByRole("button", {name: /^(Float|Dock) notes$/})).toBeNull();
  fireEvent.click(button("Toggle note a"));
  expect(view.container.querySelector("output")?.textContent).toContain("a note");
  fireEvent.click(button("Report missing"));
  expect(button(/Comment a/).textContent).toContain("Not in this version");
  fireEvent.click(button("Resolved 1"));
  expect(button(/Comment b/).textContent).not.toContain("Not in this version");
  fireEvent.click(button(/Comment b/));
  expect(view.container.querySelector("output")?.textContent).toContain("b note");
  expect(view.container.querySelector(".review-rail-thread [aria-label='Note 2']")).toBeTruthy();
  expect(document.activeElement?.getAttribute("aria-label")).toBe(mockupDock === "phone" ? "Note 2" : "Reply");
  fireEvent.click(button("Report found"));
  expect(screen.queryByText("Not in this version")).toBeNull();
  view.rerender(<ReviewLayer {...props} notesOpen={false} />);
  expect(layer.hasAttribute("data-mockup-dock")).toBe(false);
  expect(screen.queryByRole("complementary", { name: "Notes" })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(button("Toggle note a"));
  expect(props.onNotesOpenChange).toHaveBeenCalledWith(true);
});

it("remembers floating Notes, keeps jumps and hands the thread back to the pin on close", () => {
  const { view, props } = setup({
    mockupDock: "desktop", notesLayout: "floating", notesOpen: true,
    hideFloatingCardWhenNotesOpen: true, onNotesOpenChange: vi.fn(),
  });
  fireEvent.click(button("Float notes"));
  expect(view.container.querySelector("[data-mockup-dock]")).toBeNull();
  fireEvent.click(button(/Comment a/));
  expect(view.container.querySelector("output")?.textContent).toContain("a note");
  fireEvent.click(button("Close notes"));
  expect(props.onNotesOpenChange).toHaveBeenCalledWith(false);
  view.rerender(<ReviewLayer {...props} notesOpen={false} />);
  expect(screen.getByRole("dialog", {name:"Note 1"})).toBeTruthy();
  fireEvent.click(button("Toggle note b"));
  expect(view.container.querySelector("output")?.textContent).toContain("b note");
  expect(props.onNotesOpenChange).not.toHaveBeenCalledWith(true);
  view.unmount();
  const next = setup(props);
  fireEvent.click(button("Dock notes"));
  expect(next.view.container.querySelector("[data-mockup-dock='desktop']")).toBeTruthy();
});

it("creates a region note only after its required text is saved; cancel drops it", async () => {
  const { props } = setup();
  fireEvent.click(button("Select region"));
  expect((button("Save") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(button("Close"));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(button("Select region"));
  const field = screen.getByRole("textbox", { name: /what should change/i });
  fireEvent.change(field, { target: { value: "  Narrow the rail  " } });
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  await waitFor(() =>
    expect(props.onCreateNote).toHaveBeenCalledWith(anchor, "Narrow the rail", []),
  );
  expect(props.onSend).not.toHaveBeenCalled();
});
it("folds the resolved ones, filters by author and jumps from a page-grouped row to the pin", () => {
  setup();
  expect(screen.queryByText("Comment b")).toBeNull();
  fireEvent.click(button("Resolved 1"));
  expect(screen.getByText("Comment b")).toBeTruthy();
  fireEvent.click(button("Only Host"));
  expect(screen.queryByText("Comment b")).toBeNull();
  fireEvent.click(button(/Comment a/));
  expect(screen.getByRole("dialog", { name: "Note 1" })).toBeTruthy();
  expect(screen.getAllByRole("status").some((said) => said.textContent?.includes("a note"))).toBe(true);
});
it("routes replies, resolution, reopening and deletion to the selected thread", async () => {
  const { props, view } = setup();
  fireEvent.click(button(/Comment a/));
  const input = screen.getByRole("textbox", { name: "Reply" });
  fireEvent.change(input, { target: { value: "Tighter please" } });
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  await waitFor(() =>
    expect(props.onReply).toHaveBeenCalledWith("a", "Tighter please", []),
  );
  fireEvent.click(button("Resolve"));
  await waitFor(() => expect(props.onResolve).toHaveBeenCalledWith("a", true));
  view.rerender(
    <ReviewLayer {...props} notes={[{ ...a, resolved: true }, b]} />,
  );
  fireEvent.click(button("Reopen"));
  await waitFor(() => expect(props.onResolve).toHaveBeenCalledWith("a", false));
  fireEvent.click(button("Delete"));
  await waitFor(() => expect(props.onDelete).toHaveBeenCalledWith("a"));
});
it("the Send island has no camera; it sends the waiting notes and shows Nexus's answer per recipient", async () => {
  const { props, view } = setup({
    onSend: vi.fn().mockResolvedValue({
      sent: ["Triage"],
      failed: [{ label: "bot", error: "Gateway refused: session closed" }],
      notices: ["@zed isn't a live agent."],
    }),
  });
  expect(screen.queryByRole("button", { name: "Include screenshot" })).toBeNull();
  fireEvent.click(button("Send 1 to Triage"));
  await waitFor(() => expect(props.onSend).toHaveBeenCalledExactlyOnceWith(["a"]));
  view.rerender(<ReviewLayer {...props} notes={[{ ...a, state: "sent" }, b]} />);
  const island = await screen.findByRole("group", { name: "Send waiting notes" });
  expect(within(island).getByRole("status").textContent).toBe("Sent to @Triage");
  expect(within(island).getAllByRole("alert").map((line) => line.textContent)).toEqual([
    "Not sent to @bot: Gateway refused: session closed",
    "@zed isn't a live agent.",
  ]);
  // No Retry anywhere: what was not sent stays said, and nothing sends again by itself.
  expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  expect(props.onSend).toHaveBeenCalledTimes(1);
});
it("no comment box offers a screenshot", () => {
  setup();
  fireEvent.click(button("Select region"));
  expect(screen.queryByRole("button", { name: "Include screenshot" })).toBeNull();
});
it("the working banner lists every recipient it was sent to, owner first, as Sent to chips", () => {
  const { props, view } = setup();
  view.rerender(
    <ReviewLayer
      {...props}
      notes={[{ ...a, state: "working", sentTo: [{ label: "bot", seed: "a_bot" }, { label: "Triage", seed: "a_triage" }] }, b]}
    />,
  );
  const banner = screen.getByLabelText("Delivered to Triage, bot");
  expect([...banner.querySelectorAll(".lens-comments-mention-chip")].map((chip) => chip.textContent)).toEqual([
    "@Triage",
    "@bot",
  ]);
  expect(screen.getByText("Waiting for v2")).toBeTruthy();
  expect(view.container.querySelector(".review-spinner")).toBeNull();
});
it("sends only eligible notes and reflects working and returned versions from the controller", async () => {
  const { props, view } = setup();
  fireEvent.click(button("Send 1 to Triage"));
  await waitFor(() => expect(props.onSend).toHaveBeenCalledWith(["a"]));
  view.rerender(
    <ReviewLayer {...props} notes={[{ ...a, state: "working" }, b]} />,
  );
  expect(screen.getByText("Delivered to @Triage")).toBeTruthy();
  expect(screen.getByText("Waiting for v2")).toBeTruthy();
  expect(screen.getByText("Waiting for Triage")).toBeTruthy();
  fireEvent.click(button(/Comment a/));
  expect(
    within(screen.getByRole("dialog")).getByText("Waiting for Triage"),
  ).toBeTruthy();
  // slice 1: nothing waits, so there is no Send to press (the island confirms, then leaves).
  expect(screen.queryByRole("button", { name: /^Send \d/ })).toBeNull();
  view.rerender(
    <ReviewLayer
      {...props}
      versions={[...props.versions, { number: 2, author: "Triage" }]}
      version={2}
      notes={[{ ...a, state: "ready", addressedVersion: 2 }, b]}
    />,
  );
  fireEvent.click(button("Next"));
  expect(screen.getByRole("dialog", { name: "Note 1" })).toBeTruthy();
  fireEvent.click(button("Accept all"));
  await waitFor(() => expect(props.onResolve).toHaveBeenCalledWith("a", true));
});
it("offers Send again at a note whose returned file was not taken, once per click, and says why it failed", async () => {
  let fail: (reason: Error) => void = () => undefined;
  const onSendAgain = vi.fn(() => new Promise<void>((_, reject) => { fail = reject; }));
  setup({ notes: [{ ...a, state: "sent", outdated: true, resend: true }, { ...b, state: "sent" }], onSendAgain });
  fireEvent.click(button(/Comment a/));
  expect(screen.getByText("The returned version was not taken.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Still applies" })).toBeNull();
  fireEvent.click(button("Send again"));
  fireEvent.click(button("Send again"));
  expect(onSendAgain.mock.calls).toEqual([["a"]]);
  expect((button("Send again") as HTMLButtonElement).disabled).toBe(true);
  await act(async () => fail(new Error("Not sent to @bot: offline")));
  expect(screen.getByText("Not sent to @bot: offline")).toBeTruthy();
  fireEvent.click(button("Resolved 1"));
  fireEvent.click(button(/Comment b/));
  expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
});
it("keeps outdated notes and exposes earlier versions without newer notes", async () => {
  const { props, view } = setup({
    version: 2,
    versions: [
      { number: 1, author: "Host" },
      { number: 2, author: "Host" },
    ],
    notes: [
      { ...a, outdated: true },
      { ...b, version: 2 },
    ],
  });
  fireEvent.click(button(/Comment a/));
  fireEvent.click(button("Still applies"));
  await waitFor(() => expect(props.onKeep).toHaveBeenCalledWith("a"));
  fireEvent.click(button("v1"));
  expect(props.onVersionChange).toHaveBeenCalledWith(1);
  view.rerender(<ReviewLayer {...props} version={1} />);
  expect(screen.queryByText("Comment b")).toBeNull();
});
it("collects text edits, supports discard or a version save, and disables editing on images", async () => {
  const { props, view } = setup();
  fireEvent.click(button("Edit text"));
  fireEvent.click(button("Edit paragraph"));
  expect((button("Send 1 to Triage") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(button("Discard"));
  expect(screen.queryByText("Save as v2")).toBeNull();
  fireEvent.click(button("Edit paragraph"));
  fireEvent.click(button("Save as v2"));
  await waitFor(() => expect(props.onSaveEdits).toHaveBeenCalledWith([edit]));
  view.rerender(<ReviewLayer {...props} kind="image" />);
  expect((button("Edit text") as HTMLButtonElement).disabled).toBe(true);
});
it("supports scoped tool shortcuts, zoom, Escape, and failed save retry with the draft intact", async () => {
  const { props } = setup({
    onCreateNote: vi
      .fn()
      .mockRejectedValueOnce(new Error("Disk unavailable"))
      .mockResolvedValue("new"),
  });
  fireEvent.keyDown(button("Note"), { key: "e" });
  expect(button("Edit text").getAttribute("aria-pressed")).toBe("true");
  fireEvent.keyDown(button("Edit text"), { key: "n" });
  expect(button("Note").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button("Zoom in"));
  expect(screen.getByText("120%")).toBeTruthy();
  fireEvent.click(button("Zoom out"));
  expect(screen.getByText("100%")).toBeTruthy();
  fireEvent.click(button("Select region"));
  const dialog = screen.getByRole("dialog");
  const field = within(dialog).getByRole("textbox");
  fireEvent.change(field, { target: { value: "Move this" } });
  fireEvent.click(button("Save"));
  await screen.findByText("Disk unavailable");
  expect((field as HTMLTextAreaElement).value).toBe("Move this");
  fireEvent.click(button("Save"));
  await waitFor(() => expect(props.onCreateNote).toHaveBeenCalledTimes(2));
  fireEvent.click(button("Select region"));
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("pins the rendition for an unsaved note or edit while newer versions arrive", async () => {
  const onEditingVersion = vi.fn();
  const { props, view } = setup({ onEditingVersion });
  fireEvent.click(button("Select region"));
  expect(onEditingVersion).toHaveBeenLastCalledWith(1);
  fireEvent.click(button("Close"));
  expect(onEditingVersion).toHaveBeenLastCalledWith(null);
  fireEvent.click(button("Edit text"));
  fireEvent.click(button("Edit paragraph"));
  expect(onEditingVersion).toHaveBeenLastCalledWith(1);
  view.rerender(
    <ReviewLayer
      {...props}
      versions={[...props.versions, { number: 2, author: "Agent" }]}
    />,
  );
  expect((button("Save as v3") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(button("Discard"));
  expect(onEditingVersion).toHaveBeenLastCalledWith(null);
});
it("allows retry of the remaining note when another note in the batch was accepted", async () => {
  const { props } = setup({
    notes: [
      { ...a, state: "working" },
      { ...b, resolved: false },
    ],
  });
  fireEvent.click(button("Send 1 to Triage"));
  await waitFor(() => expect(props.onSend).toHaveBeenCalledWith(["b"]));
});

it("keeps the displayed version while a reply is being typed and releases it after save", async () => {
  const onEditingVersion = vi.fn();
  setup({ onEditingVersion });
  fireEvent.click(button(/Comment a/));
  const reply = screen.getByRole("textbox", { name: "Reply" });
  fireEvent.change(reply, { target: { value: "One more thing" } });
  expect(onEditingVersion).toHaveBeenLastCalledWith(1);
  fireEvent.keyDown(reply, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(onEditingVersion).toHaveBeenLastCalledWith(null));
});

it("clears the author filter when placing another note", () => {
  setup();
  fireEvent.click(button("Only Bot"));
  fireEvent.click(button("Select region"));
  expect(button("Only Bot").getAttribute("aria-pressed")).toBe("false");
});

it("minimizes to a pin badge preserving unsent reply and draft text, restores focus, and expands on pin or rail click", () => {
  const onEditingVersion = vi.fn();
  setup({ onEditingVersion });

  // Existing thread: type unsent reply, minimize, verify preserved & restore
  fireEvent.click(button(/Comment a/));
  const reply = screen.getByRole("textbox", { name: "Reply" }) as HTMLInputElement;
  fireEvent.change(reply, { target: { value: "Unsent follow-up" } });
  expect(onEditingVersion).toHaveBeenLastCalledWith(1);

  fireEvent.click(button("Minimize"));
  expect(screen.queryByRole("dialog")).toBeNull();
  const restorePin = screen.getByRole("button", { name: "Restore Note 1" });
  expect(restorePin.getAttribute("data-review-minimized-pin")).toBe("a");
  expect(document.activeElement).toBe(restorePin);
  expect(onEditingVersion).toHaveBeenLastCalledWith(1);

  fireEvent.click(restorePin);
  const restoredReply = screen.getByRole("textbox", { name: "Reply" }) as HTMLInputElement;
  expect(restoredReply.value).toBe("Unsent follow-up");
  expect(document.activeElement).toBe(restoredReply);

  // Clicking the page mark pin while minimized restores instead of closing
  fireEvent.click(button("Minimize"));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(button("Toggle note a"));
  expect(
    (screen.getByRole("textbox", { name: "Reply" }) as HTMLInputElement).value,
  ).toBe("Unsent follow-up");

  // Switching to another note opens it expanded
  fireEvent.click(button("Minimize"));
  fireEvent.click(button("Toggle note b"));
  expect(screen.getByRole("dialog", { name: "Note 2" })).toBeTruthy();

  // New draft note: draft text is preserved across minimize -> restore
  fireEvent.click(button("Select region"));
  const draftField = screen.getByRole("textbox", {
    name: /what should change/i,
  }) as HTMLTextAreaElement;
  fireEvent.change(draftField, { target: { value: "Keep this draft" } });
  fireEvent.click(button("Minimize"));
  const draftPin = screen.getByRole("button", { name: "Restore Note 3" });
  expect(draftPin.getAttribute("data-review-minimized-pin")).toBe("draft");
  expect(draftPin.textContent).toContain("Draft");
  fireEvent.click(draftPin);
  expect(
    (
      screen.getByRole("textbox", {
        name: /what should change/i,
      }) as HTMLTextAreaElement
    ).value,
  ).toBe("Keep this draft");
});

it("preserves unsent reply version pin when restoring the same thread from the Notes rail", () => {
  const onEditingVersion = vi.fn();
  setup({ onEditingVersion });

  fireEvent.click(button(/Comment a/));
  const reply = screen.getByRole("textbox", { name: "Reply" });
  fireEvent.change(reply, { target: { value: "Keep version pinned" } });
  expect(onEditingVersion).toHaveBeenLastCalledWith(1);

  fireEvent.click(button("Minimize"));
  expect(onEditingVersion).toHaveBeenLastCalledWith(1);

  // Clicking the active thread's row in ReviewNotesRail calls open(noteId, true)
  fireEvent.click(button(/Comment a/));
  expect(
    (screen.getByRole("textbox", { name: "Reply" }) as HTMLInputElement).value,
  ).toBe("Keep version pinned");
  expect(onEditingVersion).toHaveBeenLastCalledWith(1);
});

it("preserves minimize and close intent while a new-note Save is pending", async () => {
  let finishSave!: (id: string) => void;
  const onCreateNote = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        finishSave = resolve;
      }),
  );
  const { props, view } = setup({ onCreateNote });

  // 1. Minimize while Save is in flight -> stays minimized once saved
  fireEvent.click(button("Select region"));
  fireEvent.change(
    screen.getByRole("textbox", { name: /what should change/i }),
    { target: { value: "Pending minimize" } },
  );
  fireEvent.click(button("Save"));
  fireEvent.click(button("Minimize"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    (document.activeElement as HTMLElement | null)?.getAttribute(
      "data-review-minimized-pin",
    ),
  ).toBe("draft");

  const savedNote = note("new", 3, "Host");
  view.rerender(<ReviewLayer {...props} notes={[a, b, savedNote]} />);
  finishSave("new");
  await waitFor(() =>
    expect(
      (document.activeElement as HTMLElement | null)?.getAttribute(
        "data-review-minimized-pin",
      ),
    ).toBe("new"),
  );
  expect(screen.queryByRole("dialog")).toBeNull();

  // 1b. Inverse focus control: if another control took focus before Save resolves, do NOT steal focus
  fireEvent.keyDown(button("Restore Note 3"), { key: "Escape" });
  fireEvent.click(button("Select region"));
  fireEvent.change(
    screen.getByRole("textbox", { name: /what should change/i }),
    { target: { value: "Pending inverse focus" } },
  );
  fireEvent.click(button("Save"));
  fireEvent.click(button("Minimize"));
  const noteToolBtn = button("Note");
  noteToolBtn.focus();
  expect(document.activeElement).toBe(noteToolBtn);

  const inverseSavedNote = note("new-inv", 4, "Host");
  view.rerender(
    <ReviewLayer {...props} notes={[a, b, savedNote, inverseSavedNote]} />,
  );
  finishSave("new-inv");
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "Restore Note 4" })
        .getAttribute("data-review-minimized-pin"),
    ).toBe("new-inv"),
  );
  expect(document.activeElement).toBe(noteToolBtn);

  // 2. Close while Save is in flight -> stays closed once saved
  fireEvent.keyDown(button("Restore Note 4"), { key: "Escape" });
  expect(screen.queryByRole("button", { name: /Restore Note/ })).toBeNull();
  fireEvent.click(button("Select region"));
  fireEvent.change(
    screen.getByRole("textbox", { name: /what should change/i }),
    { target: { value: "Pending close" } },
  );
  fireEvent.click(button("Save"));
  fireEvent.click(button("Close"));
  expect(screen.queryByRole("dialog")).toBeNull();

  const secondNote = note("new-2", 5, "Host");
  view.rerender(
    <ReviewLayer
      {...props}
      notes={[a, b, savedNote, inverseSavedNote, secondNote]}
    />,
  );
  finishSave("new-2");
  await waitFor(() => expect(onCreateNote).toHaveBeenCalledTimes(3));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button", { name: /Restore Note/ })).toBeNull();
});

it("hides the floating canvas card when Notes side panel is open and preserves draft/reply text across toggles", () => {
  function CanvasWithPins(p: ReviewCanvasRenderProps) {
    useEffect(() => {
      p.onPageCount(1);
    }, [p.onPageCount]);
    return (
      <div data-testid="test-canvas">
        <button onClick={() => p.onAnchor(anchor)}>Select region</button>
        <button onClick={() => p.onOpenNote("a")}>Open pin a</button>
        <button onClick={() => p.onOpenNote("b")}>Open pin b</button>
        <output data-testid="canvas-state">
          {p.activeNoteId ?? "none"}|{p.draftAnchor ? "draft" : "nodraft"}|{p.card ? "hascard" : "nocard"}
        </output>
        <div data-testid="canvas-card-slot">{p.card}</div>
      </div>
    );
  }

  const { props, view } = setup({
    notesLayout: "floating",
    notesOpen: true,
    hideFloatingCardWhenNotesOpen: true,
    renderCanvas: (p) => <CanvasWithPins {...p} />,
  });

  // Draft composer renders inside Notes side panel, not over the canvas
  fireEvent.click(button("Select region"));
  expect(screen.getByTestId("canvas-state").textContent).toBe("none|draft|nocard");
  expect(within(screen.getByTestId("canvas-card-slot")).queryByRole("textbox")).toBeNull();
  const rail = screen.getByRole("complementary", { name: "Notes" });
  const draftField = within(rail).getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement;
  fireEvent.change(draftField, { target: { value: "Keep draft across toggle" } });

  // Closing Notes moves draft card to the floating canvas with text preserved
  view.rerender(
    <ReviewLayer
      {...props}
      notesLayout="floating"
      notesOpen={false}
      hideFloatingCardWhenNotesOpen={true}
      renderCanvas={(p) => <CanvasWithPins {...p} />}
    />,
  );
  expect(screen.getByTestId("canvas-state").textContent).toBe("none|draft|hascard");
  expect(
    (within(screen.getByTestId("canvas-card-slot")).getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement).value,
  ).toBe("Keep draft across toggle");

  // Reopening Notes moves draft card back into the side panel with text preserved
  view.rerender(
    <ReviewLayer
      {...props}
      notesLayout="floating"
      notesOpen={true}
      hideFloatingCardWhenNotesOpen={true}
      renderCanvas={(p) => <CanvasWithPins {...p} />}
    />,
  );
  expect(screen.getByTestId("canvas-state").textContent).toBe("none|draft|nocard");
  expect(
    (within(screen.getByRole("complementary", { name: "Notes" })).getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement).value,
  ).toBe("Keep draft across toggle");

  // Selecting an existing note expands it inline under its row and preserves reply text across toggle
  fireEvent.click(button("Open pin a"));
  const activeRail = screen.getByRole("complementary", { name: "Notes" });
  const replyInput = within(activeRail).getByRole("textbox", { name: "Reply" }) as HTMLInputElement;
  fireEvent.change(replyInput, { target: { value: "Keep reply across toggle" } });

  view.rerender(
    <ReviewLayer
      {...props}
      notesLayout="floating"
      notesOpen={false}
      hideFloatingCardWhenNotesOpen={true}
      renderCanvas={(p) => <CanvasWithPins {...p} />}
    />,
  );
  expect(
    (within(screen.getByTestId("canvas-card-slot")).getByRole("textbox", { name: "Reply" }) as HTMLInputElement).value,
  ).toBe("Keep reply across toggle");

  view.rerender(
    <ReviewLayer
      {...props}
      notesLayout="floating"
      notesOpen={true}
      hideFloatingCardWhenNotesOpen={true}
      renderCanvas={(p) => <CanvasWithPins {...p} />}
    />,
  );
  expect(
    (within(screen.getByRole("complementary", { name: "Notes" })).getByRole("textbox", { name: "Reply" }) as HTMLInputElement).value,
  ).toBe("Keep reply across toggle");

  // Clicking the already-expanded row collapses it; clicking another selects & expands it
  const rowA = within(screen.getByRole("complementary", { name: "Notes" })).getByRole("button", { name: /Comment a/ });
  expect(rowA.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(rowA);
  expect(within(screen.getByRole("complementary", { name: "Notes" })).queryByRole("textbox", { name: "Reply" })).toBeNull();
  fireEvent.click(button("Resolved 1"));
  fireEvent.click(within(screen.getByRole("complementary", { name: "Notes" })).getByRole("button", { name: /Comment b/ }));
  expect(within(screen.getByRole("complementary", { name: "Notes" })).getByRole("textbox", { name: "Reply" })).toBeTruthy();
});

it("resets side-panel filters when clicking an Open pin on the canvas in panelOwnsCard mode", () => {
  setup({
    notesLayout: "floating",
    notesOpen: true,
    hideFloatingCardWhenNotesOpen: true,
  });

  const rail = screen.getByRole("complementary", { name: "Notes" });
  fireEvent.click(within(rail).getByRole("button", { name: "Only Bot" }));
  expect(within(rail).queryByText("Comment a")).toBeNull();

  // Clicking Open pin "a" on the canvas resets the filter and shows the active thread in the side panel
  fireEvent.click(button("Toggle note a"));
  const updatedRail = screen.getByRole("complementary", { name: "Notes" });
  expect(within(updatedRail).getByRole("button", { name: "Only Bot" }).getAttribute("aria-pressed")).toBe("false");
  expect(
    within(updatedRail).getByRole("button", { name: /Comment a/ }).getAttribute("aria-expanded"),
  ).toBe("true");
  expect(within(updatedRail).getByRole("textbox", { name: "Reply" })).toBeTruthy();
});

it("renders human badge for user entries and Identicon for agent entries", () => {
  const userNote: ReviewNote = {
    id: "u1",
    number: 1,
    anchor,
    version: 1,
    resolved: false,
    state: "unsent",
    entries: [
      reviewEntry({ author: "Operator One", authorType: "user", body: "Human note", time: "1m" }),
      reviewEntry({ author: "Triage", authorType: "agent", body: "Agent reply", time: "now" }),
    ],
  };
  const fallbackUserNote: ReviewNote = {
    id: "u2",
    number: 2,
    anchor,
    version: 1,
    resolved: false,
    state: "unsent",
    entries: [reviewEntry({ author: "You", authorType: "user", body: "Fallback note", time: "2m" })],
  };
  const { view: { container } } = setup({ notes: [userNote, fallbackUserNote] });

  fireEvent.click(button(/Human note/));
  const dialog = screen.getByRole("dialog", { name: "Note 1" });
  const [mine, theirs] = [...dialog.querySelectorAll(".lens-comments-card-entry")];
  expect(mine!.textContent).toContain("You");
  expect(mine!.querySelector('[data-avatar="user"]')).toBeTruthy();
  expect(theirs!.textContent).toContain("Triage");
  expect(theirs!.querySelector('[data-avatar="identicon"]')).toBeTruthy();

  fireEvent.click(button(/Fallback note/));
  const dialog2 = screen.getByRole("dialog", { name: "Note 2" });
  expect(dialog2.querySelector('[data-avatar="user"] svg')).toBeTruthy();
  expect(container.querySelectorAll('.review-row [data-avatar="human"]').length).toBe(2);
});

it("preserves an in-progress reply draft when clicking a filtered-out active pin on the canvas in panelOwnsCard mode", () => {
  setup({
    notesLayout: "floating",
    notesOpen: true,
    hideFloatingCardWhenNotesOpen: true,
  });

  fireEvent.click(button("Toggle note a"));
  const rail = screen.getByRole("complementary", { name: "Notes" });
  const replyInput = within(rail).getByRole("textbox", { name: "Reply" }) as HTMLInputElement;
  fireEvent.change(replyInput, { target: { value: "In-progress reply" } });

  // Filter to another author -> active note A disappears from the rail
  fireEvent.click(within(rail).getByRole("button", { name: "Only Bot" }));
  expect(within(rail).queryByText("Comment a")).toBeNull();
  expect(within(rail).queryByRole("textbox", { name: "Reply" })).toBeNull();

  // Clicking A's pin on canvas resets filters and re-displays A's inline thread with the reply draft intact
  fireEvent.click(button("Toggle note a"));
  const updatedRail = screen.getByRole("complementary", { name: "Notes" });
  expect(within(updatedRail).getByRole("button", { name: "Only Bot" }).getAttribute("aria-pressed")).toBe("false");
  expect(
    within(updatedRail).getByRole("button", { name: /Comment a/ }).getAttribute("aria-expanded"),
  ).toBe("true");
  expect(
    (within(updatedRail).getByRole("textbox", { name: "Reply" }) as HTMLInputElement).value,
  ).toBe("In-progress reply");
});

it("freezes mention mutations while Save is held", async () => {
  let finishSave!: (id: string) => void;
  const onCreateNote = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        finishSave = resolve;
      }),
  );
  const mentions: CommentMentionControl = {
    candidates: [
      { key: "link-triage", label: "triage", seed: "triage", pm: true, projectId: "p1" },
    ],
    reachOf: () => ({ notified: false, reason: "Save only" }),
  };
  const { view, props } = setup({ onCreateNote, mentions });

  fireEvent.click(button("Select region"));
  const draftField = screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement;
  fireEvent.change(draftField, { target: { value: "Please ask @triage" } });
  const mentionBtn = screen.getByRole("button", { name: "Mention an agent" }) as HTMLButtonElement;
  // the mention is the chip inside the field (there is no chip row with a remove button).
  const inField = () => [...draftField.closest(".lens-comments-mention-field")!
    .querySelectorAll(".lens-comments-mention-ink .lens-comments-mention-chip")].map((chip) => chip.getAttribute("data-mention"));
  expect(mentionBtn.disabled).toBe(false);
  expect(inField()).toEqual(["triage"]);

  //: a typed @name is the route itself (read from the saved text at Send; no pick).
  expect(draftField.value).toBe("Please ask @triage");

  fireEvent.click(button("Save"));
  fireEvent.click(mentionBtn);
  fireEvent.change(draftField, { target: { value: "Please ask" } });
  expect(draftField.value).toBe("Please ask @triage");
  expect(inField()).toEqual(["triage"]);
  // Held: one Save is out and nothing else is written while it is.
  expect(onCreateNote).toHaveBeenCalledTimes(1);

  const savedNote: ReviewNote = {
    ...note("saved-mention", 3, "Host"),
    entries: [reviewEntry({ author: "Host", body: "Please ask @triage", time: "now" })],
  };
  view.rerender(<ReviewLayer {...props} notes={[a, b, savedNote]} />);
  finishSave("saved-mention");
  await waitFor(() => expect(onCreateNote).toHaveBeenCalledWith(anchor, "Please ask @triage", []));
  expect(screen.getByRole("dialog", { name: "Note 3" })).toBeTruthy();
});

it("keeps a saved card minimized when Notes is closed and the floating draft is minimized during a held inline Save", async () => {
  let finishSave!: (id: string) => void;
  const onCreateNote = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        finishSave = resolve;
      }),
  );
  const { props, view } = setup({
    notesLayout: "floating",
    notesOpen: true,
    hideFloatingCardWhenNotesOpen: true,
    onCreateNote,
  });

  // Start inline draft while Notes is open and trigger held Save
  fireEvent.click(button("Select region"));
  const rail = screen.getByRole("complementary", { name: "Notes" });
  fireEvent.change(
    within(rail).getByRole("textbox", { name: /what should change/i }),
    { target: { value: "Held inline draft" } },
  );
  fireEvent.click(within(rail).getByRole("button", { name: "Save" }));

  // Close Notes -> floating draft card appears on canvas
  view.rerender(
    <ReviewLayer
      {...props}
      notesLayout="floating"
      notesOpen={false}
      hideFloatingCardWhenNotesOpen={true}
    />,
  );
  expect(screen.getByRole("dialog", { name: "Note 3" })).toBeTruthy();

  // Minimize the floating draft while Save is still in flight
  fireEvent.click(button("Minimize"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    screen.getByRole("button", { name: "Restore Note 3" }).getAttribute("data-review-minimized-pin"),
  ).toBe("draft");

  // Resolve Save -> saved card stays minimized and does NOT reopen as a dialog
  const savedNote = note("n-saved", 3, "Host");
  view.rerender(
    <ReviewLayer
      {...props}
      notes={[a, b, savedNote]}
      notesLayout="floating"
      notesOpen={false}
      hideFloatingCardWhenNotesOpen={true}
    />,
  );
  finishSave("n-saved");
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Restore Note 3" }).getAttribute("data-review-minimized-pin"),
    ).toBe("n-saved"),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("restores a filtered-out active thread inline with its floating reply intact when Notes reopens", () => {
  function CanvasSlot(p: ReviewCanvasRenderProps) {
    useEffect(() => {
      p.onPageCount(1);
    }, [p.onPageCount]);
    return (
      <div>
        <button onClick={() => p.onOpenNote("a")}>Open pin a</button>
        <div data-testid="floating-card-slot">{p.card}</div>
      </div>
    );
  }

  const { props, view } = setup({
    notesLayout: "floating",
    notesOpen: true,
    hideFloatingCardWhenNotesOpen: true,
    renderCanvas: (p) => <CanvasSlot {...p} />,
  });

  // 1. Filter Notes to another author
  const rail = screen.getByRole("complementary", { name: "Notes" });
  fireEvent.click(within(rail).getByRole("button", { name: "Only Bot" }));
  expect(within(rail).queryByText("Comment a")).toBeNull();

  // 2. Close Notes -> open unresolved pin A on canvas -> type reply in floating card
  view.rerender(
    <ReviewLayer
      {...props}
      notesLayout="floating"
      notesOpen={false}
      hideFloatingCardWhenNotesOpen={true}
      renderCanvas={(p) => <CanvasSlot {...p} />}
    />,
  );
  fireEvent.click(button("Open pin a"));
  const floatingSlot = screen.getByTestId("floating-card-slot");
  const floatingReply = within(floatingSlot).getByRole("textbox", { name: "Reply" }) as HTMLInputElement;
  fireEvent.change(floatingReply, { target: { value: "Floating reply" } });
  expect(floatingReply.value).toBe("Floating reply");

  // 3. Reopen Notes -> the filter is gone, A's inline thread is shown with reply intact, zero floating card
  view.rerender(
    <ReviewLayer
      {...props}
      notesLayout="floating"
      notesOpen={true}
      hideFloatingCardWhenNotesOpen={true}
      renderCanvas={(p) => <CanvasSlot {...p} />}
    />,
  );
  const reopenedRail = screen.getByRole("complementary", { name: "Notes" });
  expect(within(reopenedRail).getByRole("button", { name: "Only Bot" }).getAttribute("aria-pressed")).toBe("false");
  expect(
    within(reopenedRail).getByRole("button", { name: /Comment a/ }).getAttribute("aria-expanded"),
  ).toBe("true");
  expect(
    (within(reopenedRail).getByRole("textbox", { name: "Reply" }) as HTMLInputElement).value,
  ).toBe("Floating reply");
  expect(within(screen.getByTestId("floating-card-slot")).queryByRole("textbox")).toBeNull();
  expect(within(screen.getByTestId("floating-card-slot")).queryByRole("dialog")).toBeNull();
});

it("C47 R: an unsent note and its text survive the layer remounting (design run view switches)", () => {
  const box: { saved: ReviewNoteDraft | null } = { saved: null };
  const store = { get: () => box.saved, set: (next: ReviewNoteDraft | null) => { box.saved = next; } };
  const props = setup().props;
  cleanup();
  const first = render(<ReviewNoteDraftContext.Provider value={store}><ReviewLayer {...props} /></ReviewNoteDraftContext.Provider>);
  fireEvent.click(button("Select region"));
  fireEvent.change(screen.getByRole("textbox", { name: /what should change/i }), { target: { value: "Narrow the rail" } });
  first.unmount();
  expect(box.saved?.draft?.anchor).toEqual(anchor);
  render(<ReviewNoteDraftContext.Provider value={store}><ReviewLayer {...props} /></ReviewNoteDraftContext.Provider>);
  expect((screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement).value).toBe("Narrow the rail");
});

it("opens a new note again with its words, whatever number it had", () => {
  const box: { saved: ReviewNoteDraft | null } = { saved: { draft: { anchor, version: 2 }, composerTexts: { "draft-7": "Narrow the rail", a: "Half a reply" } } };
  const store = { get: () => box.saved, set: (next: ReviewNoteDraft | null) => { box.saved = next; } };
  const props = setup().props;
  cleanup();
  render(<ReviewNoteDraftContext.Provider value={store}><ReviewLayer {...props} /></ReviewNoteDraftContext.Provider>);
  expect((screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement).value).toBe("Narrow the rail");
  expect(box.saved?.composerTexts.a).toBe("Half a reply");
});

it("takes in what was written before a restart when it comes after the page is shown", () => {
  let come!: (restored: ReviewNoteDraft) => void;
  const store = { get: () => null, set: vi.fn(), onRestored: (listener: typeof come) => { come = listener; return () => undefined; } };
  const props = setup().props;
  cleanup();
  render(<ReviewNoteDraftContext.Provider value={store}><ReviewLayer {...props} /></ReviewNoteDraftContext.Provider>);
  expect(screen.queryByRole("textbox", { name: /what should change/i })).toBeNull();
  act(() => come({ draft: { anchor, version: 2 }, composerTexts: { "draft-1": "Narrow the rail" } }));
  const place = screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement;
  expect(place.value).toBe("Narrow the rail");
  fireEvent.change(place, { target: { value: "Narrow the left rail" } });
  expect(store.set).toHaveBeenLastCalledWith({ draft: { anchor, version: 2 }, composerTexts: { "draft-1": "Narrow the left rail" } });
});

it("takes the words of a new note along to another place, and keeps a reply with its note", () => {
  setup();
  const place = () => screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement;
  fireEvent.click(button("Select region"));
  fireEvent.change(place(), { target: { value: "Narrow the rail" } });
  fireEvent.click(button("Select region"));
  expect(place().value).toBe("Narrow the rail");
  fireEvent.change(place(), { target: { value: "" } });
  const reply = () => screen.getByRole("textbox", { name: "Reply" }) as HTMLInputElement;
  fireEvent.click(button("Toggle note a"));
  fireEvent.change(reply(), { target: { value: "Half a reply" } });
  fireEvent.click(button("Toggle note b"));
  expect(reply().value).toBe("");
  fireEvent.click(button("Toggle note a"));
  expect(reply().value).toBe("Half a reply");
});

it("keeps a begun note that is left until the person goes on with it or discards it", () => {
  const props = setup().props;
  cleanup();
  const box: { saved: ReviewNoteDraft | null } = { saved: null };
  const store = { get: () => box.saved, set: (next: ReviewNoteDraft | null) => { box.saved = next; } };
  const show = () => render(<ReviewNoteDraftContext.Provider value={store}><ReviewLayer {...props} /></ReviewNoteDraftContext.Provider>);
  let layer = show();
  const place = () => screen.queryByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement | null;
  const waiting = () => screen.queryByRole("list", { name: "Notes not saved yet" });
  const begin = (words: string) => {
    fireEvent.click(button("Select region"));
    fireEvent.change(place()!, { target: { value: words } });
  };
  begin("Narrow the rail");
  fireEvent.keyDown(place()!, { key: "Escape" });
  expect(place()).toBeNull();
  expect(waiting()!.textContent).toContain("Narrow the rail");
  // A new version arriving leaves the started draft open in place; only the explicitly left note waits.
  begin("Lift the bar");
  layer.rerender(<ReviewNoteDraftContext.Provider value={store}><ReviewLayer {...props} versions={[...props.versions, { ...props.versions.at(-1)!, number: props.version + 1 }]} version={props.version + 1} /></ReviewNoteDraftContext.Provider>);
  expect(place()!.value).toBe("Lift the bar");
  expect(within(waiting()!).getAllByRole("listitem")).toHaveLength(1);
  expect(waiting()!.textContent).toContain("Narrow the rail");
  layer.unmount();
  layer = show();
  expect(place()!.value).toBe("Lift the bar");
  expect(within(waiting()!).getAllByRole("listitem")).toHaveLength(1);
  fireEvent.click(within(waiting()!).getAllByRole("button", { name: "Go on writing" })[0]!);
  expect(place()!.value).toBe("Narrow the rail");
  expect(within(waiting()!).getAllByRole("listitem")).toHaveLength(1);
  expect(waiting()!.textContent).toContain("Lift the bar");
  fireEvent.click(within(waiting()!).getByRole("button", { name: "Discard" }));
  expect(waiting()).toBeNull();
  // Nothing written, nothing to keep; thrown away on purpose, nothing left either.
  fireEvent.change(place()!, { target: { value: " " } });
  fireEvent.keyDown(place()!, { key: "Escape" });
  expect(waiting()).toBeNull();
  begin("Not this one");
  fireEvent.click(button("Delete"));
  expect(waiting()).toBeNull();
});

it("keeps Note active and saves every note while ten new versions arrive", async () => {
  const saved: string[] = [];
  const onToolChange = vi.fn();
  const base = setup({
    mockupDock: "desktop",
    onToolChange,
    onCreateNote: async (_anchor, body) => {
      saved.push(body);
      return `note-${saved.length}`;
    },
  });
  let versions = [...base.props.versions];
  let version = base.props.version;
  const rerenderLayer = () =>
    base.view.rerender(
      <ReviewLayer
        {...base.props}
        tool="note"
        versions={versions}
        version={version}
        onToolChange={onToolChange}
      />,
    );
  const box = () => screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement;
  for (let i = 1; i <= 10; i += 1) {
    fireEvent.click(button("Select region"));
    fireEvent.change(box(), { target: { value: `Note ${i}` } });
    // A new version arrives while the note is being typed.
    version += 1;
    versions = [...versions, { number: version, author: "Agent" }];
    rerenderLayer();
    expect(box().value).toBe(`Note ${i}`);
    fireEvent.keyDown(box(), { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(saved).toHaveLength(i));
  }
  expect(saved).toEqual(Array.from({ length: 10 }, (_, i) => `Note ${i + 1}`));
  expect(onToolChange).not.toHaveBeenCalledWith("edit");
});

it("restores Note mode when resuming a waiting draft and warns when its place disappears", () => {
  const onToolChange = vi.fn();
  let triggerDraftMissing: ((missing: boolean) => void) | undefined;
  const box: { saved: ReviewNoteDraft | null } = { saved: null };
  const store = { get: () => box.saved, set: (next: ReviewNoteDraft | null) => { box.saved = next; } };
  const props = setup().props;
  cleanup();
  render(
    <ReviewNoteDraftContext.Provider value={store}>
      <ReviewLayer
        {...props}
        mockupDock="desktop"
        tool="note"
        toolInactive
        onToolChange={onToolChange}
        renderCanvas={(canvasProps) => {
          triggerDraftMissing = canvasProps.onDraftMissing;
          return (
            <>
              <button type="button" onClick={() => canvasProps.onAnchor(anchor)}>Place</button>
              {canvasProps.card}
            </>
          );
        }}
      />
    </ReviewNoteDraftContext.Provider>,
  );
  fireEvent.click(button("Place"));
  fireEvent.change(screen.getByRole("textbox", { name: /what should change/i }), { target: { value: "Keep this" } });
  act(() => triggerDraftMissing?.(true));
  expect(screen.getByRole("status").textContent).toContain("isn't on v1");
  expect((screen.getByRole("textbox", { name: /what should change/i }) as HTMLTextAreaElement).value).toBe("Keep this");
  fireEvent.keyDown(screen.getByRole("textbox", { name: /what should change/i }), { key: "Escape" });
  onToolChange.mockClear();
  fireEvent.click(button("Go on writing"));
  expect(onToolChange).toHaveBeenCalledWith("note");
});

it.each([true, false])("a note that is saved (%s) after the file was left: kept and said when it failed, forgotten when it did not", async (works) => {
  const box: { saved: ReviewNoteDraft | null } = { saved: null };
  const store = { get: () => box.saved, set: (next: ReviewNoteDraft | null) => { box.saved = next; } };
  const props = setup().props;
  cleanup();
  let settle!: () => void;
  const onCreateNote = () => new Promise<string>((resolve, reject) => { settle = () => works ? resolve("new") : reject(new Error("Nexus did not answer.")); });
  const layer = render(<ReviewNoteDraftContext.Provider value={store}><ReviewLayer {...props} onCreateNote={onCreateNote} /></ReviewNoteDraftContext.Provider>);
  const toasts = renderHook(() => useToasts());
  const before = toasts.result.current.length;
  fireEvent.click(button("Select region"));
  const place = screen.getByRole("textbox", { name: /what should change/i });
  fireEvent.change(place, { target: { value: "Narrow the rail" } });
  fireEvent.keyDown(place, { key: "Enter", ctrlKey: true });
  layer.unmount();
  await act(async () => settle());
  const said = toasts.result.current.slice(before).map((item) => item.message);
  if (works) expect([box.saved, said]).toEqual([null, []]);
  else {
    expect(Object.values(box.saved!.composerTexts)).toEqual(["Narrow the rail"]);
    expect(said).toEqual([`Not done in the notes on ${props.fileName}. Nexus did not answer.`]);
  }
});
