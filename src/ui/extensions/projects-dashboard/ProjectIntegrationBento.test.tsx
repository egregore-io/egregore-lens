// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectIntegrationContribution } from "@/ports";
import { ProjectIntegrationBento } from "./ProjectIntegrationBento";

afterEach(cleanup);

describe("ProjectIntegrationBento", () => {
  it("separates inline expansion from explicit navigation", () => {
    const onToggle = vi.fn();
    const onNavigate = vi.fn();
    render(
      <ProjectIntegrationBento
        state={{
          status: "ready",
          pluginId: "lens.action-board",
          version: "1",
          contract: integration,
        }}
        expanded={false}
        projectId="project-7"
        selectedId={null}
        onSelect={() => undefined}
        onToggle={onToggle}
        onNavigate={onNavigate}
      />,
    );

    const expand = screen.getByRole("button", { name: "Expand Action Board" });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(expand);
    expect(onToggle).toHaveBeenCalledOnce();
    expect(onNavigate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Go to Action Board" }));
    expect(onNavigate).toHaveBeenCalledWith({
      extensionId: "lens.action-board",
      surfaceId: "action-board",
      params: { projectId: "project-7" },
    });
  });

  it("collapses on Escape and renders reduced states without dead actions", () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <ProjectIntegrationBento
        state={{ status: "activating", pluginId: "lens.nexus" }}
        expanded={false}
        projectId="project-7"
        selectedId={null}
        onSelect={() => undefined}
        onToggle={onToggle}
        onNavigate={() => undefined}
      />,
    );
    expect(screen.getByText("Activating lens.nexus…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();

    rerender(
      <ProjectIntegrationBento
        state={{
          status: "ready",
          pluginId: "lens.action-board",
          version: "1",
          contract: integration,
        }}
        expanded
        projectId="project-7"
        selectedId={null}
        onSelect={() => undefined}
        onToggle={onToggle}
        onNavigate={() => undefined}
      />,
    );
    fireEvent.keyDown(screen.getByTestId("project-integration-bento"), {
      key: "Escape",
    });
    expect(onToggle).toHaveBeenCalledOnce();
  });
});

const integration: ProjectIntegrationContribution = {
  id: "action-board",
  contract: "lens.project-action-board",
  version: 1,
  title: "Action Board",
  goToLabel: "Go to Action Board",
  Render: ({ mode }) => <div>{mode} content</div>,
  open: ({ projectId, selectedId }) => ({
    extensionId: "lens.action-board",
    surfaceId: "action-board",
    params: { projectId, ...(selectedId ? { detail: selectedId } : {}) },
  }),
};
