// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { DialogFrame, Toast } from "@/ui/design/patterns";

afterEach(cleanup);
const css = readFileSync("src/ui/design/patterns/frames/dialogFrame.css", "utf8");

it.each([undefined, "top", "side", "sheet"] as const)("keeps one frame wherever the window stands (%s)", (placement) => {
  render(<DialogFrame placement={placement} title="Choose a ticket">Text</DialogFrame>);
  const panel = screen.getByRole("dialog", { name: "Choose a ticket" });
  expect(panel.classList.contains("lens-dialog-frame")).toBe(true);
  expect([panel.dataset.placement, panel.parentElement!.dataset.placement]).toEqual([placement ?? "center", placement ?? "center"]);
});

it("takes its look from the theme's values and blurs nothing", () => {
  for (const value of ["ground", "edge", "corner", "shadow", "behind", "key-face", "key-ink", "key-corner", "row-corner"]) expect(css).toContain(`var(--lens-dialog-${value})`);
  expect(css).not.toMatch(/backdrop-filter|#[0-9a-f]{3,8}\b|rgba?\(/i);
});

it("moves only with transform and opacity, and not at all when somebody wants no motion", () => {
  for (const [, frames] of css.matchAll(/@keyframes [\w-]+ \{((?:[^{}]|\{[^}]*\})*)\}/g)) {
    expect([...frames.matchAll(/([\w-]+):/g)].map(([, name]) => name).filter((name) => name !== "opacity" && name !== "transform")).toEqual([]);
  }
  expect(css).toMatch(/prefers-reduced-motion: reduce\) \{\s*\.lens-dialog-frame-overlay, \.lens-dialog-frame \{ animation: none; \}/);
});

it("lies at the lower edge, as wide as the screen, where there is little room", () => {
  const narrow = css.slice(css.indexOf("@media (max-width: 600px)"));
  expect(narrow).toMatch(/place-items: end stretch;/);
  expect(narrow).toMatch(/inline-size: 100%;/);
  expect(narrow).toMatch(/border-end-start-radius: 0;\s*border-end-end-radius: 0;/);
});

it("says when it shows something and asks nothing", () => {
  const { rerender } = render(<DialogFrame title="Page history">Versions</DialogFrame>);
  expect(screen.getByRole("dialog").dataset.kind).toBeUndefined();
  rerender(<DialogFrame title="Page history" kind="shows">Versions</DialogFrame>);
  expect(screen.getByRole("dialog").dataset.kind).toBe("shows");
});

it("gives error toasts an alert role while keeping info and success polite", () => {
  const { rerender } = render(<Toast tone="info">Saved</Toast>);
  expect(screen.getByRole("status").textContent).toBe("Saved");
  rerender(<Toast tone="error">Failed to save</Toast>);
  expect(screen.getByRole("alert").textContent).toBe("Failed to save");
});
