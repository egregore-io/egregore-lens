// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectIntegrationContribution } from "@/ports";
import { ProjectIntegrationBento } from "./ProjectIntegrationBento";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ProjectIntegrationBento", () => {
  it("forwards the current project's runtime links to the integration", () => {
    const Render = vi.fn(() => null);
    render(
      <ProjectIntegrationBento
        state={{
          status: "ready",
          pluginId: "lens.action-board",
          version: "1",
          contract: { ...integration, Render },
        }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[
          runtimeLink("nexus-thread", "thread-one"),
        ]}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={() => undefined}
        onNavigate={() => undefined}
      />,
    );

    expect(Render).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeLinks: [
          runtimeLink("nexus-thread", "thread-one"),
        ],
      }),
      expect.anything(),
    );
  });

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
        runtimeLinks={[]}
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
        runtimeLinks={[]}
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
        runtimeLinks={[]}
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

  it("restores focus to the expand control when Escape collapses content", () => {
    const onToggle = vi.fn();
    render(
      <ProjectIntegrationBento
        state={{
          status: "ready",
          pluginId: "lens.action-board",
          version: "1",
          contract: {
            ...integration,
            Render: () => <button type="button">Inside contribution</button>,
          },
        }}
        expanded
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={onToggle}
        onNavigate={() => undefined}
      />,
    );
    const inside = screen.getByRole("button", { name: "Inside contribution" });
    inside.focus();

    fireEvent.keyDown(inside, { key: "Escape" });

    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Collapse Action Board" }),
    );
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("contains a contribution render failure inside its own bento", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ThrowingRender = () => {
      throw new Error("provider exploded");
    };
    render(
      <ProjectIntegrationBento
        state={{
          status: "ready",
          pluginId: "lens.action-board",
          version: "1",
          contract: { ...integration, Render: ThrowingRender },
        }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={() => undefined}
        onNavigate={() => undefined}
      />,
    );

    expect(screen.getByRole("alert").textContent).toContain("provider exploded");
    expect(screen.getByRole("button", { name: "Expand Action Board" })).toBeTruthy();
    consoleError.mockRestore();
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

function runtimeLink(kind: string, target_id: string) {
  return {
    id: `link-${target_id}`,
    project_id: "project-7",
    kind,
    source: null,
    target_id,
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: {},
    provider_id: null,
    integration_id: null,
  };
}
