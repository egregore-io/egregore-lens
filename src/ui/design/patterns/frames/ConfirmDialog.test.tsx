// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "./PromptDialog";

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
});
