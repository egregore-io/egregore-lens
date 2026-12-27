// @vitest-environment jsdom
// on the phone the Note hint says "Tap", and it steps aside once a note card opens.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DesignRunView, type DesignRunViewProps } from "./DesignRunView";
import { sampleRun } from "./designRunTestRun";

const card = vi.hoisted(() => ({ open: false }));
vi.mock("../useMockupOwner", () => ({ useMockupRecipients: () => ({ project: null, standalone: false, delivery: null }) }));
vi.mock("../MockupReviewHost", () => ({
  MockupReviewHost: (props: { path: string }) => (
    <div data-testid="live-board" data-path={props.path}>
      {card.open ? <div className="review-floating-card-slot">card</div> : null}
    </div>
  ),
}));
vi.mock("../MobileMockupFrame", () => ({ MobileMockupFrame: () => null }));
vi.mock("./boardPreviews", () => ({
  BoardPreviewRenderer: () => null,
  previewKey: (path: string) => path,
  rememberPageHeight: () => undefined,
  useBoardPreview: () => ({ src: null, failed: false, pageHeight: null, html: null }),
}));

afterEach(() => {
  cleanup();
  card.open = false;
  document.documentElement.removeAttribute("data-lens-mobile");
});

const props: DesignRunViewProps = {
  run: sampleRun, root: "/w/run", manifestPath: "/w/run/design-run.json", target: null, lastSelection: null,
  onSelectionChange: () => undefined, mode: "structured", onModeChange: () => undefined,
};
// The stylesheet's own rule decides; jsdom resolves :has() in selectors.
const css = readFileSync(resolve(__dirname, "designRun.css"), "utf8");
const hideRule = css.match(/^(\.dr-stage:has\([^)]*\) \.dr-float) \{ display: none; \}$/m)?.[1];

it("says Tap on the phone and hides the hint once the note card is open", async () => {
  document.documentElement.setAttribute("data-lens-mobile", "");
  const view = render(<DesignRunView {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Note" }));
  const hint = screen.getByText("Tap a spot to comment");
  expect(hideRule).toBeTruthy();
  expect(document.querySelector(hideRule!)).toBeNull();
  card.open = true;
  view.rerender(<DesignRunView {...props} />);
  await act(async () => {});
  expect(document.querySelector(".review-floating-card-slot")).toBeTruthy();
  expect(document.querySelector(hideRule!)).toBe(hint);
  // Edit text became Edit (an element); a tap selects one.
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  expect(screen.getByText("Tap an element to edit it")).toBeTruthy();
});

it("keeps the desktop wording", () => {
  render(<DesignRunView {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Note" }));
  expect(screen.getByText("Select a spot to comment")).toBeTruthy();
});
