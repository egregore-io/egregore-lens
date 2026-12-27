// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LensRuntimeProvider, type LensRuntimeContract } from "@/runtime";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import {
  ProjectThemeScope,
  markPersistentProjectsRuntime,
  seedProjectAppearance,
  seedProjectAppearances,
} from "./ProjectThemeScope";

vi.mock("@/ports/usage/UsagePort", () => ({
  useUsage: () => ({ accounts: [], warn: 40, alert: 15, loading: false, error: null }),
}));
vi.mock("@/lib/buildFeatures", () => ({ egregoreChatEnabled: true, paneSplittingEnabled: true }));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({ useRuntimeCommentsPort: () => null }));

const { mockGetProjectGlobal, mockOpenSurface, mockUpdateParams, mockRecord, mockTo } = vi.hoisted(() => ({
  mockGetProjectGlobal: vi.fn(),
  mockOpenSurface: vi.fn(),
  mockUpdateParams: vi.fn(),
  mockRecord: vi.fn(),
  mockTo: vi.fn(),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/ui/extensions/host")>();
  return {
    ...original,
    getProject: (...args: unknown[]) => mockGetProjectGlobal(...args),
    useWaitingAgentRequests: () => [],
    indexProjectDocs: vi.fn(async () => ({ kinds: [], total: 0 })),
    listProjectDocs: vi.fn(async () => ({ docs: [] })),
    readProjectDoc: vi.fn(async () => {
      throw new Error("not found");
    }),
    getProjectPlanComments: vi.fn(async () => ({
      project_id: "",
      slug: "",
      round: 1,
      open_count: 0,
      comments: [],
    })),
    readProjectDecisionBacklinks: vi.fn(async (projectId: string) => ({
      project_id: projectId,
      backlinks: {},
    })),
    useOpenExtensionSurface: () => mockOpenSurface,
    useOpenTaskTabReplacing: () => vi.fn(),
    useNavigation: () => ({
      to: mockTo,
      record: mockRecord,
      back: vi.fn(),
      forward: vi.fn(),
      canBack: false,
      canForward: false,
    }),
  };
});

import { ProjectsDashboardSurface } from "./ProjectsDashboardSurface";
import { resetProjectsDashboardPlaceForTests } from "./projectsDashboardNavigation";

const DECO_APPEARANCE = {
  defaults: { design: "deco" as const, accent: "Gold" as const, finish: "Glass" as const },
  control: { layout: "spotlight" as const, accent: "Inherit" as const, finish: "Inherit" as const },
  nerve: { layout: "library" as const, accent: "Inherit" as const, finish: "Inherit" as const },
  board: { layout: "compact" as const, accent: "Gold" as const, finish: "Outline" as const },
  jobs: { layout: "cards" as const, accent: "Inherit" as const, finish: "Inherit" as const },
  threads: { layout: "focus" as const, accent: "Inherit" as const, finish: "Inherit" as const },
};

const STARLIGHT_BLUE_APPEARANCE = {
  defaults: { design: "starlight" as const, accent: "Blue" as const, finish: "Outline" as const },
  control: { layout: "workbench" as const, accent: "Inherit" as const, finish: "Inherit" as const },
  nerve: { layout: "sections" as const, accent: "Inherit" as const, finish: "Inherit" as const },
  board: { layout: "comfortable" as const, accent: "Blue" as const, finish: "Solid" as const },
  jobs: { layout: "comfortable" as const, accent: "Inherit" as const, finish: "Inherit" as const },
  threads: { layout: "conversation" as const, accent: "Inherit" as const, finish: "Inherit" as const },
};

const CORAL_DECO_APPEARANCE = {
  defaults: { design: "deco" as const, accent: "Coral" as const, finish: "Glass" as const },
  control: { layout: "spotlight" as const, accent: "Inherit" as const, finish: "Inherit" as const },
  nerve: { layout: "horizon" as const, accent: "Inherit" as const, finish: "Inherit" as const },
  board: { layout: "comfortable" as const, accent: "Coral" as const, finish: "Glass" as const },
  jobs: { layout: "comfortable" as const, accent: "Inherit" as const, finish: "Inherit" as const },
  threads: { layout: "conversation" as const, accent: "Inherit" as const, finish: "Inherit" as const },
};

type FrameSample = {
  pending: string | null;
  design: string | null;
  accent: string | null;
  finish: string | null;
  controlLayout: string | null;
};

function sampleDashboardFrame(container: HTMLElement): FrameSample | null {
  const inner = container.querySelector<HTMLElement>(".lens-projects-dashboard-inner");
  const panel = container.querySelector<HTMLElement>("#project-dashboard-panel");
  if (!inner || !panel) return null;
  return {
    pending: inner.getAttribute("data-theme-pending"),
    design: panel.getAttribute("data-pc-design"),
    accent: panel.getAttribute("data-pc-accent"),
    finish: panel.getAttribute("data-pc-finish"),
    controlLayout: panel.getAttribute("data-control-layout"),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeProjectDetail(id: string, name: string, appearance: Record<string, unknown> | null) {
  return {
    project: {
      id,
      name,
      color: "",
      purpose: "",
      description: "",
      metadata: appearance ? { appearance } : {},
      trust_policy: { default_resource_trust: "trusted" as const },
    },
    resources: [],
    runtime_links: [],
    sessions: [],
  };
}

function makeRuntime(options: {
  persistent?: boolean;
  list: () => Promise<{ projects: Array<Record<string, unknown>> }>;
  get: (id: string) => Promise<ReturnType<typeof makeProjectDetail>>;
}): LensRuntimeContract {
  const runtime = createTestRuntime({
    info: { kind: options.persistent ? "electron-python" : "test", appVersion: "0.1.0" },
    sessions: { list: vi.fn(async () => ({ sessions: [] })) } as never,
    projects: {
      list: vi.fn(options.list),
      get: vi.fn(options.get),
      statusDigest: vi.fn(async () => null),
      listActivity: vi.fn(async () => ({
        items: [],
        has_more: false,
        next_cursor: null,
        actors: [],
        kinds: [],
      })),
      gitChanges: vi.fn(async () => ({ files: [] })),
      readDashboardLayout: vi.fn(async () => null),
      writeDashboardLayout: vi.fn(async () => null),
      listDecisions: vi.fn(async () => ({ decisions: [] })),
      listActionItems: vi.fn(async () => ({ items: [] })),
      getManager: vi.fn(async (project_id: string) => ({
        project_id,
        status: "unset",
        revision: 0,
        link_set: [],
        link: null,
        vacated_from_row_id: null,
      })),
      setManager: vi.fn(),
      clearManager: vi.fn(),
    } as never,
  });
  if (options.persistent) markPersistentProjectsRuntime(runtime.projects);
  return runtime;
}

function DashboardFixture({
  runtime,
  projectId,
  frame = "docked",
}: {
  runtime: LensRuntimeContract;
  projectId: string | null;
  frame?: "docked" | "floating";
}) {
  const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
  return (
    <LensRuntimeProvider runtime={runtime}>
      <Surface
        contract={{
          identity: { surfaceId: `dash-${frame}`, kind: "extension" },
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: projectId ? { available: true, projectId } : { available: false },
            session: { available: false },
          },
          chrome: { regionId: frame === "floating" ? "floating" : "main", frame },
          active: true,
          params: projectId ? { projectId } : {},
          title: projectId ? "Control Center" : "Projects",
        }}
        extension={{ id: "lens.projects" }}
        pane={{
          id: `pane-${frame}`,
          slot: frame === "floating" ? "floating" : "main",
          params: projectId ? { projectId } : {},
        }}
        updateParams={mockUpdateParams}
      />
    </LensRuntimeProvider>
  );
}

function ScopeProbe({ name }: { name: string }) {
  return <div data-testid={name} {...useThemeScopeProps()} />;
}

describe("project theme applies on first frame without flashing previous or default theme", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    resetProjectsDashboardPlaceForTests();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    window.localStorage.clear();
  });

  it("applies project theme on frame 1 when entering a project and when switching projects (zero wrong-theme frames)", async () => {
    const getA = deferred<ReturnType<typeof makeProjectDetail>>();
    const getB = deferred<ReturnType<typeof makeProjectDetail>>();
    mockGetProjectGlobal.mockImplementation((id: string) =>
      id === "proj-a" ? getA.promise : getB.promise,
    );

    const runtime = makeRuntime({
      list: async () => ({
        projects: [
          { id: "proj-a", name: "Deco Project", appearance: DECO_APPEARANCE },
          { id: "proj-b", name: "Starlight Project", appearance: STARLIGHT_BLUE_APPEARANCE },
        ],
      }),
      get: (id) => mockGetProjectGlobal(id),
    });

    // 1. Land on Projects Home first so projects.list() loads (just like booting Lens).
    const { container, rerender } = render(
      <DashboardFixture runtime={runtime} projectId={null} />,
    );
    await waitFor(() => expect(runtime.projects.list).toHaveBeenCalledTimes(1));

    const framesOnEnter: FrameSample[] = [];
    const observer = new MutationObserver(() => {
      const sample = sampleDashboardFrame(container);
      if (sample) framesOnEnter.push(sample);
    });
    observer.observe(container, { attributes: true, childList: true, subtree: true });

    // 2. Enter Project A while projects.get("proj-a") is STILL unresolved.
    rerender(<DashboardFixture runtime={runtime} projectId="proj-a" />);
    const enterFrame1 = sampleDashboardFrame(container);
    expect(enterFrame1).toEqual({
      pending: null,
      design: "deco",
      accent: "Gold",
      finish: "Glass",
      controlLayout: "spotlight",
    });

    // Resolve projects.get("proj-a") — no frame should ever have flashed Starlight/Default/horizon.
    await act(async () => {
      getA.resolve(makeProjectDetail("proj-a", "Deco Project", DECO_APPEARANCE));
    });
    for (const frame of framesOnEnter) {
      expect(frame.pending).toBeNull();
      expect(frame.design).toBe("deco");
      expect(frame.accent).toBe("Gold");
      expect(frame.finish).toBe("Glass");
      expect(frame.controlLayout).toBe("spotlight");
    }

    // 3. Switch directly from Project A (Deco/Gold/spotlight) -> Project B (Starlight/Blue/workbench)
    //    while projects.get("proj-b") is STILL unresolved.
    const framesOnSwitch: FrameSample[] = [];
    observer.disconnect();
    const switchObserver = new MutationObserver(() => {
      const sample = sampleDashboardFrame(container);
      if (sample) framesOnSwitch.push(sample);
    });
    switchObserver.observe(container, { attributes: true, childList: true, subtree: true });

    rerender(<DashboardFixture runtime={runtime} projectId="proj-b" />);
    const switchFrame1 = sampleDashboardFrame(container);
    expect(switchFrame1).toEqual({
      pending: null,
      design: "starlight",
      accent: "Blue",
      finish: "Outline",
      controlLayout: "workbench",
    });

    await act(async () => {
      getB.resolve(makeProjectDetail("proj-b", "Starlight Project", STARLIGHT_BLUE_APPEARANCE));
    });
    switchObserver.disconnect();
    for (const frame of framesOnSwitch) {
      expect(frame.pending).toBeNull();
      expect(frame.design).toBe("starlight");
      expect(frame.accent).toBe("Blue");
      expect(frame.finish).toBe("Outline");
      expect(frame.controlLayout).toBe("workbench");
    }
  });

  it("restores a project's saved theme on frame 1 after a Lens restart before backend IPC returns", async () => {
    // Session 1: visit project on a persistent host runtime so appearance persists to localStorage.
    const runtime1 = makeRuntime({
      persistent: true,
      list: async () => ({
        projects: [{ id: "proj-restored", name: "Restored Deco", appearance: DECO_APPEARANCE }],
      }),
      get: async (id) => makeProjectDetail(id, "Restored Deco", DECO_APPEARANCE),
    });
    mockGetProjectGlobal.mockImplementation((id: string) => runtime1.projects.get(id));

    const firstMount = render(
      <DashboardFixture runtime={runtime1} projectId="proj-restored" />,
    );
    await waitFor(() =>
      expect(sampleDashboardFrame(firstMount.container)?.design).toBe("deco"),
    );
    firstMount.unmount();

    // Session 2 (restart): brand-new persistent runtime whose list() and get() are STILL pending.
    const slowList = deferred<{ projects: Array<Record<string, unknown>> }>();
    const slowGet = deferred<ReturnType<typeof makeProjectDetail>>();
    mockGetProjectGlobal.mockReturnValue(slowGet.promise);
    const runtime2 = makeRuntime({
      persistent: true,
      list: () => slowList.promise,
      get: () => slowGet.promise,
    });

    const { container } = render(
      <DashboardFixture runtime={runtime2} projectId="proj-restored" />,
    );

    // Frame 1 immediately renders the restored Deco theme with zero paint hold and zero flash!
    expect(sampleDashboardFrame(container)).toEqual({
      pending: null,
      design: "deco",
      accent: "Gold",
      finish: "Glass",
      controlLayout: "spotlight",
    });

    // When backend IPC eventually resolves, theme stays identical with zero flicker.
    const frames: FrameSample[] = [];
    const observer = new MutationObserver(() => {
      const sample = sampleDashboardFrame(container);
      if (sample) frames.push(sample);
    });
    observer.observe(container, { attributes: true, childList: true, subtree: true });

    await act(async () => {
      slowList.resolve({
        projects: [{ id: "proj-restored", name: "Restored Deco", appearance: DECO_APPEARANCE }],
      });
      slowGet.resolve(makeProjectDetail("proj-restored", "Restored Deco", DECO_APPEARANCE));
    });
    observer.disconnect();
    for (const frame of frames) {
      expect(frame.design).toBe("deco");
      expect(frame.accent).toBe("Gold");
      expect(frame.controlLayout).toBe("spotlight");
    }
  });

  it("applies project theme on frame 1 in peeks, floating windows, and across windows via storage sync", async () => {
    const slowGet = deferred<ReturnType<typeof makeProjectDetail>>();
    mockGetProjectGlobal.mockReturnValue(slowGet.promise);
    const runtime = makeRuntime({
      persistent: true,
      list: async () => ({ projects: [] }),
      get: () => slowGet.promise,
    });

    // Seed appearance (as the Projects rail does on boot via projects.list()).
    seedProjectAppearances(runtime.projects, [
      { id: "proj-peek", appearance: DECO_APPEARANCE },
    ]);

    // 1. Peek card (<ProjectThemeScope tab="board">) mounts while get() is unresolved -> frame 1 Deco/Gold/Outline!
    const peek = render(
      <LensRuntimeProvider runtime={runtime}>
        <ProjectThemeScope projectId="proj-peek" tab="board">
          <ScopeProbe name="peek" />
        </ProjectThemeScope>
      </LensRuntimeProvider>,
    );
    const peekEl = screen.getByTestId("peek");
    expect(peekEl.dataset.pcDesign).toBe("deco");
    expect(peekEl.dataset.pcAccent).toBe("Gold");
    expect(peekEl.dataset.pcFinish).toBe("Outline");
    expect(peekEl.dataset.lensThemePending).toBeUndefined();
    peek.unmount();

    // 2. Floating window (<ProjectsDashboardSurface frame="floating">) mounts after peek unmounted ->
    //    cache was NOT evicted on unmount, so frame 1 is immediately Deco/Gold/Glass/spotlight!
    const floating = render(
      <DashboardFixture runtime={runtime} projectId="proj-peek" frame="floating" />,
    );
    expect(sampleDashboardFrame(floating.container)).toEqual({
      pending: null,
      design: "deco",
      accent: "Gold",
      finish: "Glass",
      controlLayout: "spotlight",
    });
    floating.unmount();

    // 3. Detached window receiving a cross-window localStorage update refreshes live.
    const detachedRuntime = makeRuntime({
      persistent: true,
      list: async () => ({ projects: [] }),
      get: () => deferred<ReturnType<typeof makeProjectDetail>>().promise,
    });
    render(
      <LensRuntimeProvider runtime={detachedRuntime}>
        <ProjectThemeScope projectId="proj-peek" tab="nerve">
          <ScopeProbe name="detached" />
        </ProjectThemeScope>
      </LensRuntimeProvider>,
    );
    expect(screen.getByTestId("detached").dataset.pcDesign).toBe("deco");
    expect(screen.getByTestId("detached").dataset.pcAccent).toBe("Gold");

    // Another OS window saves a new theme into localStorage and fires the browser storage event.
    window.localStorage.setItem(
      "lens.project-appearances.v1",
      JSON.stringify({ v: 1, items: { "proj-peek": STARLIGHT_BLUE_APPEARANCE } }),
    );
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: "lens.project-appearances.v1" }),
      );
    });
    expect(screen.getByTestId("detached").dataset.pcDesign).toBe("starlight");
    expect(screen.getByTestId("detached").dataset.pcAccent).toBe("Blue");
  });

  it("holds paint on a genuine cold miss until appearance resolves so zero visible frame shows the wrong theme", async () => {
    const slowGet = deferred<ReturnType<typeof makeProjectDetail>>();
    mockGetProjectGlobal.mockReturnValue(slowGet.promise);
    const runtime = makeRuntime({
      list: () => deferred<{ projects: Array<Record<string, unknown>> }>().promise,
      get: () => slowGet.promise,
    });

    // Cold miss on ProjectsDashboardSurface: holds paint with data-theme-pending="true" until resolved.
    const { container } = render(
      <DashboardFixture runtime={runtime} projectId="proj-cold" />,
    );
    const observedFrames: FrameSample[] = [];
    const initialSample = sampleDashboardFrame(container)!;
    observedFrames.push(initialSample);
    expect(initialSample.pending).toBe("true");

    const observer = new MutationObserver(() => {
      const sample = sampleDashboardFrame(container);
      if (sample) observedFrames.push(sample);
    });
    observer.observe(container, { attributes: true, childList: true, subtree: true });

    await act(async () => {
      slowGet.resolve(makeProjectDetail("proj-cold", "Cold Coral", CORAL_DECO_APPEARANCE));
    });
    observer.disconnect();

    // Every single frame was EITHER hidden (pending="true") OR already rendered with Coral Deco!
    for (const frame of observedFrames) {
      if (frame.pending === null) {
        expect(frame.design).toBe("deco");
        expect(frame.accent).toBe("Coral");
        expect(frame.finish).toBe("Glass");
        expect(frame.controlLayout).toBe("spotlight");
      }
    }
    expect(sampleDashboardFrame(container)).toEqual({
      pending: null,
      design: "deco",
      accent: "Coral",
      finish: "Glass",
      controlLayout: "spotlight",
    });

    // Cold miss on standalone ProjectThemeScope: holds paint with data-lens-theme-pending="true",
    // then reveals with exact theme once projects.get resolves.
    const peekGet = deferred<ReturnType<typeof makeProjectDetail>>();
    const peekRuntime = makeRuntime({
      list: async () => ({ projects: [] }),
      get: () => peekGet.promise,
    });
    render(
      <LensRuntimeProvider runtime={peekRuntime}>
        <ProjectThemeScope projectId="proj-cold-peek" tab="board">
          <ScopeProbe name="cold-peek" />
        </ProjectThemeScope>
      </LensRuntimeProvider>,
    );
    expect(screen.getByTestId("cold-peek").dataset.lensThemePending).toBe("true");
    expect(screen.getByTestId("cold-peek").dataset.pcDesign).toBeUndefined();

    await act(async () => {
      peekGet.resolve(makeProjectDetail("proj-cold-peek", "Cold Peek", CORAL_DECO_APPEARANCE));
    });
    expect(screen.getByTestId("cold-peek").dataset.lensThemePending).toBeUndefined();
    expect(screen.getByTestId("cold-peek").dataset.pcDesign).toBe("deco");
    expect(screen.getByTestId("cold-peek").dataset.pcAccent).toBe("Coral");
  });

  it("prefers fresher cached appearance over a stale projects.list() entry when re-entering a project", async () => {
    const getA1 = deferred<ReturnType<typeof makeProjectDetail>>();
    const getA2 = deferred<ReturnType<typeof makeProjectDetail>>();
    const getB = deferred<ReturnType<typeof makeProjectDetail>>();
    let aCalls = 0;
    mockGetProjectGlobal.mockImplementation((id: string) => {
      if (id === "proj-a") return ++aCalls === 1 ? getA1.promise : getA2.promise;
      return getB.promise;
    });

    const runtime = makeRuntime({
      list: async () => ({
        projects: [
          { id: "proj-a", name: "Project A", appearance: DECO_APPEARANCE },
          { id: "proj-b", name: "Project B", appearance: STARLIGHT_BLUE_APPEARANCE },
        ],
      }),
      get: (id) => mockGetProjectGlobal(id),
    });

    // Initial list() seeds Project A with DECO_APPEARANCE (Gold/Glass/spotlight).
    const { container, rerender } = render(
      <DashboardFixture runtime={runtime} projectId="proj-a" />,
    );
    await waitFor(() => expect(runtime.projects.list).toHaveBeenCalledTimes(1));
    await act(async () => {
      getA1.resolve(makeProjectDetail("proj-a", "Project A", DECO_APPEARANCE));
    });
    expect(sampleDashboardFrame(container)).toEqual({
      pending: null,
      design: "deco",
      accent: "Gold",
      finish: "Glass",
      controlLayout: "spotlight",
    });

    // Theme for Project A is updated (e.g. via save or cross-window sync) without a new list().
    act(() => {
      seedProjectAppearance(runtime.projects, "proj-a", CORAL_DECO_APPEARANCE);
    });

    // Switch away to Project B, then re-enter Project A while get("proj-a") #2 is still unresolved.
    rerender(<DashboardFixture runtime={runtime} projectId="proj-b" />);
    await act(async () => {
      getB.resolve(makeProjectDetail("proj-b", "Project B", STARLIGHT_BLUE_APPEARANCE));
    });

    const framesOnReenter: FrameSample[] = [];
    const observer = new MutationObserver(() => {
      const sample = sampleDashboardFrame(container);
      if (sample) framesOnReenter.push(sample);
    });
    observer.observe(container, { attributes: true, childList: true, subtree: true });

    rerender(<DashboardFixture runtime={runtime} projectId="proj-a" />);
    const reenterFrame1 = sampleDashboardFrame(container);
    expect(reenterFrame1).toEqual({
      pending: null,
      design: "deco",
      accent: "Coral",
      finish: "Glass",
      controlLayout: "spotlight",
    });

    await act(async () => {
      getA2.resolve(makeProjectDetail("proj-a", "Project A", CORAL_DECO_APPEARANCE));
    });
    observer.disconnect();

    // Never flashed the stale Gold appearance from projects.list().
    for (const frame of framesOnReenter) {
      expect(frame.pending).toBeNull();
      expect(frame.design).toBe("deco");
      expect(frame.accent).toBe("Coral");
    }
  });

  it("fails open after the safety timeout if a cold-miss backend read hangs", () => {
    vi.useFakeTimers();
    const neverGet = new Promise<ReturnType<typeof makeProjectDetail>>(() => {});
    const runtime = makeRuntime({
      list: async () => ({ projects: [] }),
      get: () => neverGet,
    });
    render(
      <LensRuntimeProvider runtime={runtime}>
        <ProjectThemeScope projectId="proj-hung" tab="board">
          <ScopeProbe name="hung" />
        </ProjectThemeScope>
      </LensRuntimeProvider>,
    );
    expect(screen.getByTestId("hung").dataset.lensThemePending).toBe("true");
    act(() => {
      vi.advanceTimersByTime(1250);
    });
    expect(screen.getByTestId("hung").dataset.lensThemePending).toBeUndefined();
  });
});
