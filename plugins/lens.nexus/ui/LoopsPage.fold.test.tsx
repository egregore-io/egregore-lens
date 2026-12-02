// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoopsPage } from "./LoopsPage";
import type { LoopCandidate, LoopRow, LoopsBackend } from "./loopsApi";

const FOLD_KEY = "lens.nexus.loops.folded.v1";

const projectLoop: LoopRow = {
  id: "lens-branch-check",
  name: "Lens branch check",
  kind: "reminder",
  command: "Check Lens branches",
  target: "trisha",
  delivery: "quiet",
  schedule: "hourly",
  enabled: true,
  made_by: "operator",
  project: "lens",
  scheduler: "systemd",
  unit: "lens-nexus-loop-lens-branch-check.timer",
  origin: "managed",
  result: "success",
  last_run: null,
  next_run: null,
  attention: null,
  changed_at: null,
};

const otherProjectLoop: LoopRow = {
  ...projectLoop,
  id: "erp-deploy-check",
  name: "ERP deploy check",
  project: "erp",
  target: "BEA",
  unit: "lens-nexus-loop-erp-deploy-check.timer",
};

const globalManagedLoop: LoopRow = {
  ...projectLoop,
  id: "global-housekeeping",
  name: "Global housekeeping",
  kind: "script",
  command: "/usr/local/bin/housekeeping.sh",
  target: null,
  project: null,
  unit: "lens-nexus-loop-global-housekeeping.timer",
  attention: "Last run failed",
  result: "failed",
};

const globalCandidate: LoopCandidate = {
  id: "systemd:pm-notice.timer",
  name: "pm-notice",
  unit: "pm-notice.timer",
  kind: "script",
  target: "ops",
  schedule: "*-*-* *:00,15,30,45:00",
  origin: "systemd",
  enabled: true,
  result: "success",
  attention: null,
  last_run: null,
  next_run: null,
};

const projectCandidate: LoopCandidate = {
  id: "systemd:trisha-stale-check.timer",
  name: "trisha-stale-check",
  unit: "trisha-stale-check.timer",
  kind: "reminder",
  target: "trisha",
  schedule: "*-*-* 00,06,12,18:00:00",
  origin: "systemd",
  enabled: true,
  result: "success",
  attention: null,
  last_run: null,
  next_run: null,
};

function makeScopedBackend(options: {
  projectLoops?: LoopRow[];
  projectCandidates?: LoopCandidate[];
  allLoops?: LoopRow[];
  allCandidates?: LoopCandidate[];
} = {}) {
  const {
    projectLoops = [projectLoop],
    projectCandidates = [projectCandidate],
    allLoops = [projectLoop, otherProjectLoop, globalManagedLoop],
    allCandidates = [projectCandidate, globalCandidate],
  } = options;

  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    if (verb === "loops_list") {
      if (args?.project) {
        return { loops: projectLoops, candidates: projectCandidates, scheduler: "systemd", companion_ready: true };
      }
      return { loops: allLoops, candidates: allCandidates, scheduler: "systemd", companion_ready: true };
    }
    if (verb === "loops_history") {
      return { entries: [{ at: "2026-11-27T12:00:00Z", result: "success", message: "Service started" }] };
    }
    return { id: args?.loopId ?? "ok" };
  });
  return { invoke, backend: { invoke } as LoopsBackend };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(async () => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as { lensElectron?: unknown }).lensElectron;
  await act(async () => undefined);
});

describe("v23 C-007/C-008: a project's Nexus tab with an All jobs door", () => {
  it("drops the Global group (its jobs are behind All jobs) and keeps the project's own jobs", async () => {
    const { backend } = makeScopedBackend();
    const onOpenAllJobs = vi.fn();
    render(<LoopsPage backend={backend} projectId="lens" targets={["agent:trisha"]} gatewayUrl="http://127.0.0.1:7777" onOpenAllJobs={onOpenAllJobs} />);
    expect(await screen.findByText("Lens branch check")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Global\b/ })).toBeNull();
    expect(screen.queryByText("Global housekeeping")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "All jobs" }));
    expect(onOpenAllJobs).toHaveBeenCalledOnce();
  });
});

describe("T-471: Global fold on the Loops page", () => {
  it("folds Global by default on a project page, keeps its count visible, and toggles rows with click and arrow keys", async () => {
    const { backend } = makeScopedBackend();
    render(<LoopsPage backend={backend} projectId="lens" targets={["agent:trisha"]} gatewayUrl="http://127.0.0.1:7777" />);

    expect(await screen.findByText("Lens branch check")).toBeTruthy();
    expect(screen.getByText("trisha-stale-check")).toBeTruthy();

    const toggle = screen.getByRole("button", { name: /^Global\b/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("2");
    const panelId = toggle.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    const panel = document.getElementById(panelId!);
    expect(panel?.hidden).toBe(true);

    expect(screen.queryByText("Global housekeeping")).toBeNull();
    expect(screen.queryByText("pm-notice")).toBeNull();
    expect(screen.queryByText("ERP deploy check")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(panel?.hidden).toBe(false);
    expect(screen.getByText("Global housekeeping")).toBeTruthy();
    expect(screen.getByText("pm-notice")).toBeTruthy();
    // Another project's explicit loop is never leaked into Global.
    expect(screen.queryByText("ERP deploy check")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("2");
    expect(screen.queryByText("Global housekeeping")).toBeNull();
    expect(screen.queryByText("pm-notice")).toBeNull();

    fireEvent.keyDown(toggle, { key: "ArrowRight" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("pm-notice")).toBeTruthy();

    fireEvent.keyDown(toggle, { key: "ArrowLeft" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("pm-notice")).toBeNull();
  });

  it("exposes machine-discovered routines under Global even when the project itself has zero loops and allows inspecting them", async () => {
    const { invoke, backend } = makeScopedBackend({
      projectLoops: [],
      projectCandidates: [],
      allLoops: [],
      allCandidates: [globalCandidate],
    });
    render(<LoopsPage backend={backend} projectId="empty-proj" targets={[]} />);

    expect(await screen.findByText("No jobs for this project.")).toBeTruthy();
    const toggle = screen.getByRole("button", { name: /^Global\b/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("1");
    expect(screen.queryByText("pm-notice")).toBeNull();

    fireEvent.click(toggle);
    const inspectBtn = screen.getByRole("button", { name: "Inspect pm-notice" });
    expect(inspectBtn).toBeTruthy();
    fireEvent.click(inspectBtn);
    const inspector = await screen.findByRole("complementary", { name: "Inspect pm-notice" });
    expect(await within(inspector).findByText("Service started")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("loops_history", { loopId: globalCandidate.id });
  });

  it("persists the Global fold choice across remount, flushes desktop storage, and isolates per project", async () => {
    const flushedSnapshots: Array<string | null> = [];
    (window as unknown as { lensElectron?: unknown }).lensElectron = {
      flushStorage: vi.fn(async () => {
        flushedSnapshots.push(window.localStorage.getItem(FOLD_KEY));
      }),
    };

    const { backend } = makeScopedBackend();
    const first = render(<LoopsPage backend={backend} projectId="lens" targets={["agent:trisha"]} />);
    const toggle = await screen.findByRole("button", { name: /^Global\b/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(flushedSnapshots).toHaveLength(1);
    expect(JSON.parse(flushedSnapshots[0]!)).toEqual({ lens: { global: false } });

    first.unmount();

    const second = render(<LoopsPage backend={backend} projectId="lens" targets={["agent:trisha"]} />);
    const restoredToggle = await screen.findByRole("button", { name: /^Global\b/ });
    expect(restoredToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("pm-notice")).toBeTruthy();
    second.unmount();

    // A different project keeps Global folded by default.
    render(<LoopsPage backend={backend} projectId="other" targets={[]} />);
    const otherToggle = await screen.findByRole("button", { name: /^Global\b/ });
    expect(otherToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("pm-notice")).toBeNull();
  });

  it.each(["[]", "null", "123", "\"oops\"", "{bad json"])(
    "heals corrupt stored value %s safely and remembers the next toggle",
    async (corrupt) => {
      window.localStorage.setItem(FOLD_KEY, corrupt);
      const { backend } = makeScopedBackend();
      const first = render(<LoopsPage backend={backend} projectId="lens" targets={["agent:trisha"]} />);
      const toggle = await screen.findByRole("button", { name: /^Global\b/ });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");

      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      first.unmount();

      render(<LoopsPage backend={backend} projectId="lens" targets={["agent:trisha"]} />);
      expect((await screen.findByRole("button", { name: /^Global\b/ })).getAttribute("aria-expanded")).toBe("true");
    },
  );

  it("still folds and unfolds when storage throws or flushStorage rejects", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    (window as unknown as { lensElectron?: unknown }).lensElectron = {
      flushStorage: () => Promise.reject(new Error("gone")),
    };

    const { backend } = makeScopedBackend();
    render(<LoopsPage backend={backend} projectId="lens" targets={["agent:trisha"]} />);
    const toggle = await screen.findByRole("button", { name: /^Global\b/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("pm-notice")).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("pm-notice")).toBeNull();
  });

  it("reveals matching Global rows during an active filter and restores the saved fold when cleared", async () => {
    const { backend } = makeScopedBackend();
    render(<LoopsPage backend={backend} projectId="lens" targets={["agent:trisha"]} />);

    const toggle = await screen.findByRole("button", { name: /^Global\b/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Global housekeeping")).toBeNull();

    // Filter by Kind: Scripts (only exists in Global!)
    const kindGroup = screen.getByRole("group", { name: "Filter by kind" });
    fireEvent.click(within(kindGroup).getByRole("button", { name: /Scripts/ }));

    expect(screen.getByRole("button", { name: /^Global\b/ }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Global housekeeping")).toBeTruthy();
    expect(screen.getByText("pm-notice")).toBeTruthy();
    expect(screen.queryByText("Lens branch check")).toBeNull();

    // Clearing the filter restores the folded preference.
    fireEvent.click(within(kindGroup).getByRole("button", { name: "All" }));
    expect(screen.getByRole("button", { name: /^Global\b/ }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Global housekeeping")).toBeNull();
    expect(window.localStorage.getItem(FOLD_KEY)).toBeNull();

    // Needs attention filter also reveals Global attention rows.
    fireEvent.click(screen.getByRole("button", { name: /Needs attention/ }));
    expect(screen.getByRole("button", { name: /^Global\b/ }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Global housekeeping")).toBeTruthy();
    expect(screen.queryByText("pm-notice")).toBeNull();
  });

  it("allows folding sections on the global Loops page with persistence while staying expanded by default", async () => {
    const { backend } = makeScopedBackend();
    const first = render(<LoopsPage backend={backend} />);

    const foundToggle = await screen.findByRole("button", { name: /^Found on this machine\b/ });
    expect(foundToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("pm-notice")).toBeTruthy();

    fireEvent.click(foundToggle);
    expect(foundToggle.getAttribute("aria-expanded")).toBe("false");
    expect(foundToggle.textContent).toContain("2");
    expect(screen.queryByText("pm-notice")).toBeNull();

    first.unmount();

    render(<LoopsPage backend={backend} />);
    const restored = await screen.findByRole("button", { name: /^Found on this machine\b/ });
    expect(restored.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("pm-notice")).toBeNull();
  });

  it("renders available project rows immediately while the optional machine catalog read is still deferred, then reveals Global on arrival", async () => {
    let resolveGlobal!: (value: unknown) => void;
    const deferredGlobal = new Promise(resolve => { resolveGlobal = resolve; });
    const invoke = vi.fn((verb: string, args?: Record<string, unknown>) => {
      if (verb === "loops_list") {
        if (args?.project) {
          return Promise.resolve({ loops: [projectLoop], candidates: [projectCandidate], scheduler: "systemd", companion_ready: true });
        }
        return deferredGlobal;
      }
      return Promise.resolve({ entries: [] });
    });

    render(<LoopsPage backend={{ invoke } as LoopsBackend} projectId="lens" targets={["agent:trisha"]} />);

    expect(await screen.findByText("Lens branch check")).toBeTruthy();
    expect(screen.getByText("trisha-stale-check")).toBeTruthy();
    expect(screen.queryByText("Reading loops…")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Global\b/ })).toBeNull();

    await act(async () => {
      resolveGlobal({
        loops: [projectLoop, otherProjectLoop, globalManagedLoop],
        candidates: [projectCandidate, globalCandidate],
        scheduler: "systemd",
        companion_ready: true,
      });
      await Promise.resolve();
    });

    const toggle = await screen.findByRole("button", { name: /^Global\b/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("2");
  });

  it("drops a stale deferred machine catalog reply after switching projects or scopes", async () => {
    let resolveFirstGlobal!: (value: unknown) => void;
    const firstGlobal = new Promise(resolve => { resolveFirstGlobal = resolve; });
    let globalCalls = 0;

    const invoke = vi.fn((verb: string, args?: Record<string, unknown>) => {
      if (verb === "loops_list") {
        if (args?.project === "lens") {
          return Promise.resolve({ loops: [projectLoop], candidates: [], scheduler: "systemd", companion_ready: true });
        }
        if (args?.project === "erp") {
          return Promise.resolve({ loops: [otherProjectLoop], candidates: [], scheduler: "systemd", companion_ready: true });
        }
        globalCalls += 1;
        if (globalCalls === 1) return firstGlobal;
        return Promise.resolve({ loops: [otherProjectLoop], candidates: [], scheduler: "systemd", companion_ready: true });
      }
      return Promise.resolve({ entries: [] });
    });

    const view = render(<LoopsPage backend={{ invoke } as LoopsBackend} projectId="lens" targets={["agent:trisha"]} />);
    expect(await screen.findByText("Lens branch check")).toBeTruthy();

    view.rerender(<LoopsPage backend={{ invoke } as LoopsBackend} projectId="erp" targets={["agent:BEA"]} />);
    expect(await screen.findByText("ERP deploy check")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Global\b/ })).toBeNull();

    await act(async () => {
      resolveFirstGlobal({
        loops: [projectLoop, globalManagedLoop],
        candidates: [globalCandidate],
        scheduler: "systemd",
        companion_ready: true,
      });
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: /^Global\b/ })).toBeNull();
    expect(screen.getByText("ERP deploy check")).toBeTruthy();
  });

  it("drops a stale deferred machine catalog reply after targets change within the same project instance", async () => {
    let resolveFirstGlobal!: (value: unknown) => void;
    const firstGlobal = new Promise(resolve => { resolveFirstGlobal = resolve; });
    let globalCalls = 0;

    const invoke = vi.fn((verb: string, args?: Record<string, unknown>) => {
      if (verb === "loops_list") {
        if (args?.project === "lens") {
          return Promise.resolve({ loops: [projectLoop], candidates: [], scheduler: "systemd", companion_ready: true });
        }
        globalCalls += 1;
        if (globalCalls === 1) return firstGlobal;
        return Promise.resolve({ loops: [projectLoop], candidates: [], scheduler: "systemd", companion_ready: true });
      }
      return Promise.resolve({ entries: [] });
    });

    const view = render(<LoopsPage backend={{ invoke } as LoopsBackend} projectId="lens" targets={["agent:trisha"]} />);
    expect(await screen.findByText("Lens branch check")).toBeTruthy();

    view.rerender(<LoopsPage backend={{ invoke } as LoopsBackend} projectId="lens" targets={["agent:trisha", "agent:bob"]} />);
    expect(await screen.findByText("Lens branch check")).toBeTruthy();

    await act(async () => {
      resolveFirstGlobal({
        loops: [projectLoop, globalManagedLoop],
        candidates: [globalCandidate],
        scheduler: "systemd",
        companion_ready: true,
      });
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: /^Global\b/ })).toBeNull();
  });

  it("keeps available project rows visible with no error banner when the optional machine catalog read rejects", async () => {
    const invoke = vi.fn((verb: string, args?: Record<string, unknown>) => {
      if (verb === "loops_list") {
        if (args?.project) {
          return Promise.resolve({ loops: [projectLoop], candidates: [], scheduler: "systemd", companion_ready: true });
        }
        return Promise.reject(new Error("machine scan failed"));
      }
      return Promise.resolve({ entries: [] });
    });

    render(<LoopsPage backend={{ invoke } as LoopsBackend} projectId="lens" targets={["agent:trisha"]} />);
    expect(await screen.findByText("Lens branch check")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Global\b/ })).toBeNull();
  });

  it("clears previously loaded Global rows when a subsequent machine catalog refresh fails or returns invalid data", async () => {
    let globalCall = 0;
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "loops_list") {
        if (args?.project) {
          return { loops: [projectLoop], candidates: [], scheduler: "systemd", companion_ready: true };
        }
        globalCall += 1;
        if (globalCall === 1) {
          return {
            loops: [projectLoop, globalManagedLoop],
            candidates: [globalCandidate],
            scheduler: "systemd",
            companion_ready: true,
          };
        }
        throw new Error("machine scan failed on refresh");
      }
      return { id: args?.loopId ?? "ok" };
    });

    render(<LoopsPage backend={{ invoke } as LoopsBackend} projectId="lens" targets={["agent:trisha"]} />);
    expect(await screen.findByText("Lens branch check")).toBeTruthy();

    const toggle = await screen.findByRole("button", { name: /^Global\b/ });
    fireEvent.click(toggle);
    expect(screen.getByText("Global housekeeping")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Run Global housekeeping now" })).toBeTruthy();

    // Trigger a refresh via a managed project action while the optional machine refresh fails.
    fireEvent.click(screen.getByRole("button", { name: "Run Lens branch check now" }));
    expect(await screen.findByText("Run requested for Lens branch check.")).toBeTruthy();

    // Stale Global rows must be cleared (never left actionable), while project rows remain healthy.
    expect(screen.queryByText("Global housekeeping")).toBeNull();
    expect(screen.queryByRole("button", { name: "Run Global housekeeping now" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Global\b/ })).toBeNull();
    expect(screen.getByText("Lens branch check")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("coalesces same-scope hung machine catalog scans instead of piling up concurrent calls, and resumes scanning after settlement", async () => {
    let resolveHungGlobal!: (value: unknown) => void;
    const hungGlobal = new Promise(resolve => { resolveHungGlobal = resolve; });
    let scopedCalls = 0;
    let globalCalls = 0;

    const invoke = vi.fn((verb: string, args?: Record<string, unknown>) => {
      if (verb === "loops_list") {
        if (args?.project) {
          scopedCalls += 1;
          return Promise.resolve({ loops: [projectLoop], candidates: [], scheduler: "systemd", companion_ready: true });
        }
        globalCalls += 1;
        if (globalCalls === 1) return hungGlobal;
        return Promise.resolve({
          loops: [projectLoop, globalManagedLoop],
          candidates: [globalCandidate],
          scheduler: "systemd",
          companion_ready: true,
        });
      }
      return Promise.resolve({ id: args?.loopId ?? "ok" });
    });

    render(<LoopsPage backend={{ invoke } as LoopsBackend} projectId="lens" targets={["agent:trisha"]} />);
    expect(await screen.findByText("Lens branch check")).toBeTruthy();
    expect(scopedCalls).toBe(1);
    expect(globalCalls).toBe(1);

    // Trigger two same-scope refreshes while the first machine scan is still hung.
    fireEvent.click(screen.getByRole("button", { name: "Run Lens branch check now" }));
    expect(await screen.findByText("Run requested for Lens branch check.")).toBeTruthy();
    expect(scopedCalls).toBe(2);
    expect(globalCalls).toBe(1);

    fireEvent.click(screen.getByRole("switch", { name: "Enable Lens branch check" }));
    await act(async () => { await Promise.resolve(); });
    expect(scopedCalls).toBe(3);
    expect(globalCalls).toBe(1);

    // Once the hung scan settles, its result lands on the current scope.
    await act(async () => {
      resolveHungGlobal({
        loops: [projectLoop, globalManagedLoop],
        candidates: [globalCandidate],
        scheduler: "systemd",
        companion_ready: true,
      });
      await Promise.resolve();
    });

    const toggle = await screen.findByRole("button", { name: /^Global\b/ });
    expect(toggle.textContent).toContain("2");

    // A subsequent refresh after settlement starts a fresh machine scan.
    fireEvent.click(screen.getByRole("button", { name: "Run Lens branch check now" }));
    expect(await screen.findByText("Run requested for Lens branch check.")).toBeTruthy();
    expect(scopedCalls).toBe(4);
    expect(globalCalls).toBe(2);
  });

  it("dismisses an already-open Global delete confirmation and never dispatches loops_delete when a machine scan fails", async () => {
    vi.useFakeTimers();
    let globalCall = 0;
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "loops_list") {
        if (args?.project) {
          return { loops: [projectLoop], candidates: [], scheduler: "systemd", companion_ready: true };
        }
        globalCall += 1;
        if (globalCall === 1 || globalCall === 3) {
          return {
            loops: [projectLoop, globalManagedLoop],
            candidates: [globalCandidate],
            scheduler: "systemd",
            companion_ready: true,
          };
        }
        throw new Error("machine scan failed");
      }
      return { id: args?.loopId ?? "ok" };
    });

    render(<LoopsPage backend={{ invoke } as LoopsBackend} projectId="lens" targets={["agent:trisha"]} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    fireEvent.click(screen.getByRole("button", { name: /^Global\b/ }));
    fireEvent.click(screen.getByRole("button", { name: "Delete Global housekeeping" }));
    const dialog = screen.getByRole("dialog", { name: "Delete job" });
    const confirmBtn = within(dialog).getByRole("button", { name: "Delete job" });
    expect(confirmBtn).toBeTruthy();

    // Trigger the 30s refresh poll where the machine scan fails.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });

    // Dialog is dismissed and even a raced click on the stale button never dispatches loops_delete.
    expect(screen.queryByRole("dialog", { name: "Delete job" })).toBeNull();
    fireEvent.click(confirmBtn);
    await act(async () => { await Promise.resolve(); });
    expect(invoke.mock.calls.some(([verb]) => verb === "loops_delete")).toBe(false);

    // When a later scan recovers, the stale delete dialog does not resurrect.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(screen.queryByRole("dialog", { name: "Delete job" })).toBeNull();
    expect(screen.getByRole("button", { name: /^Global\b/ })).toBeTruthy();
  });

  it("dismisses an already-open Global edit dialog and never dispatches loops_save when a machine scan fails, while keeping New loop open", async () => {
    vi.useFakeTimers();
    let globalCall = 0;
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "loops_list") {
        if (args?.project) {
          return { loops: [projectLoop], candidates: [], scheduler: "systemd", companion_ready: true };
        }
        globalCall += 1;
        if (globalCall === 1) {
          return {
            loops: [projectLoop, globalManagedLoop],
            candidates: [],
            scheduler: "systemd",
            companion_ready: true,
          };
        }
        throw new Error("machine scan failed");
      }
      if (verb === "loops_history") return { entries: [] };
      return { id: args?.loopId ?? "ok" };
    });

    render(<LoopsPage backend={{ invoke } as LoopsBackend} projectId="lens" targets={["agent:trisha"]} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    fireEvent.click(screen.getByRole("button", { name: /^Global\b/ }));
    fireEvent.click(screen.getByRole("button", { name: "Inspect Global housekeeping" }));
    const inspector = screen.getByRole("complementary", { name: "Inspect Global housekeeping" });
    fireEvent.click(within(inspector).getByRole("button", { name: "Edit" }));
    const editDialog = screen.getByRole("dialog", { name: "Edit job" });
    const saveBtn = within(editDialog).getByRole("button", { name: "Save changes" });

    // Machine scan fails on the next poll while Edit dialog is open.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });

    expect(screen.queryByRole("dialog", { name: "Edit job" })).toBeNull();
    fireEvent.click(saveBtn);
    await act(async () => { await Promise.resolve(); });
    expect(invoke.mock.calls.some(([verb]) => verb === "loops_save")).toBe(false);

    // Opening "New job" is unaffected when a subsequent machine scan fails.
    fireEvent.click(screen.getByRole("button", { name: "New job" }));
    expect(screen.getByRole("dialog", { name: "New job" })).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(screen.getByRole("dialog", { name: "New job" })).toBeTruthy();
  });

  it("still deletes and edits a currently present Global managed loop cleanly", async () => {
    const { invoke, backend } = makeScopedBackend();
    render(<LoopsPage backend={backend} projectId="lens" targets={["agent:trisha"]} />);

    const toggle = await screen.findByRole("button", { name: /^Global\b/ });
    fireEvent.click(toggle);

    fireEvent.click(screen.getByRole("button", { name: "Inspect Global housekeeping" }));
    const inspector = screen.getByRole("complementary", { name: "Inspect Global housekeeping" });
    fireEvent.click(within(inspector).getByRole("button", { name: "Edit" }));
    const editForm = within(screen.getByRole("dialog", { name: "Edit job" }));
    fireEvent.change(editForm.getByLabelText("Name"), { target: { value: "Global housekeeping v2" } });
    fireEvent.click(editForm.getByRole("button", { name: "Save changes" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(invoke).toHaveBeenCalledWith("loops_save", expect.objectContaining({ loopId: globalManagedLoop.id }));

    fireEvent.click(within(inspector).getByRole("button", { name: "Delete Global housekeeping" }));
    const delDialog = screen.getByRole("dialog", { name: "Delete job" });
    fireEvent.click(within(delDialog).getByRole("button", { name: "Delete job" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(invoke).toHaveBeenCalledWith("loops_delete", { loopId: globalManagedLoop.id });
  });
});
