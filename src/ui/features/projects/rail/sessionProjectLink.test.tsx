// @vitest-environment jsdom
// B-058 / C-026 / A-174 (session rows): "Link to this project" and "Link to
// project" add a second project to an agent session without moving it, apart
// from Move to project.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React, { type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectMeta, SessionMeta } from "@/ports";

vi.mock("@/stores/session/sessions", () => ({ useChatPort: () => ({ sessionId: null }) }));
vi.mock("@/ui/features/projects/codingModeState", () => ({ useProjectCodingSession: () => false }));
vi.mock("@/stores/workbench/layout", () => ({ useLayoutPort: () => ({ state: { surfaces: {} } }) }));
vi.mock("@/ui/components/PretextText", () => ({
  PretextText: ({ children, className }: { children: ReactNode; className?: string }) =>
    React.createElement("span", { className }, children),
}));

import { SessionRow } from "./sessionTree";
import { SessionProjectLinksProvider, type ProjectLinkIndex } from "./projectLinkIndex";

afterEach(cleanup);

const lens = { id: "p1", name: "Lens", created_at: 0, updated_at: 0, session_count: 0 } as ProjectMeta;
const nexus = { id: "p2", name: "Nexus", created_at: 0, updated_at: 0, session_count: 0 } as ProjectMeta;
const realm = { id: "p3", name: "Realm", created_at: 0, updated_at: 0, session_count: 0 } as ProjectMeta;
const gateway = {
  id: "s-nx", title: "Gateway fix", provider: "test", scaffolds: [], created_at: 0, updated_at: 0,
  project_id: "p2", is_current: false, is_running: false,
} as unknown as SessionMeta;

function index(linked: Array<[string, string]> = []): ProjectLinkIndex {
  const has = (projectId: string, sessionId: string) => linked.some(([p, s]) => p === projectId && s === sessionId);
  return {
    ready: true,
    sourcesOf: () => [],
    sessionLinksOf: () => [],
    isSessionLinked: has,
    alsoIn: () => [],
    linkSession: vi.fn(async () => true),
    unlinkSession: vi.fn(async () => true),
  };
}

function openMenu(currentProjectId: string | null, links: ProjectLinkIndex) {
  const onMoveToProject = vi.fn();
  render(
    <SessionProjectLinksProvider value={{ index: links, projects: [lens, nexus, realm], currentProjectId }}>
      <SessionRow session={gateway} onOpen={() => {}} projectName="Nexus" projectOptions={[lens, nexus, realm]} onMoveToProject={onMoveToProject} />
    </SessionProjectLinksProvider>,
  );
  fireEvent.contextMenu(screen.getByText("Gateway fix"));
  return { onMoveToProject };
}

describe("session row: link to a second project", () => {
  it("offers Link to this project in another project's bar and links without moving", () => {
    const links = index();
    const { onMoveToProject } = openMenu("p1", links);
    fireEvent.click(screen.getByRole("menuitem", { name: "Link to this project" }));
    expect(links.linkSession).toHaveBeenCalledWith("p1", gateway);
    expect(onMoveToProject).not.toHaveBeenCalled();
    // Move to project is still its own, separate command.
  });

  it("says Unlink from this project once linked", () => {
    const links = index([["p1", "s-nx"]]);
    openMenu("p1", links);
    fireEvent.click(screen.getByRole("menuitem", { name: "Unlink from this project" }));
    expect(links.unlinkSession).toHaveBeenCalledWith("p1", "s-nx");
  });

  it("does not offer linking a session to its own home project", () => {
    openMenu("p2", index());
    expect(screen.queryByRole("menuitem", { name: "Link to this project" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Link to project" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Move to project" })).toBeTruthy();
  });

  it("lists every other project under Link to project, checked where already linked", () => {
    const links = index([["p3", "s-nx"]]);
    openMenu(null, links);
    const trigger = screen.getByRole("menuitem", { name: "Link to project" });
    fireEvent.keyDown(trigger, { key: "ArrowRight" });
    const realmItem = screen.getByRole("menuitemcheckbox", { name: "Realm" });
    expect(realmItem.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemcheckbox", { name: "Lens" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("menuitemcheckbox", { name: "Nexus" })).toBeNull();
    fireEvent.click(realmItem);
    expect(links.unlinkSession).toHaveBeenCalledWith("p3", "s-nx");
  });
});
