// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectIntegrationContribution,
  ProjectRuntimeLinkActions,
} from "@/ports";
import { createActionBoardProjectIntegration } from "../action-board/ActionBoardProjectIntegration";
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

  it("selects the project page's own tab instead of opening when the host hands it a go-to", () => {
    const onGoTo = vi.fn();
    const onNavigate = vi.fn();
    const open = vi.fn();
    render(
      <ProjectIntegrationBento
        state={{
          status: "ready",
          pluginId: "lens.action-board",
          version: "1",
          contract: { ...integration, open },
        }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[]}
        selectedId="a1"
        onSelect={() => undefined}
        onToggle={() => undefined}
        onNavigate={onNavigate}
        onGoTo={onGoTo}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Go to Action Board" }));
    expect(onGoTo).toHaveBeenCalledWith("a1");
    expect(open).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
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

describe("ProjectIntegrationBento runtime link door and open seat", () => {
  const actions: ProjectRuntimeLinkActions = {
    add: vi.fn(),
    remove: vi.fn(),
  };
  const nexusIntegration: ProjectIntegrationContribution = {
    id: "nexus",
    contract: "lens.project-nexus",
    version: 1,
    title: "Agents and threads",
    goToLabel: "Open",
    runtimeLinkWrite: { kinds: ["nexus-thread"] },
    Render: () => null,
    open: ({ projectId }) => ({
      extensionId: "lens.nexus",
      surfaceId: "nexus-conversation",
      params: { projectId },
    }),
  };

  function renderBento(
    contract: ProjectIntegrationContribution,
    props: Partial<React.ComponentProps<typeof ProjectIntegrationBento>> = {},
  ) {
    return render(
      <ProjectIntegrationBento
        state={{ status: "ready", pluginId: "lens.nexus", version: "1", contract }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[]}
        selectedId={null}
        onSelect={() => undefined}
        onToggle={() => undefined}
        onNavigate={() => undefined}
        {...props}
      />,
    );
  }

  it("passes runtime link actions only to a contribution that declares writes", () => {
    const NexusRender = vi.fn(() => null);
    renderBento({ ...nexusIntegration, Render: NexusRender }, { runtimeLinkActions: actions });
    expect(NexusRender).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeLinkActions: actions }),
      expect.anything(),
    );
    cleanup();

    const ActionBoardRender = vi.fn((_props: Record<string, unknown>) => null);
    renderBento(
      { ...createActionBoardProjectIntegration(), Render: ActionBoardRender },
      { runtimeLinkActions: actions },
    );
    expect(ActionBoardRender).toHaveBeenCalled();
    for (const [props] of ActionBoardRender.mock.calls) {
      expect(props).not.toHaveProperty("runtimeLinkActions");
    }
  });

  it("shows and opens only the rendered project's runtime links", () => {
    const Render = vi.fn((_props: Record<string, unknown>) => null);
    const open = vi.fn(nexusIntegration.open);
    const onNavigate = vi.fn();
    const own = runtimeLink("nexus-thread", "ops");
    const foreign = { ...runtimeLink("nexus-thread", "elsewhere"), project_id: "project-8" };
    renderBento(
      { ...nexusIntegration, Render, open },
      {
        selection: "runtime-link",
        runtimeLinks: [own, foreign],
        selectedId: own.id,
        onNavigate,
      },
    );

    expect(Render).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeLinks: [own] }),
      expect.anything(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(open).toHaveBeenCalledWith({
      projectId: "project-7",
      selectedId: own.id,
      runtimeLinks: [own],
    });
    expect(onNavigate).toHaveBeenCalledWith({
      extensionId: "lens.nexus",
      surfaceId: "nexus-conversation",
      params: { projectId: "project-7" },
    });
  });

  it("navigates nowhere when the host refuses the open (null)", () => {
    const open = vi.fn(() => null);
    const onNavigate = vi.fn();
    renderBento({ ...nexusIntegration, open }, { onNavigate });

    fireEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(open).toHaveBeenCalledOnce();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it.each(["opened", "refocused"] as const)(
    "navigates nowhere when the host acknowledges a side open from Open (%s)",
    (status) => {
      const open = vi.fn(() => ({ status, surfaceId: "side-1" }));
      const onNavigate = vi.fn();
      renderBento({ ...nexusIntegration, open }, { onNavigate });

      fireEvent.click(screen.getByRole("button", { name: "Open" }));

      expect(open).toHaveBeenCalledOnce();
      expect(onNavigate).not.toHaveBeenCalled();
    },
  );

  it("opens a selected runtime link row at once, and never moves the dashboard", () => {
    const own = runtimeLink("nexus-agent", "a_ada");
    const onSelect = vi.fn();
    const onNavigate = vi.fn();
    const results: Array<ReturnType<ProjectIntegrationContribution["open"]>> = [
      { status: "opened", surfaceId: "side-1" },
      { status: "refocused", surfaceId: "side-1" },
      null,
      { extensionId: "lens.nexus", surfaceId: "nexus", params: { projectId: "project-7" } },
    ];
    const open = vi.fn(() => results.shift() ?? null);
    const Render = ({ onSelect: select }: { onSelect(id: string): void }) => (
      <button type="button" onClick={() => select(own.id)}>
        ada
      </button>
    );
    renderBento(
      { ...nexusIntegration, Render, open },
      { selection: "runtime-link", runtimeLinks: [own], onSelect, onNavigate },
    );

    for (let click = 0; click < 4; click += 1) {
      fireEvent.click(screen.getByRole("button", { name: "ada" }));
    }

    expect(onSelect).toHaveBeenCalledTimes(4);
    expect(onSelect).toHaveBeenCalledWith(own.id);
    expect(open).toHaveBeenCalledTimes(4);
    expect(open).toHaveBeenCalledWith({ projectId: "project-7", selectedId: own.id, runtimeLinks: [own] });
    // A side acknowledgement is done, a refusal was already reported, and a
    // main target from a row never navigates the centre.
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("opens nothing when a row selects a link that is not this project's, or for item selection", () => {
    const open = vi.fn(() => null);
    const foreign = { ...runtimeLink("nexus-agent", "elsewhere"), project_id: "project-8" };
    const Render = ({ onSelect: select }: { onSelect(id: string): void }) => (
      <button type="button" onClick={() => select(foreign.id)}>
        row
      </button>
    );
    renderBento(
      { ...nexusIntegration, Render, open },
      { selection: "runtime-link", runtimeLinks: [foreign] },
    );
    fireEvent.click(screen.getByRole("button", { name: "row" }));
    cleanup();
    renderBento({ ...nexusIntegration, Render, open }, { runtimeLinks: [foreign] });
    fireEvent.click(screen.getByRole("button", { name: "row" }));

    expect(open).not.toHaveBeenCalled();
  });

  it("does not open a runtime link selection that is not a link of this project", () => {
    const open = vi.fn(nexusIntegration.open);
    const onNavigate = vi.fn();
    const foreign = { ...runtimeLink("nexus-thread", "elsewhere"), project_id: "project-8" };
    for (const selectedId of ["ops", foreign.id]) {
      renderBento(
        { ...nexusIntegration, open },
        {
          selection: "runtime-link",
          runtimeLinks: [runtimeLink("nexus-thread", "ops"), foreign],
          selectedId,
          onNavigate,
        },
      );
      const goTo = screen.getByRole("button", { name: "Open" }) as HTMLButtonElement;
      expect(goTo.disabled).toBe(true);
      fireEvent.click(goTo);
      cleanup();
    }
    expect(open).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("keeps Action Board item selection and its open unchanged", () => {
    const onNavigate = vi.fn();
    render(
      <ProjectIntegrationBento
        state={{
          status: "ready",
          pluginId: "lens.action-board",
          version: "1",
          contract: { ...createActionBoardProjectIntegration(), Render: () => null },
        }}
        expanded={false}
        projectId="project-7"
        runtimeLinks={[runtimeLink("nexus-thread", "ops")]}
        selectedId="action-9"
        onSelect={() => undefined}
        onToggle={() => undefined}
        onNavigate={onNavigate}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Go to Action Board" }));
    expect(onNavigate).toHaveBeenCalledWith({
      extensionId: "lens.action-board",
      surfaceId: "action-board",
      params: { projectId: "project-7", detail: "action-9" },
    });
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
