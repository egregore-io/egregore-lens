// @vitest-environment jsdom
// The Projects bar's agents and channels: the Overview widget's own provider
// view and host controls, mounted under Fleet. Every action the widget had
// must reach the provider here: the + (header slot), Open (↗), the PM menu
// items and badge, the link writer (Unlink, picker) and open-on-select.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createContext, useContext, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectWidgetManagerContext, useProjectWidgetSlots } from "@/ui/design/primitives/projectWidgetSlots";
import type { ProjectIntegrationRenderProps } from "@/ports";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";

const { contract, navigation, writer, seenProps, writerInputs } = vi.hoisted(() => ({
  contract: {
    id: "nexus",
    title: "Agents and channels",
    runtimeLinkWrite: true,
    open: vi.fn(),
    Render: null as unknown as (props: ProjectIntegrationRenderProps) => ReactNode,
  },
  navigation: { to: vi.fn() },
  writer: { add: vi.fn(), remove: vi.fn() },
  seenProps: [] as ProjectIntegrationRenderProps[],
  writerInputs: [] as Array<{
    visit: object;
    currentVisit: { readonly current: object | null };
    isCurrent?: () => boolean;
  }>,
}));

vi.mock("@/ui/extensions/host", () => ({
  listRegisteredProjectIntegrations: () => [],
  registeredExtensionsRevision: () => 0,
  subscribeRegisteredExtensions: () => () => undefined,
  useNavigation: () => navigation,
}));
vi.mock("./useProjectDependency", () => ({
  useProjectDependency: () => ({ status: "ready", pluginId: "lens.nexus", contract }),
}));
vi.mock("./projectDependencyState", () => ({ officialProjectIntegration: () => ({}) }));
vi.mock("./projectRuntimeLinkActions", () => ({
  useProjectRuntimeLinkActions: (input: {
    visit: object;
    currentVisit: { readonly current: object | null };
    isCurrent?: () => boolean;
  }) => {
    writerInputs.push(input);
    return writer;
  },
}));
vi.mock("./projectIntegrationNavigation", () => ({ projectIntegrationViewRef: (target: unknown) => ({ ref: target }) }));
// The host's PM control, reduced to what it hands the provider: the PM row
// and a menu item per eligible row.
const Pm = createContext<string | null>(null);
vi.mock("./ProjectManagerControl", () => ({
  ProjectManagerControl: ({ children }: { children: ReactNode }) => (
    <Pm.Provider value="l-agent">
      <ProjectWidgetManagerContext.Provider value={{
        linkId: "l-agent",
        menuItems: new Map([["l-agent", <button key="pm" type="button">Remove as PM</button>]]),
        status: null,
      }}>{children}</ProjectWidgetManagerContext.Provider>
    </Pm.Provider>
  ),
}));

import { useProjectRailAgentsChannels } from "./ProjectRailAgentsChannels";

const links: ProjectRuntimeLink[] = [
  { id: "l-agent", project_id: "p1", kind: "nexus-agent", source: "http://g", target_id: "a1", metadata: {} },
  { id: "l-chan", project_id: "p1", kind: "nexus-thread", source: "http://g", target_id: "general", metadata: {} },
  { id: "l-other", project_id: "p2", kind: "nexus-agent", source: "http://g", target_id: "a2", metadata: {} },
] as unknown as ProjectRuntimeLink[];

function FakeProviderView(props: ProjectIntegrationRenderProps) {
  seenProps.push(props);
  const { HeaderAction, projectManager } = useProjectWidgetSlots();
  useContext(Pm);
  return (
    <div>
      <HeaderAction><button type="button">Link agent or channel</button></HeaderAction>
      {props.runtimeLinks.map((link) => (
        <div key={link.id}>
          <button type="button" onClick={() => props.onSelect(link.id)}>{`row ${link.target_id}`}</button>
          {projectManager?.linkId === link.id ? <span>PM</span> : null}
          {projectManager?.menuItems.get(link.id)}
        </div>
      ))}
    </div>
  );
}

function Bar() {
  const block = useProjectRailAgentsChannels({ projectId: "p1", links, refreshLinks: () => undefined, isCurrent: () => true });
  return (
    <div>
      <header data-testid="fleet-header">{block.header}</header>
      <div data-testid="fleet-body">{block.body}</div>
    </div>
  );
}

afterEach(cleanup);
beforeEach(() => {
  contract.Render = FakeProviderView;
  contract.open.mockReset();
  navigation.to.mockReset();
  seenProps.length = 0;
});

it("gives the provider this project's links, the link writer and the PM row and items", () => {
  render(<Bar />);
  const props = seenProps.at(-1)!;
  expect(props.mode).toBe("summary");
  expect(props.runtimeLinks.map((link) => link.id)).toEqual(["l-agent", "l-chan"]);
  expect(props.runtimeLinkActions).toBe(writer);
  expect(screen.getByText("PM")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Remove as PM" })).toBeTruthy();
});

it("puts the provider's + in the Fleet header, beside Open", () => {
  render(<Bar />);
  const header = screen.getByTestId("fleet-header");
  expect(header.querySelector("button")?.textContent).toBe("Link agent or channel");
  expect(screen.getByRole("button", { name: "Open Agents and channels" })).toBeTruthy();
});

it("opens a row's conversation through the integration, as the widget did, and Open goes to its view", () => {
  contract.open.mockReturnValueOnce({ status: "opened" });
  render(<Bar />);
  fireEvent.click(screen.getByRole("button", { name: "row general" }));
  expect(contract.open).toHaveBeenCalledWith({
    projectId: "p1", selectedId: "l-chan", runtimeLinks: links.slice(0, 2),
  });
  // A side tab the host opened itself: nothing replaces the current view.
  expect(navigation.to).not.toHaveBeenCalled();
  expect(seenProps.at(-1)!.selectedId).toBe("l-chan");

  const home = { extensionId: "lens.nexus", surfaceId: "nexus", params: { projectId: "p1" } };
  contract.open.mockReturnValueOnce(home);
  fireEvent.click(screen.getByRole("button", { name: "Open Agents and channels" }));
  expect(contract.open).toHaveBeenLastCalledWith({ projectId: "p1", selectedId: null, runtimeLinks: links.slice(0, 2) });
  expect(navigation.to).toHaveBeenCalledWith({ ref: home });
});

it("renders a home Fleet with visible links, writer for section adds, and full project identity", () => {
  let seenCompactRows: boolean | undefined;
  contract.Render = (props: ProjectIntegrationRenderProps) => {
    const { projectManager } = useProjectWidgetSlots();
    seenCompactRows = projectManager?.compactRows;
    return FakeProviderView(props);
  };
  function HomeFleet() {
    const fleet = useProjectRailAgentsChannels({
      projectId: "p1", links, refreshLinks: () => undefined, isCurrent: () => true,
      home: { visibleLinkIds: ["l-agent", "l-other"], managerLinkId: "l-agent" },
    });
    return fleet.body;
  }
  contract.open.mockReturnValueOnce({ status: "opened" });
  render(<HomeFleet />);
  expect(seenProps.at(-1)!.runtimeLinks.map(link => link.id)).toEqual(["l-agent"]);
  expect(seenProps.at(-1)!.runtimeLinkActions).toBe(writer);
  expect(seenCompactRows).toBe(true);
  expect(screen.getByText("PM")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Remove as PM" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "row a1" }));
  expect(contract.open).toHaveBeenCalledWith({ projectId: "p1", selectedId: "l-agent", runtimeLinks: links.slice(0, 2) });
  expect(navigation.to).not.toHaveBeenCalled();
});

it("withdraws a published home channel action synchronously when its project links change", () => {
  let current = true;
  function HomeFleet() {
    const fleet = useProjectRailAgentsChannels({
      projectId: "p1", links, refreshLinks: () => undefined, isCurrent: () => current,
      home: { visibleLinkIds: ["l-chan"], managerLinkId: null },
    });
    return fleet.body;
  }
  render(<HomeFleet />);
  const row = screen.getByRole("button", { name: "row general" });
  current = false;
  fireEvent.click(row);
  expect(contract.open).not.toHaveBeenCalled();
});

it("retires the captured runtime link writer on unmount so deferred link writes cannot fire after collapse", () => {
  writerInputs.length = 0;
  let current = true;
  function HomeFleet() {
    const fleet = useProjectRailAgentsChannels({
      projectId: "p1", links, refreshLinks: () => undefined, isCurrent: () => current,
      home: { visibleLinkIds: ["l-chan"], managerLinkId: null },
    });
    return fleet.body;
  }
  const { unmount } = render(<HomeFleet />);
  const captured = writerInputs.at(-1)!;
  expect(captured.currentVisit.current).toBe(captured.visit);

  // Flipping data freshness while mounted does NOT retire the visit token.
  current = false;
  expect(captured.currentVisit.current).toBe(captured.visit);

  unmount();
  expect(captured.currentVisit.current).toBeNull();
});
