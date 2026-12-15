// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  registerWorkspaceTicketsView,
  WorkspaceTicketsSlot,
} from "./workspaceTicketsDoor";

describe("workspaceTicketsDoor", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders null when unregistered, renders a registered view reactively, and cleans up on dispose", () => {
    const { container } = render(<WorkspaceTicketsSlot />);
    expect(container.textContent).toBe("");

    let dispose!: () => void;
    act(() => {
      dispose = registerWorkspaceTicketsView(() => <div>Registered tickets</div>);
    });
    expect(screen.getByText("Registered tickets")).toBeTruthy();

    let disposeSecond!: () => void;
    act(() => {
      disposeSecond = registerWorkspaceTicketsView(() => <div>Updated tickets</div>);
    });
    expect(screen.getByText("Updated tickets")).toBeTruthy();

    // Disposing the superseded registration must not clear the newer one.
    act(() => {
      dispose();
    });
    expect(screen.getByText("Updated tickets")).toBeTruthy();

    act(() => {
      disposeSecond();
    });
    expect(container.textContent).toBe("");
  });
});
