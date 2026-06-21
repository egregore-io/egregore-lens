// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import {
  ContributedSurfacesNavGroup,
  AgentsNavGroup,
  PrimaryRailNav,
} from "../ProjectRailNav";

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
      />,
    );
    fireEvent.click(getByRole("button", { name: /Extensions/i }));
    expect(onToggle).toHaveBeenCalledOnce();
    expect(onOpenCatalog).not.toHaveBeenCalled();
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
    fireEvent.click(getByRole("button", { name: /Agents/i }));
    expect(onToggle).toHaveBeenCalledOnce();
    expect(onOpenAgents).not.toHaveBeenCalled();
  });
});

describe("PrimaryRailNav — New chat wiring", () => {
  it("renders a New chat button that calls onNewChat", () => {
    const onNewChat = vi.fn();
    const { getByRole } = render(
      <PrimaryRailNav ready onNewChat={onNewChat} onSearch={vi.fn()} />,
    );
    fireEvent.click(getByRole("button", { name: /New chat/i }));
    expect(onNewChat).toHaveBeenCalledOnce();
  });
});
