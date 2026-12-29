// @vitest-environment jsdom
// Clicking a project in the left rail brings the centre back to that
// project's dashboard, from wherever the centre is (an agent conversation,
// Coding Mode, a wiki, the Action Board): the project-scoped rail's project
// chip and the default rail's project row name both navigate; the row's
// triangle keeps expand/collapse on its own.
import { standOnPhone } from "@/testing/phone";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import React, { type ComponentType, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectMeta, RegisteredExtension, SessionMeta } from "@/ports";

vi.mock("@/ui/extensions/projects-dashboard/useProjectLinkedFleet", () => ({
  useProjectLinkedFleetAndLinks: () => ({ members: [], open: vi.fn(), links: [], refreshLinks: () => {} }),
}));
vi.mock("@/ui/extensions/projects-dashboard/ProjectRailAgentsChannels", () => ({
  useProjectRailAgentsChannels: () => ({ ready: false, header: null, body: null }),
}));
vi.mock("../projectProfileNavigation", () => ({
  useProjectProfileNavigation: () => ({ openProjectProfile: vi.fn() }),
}));
// Canvas text measurement is not available in jsdom.
vi.mock("@/ui/components/PretextText", () => ({
  PretextText: ({ children, className }: { children: ReactNode; className?: string }) =>
    React.createElement("span", { className }, children),
}));
vi.mock("./sessionTree", () => ({
  SessionRow: ({ session, onOpen }: { session: SessionMeta; onOpen(): void }) =>
    React.createElement("button", { type: "button", onClick: onOpen }, `session ${session.id}`),
  SessionTreeList: () => null,
}));

import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { NavigationProvider, useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { SettingsProvider } from "@/stores/workbench/appChrome";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { projectsDashboardViewRef } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";
import { ProjectsRailSections } from "./ProjectsRailSections";

beforeEach(() => {
  // The phone keeps the whole project in its rail; elsewhere only the pages of it stand there.
  standOnPhone();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const project: ProjectMeta = {
  id: "p1",
  name: "Lens",
  created_at: 0,
  updated_at: 0,
  session_count: 0,
} as ProjectMeta;
const other: ProjectMeta = { ...project, id: "p2", name: "Other" } as ProjectMeta;

type RailOptions = {
  scoped?: boolean;
  /** Scope the rail to this project (overrides `scoped`). */
  scopeProject?: ProjectMeta | null;
  homeActive?: boolean;
  activeDashboardProjectId?: string | null;
  onOpenProjectDashboard?: (projectId: string | null) => void;
};

function rail(options: RailOptions = {}) {
  const noop = vi.fn();
  const onOpenProjectDashboard = options.onOpenProjectDashboard ?? vi.fn();
  const props = new Proxy(
    {
      activeAncestorIds: new Set<string>(),
      activeDashboardProjectId: options.activeDashboardProjectId ?? null,
      deletingSessionIds: new Set<string>(),
      generatingNameIds: new Set<string>(),
      isPinned: () => false,
      onOpenProjectDashboard,
      pinnedSessions: [],
      profileGroups: [],
      projectGroups: [
        { project, sessions: [] },
        { project: other, sessions: [] },
      ],
      projectNameById: new Map<string, string>(),
      projects: [project, other],
      projectsError: null,
      projectsHomeActive: options.homeActive ?? false,
      projectsOpen: true,
      projectRailScope: options.scopeProject
        ? { project: options.scopeProject, sessions: [], runningSessions: [] }
        : options.scoped
          ? { project, sessions: [], runningSessions: [] }
          : null,
      runningSessions: [],
      sessionSectionSessions: [],
      sessionSectionSummary: null,
      sessionSourceById: new Map(),
      sessionTree: [],
      sessionsError: null,
      sessionsLoading: false,
      shouldHighlightSession: () => false,
      view: "recent",
    } as Record<string, unknown>,
    { get: (target, key: string) => (key in target ? target[key] : noop) },
  );
  const element = (
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <ProjectsRailSections
        {...(props as unknown as React.ComponentProps<typeof ProjectsRailSections>)}
      />
    </LensRuntimeProvider>
  );
  return { element, onOpenProjectDashboard };
}

describe("project-scoped rail", () => {
  it("returns the centre to the project's dashboard when the project is clicked", () => {
    const { element, onOpenProjectDashboard } = rail({ scoped: true });
    render(element);
    const button = screen.getByRole("button", { name: "Lens" });
    // A native button: Enter and Space activate it like a click.
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");
    fireEvent.click(button);
    expect(onOpenProjectDashboard).toHaveBeenCalledTimes(1);
    expect(onOpenProjectDashboard).toHaveBeenCalledWith("p1");
  });

  it("marks the project as current, and as the current page on its own dashboard", () => {
    const away = rail({ scoped: true });
    const view = render(away.element);
    expect(screen.getByRole("button", { name: "Lens" }).getAttribute("aria-current")).toBe("true");
    view.unmount();
    render(rail({ scoped: true, activeDashboardProjectId: "p1" }).element);
    expect(screen.getByRole("button", { name: "Lens" }).getAttribute("aria-current")).toBe("page");
  });

  // (C-015): the bar's Projects row is the way to Projects Center; the
  // project view has no second "Projects Center" row of its own.
  it("has no Projects Center row of its own inside the project view", () => {
    render(rail({ scoped: true }).element);
    expect(screen.queryByRole("button", { name: "Projects Center" })).toBeNull();
  });
});

describe("default rail project rows", () => {
  it("opens the project's dashboard from the row name", () => {
    const { element, onOpenProjectDashboard } = rail();
    render(element);
    const open = screen.getByRole("button", { name: /^Lens/ });
    expect(open.tagName).toBe("BUTTON");
    fireEvent.click(open);
    expect(onOpenProjectDashboard).toHaveBeenCalledWith("p1");
  });

  it("keeps expand and collapse on the triangle, without navigating", () => {
    const { element, onOpenProjectDashboard } = rail();
    render(element);
    const toggle = screen.getByRole("button", { name: "Collapse Lens" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Expand Lens" }).getAttribute("aria-expanded")).toBe("false");
    expect(onOpenProjectDashboard).not.toHaveBeenCalled();
  });

  it("expands the Fleet in place and opens the project only through Go to project", async () => {
    const onOpenProjectDashboard = vi.fn();
    render(rail({ homeActive: true, onOpenProjectDashboard }).element);
    fireEvent.click(screen.getByRole("button", { name: "Projects Center" }));
    const row = screen.getByRole("button", { name: "Lens" });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("group", { name: "Lens Fleet" })).toBeTruthy();
    expect(onOpenProjectDashboard.mock.calls).toEqual([[null]]);
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Go to project" }));
    expect(onOpenProjectDashboard.mock.calls).toEqual([[null], ["p1"]]);
  });
});

// Opening a project from a rail row swaps the rail to that project's scoped
// view, so the row itself is gone. Focus that was on the row must land on the
// scoped view's project button (same project, the current page), not on
// <body>. Focus that was elsewhere is never taken.
describe("focus after a rail row opens its project", () => {
  type SwapState = { scopeProject: ProjectMeta | null; homeActive: boolean };

  // Whether the window is active. jsdom's document.hasFocus() reports whether
  // an element holds focus (it turns false once the focused row is removed),
  // not window activity, so these tests model the window explicitly.
  let windowActive = true;
  let hasFocus: { mockRestore(): void } | null = null;
  beforeEach(() => {
    windowActive = true;
    hasFocus = vi.spyOn(document, "hasFocus").mockImplementation(() => windowActive);
  });
  afterEach(() => {
    hasFocus?.mockRestore();
    hasFocus = null;
  });

  function SwapHost({ start, onOpened }: { start: SwapState; onOpened?: () => void }) {
    const [state, setState] = React.useState<SwapState>(start);
    return rail({
      scopeProject: state.scopeProject,
      homeActive: state.homeActive,
      activeDashboardProjectId: state.scopeProject?.id ?? null,
      onOpenProjectDashboard: (projectId) => {
        onOpened?.();
        setState({
          scopeProject: [project, other].find((candidate) => candidate.id === projectId) ?? null,
          homeActive: projectId === null,
        });
      },
    }).element;
  }

  // What a browser does for Enter or Space on a focused button: the key
  // events, then a click with detail 0.
  function pressOnFocused(key: "Enter" | " ") {
    const target = document.activeElement as HTMLElement;
    fireEvent.keyDown(target, { key });
    fireEvent.click(target, { detail: 0 });
    fireEvent.keyUp(target, { key });
  }

  const starts: Array<[string, SwapState, RegExp]> = [
    ["a default-rail project row", { scopeProject: null, homeActive: false }, /^Other/],
    // Switching from inside a project moved into the project's Switch menu
    // (C-015); the header switcher covers it too.
  ];

  for (const [label, start, rowName] of starts) {
    for (const key of ["Enter", " "] as const) {
      it(`${JSON.stringify(key)} on ${label} lands on that project's button`, () => {
        render(<SwapHost start={start} />);
        const row = screen.getByRole("button", { name: rowName });
        act(() => row.focus());
        act(() => pressOnFocused(key));
        const chip = screen.getByRole("button", { name: "Other" });
        expect(chip.classList.contains("lens-rail-project-scope-chip")).toBe(true);
        expect(chip.getAttribute("aria-current")).toBe("page");
        expect(document.activeElement).toBe(chip);
      });
    }
  }

  it("leaves focus where it was after a mouse click that did not focus the row", () => {
    render(
      <>
        <input aria-label="composer" />
        <SwapHost start={{ scopeProject: null, homeActive: false }} />
      </>,
    );
    const composer = screen.getByRole("textbox", { name: "composer" });
    act(() => composer.focus());
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /^Other/ }), { detail: 1 });
    });
    expect(screen.getByRole("button", { name: "Other" }).getAttribute("aria-current")).toBe("page");
    expect(document.activeElement).toBe(composer);
  });

  it("does not take focus that moved elsewhere while the project opened", () => {
    let composer: HTMLElement | null = null;
    render(
      <>
        <input aria-label="composer" />
        <SwapHost
          start={{ scopeProject: null, homeActive: false }}
          onOpened={() => composer?.focus()}
        />
      </>,
    );
    composer = screen.getByRole("textbox", { name: "composer" });
    act(() => screen.getByRole("button", { name: /^Other/ }).focus());
    act(() => pressOnFocused("Enter"));
    expect(document.activeElement).toBe(composer);
  });

  it("does nothing while the window is inactive", () => {
    render(<SwapHost start={{ scopeProject: null, homeActive: false }} />);
    const row = screen.getByRole("button", { name: /^Other/ });
    act(() => row.focus());
    windowActive = false;
    act(() => pressOnFocused("Enter"));
    const chip = screen.getByRole("button", { name: "Other" });
    expect(chip.getAttribute("aria-current")).toBe("page");
    expect(document.activeElement).not.toBe(chip);
  });

  it("discards the move when the window loses focus before the project view commits, and does not replay it", () => {
    const view = render(
      <SwapHost
        start={{ scopeProject: null, homeActive: false }}
        onOpened={() => {
          windowActive = false;
        }}
      />,
    );
    const row = screen.getByRole("button", { name: /^Other/ });
    act(() => row.focus());
    // Picked in an active window; it goes inactive before the view commits.
    act(() => pressOnFocused("Enter"));
    const chip = screen.getByRole("button", { name: "Other" });
    expect(chip.getAttribute("aria-current")).toBe("page");
    expect(document.activeElement).not.toBe(chip);

    // The window is active again and the rail renders again: still no move.
    windowActive = true;
    act(() => {
      window.dispatchEvent(new FocusEvent("focus"));
    });
    view.rerender(
      <SwapHost start={{ scopeProject: null, homeActive: false }} onOpened={() => undefined} />,
    );
    expect(screen.getByRole("button", { name: "Other" })).toBe(chip);
    expect(document.activeElement).not.toBe(chip);
  });
});

// Through the real navigation and layout: the rail's dashboard open is the
// canonical `navigation.to` of the dashboard ref (ProjectsRail ->
// useProjectsRailModel.openRailSurface, whose ref is pinned in
// useProjectsRailModel.test.ts), so Back works and a repeat click on the
// dashboard that is already shown records nothing.
describe("project click through the real navigation", () => {
  const runtime = createTestRuntime();
  const registered: RegisteredExtension[] = [];
  const Icon: ComponentType<{ className?: string }> = ({ className }) => <svg className={className} />;
  type Probe = { layout: ReturnType<typeof useLayoutPort>; navigation: ReturnType<typeof useNavigation> };

  beforeEach(() => {
    registered.push(
      registerBundledExtension(
        { id: "lens.projects", name: "Projects", description: "d", status: "installed", Icon },
        (host) => {
          host.surfaces.register({ id: "projects-dashboard", label: "Projects", description: "d", preferredChrome: "main", preferredSlot: "main", headerInset: "offset", restorableParams: ["projectId"], Render: () => <div>dashboard</div> });
        },
        { source: "manifest" },
      ),
      registerBundledExtension(
        { id: "lens.agent-test", name: "Agent", description: "d", status: "installed", Icon },
        (host) => {
          host.surfaces.register({ id: "conversation", label: "Agent", description: "d", preferredChrome: "main", preferredSlot: "main", headerInset: "under", presentation: "chat", restorableParams: ["target", "projectId"], Render: () => <div>conversation</div> });
          host.surfaces.register({ id: "side", label: "Side", description: "d", preferredChrome: "inspector", preferredSlot: "right", Render: () => <div>side</div> });
        },
        { source: "manifest" },
      ),
    );
  });
  afterEach(async () => {
    cleanup();
    while (registered.length > 0) await registered.pop()?.dispose();
  });

  function Shell({ children, onProbe }: { children: ReactNode; onProbe: (probe: Probe) => void }) {
    function ProbeReader() {
      onProbe({ layout: useLayoutPort(), navigation: useNavigation() });
      return null;
    }
    return (
      <LensRuntimeProvider runtime={runtime}>
        <WorkbenchEngineProvider>
          <WindowStoreProvider>
            <SessionStoreProvider>
              <LayoutStoreProvider ephemeral>
                <SettingsProvider>
                  <NavigationProvider>
                    <ProbeReader />
                    {children}
                  </NavigationProvider>
                </SettingsProvider>
              </LayoutStoreProvider>
            </SessionStoreProvider>
          </WindowStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>
    );
  }

  it("goes back to the dashboard once, keeps the side panel, and a repeat click adds no history", () => {
    let probe: Probe | null = null;
    const current = () => probe!;
    function RailHost() {
      const navigation = useNavigation();
      return rail({
        scoped: true,
        onOpenProjectDashboard: (projectId) => navigation.to(projectsDashboardViewRef(projectId)),
      }).element;
    }
    render(
      <Shell onProbe={(next) => { probe = next; }}>
        <RailHost />
      </Shell>,
    );
    act(() => current().navigation.to(projectsDashboardViewRef("p1")));
    act(() => current().navigation.to({ kind: "extension-surface", extensionId: "lens.agent-test", extensionSurfaceId: "conversation", params: { target: "triage", projectId: "p1" } }));
    act(() => {
      current().layout.openSurface({ kind: "extension", extensionId: "lens.agent-test", extensionSurfaceId: "side", regionAffinity: "right", placement: "tab", title: "side" });
    });
    const sideBefore = current().layout.state.regions.right;
    const mainKind = () => {
      const state = current().layout.state;
      return state.surfaces[state.regions.main.activeSurfaceId!]?.extensionSurfaceId;
    };
    expect(mainKind()).toBe("conversation");

    act(() => fireEvent.click(screen.getByRole("button", { name: "Lens" })));
    expect(mainKind()).toBe("projects-dashboard");
    expect(current().layout.state.surfaces[current().layout.state.regions.main.activeSurfaceId!]?.params).toEqual({ projectId: "p1" });
    expect(current().layout.state.regions.right.activeSurfaceId).toBe(sideBefore.activeSurfaceId);

    // Already on that dashboard: no second history entry, so one Back
    // returns to the conversation.
    act(() => fireEvent.click(screen.getByRole("button", { name: "Lens" })));
    act(() => current().navigation.back());
    expect(mainKind()).toBe("conversation");
  });
});
