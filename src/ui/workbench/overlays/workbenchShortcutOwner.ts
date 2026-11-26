import { peekTopModalOverlay } from "@/stores/workbench/overlays/overlayStore";

/** Where a workbench shortcut was pressed. Portal dialogs can own the keyboard
 * before their initial focus settles, or while a closing menu restores focus. */
export function workbenchShortcutOwner(target: EventTarget | null): "pane" | "terminal" | "dialog" | "palette" {
  const element = target instanceof Element ? target : document.activeElement;
  if (element?.closest("[data-lens-terminal-input]")) return "terminal";

  const top = peekTopModalOverlay();
  if (top && top.ref.kind !== "command-palette") return "dialog";
  const palette = '[data-overlay-kind="command-palette"]';
  const modals = document.querySelectorAll('dialog[open], [aria-modal="true"]');
  for (const modal of modals) {
    if (!modal.closest('[hidden], [inert], [aria-hidden="true"]') && !modal.closest(palette)) return "dialog";
  }
  const dialog = element?.closest('[role="dialog"], [role="alertdialog"]');
  if (dialog && !dialog.closest(palette)) return "dialog";
  return top || element?.closest(palette) ? "palette" : "pane";
}
