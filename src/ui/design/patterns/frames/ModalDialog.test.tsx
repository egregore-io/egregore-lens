// @vitest-environment jsdom
import type { FormEvent } from "react";
import { fireEvent, render } from "@testing-library/react";
import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModalDialog } from "./ModalDialog";

afterEach(cleanup);

describe("ModalDialog", () => {
  it("renders the overlay, dialog panel, header, body, and footer slots", () => {
    const { container, getByRole, getByText } = render(
      <ModalDialog
        title="Create project"
        titleId="create-project-title"
        footer={<button type="button">Create</button>}
      >
        <p>Project body</p>
      </ModalDialog>,
    );

    expect(container.querySelector(".lens-modal-overlay")).toBeTruthy();
    const dialog = getByRole("dialog", { name: "Create project" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe("create-project-title");
    expect(getByText("Project body")).toBeTruthy();
    expect(getByText("Create")).toBeTruthy();
  });

  it("fires onClose from the generated close button", () => {
    const onClose = vi.fn();
    const { getByRole } = render(
      <ModalDialog title="Session details" onClose={onClose}>
        <p>Details</p>
      </ModalDialog>,
    );

    fireEvent.click(getByRole("button", { name: "Close" }));

    expect(onClose).toHaveBeenCalledOnce();
  });

  it("supports panel-only rendering for OverlayHost-owned backdrops", () => {
    const { container, getByRole } = render(
      <ModalDialog overlay={false} ariaLabel="Command palette">
        <input aria-label="Command" />
      </ModalDialog>,
    );

    expect(container.querySelector(".lens-modal-overlay")).toBeNull();
    expect(getByRole("dialog", { name: "Command palette" })).toBeTruthy();
  });

  it("closes only on backdrop mouse down when configured", () => {
    const onClose = vi.fn();
    const { container, getByRole } = render(
      <ModalDialog
        title="Task details"
        closeOnOverlayMouseDown
        onClose={onClose}
      >
        <button type="button">Inside</button>
      </ModalDialog>,
    );

    fireEvent.mouseDown(getByRole("button", { name: "Inside" }));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.mouseDown(container.querySelector(".lens-modal-overlay")!);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("can render the dialog panel as a form", () => {
    const onSubmit = vi.fn((event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
    });
    const { getByRole } = render(
      <ModalDialog
        title="Task details"
        formProps={{ onSubmit }}
        footer={<button type="submit">Add</button>}
      >
        <textarea aria-label="Task" />
      </ModalDialog>,
    );

    fireEvent.submit(getByRole("dialog", { name: "Task details" }));

    expect(onSubmit).toHaveBeenCalledOnce();
  });
});
