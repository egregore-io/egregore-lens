// For tests that guard an ability of the composer in its frame.
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { describe, vi } from "vitest";
import "./composerItems";
import { AuxiliaryChatBar } from "@/ui/features/chat/composer/AuxiliaryChatBar";
import { ComposerInput } from "@/ui/features/chat/composer/ComposerInput";
import { useComposerFrame, useFramedComposer } from "@/ui/features/chat/composer/composerFrame";

/** "today" is the bar the phone keeps; its own tests are beside the phone. */
export type Design = "today" | "framed";

/** The tests with the items that the composer has in Lens. */
export function describeDesigns(name: string, tests: (design: Design) => void) {
  describe(name, () => tests("framed"));
}

/** The box alone in today's design, and in its bar where the framed composer needs one. */
export function ComposerInBar(props: ComponentProps<typeof ComposerInput>) {
  const inFrame = useComposerFrame() !== null;
  const framed = useFramedComposer();
  const input = <ComposerInput {...props} />;
  return framed && !inFrame ? <AuxiliaryChatBar>{input}</AuxiliaryChatBar> : input;
}

/** Opens the waiting messages where they are folded behind their number. */
export function showWaiting() {
  const count = document.querySelector<HTMLElement>('.lens-composer-strip .lens-composer-count[aria-expanded="false"]');
  if (count && /waiting|being sent|need/.test(count.ariaLabel ?? count.getAttribute("aria-label") ?? "")) fireEvent.click(count);
}

/** Opens a menu of the framed composer by its button. */
export async function openComposerMenu(name = "Add content", root: HTMLElement = document.body) {
  fireEvent.pointerDown(within(root).getByRole("button", { name }), { button: 0, ctrlKey: false });
  return within(vi.isFakeTimers() ? screen.getByRole("menu") : await screen.findByRole("menu"));
}

/** Presses one of today's buttons, or its row in the plus menu of the framed composer. */
export async function press(design: Design, control: "terminal" | "brief" | "limits" | "commands", root: HTMLElement = document.body) {
  const today = { terminal: "composer-terminal-door", brief: "composer-brief-button", limits: "", commands: "composer-slash-button" }[control];
  if (design === "today") {
    fireEvent.click(today ? within(root).getByTestId(today) : root.querySelector(".lens-composer-usage-ring")!);
    return;
  }
  const row = { terminal: "composer-terminal-door", brief: "composer-brief-button", limits: /Context and limits/, commands: /Command or skill/ }[control];
  const menu = await openComposerMenu(undefined, root);
  fireEvent.click(typeof row === "string" ? menu.getByTestId(row) : menu.getByRole("menuitem", { name: row }));
  // The row acts once the menu has given the focus back.
  if (vi.isFakeTimers()) act(() => { vi.advanceTimersByTime(1); });
  else await waitFor(() => { if (screen.queryByRole("menu")) throw new Error("the menu is still open"); });
}

/** What the plus menu of the framed composer lists now. It is closed again. */
export async function plusRows(root?: HTMLElement): Promise<string> {
  await openComposerMenu(undefined, root);
  const text = screen.getByRole("menu").textContent ?? "";
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => { if (screen.queryByRole("menu")) throw new Error("the menu is still open"); });
  return text;
}
