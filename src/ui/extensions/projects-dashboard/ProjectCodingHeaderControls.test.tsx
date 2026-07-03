// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectCodingHeaderControls } from "./ProjectCodingSurface";

function props(params: Record<string, unknown>) {
  return {
    pane: { id: "pane-1", params } as never,
    contract: { params } as never,
    updateParams: (() => {}) as never,
  };
}

describe("ProjectCodingHeaderControls", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders the project-name kicker + session pill from surface params", () => {
    render(<ProjectCodingHeaderControls {...props({
      projectName: "Egregore",
      sessionTitle: "rewind-plan",
    })} />);

    expect(screen.getByText("Egregore")).toBeTruthy();
    expect(screen.getByText("rewind-plan")).toBeTruthy();
  });

  it("falls back to defaults when params are absent", () => {
    render(<ProjectCodingHeaderControls {...props({})} />);

    expect(screen.getByText("Project")).toBeTruthy();
    expect(screen.getByText("session")).toBeTruthy();
  });

  it("prefers contract.params over pane.params", () => {
    render(
      <ProjectCodingHeaderControls
        pane={{ id: "pane-1", params: { projectName: "FromPane", sessionTitle: "s-pane" } } as never}
        contract={{ params: { projectName: "FromContract", sessionTitle: "s-contract" } } as never}
        updateParams={(() => {}) as never}
      />,
    );

    expect(screen.getByText("FromContract")).toBeTruthy();
    expect(screen.getByText("s-contract")).toBeTruthy();
    expect(screen.queryByText("FromPane")).toBeNull();
  });
});
