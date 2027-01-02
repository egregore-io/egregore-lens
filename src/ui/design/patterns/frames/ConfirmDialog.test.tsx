// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog, PromptDialog } from "./PromptDialog";

afterEach(cleanup);

describe("ConfirmDialog", () => {
  it("focuses cancellation and surfaces an inline rejection", () => {
    render(
      <ConfirmDialog
        open
        title="Delete agent?"
        description="This cannot be undone."
        confirmLabel="Delete agent"
        destructive
        error="Agent is protected"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Cancel" }),
    );
    expect(screen.getByRole("alert").textContent).toBe("Agent is protected");
  });

  it("cancels a destructive action with Escape", () => {
    const onCancel = vi.fn();
    render(
      <ConfirmDialog
        open
        title="Kill runtime?"
        destructive
        onConfirm={vi.fn()}
        onCancel={onCancel}
      />,
    );

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("blocks Escape and overlay backdrop dismissal while busy", () => {
    const onCancel = vi.fn();
    render(
      <ConfirmDialog
        open
        title="Deleting..."
        busy
        onConfirm={vi.fn()}
        onCancel={onCancel}
      />,
    );
    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.mouseDown(dialog.parentElement!);
    expect(onCancel).not.toHaveBeenCalled();
  });
});

describe("PromptDialog", () => {
  it("blocks Escape, overlay click, and typing while busy and ignores IME Enter", () => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const { rerender } = render(
      <PromptDialog
        open
        title="Rename"
        label="Name"
        initialValue="alpha"
        onSubmit={onSubmit}
        onCancel={onCancel}
      />,
    );
    const input = screen.getByRole("textbox");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 });
    expect(onSubmit).not.toHaveBeenCalled();

    rerender(
      <PromptDialog
        open
        title="Rename"
        label="Name"
        initialValue="alpha"
        busy
        onSubmit={onSubmit}
        onCancel={onCancel}
      />,
    );
    expect((screen.getByRole("textbox") as HTMLInputElement).disabled).toBe(true);
    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.mouseDown(dialog.parentElement!);
    expect(onCancel).not.toHaveBeenCalled();
  });
});
