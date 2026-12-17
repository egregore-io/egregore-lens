// @vitest-environment jsdom
// T-1772: the phone frame learns Note / Edit text, and its picks go through the desktop's pick path.
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ReviewAnchor } from "@/ui/features/explorer/review/reviewTypes";
import { MockupCanvas, type MockupCanvasProps } from "./MockupCanvas";

const frame = vi.hoisted(() => ({ props: null as null | { picking?: boolean; onPick?: (a: ReviewAnchor) => void } }));
vi.mock("./MobileMockupFrame", () => ({
  MobileMockupFrame: (props: { picking?: boolean; onPick?: (a: ReviewAnchor) => void }) => {
    frame.props = props;
    return null;
  },
}));
afterEach(() => { cleanup(); frame.props = null; });

function props(over: Partial<MockupCanvasProps> = {}): MockupCanvasProps {
  return {
    tool: "note", zoom: 1, version: 1, canEditText: true, notes: [], activeNoteId: null, draftAnchor: null,
    onAnchor: vi.fn(), onOpenNote: vi.fn(), jumpTo: null, onPageCount: vi.fn(), pendingEdits: [], onTextEdit: vi.fn(),
    card: null, path: "/work/mockups/a.html", name: "a", partition: "lens-mobile",
    url: "https://lens-mockups.invalid/" + "a".repeat(32) + "/a.html", texts: {},
    ...over,
  } as MockupCanvasProps;
}
const anchor: ReviewAnchor = { page: 1, key: "element:2", quote: "Quiet hours", x: .1, y: .2, width: .3, height: .04 };

it("tells the phone frame when a tap should pick", () => {
  const { rerender } = render(<MockupCanvas {...props({ picking: true })} />);
  expect(frame.props?.picking).toBe(true);
  rerender(<MockupCanvas {...props({ picking: false })} />);
  expect(frame.props?.picking).toBe(false);
  rerender(<MockupCanvas {...props({ picking: true, tool: "edit" })} />);
  expect(frame.props?.picking).toBe(true);
});

it("a phone pick starts a note under Note and opens the edit sheet under Edit text", () => {
  const note = props({ picking: true });
  const { rerender } = render(<MockupCanvas {...note} />);
  frame.props!.onPick!(anchor);
  expect(note.onAnchor).toHaveBeenCalledWith(anchor);
  const onEditPick = vi.fn();
  const edit = props({ picking: true, tool: "edit", onEditPick, board: { width: 390, height: 844, displayWidth: 390 } });
  rerender(<MockupCanvas {...edit} />);
  frame.props!.onPick!(anchor);
  expect(onEditPick).toHaveBeenCalledWith({ anchor, original: "Quiet hours", current: "Quiet hours" });
  expect(edit.onAnchor).not.toHaveBeenCalled();
});
