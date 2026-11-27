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
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as { lensElectron?: unknown }).lensElectron;
  await act(async () => undefined);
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

    expect(await screen.findByText("No loops for this project.")).toBeTruthy();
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
});
