// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from "vitest";
import { render, fireEvent, cleanup } from "@testing-library/react";
import { Blocks } from "lucide-react";
import {
  ContributedSurfacesNavGroup,
  AgentsNavGroup,
  PrimaryRailNav,
  PinnedSurfacesNav,
} from "../ProjectRailNav";

afterEach(cleanup);

function railRowForText(node: HTMLElement): HTMLElement | null {
  return node.closest(".lens-rail-nav-item-row");
}

describe("ContributedSurfacesNavGroup", () => {
  it("calls onToggle but NOT onOpenCatalog when the group header is clicked", () => {
    const onToggle = vi.fn();
    const onOpenCatalog = vi.fn();
    const { getByRole } = render(
      <ContributedSurfacesNavGroup
        groupLabel="Extensions"
        open={false}
        active={false}
        activeSurfaceKey={null}
        surfaces={[]}
        onToggle={onToggle}
        onOpenCatalog={onOpenCatalog}
        onOpenSurface={vi.fn()}
        onTogglePin={vi.fn()}
        isPinned={() => false}
      />,
    );
    // Exact match on "Extensions" so we don't hit the "Open Extensions" child.
    fireEvent.click(getByRole("button", { name: "Extensions" }));
    expect(onToggle).toHaveBeenCalledOnce();
    expect(onOpenCatalog).not.toHaveBeenCalled();
  });

  it("calls onOpenCatalog when the Open Extensions child item is clicked", () => {
    const onOpenCatalog = vi.fn();
    const { getByRole } = render(
      <ContributedSurfacesNavGroup
        groupLabel="Extensions"
        open={true}
        active={false}
        activeSurfaceKey={null}
        surfaces={[]}
        onToggle={vi.fn()}
        onOpenCatalog={onOpenCatalog}
        onOpenSurface={vi.fn()}
        onTogglePin={vi.fn()}
        isPinned={() => false}
      />,
    );
    fireEvent.click(getByRole("button", { name: "Open Extensions" }));
    expect(onOpenCatalog).toHaveBeenCalledOnce();
  });
});

describe("AgentsNavGroup", () => {
  it("calls onToggle but NOT onOpenAgents when the group header is clicked", () => {
    const onToggle = vi.fn();
    const onOpenAgents = vi.fn();
    const { getByRole } = render(
      <AgentsNavGroup
        open={false}
        active={false}
        profilesActive={false}
        scaffoldsActive={false}
        onToggle={onToggle}
        onOpenAgents={onOpenAgents}
        onOpenProfiles={vi.fn()}
        onOpenScaffolds={vi.fn()}
      />,
    );
    // Exact match on "Agents" so we don't hit the "Open Agents" child.
    fireEvent.click(getByRole("button", { name: "Agents" }));
    expect(onToggle).toHaveBeenCalledOnce();
    expect(onOpenAgents).not.toHaveBeenCalled();
  });

  it("calls onOpenAgents when the Open Agents child item is clicked", () => {
    const onOpenAgents = vi.fn();
    const { getByRole } = render(
      <AgentsNavGroup
        open={true}
        active={false}
        profilesActive={false}
        scaffoldsActive={false}
        onToggle={vi.fn()}
        onOpenAgents={onOpenAgents}
        onOpenProfiles={vi.fn()}
        onOpenScaffolds={vi.fn()}
      />,
    );
    fireEvent.click(getByRole("button", { name: "Open Agents" }));
    expect(onOpenAgents).toHaveBeenCalledOnce();
  });
});

describe("PrimaryRailNav — New chat wiring", () => {
  it("renders a New chat button that calls onNewChat", () => {
    const onNewChat = vi.fn();
    const { getByRole } = render(
      <PrimaryRailNav ready onNewChat={onNewChat} onSearch={vi.fn()} />,
    );
    const btn = getByRole("button", { name: "New chat" });
    // Button is enabled (ready=true) and fires the callback.
    expect((btn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(btn);
    expect(onNewChat).toHaveBeenCalledOnce();
  });

  it("New chat button is disabled when ready=false", () => {
    // PrimaryRailNav is rendered both in the base state and as a persistent
    // header when a slot/scope is active. The disabled prop reflects readiness,
    // not visibility — so we verify the disabled attribute is set when ready=false.
    const { getByRole } = render(
      <PrimaryRailNav ready={false} onNewChat={vi.fn()} onSearch={vi.fn()} />,
    );
    const btn = getByRole("button", { name: "New chat" });
    expect((btn as HTMLButtonElement).disabled).toBe(true);
  });

  it("replaces New chat and Search with Back to chat when an exit is present", () => {
    const onExit = vi.fn();
    const { getByRole, queryByRole } = render(
      <PrimaryRailNav
        ready
        onNewChat={vi.fn()}
        onSearch={vi.fn()}
        onExit={onExit}
      />,
    );

    expect(queryByRole("button", { name: "New chat" })).toBeNull();
    expect(queryByRole("button", { name: "Search" })).toBeNull();

    fireEvent.click(getByRole("button", { name: "Back to chat" }));
    expect(onExit).toHaveBeenCalledOnce();
  });
});

describe("ContributedSurfacesNavGroup nesting", () => {
  it("indents surface rows at depth 1 via the nesting contract", () => {
    const { getByText } = render(
      <ContributedSurfacesNavGroup
        groupLabel="Extensions"
        open
        active={false}
        activeSurfaceKey={null}
        surfaces={[
          {
            Icon: Blocks,
            id: "extension:demo:s1",
            label: "Demo Surface",
            ownerId: "demo",
            ownerKind: "extension",
            surfaceId: "s1",
          },
        ]}
        onToggle={vi.fn()}
        onOpenCatalog={vi.fn()}
        onOpenSurface={vi.fn()}
        onTogglePin={vi.fn()}
        isPinned={() => false}
      />,
    );
    const row = railRowForText(getByText("Demo Surface"));
    expect(row?.className).toContain("lens-rail-indent");
    expect(row?.getAttribute("style")).toContain("--lens-rail-depth: 1");
  });
});

describe("AgentsNavGroup nesting", () => {
  it("indents every child row at depth 1", () => {
    const { getByText } = render(
      <AgentsNavGroup
        active={false}
        open
        profilesActive={false}
        scaffoldsActive={false}
        onOpenAgents={vi.fn()}
        onOpenProfiles={vi.fn()}
        onOpenScaffolds={vi.fn()}
        onToggle={vi.fn()}
      />,
    );
    for (const label of ["Profiles", "Scaffolds", "Open Agents"]) {
      const row = railRowForText(getByText(label));
      expect(row?.className).toContain("lens-rail-indent");
      expect(row?.getAttribute("style")).toContain("--lens-rail-depth: 1");
    }
  });
});

describe("PinnedSurfacesNav", () => {
  it("renders pinned surfaces as first-class (depth 0) rows with an unpin control", () => {
    const onTogglePin = vi.fn();
    const { getByText, getByLabelText } = render(
      <PinnedSurfacesNav
        surfaces={[
          {
            Icon: Blocks,
            id: "extension:demo:s1",
            label: "Pinned Demo",
            ownerId: "demo",
            ownerKind: "extension",
            surfaceId: "s1",
          },
        ]}
        activeSurfaceKey={null}
        onOpenSurface={vi.fn()}
        onTogglePin={onTogglePin}
      />,
    );
    const row = getByText("Pinned Demo").closest("button");
    // First-class: no indent var applied.
    expect(row?.getAttribute("style") ?? "").not.toContain("--lens-rail-depth");
    getByLabelText("Unpin extension").click();
    expect(onTogglePin).toHaveBeenCalledWith("extension:demo:s1");
  });
});
