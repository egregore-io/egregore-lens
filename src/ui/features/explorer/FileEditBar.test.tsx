// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileEditBar } from "./FileEditBar";

const handlers = {
  onCancel: vi.fn(),
  onCancelSave: vi.fn(),
  onConfirmSave: vi.fn(),
  onRequestSave: vi.fn(),
};

describe("FileEditBar", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows which writer the edit was bound to, and offers the disk writer only when asked to", () => {
    const onChooseWorkspaceSave = vi.fn();
    const view = render(
      <FileEditBar
        {...handlers}
        confirmingSave={false}
        dirty
        error="Could not save file edit. This edit was started in a chat that is no longer bound to this Files pane."
        fileName="notes.md"
        savePending={false}
        writer="session"
      />,
    );
    expect(screen.getByText("Through chat").getAttribute("data-file-edit-writer")).toBe("session");
    expect(screen.queryByRole("button", { name: "Save on disk instead" })).toBeNull();

    view.rerender(
      <FileEditBar
        {...handlers}
        confirmingSave={false}
        dirty
        error="Could not save file edit. This edit was started in a chat that is no longer bound to this Files pane."
        fileName="notes.md"
        onChooseWorkspaceSave={onChooseWorkspaceSave}
        savePending={false}
        writer="session"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Save on disk instead" }));
    expect(onChooseWorkspaceSave).toHaveBeenCalledTimes(1);
    expect(handlers.onConfirmSave).not.toHaveBeenCalled();
  });

  it("requires a second explicit confirmation before saving", () => {
    const view = render(
      <FileEditBar
        {...handlers}
        confirmingSave={false}
        dirty
        error={null}
        fileName="app.ts"
        savePending={false}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(handlers.onRequestSave).toHaveBeenCalledTimes(1);
    expect(handlers.onConfirmSave).not.toHaveBeenCalled();

    view.rerender(
      <FileEditBar
        {...handlers}
        confirmingSave
        dirty
        error={null}
        fileName="app.ts"
        savePending={false}
      />,
    );
    expect(screen.getByText("Save changes to app.ts?")).toBeTruthy();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Keep editing" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    expect(handlers.onConfirmSave).toHaveBeenCalledTimes(1);
  });

  it("returns to editing when Escape dismisses confirmation", () => {
    render(
      <FileEditBar
        {...handlers}
        confirmingSave
        dirty
        error={null}
        fileName="app.ts"
        savePending={false}
      />,
    );

    fireEvent.keyDown(screen.getByRole("status"), { key: "Escape" });
    expect(handlers.onCancelSave).toHaveBeenCalledTimes(1);
    expect(handlers.onConfirmSave).not.toHaveBeenCalled();
  });

  it("keeps discard separate from saving", () => {
    render(
      <FileEditBar
        {...handlers}
        confirmingSave={false}
        dirty
        error={null}
        fileName="app.ts"
        savePending={false}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Discard edits" }));
    expect(handlers.onCancel).toHaveBeenCalledTimes(1);
    expect(handlers.onRequestSave).not.toHaveBeenCalled();
  });

  it("renders an explicit Undo button wired to the active editor when provided", () => {
    const onUndo = vi.fn();
    const view = render(
      <FileEditBar
        {...handlers}
        confirmingSave={false}
        dirty={false}
        error={null}
        fileName="app.ts"
        savePending={false}
        onUndo={onUndo}
        canUndo={false}
      />,
    );
    const undoBtn = screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement;
    expect(undoBtn.disabled).toBe(true);

    view.rerender(
      <FileEditBar
        {...handlers}
        confirmingSave={false}
        dirty
        error={null}
        fileName="app.ts"
        savePending={false}
        onUndo={onUndo}
        canUndo
      />,
    );
    expect(undoBtn.disabled).toBe(false);
    fireEvent.click(undoBtn);
    expect(onUndo).toHaveBeenCalledTimes(1);
  });
});
