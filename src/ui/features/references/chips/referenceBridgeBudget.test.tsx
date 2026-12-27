// @vitest-environment jsdom
// Reference chips must stay lazy (viewport/hover), deduped/cached, and
// strictly concurrency-bounded so a long chat with hundreds of chips can never
// saturate Electron's 96-slot PendingInvokeRegistry or block board writes.
import { createRequire } from "node:module";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider } from "@/stores/workbench/layout";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ReferenceText } from "../ReferenceLink";
import { FileChip, TicketChip, DecisionChip } from "./kindChips";
import {
  REFERENCE_MAX_CONCURRENT_LOADS,
  resetReferenceDataForTests,
} from "./referenceData";
import {
  FILE_METADATA_TTL_MS,
  FILE_MISSING_TTL_MS,
  fileKey,
} from "./referenceLoaders";

const require = createRequire(import.meta.url);
const { PendingInvokeRegistry } = require("../../../../../electron/pendingInvokes.cjs") as {
  PendingInvokeRegistry: new (opts?: { timeoutMs?: number; maxPending?: number }) => {
    readonly size: number;
    register(
      id: number,
      command: string,
      resolve: (value: unknown) => void,
      reject: (error: Error) => void,
    ): boolean;
    resolve(id: number, value: unknown): boolean;
    reject(id: number, error: Error): boolean;
    rejectAll(error: Error): void;
  };
};

class MockIntersectionObserver implements IntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  readonly root: Element | Document | null = null;
  readonly rootMargin: string;
  readonly thresholds: ReadonlyArray<number> = [0];
  readonly elements = new Set<Element>();
  private readonly callback: IntersectionObserverCallback;

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.callback = callback;
    this.rootMargin = options?.rootMargin ?? "0px";
    MockIntersectionObserver.instances.push(this);
  }

  observe(element: Element): void {
    this.elements.add(element);
  }

  unobserve(element: Element): void {
    this.elements.delete(element);
  }

  disconnect(): void {
    this.elements.clear();
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }

  emit(targets: Iterable<Element>, isIntersecting: boolean): void {
    const entries: IntersectionObserverEntry[] = [];
    for (const target of targets) {
      if (!this.elements.has(target)) continue;
      entries.push({
        target,
        isIntersecting,
        intersectionRatio: isIntersecting ? 1 : 0,
        boundingClientRect: target.getBoundingClientRect(),
        intersectionRect: target.getBoundingClientRect(),
        rootBounds: null,
        time: performance.now(),
      });
    }
    if (entries.length) {
      this.callback(entries, this);
    }
  }
}

function createBridgedRuntime(delayMs = 8) {
  const registry = new PendingInvokeRegistry({ timeoutMs: 35_000, maxPending: 96 });
  let nextId = 1;
  let activeChipInvokes = 0;
  let maxConcurrentChipInvokes = 0;
  let maxPendingTotal = 0;
  const fileCalls: string[] = [];
  const aliasCalls: string[] = [];
  const boardWriteResults: string[] = [];

  function invokeBridge<T>(command: string, isChipProbe: boolean, work: () => T): Promise<T> {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      const accepted = registry.register(id, command, resolve as (value: unknown) => void, reject);
      if (!accepted) return;
      maxPendingTotal = Math.max(maxPendingTotal, registry.size);
      if (isChipProbe) {
        activeChipInvokes += 1;
        maxConcurrentChipInvokes = Math.max(maxConcurrentChipInvokes, activeChipInvokes);
      }
      setTimeout(() => {
        if (isChipProbe) activeChipInvokes -= 1;
        try {
          registry.resolve(id, work());
        } catch (error) {
          registry.reject(id, error instanceof Error ? error : new Error(String(error)));
        }
      }, delayMs);
    });
  }

  const readFile = vi.fn((path: string) => {
    fileCalls.push(path);
    return invokeBridge("workspace.read_workspace_file", true, () => {
      if (/[),.:!]$/.test(path)) {
        throw new Error(`No file at ${path}`);
      }
      return {
        path,
        automatic_preview: true,
        contents: "",
        lines: 0,
        tokens: 0,
        size_bytes: 128,
        binary: false,
      };
    });
  });

  const lookupRef = vi.fn((ref: string) => {
    aliasCalls.push(ref);
    return invokeBridge("projects.ref_lookup", true, () => {
      if (ref.startsWith("D-")) {
        return {
          ref,
          kind: "decision",
          decision: {
            id: `dec-${ref}`,
            ref,
            project_id: "p1",
            title: `Decision ${ref}`,
            context: "",
            options: [],
            state: "open",
            created_at: Date.now(),
          },
        };
      }
      return {
        ref,
        kind: "task",
        task: {
          id: `task-${ref}`,
          ref,
          title: `Task ${ref}`,
          description: "",
          status: "todo",
          assignee: { type: "profile", id: "verifier" },
          project: "Lens",
          egregoreProjectId: "p1",
          updatedAt: Date.now(),
        },
      };
    });
  });

  const writeBoardCard = (cardId: string) =>
    invokeBridge("projects.action_item_update", false, () => {
      boardWriteResults.push(cardId);
      return { id: cardId, ok: true };
    });

  installLensRuntime(
    createTestRuntime({
      projects: { lookupRef },
      workspace: { getUserHomePath: async () => "/home/u", readFile },
    } as never),
  );

  return {
    readFile,
    lookupRef,
    writeBoardCard,
    fileCalls,
    aliasCalls,
    boardWriteResults,
    getMaxConcurrentChipInvokes: () => maxConcurrentChipInvokes,
    getMaxPendingTotal: () => maxPendingTotal,
  };
}

beforeEach(() => {
  resetReferenceDataForTests();
  MockIntersectionObserver.instances = [];
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  cleanup();
  resetReferenceDataForTests();
  await act(async () => undefined);
});

describe("reference chip bridge budget & lazy resolution", () => {
  it("preserves distinct candidate identities while deduplicating identical actual per-path probes", async () => {
    expect(fileKey("/home/u/doc.md", ["/home/u/doc.md."], 1)).not.toBe(
      fileKey("/home/u/doc.md", undefined, 1),
    );
    expect(fileKey("/home/u/doc.md", ["/home/u/doc.md,"], 1)).not.toBe(
      fileKey("/home/u/doc.md", ["/home/u/doc.md."], 1),
    );
    expect(fileKey("/home/u/doc.md", undefined, 1)).not.toBe(
      fileKey("/home/u/doc.md", undefined, 2),
    );

    const bridge = createBridgedRuntime(2);
    const path = "/home/user/Downloads/temp/handoff.md";
    render(
      <div>
        <StreamdownMarkdown
          content={`See ${path}. Repeat ${path}. Also ${path}, and ${path}, and (note, ${path}): and ${path} again.`}
        />
      </div>,
    );

    await waitFor(() =>
      expect(bridge.fileCalls.filter((called) => called === path)).toEqual([path]),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    // Every exact path probed (including literal punctuated candidates) is read AT MOST ONCE
    // across all chips, and the canonical stripped path is shared across every variant.
    const counts = new Map<string, number>();
    for (const called of bridge.fileCalls) {
      counts.set(called, (counts.get(called) ?? 0) + 1);
    }
    for (const [called, count] of counts) {
      expect(count, `expected ${called} to be probed once`).toBe(1);
    }
    expect(counts.get(path)).toBe(1);
    expect(counts.get(`${path}.`)).toBe(1);
    expect(counts.get(`${path},`)).toBe(1);
  });

  it("keeps FileChip probes deduped across remounts (no abortOnRelease storm) and honors longer TTL", async () => {
    let resolveProbe!: (value: unknown) => void;
    const readFile = vi.fn(
      (path: string) =>
        new Promise((resolve) => {
          if (path === "/tmp/notes.md!") {
            resolveProbe = resolve;
            return;
          }
          resolve({
            path,
            automatic_preview: true,
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: 10,
            binary: false,
          });
        }),
    );
    installLensRuntime(
      createTestRuntime({
        workspace: { readFile },
      } as never),
    );

    const view = render(
      <FileChip
        path="/tmp/notes.md"
        written="/tmp/notes.md"
        exactCandidates={["/tmp/notes.md!"]}
        trailingPunct="!"
      />,
    );
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));

    // Unmount and remount while the exact-candidate probe is still in flight.
    view.unmount();
    const remounted = render(
      <FileChip
        path="/tmp/notes.md"
        written="/tmp/notes.md"
        exactCandidates={["/tmp/notes.md!"]}
        trailingPunct="!"
      />,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    // Must re-join the existing in-flight IPC rather than sending a duplicate invoke.
    expect(readFile).toHaveBeenCalledTimes(1);

    resolveProbe({
      path: "/tmp/notes.md!",
      automatic_preview: true,
      contents: "",
      lines: 0,
      tokens: 0,
      size_bytes: 10,
      binary: false,
    });
    await waitFor(() =>
      expect(remounted.container.querySelector(".lens-refchip--file")?.getAttribute("href")).toBe(
        "/tmp/notes.md!",
      ),
    );

    // Advance 90s (past old 60s TTL, well inside 5m FILE_METADATA_TTL_MS) and remount: still cached.
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 90_000);
    expect(FILE_METADATA_TTL_MS).toBeGreaterThanOrEqual(300_000);
    expect(FILE_MISSING_TTL_MS).toBeLessThan(FILE_METADATA_TTL_MS);
    remounted.unmount();
    render(
      <FileChip
        path="/tmp/notes.md"
        written="/tmp/notes.md"
        exactCandidates={["/tmp/notes.md!"]}
        trailingPunct="!"
      />,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(readFile).toHaveBeenCalledTimes(1);
    nowSpy.mockRestore();
  });

  it("recovers promptly after transient unavailable errors on fresh interaction without pinning misses for 5m", async () => {
    let available = false;
    const readFile = vi.fn(async (path: string) => {
      if (!available) throw new Error("Bridge temporarily busy");
      return {
        path,
        automatic_preview: true,
        contents: "",
        lines: 0,
        tokens: 0,
        size_bytes: 42,
        binary: false,
      };
    });
    installLensRuntime(createTestRuntime({ workspace: { readFile } } as never));

    const view = render(
      <FileChip
        path="/tmp/recover.md"
        written="/tmp/recover.md"
        exactCandidates={["/tmp/recover.md!"]}
        trailingPunct="!"
      />,
    );
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const el = view.container.querySelector(".lens-refchip--file")!;
    expect(el.hasAttribute("href")).toBe(false);

    // First hover also sees a transient error; a second hover after recovery still retries immediately.
    fireEvent.pointerEnter(el, { pointerType: "mouse" });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(el.hasAttribute("href")).toBe(false);

    available = true;
    fireEvent.pointerEnter(el, { pointerType: "mouse" });
    await waitFor(() => expect(el.getAttribute("href")).toBe("/tmp/recover.md!"));
  });

  it("defers off-screen File, Ticket, and Decision chips until viewport intersection or hover", async () => {
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
    const bridge = createBridgedRuntime(4);

    const view = render(
      <div>
        {Array.from({ length: 80 }, (_, index) => (
          <div key={index}>
            <FileChip path={`/home/u/long-chat/file-${index}.md`} written={`/home/u/long-chat/file-${index}.md`} />
            <TicketChip alias={`T-${index + 1}`} />
            <DecisionChip alias={`D-${index + 1}`} />
          </div>
        ))}
      </div>,
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    // 240 off-screen chips mounted -> ZERO bridge invokes.
    expect(bridge.fileCalls).toHaveLength(0);
    expect(bridge.aliasCalls).toHaveLength(0);

    // Action-item refresh while all chips are off-screen still fires ZERO invokes.
    act(() => {
      window.dispatchEvent(new Event(LENS_ACTION_ITEMS_REFRESH_EVENT));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(bridge.aliasCalls).toHaveLength(0);

    // Hovering one off-screen chip of each kind resolves ONLY those three chips.
    const fileChip = view.container.querySelectorAll(".lens-refchip--file")[5]!;
    const ticketChip = view.container.querySelectorAll(".lens-refchip--ticket")[5]!;
    const decisionChip = view.container.querySelectorAll(".lens-refchip--decision")[5]!;
    fireEvent.pointerEnter(fileChip, { pointerType: "mouse" });
    fireEvent.pointerEnter(ticketChip, { pointerType: "mouse" });
    fireEvent.pointerEnter(decisionChip, { pointerType: "mouse" });

    await waitFor(() => {
      expect(bridge.fileCalls).toEqual(["/home/u/long-chat/file-5.md"]);
      expect(bridge.aliasCalls.sort()).toEqual(["D-6", "T-6"]);
    });

    // Scroll 40 rows (120 chips) into view, then immediately scroll 30 rows back out.
    const observer = MockIntersectionObserver.instances[0]!;
    const allChips = [...view.container.querySelectorAll(".lens-refchip")];
    const entered = allChips.slice(30, 150);
    const scrolledAway = allChips.slice(60, 150);
    act(() => {
      observer.emit(entered, true);
      observer.emit(scrolledAway, false);
    });

    await waitFor(() => {
      expect(bridge.getMaxConcurrentChipInvokes()).toBeLessThanOrEqual(REFERENCE_MAX_CONCURRENT_LOADS);
      expect(bridge.fileCalls.length).toBeGreaterThanOrEqual(11);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });

    // Scrolled-away queued chips were cancelled before hitting the bridge.
    expect(bridge.fileCalls.length).toBeLessThan(30);
    expect(bridge.getMaxConcurrentChipInvokes()).toBeLessThanOrEqual(REFERENCE_MAX_CONCURRENT_LOADS);
  });

  it("keeps a long chat with 300+ visible chips under the bridge limit so board writes always succeed", async () => {
    const bridge = createBridgedRuntime(5);

    // Mount 300+ chips (120 unique files with duplicates & punctuation + 100 tickets + 60 decisions).
    const rows = Array.from({ length: 120 }, (_, index) => {
      const path = `/home/u/project/doc-${index % 60}.md`;
      const punct = index % 3 === 0 ? "." : index % 3 === 1 ? "," : "";
      const ticket = `T-${(index % 100) + 1}`;
      const decision = index < 60 ? `D-${index + 1}` : null;
      return { index, path, punct, ticket, decision };
    });

    render(
      <div>
        {rows.map((row) => (
          <div key={row.index}>
            <FileChip
              path={row.path}
              written={row.path}
              exactCandidates={row.punct ? [`${row.path}${row.punct}`] : undefined}
              trailingPunct={row.punct || undefined}
            />
            <ReferenceText text={`${row.ticket}${row.decision ? ` and ${row.decision}` : ""}`} />
          </div>
        ))}
      </div>,
    );

    // Trigger an action-items refresh and fire 16 concurrent board writes right in the middle of the storm.
    act(() => {
      window.dispatchEvent(new Event(LENS_ACTION_ITEMS_REFRESH_EVENT));
    });

    const writePromises = Array.from({ length: 16 }, (_, idx) =>
      bridge.writeBoardCard(`card-${idx + 1}`),
    );
    const writeResults = await Promise.all(writePromises);

    expect(writeResults).toHaveLength(16);
    expect(bridge.boardWriteResults).toHaveLength(16);

    // Wait for all 60 unique base file paths and 100 unique tickets + 60 unique decisions to drain.
    await waitFor(
      () => {
        const baseFiles = new Set(bridge.fileCalls.filter((p) => p.endsWith(".md")));
        expect(baseFiles.size).toBe(60);
        expect(new Set(bridge.aliasCalls).size).toBe(160);
      },
      { timeout: 10_000 },
    );

    // Every exact probed path was read at most once across all 120 file chips.
    const counts = new Map<string, number>();
    for (const called of bridge.fileCalls) {
      counts.set(called, (counts.get(called) ?? 0) + 1);
    }
    for (const [called, count] of counts) {
      expect(count, `expected ${called} to be probed once`).toBe(1);
    }
    expect(bridge.fileCalls.filter((p) => p.endsWith(".md"))).toHaveLength(60);
    // Chip probes NEVER exceeded REFERENCE_MAX_CONCURRENT_LOADS, and total bridge pending stayed far below 96.
    expect(bridge.getMaxConcurrentChipInvokes()).toBeLessThanOrEqual(REFERENCE_MAX_CONCURRENT_LOADS);
    expect(bridge.getMaxPendingTotal()).toBeLessThan(96);
    expect(bridge.getMaxPendingTotal()).toBeLessThanOrEqual(REFERENCE_MAX_CONCURRENT_LOADS + 16);
  }, 15_000);

  it("defers off-screen DiscussionChips until intersection and shares owner lookups across sibling TH-* chips", async () => {
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
    const lookupCalls: string[] = [];
    const lookupRef = vi.fn(async (ref: string) => {
      lookupCalls.push(ref);
      if (ref.startsWith("TH-")) {
        return {
          ref,
          kind: "comment_thread",
          thread: {
            id: `thread-${ref}`,
            ref,
            subject_kind: "task",
            subject_key: "task-99",
            subject: { kind: "task", v: 1, taskId: "task-99" },
            subject_ref: "T-99",
            project_id: "p1",
            title: `Discussion ${ref}`,
            state: "open",
            created_at: Date.now(),
            closed_at: null,
            entry_count: 2,
          },
        };
      }
      return {
        ref,
        kind: "task",
        task: {
          id: "task-99",
          ref: "T-99",
          title: "Shared owner task",
          description: "",
          status: "todo",
          assignee: { type: "profile", id: "verifier" },
          project: "Lens",
          egregoreProjectId: "p1",
          updatedAt: Date.now(),
        },
      };
    });

    installLensRuntime(
      createTestRuntime({
        projects: { lookupRef },
        workspace: { getUserHomePath: async () => "/home/u", readFile: vi.fn() },
      } as never),
    );

    render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider>
          <ReferenceText text="See TH-10, TH-11, and TH-12." />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );

    // Off-screen under IntersectionObserver: zero lookups fire before entering viewport.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(lookupCalls).toEqual([]);

    // Bring all three TH-* chips into view.
    act(() => {
      for (const observer of MockIntersectionObserver.instances) {
        observer.emit([...observer.elements], true);
      }
    });

    await waitFor(() => {
      expect(lookupCalls).toContain("TH-10");
      expect(lookupCalls).toContain("TH-11");
      expect(lookupCalls).toContain("TH-12");
      expect(lookupCalls).toContain("T-99");
    });

    // All three sibling TH-* chips share ONE owner lookup for T-99.
    expect(lookupCalls.filter((ref) => ref === "T-99")).toHaveLength(1);
  });

  it("keeps deferred DiscussionChips keyboard-reachable and routes a pre-resolution click through exact check-and-open", async () => {
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
    const lookupCalls: string[] = [];
    const lookupRef = vi.fn(async (ref: string) => {
      lookupCalls.push(ref);
      if (ref === "TH-44" || ref === "TH-45") {
        return {
          ref,
          kind: "comment_thread",
          thread: {
            id: `thread-${ref}`,
            ref,
            subject_kind: "task",
            subject_key: "task-44",
            subject: { kind: "task", v: 1, taskId: "task-44" },
            subject_ref: "T-44",
            project_id: "p1",
            title: `Discussion ${ref}`,
            state: "open",
            created_at: Date.now(),
            closed_at: null,
            entry_count: 1,
          },
        };
      }
      return {
        ref,
        kind: "task",
        task: {
          id: "task-44",
          ref: "T-44",
          title: "Task 44",
          description: "",
          status: "todo",
          assignee: { type: "profile", id: "verifier" },
          project: "Lens",
          egregoreProjectId: "p1",
          updatedAt: Date.now(),
        },
      };
    });

    installLensRuntime(
      createTestRuntime({
        projects: { lookupRef },
        workspace: { getUserHomePath: async () => "/home/u", readFile: vi.fn() },
      } as never),
    );

    const rowClick = vi.fn();
    render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider>
          <div onClick={rowClick}>
            <ReferenceText text="Pending discussion TH-44 and pre-click TH-45." />
          </div>
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );

    // Off-screen: zero lookups yet, but both pending triggers are keyboard-focusable (tabIndex=0).
    const pendingFocus = screen.getByText("TH-44");
    const pendingClick = screen.getByText("TH-45");
    expect(pendingFocus.tabIndex).toBe(0);
    expect(pendingClick.tabIndex).toBe(0);
    expect(lookupCalls).toEqual([]);

    // Focusing wakes the deferred lookup without needing IntersectionObserver
    // and preserves keyboard focus onto the resolved button before Enter.
    act(() => {
      pendingFocus.focus();
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "TH-44" })).toBeTruthy();
    });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "TH-44" }));
    expect(lookupCalls).toContain("TH-44");

    // Clicking an unresolved DiscussionChip before intersection/queue wakes it
    // and runs an exact check-and-open instead of discarding the first click.
    fireEvent.click(pendingClick);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "TH-45" })).toBeTruthy();
    });
    expect(lookupCalls.filter((ref) => ref === "TH-45").length).toBeGreaterThanOrEqual(2);
    expect(rowClick).not.toHaveBeenCalled();
  });

  it("coalesces bursts of action-board refresh events without blocking the main thread", async () => {
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    let nextRafId = 1;
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return nextRafId++;
    };
    window.cancelAnimationFrame = () => {};
    try {
      const lookupRef = vi.fn(async (ref: string) => ({
        ref,
        kind: "task" as const,
        task: {
          id: `id-${ref}`,
          ref,
          title: `Ticket ${ref}`,
          description: "",
          status: "todo",
          assignee: { type: "profile", id: "tester" },
          project: "Lens",
          egregoreProjectId: "p1",
          updatedAt: Date.now(),
        },
      }));
      installLensRuntime(
        createTestRuntime({
          projects: { lookupRef },
          workspace: { getUserHomePath: async () => "/home/u", readFile: vi.fn() },
        } as never),
      );
      render(
        <WorkbenchEngineProvider>
          <LayoutStoreProvider>
            <TicketChip alias="T-101" />
            <TicketChip alias="T-102" />
          </LayoutStoreProvider>
        </WorkbenchEngineProvider>,
      );
      await waitFor(() => {
        expect(lookupRef).toHaveBeenCalledWith("T-101");
        expect(lookupRef).toHaveBeenCalledWith("T-102");
      });
      const beforeBurst = lookupRef.mock.calls.length;

      // Simulate a 30-event link.updated / board.changed burst within one frame.
      const t0 = performance.now();
      act(() => {
        for (let i = 0; i < 30; i += 1) {
          window.dispatchEvent(
            new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
              detail: { id: "T-101", kind: "link", change: "updated" },
            }),
          );
        }
      });
      const dispatchMs = performance.now() - t0;
      expect(dispatchMs).toBeLessThan(50);
      // Coalesced into a single scheduled rAF flush, not 30 synchronous invalidations.
      expect(rafQueue).toHaveLength(1);

      act(() => {
        const flush = rafQueue.shift();
        flush?.(performance.now());
      });
      await waitFor(() => {
        expect(lookupRef.mock.calls.length).toBe(beforeBurst + 1);
      });
      // Only was re-read; unrelated was not churned.
      expect(lookupRef.mock.calls.slice(beforeBurst)).toEqual([["T-101"]]);
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
    }
  });

  it("applies the full hydrated item from a board event (closing note, priority, labels, review, description) with 0 RPCs and refreshes cached chips on catchUp", async () => {
    const { readReferenceData } = await import("./referenceData");
    const { aliasKey } = await import("./referenceLoaders");
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    const rafQueue: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    window.cancelAnimationFrame = () => {};
    try {
      const sampleAlias = `T-${7}`;
      let currentTitle = "Initial title";
      const lookupRef = vi.fn(async (alias: string) => ({
        kind: "task" as const,
        task: {
          id: "uuid-full-1",
          ref: alias,
          title: currentTitle,
          description: "Old description",
          status: "in_progress",
          priority: "low",
          labels: ["initial"],
          updateCount: 0,
          latestUpdate: null,
          completedAt: null,
          egregoreProjectId: "egregore",
          createdAt: 100,
          updatedAt: 100,
        },
      }));
      installLensRuntime(
        createTestRuntime({
          projects: { lookupRef },
          workspace: { getUserHomePath: async () => "/home/u", readFile: vi.fn() },
        } as never),
      );
      const view = render(
        <WorkbenchEngineProvider>
          <LayoutStoreProvider>
            <TicketChip alias={sampleAlias} />
          </LayoutStoreProvider>
        </WorkbenchEngineProvider>,
      );
      await waitFor(() => {
        const chip = view.container.querySelector<HTMLElement>(".lens-refchip--ticket");
        expect(chip?.getAttribute("aria-description")).toBe("In Progress");
      });
      const callsAfterInit = lookupRef.mock.calls.length;

      // Board event carries full hydrated `item` (closing note, priority, labels, completedAt, description).
      act(() => {
        window.dispatchEvent(
          new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
            detail: { kind: "item", id: "uuid-full-1", updated: true },
          }),
        );
        window.dispatchEvent(
          new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
            detail: {
              itemId: "uuid-full-1",
              itemRef: sampleAlias,
              title: "Closed title",
              before: { status: "in_progress", priority: "low" },
              after: { status: "done", priority: "urgent", owner: "operator" },
              item: {
                id: "uuid-full-1",
                ref: sampleAlias,
                title: "Closed title",
                description: "Updated closing description",
                status: "done",
                priority: "urgent",
                labels: ["shipped", "verified"],
                assignee: { type: "user", id: "operator" },
                updateCount: 2,
                latestUpdate: {
                  id: "upd_1",
                  kind: "note",
                  body: "Verified and closed",
                  author: "operator",
                  createdAt: 200,
                },
                completedAt: 200,
                egregoreProjectId: "egregore",
                createdAt: 100,
                updatedAt: 200,
              },
            },
          }),
        );
      });
      act(() => {
        while (rafQueue.length > 0) rafQueue.shift()?.(performance.now());
      });

      const cached = readReferenceData<{ kind: "task"; task: Record<string, unknown> }>(aliasKey(sampleAlias));
      expect(cached?.status).toBe("ready");
      if (cached?.status === "ready") {
        expect(cached.data.task.status).toBe("done");
        expect(cached.data.task.title).toBe("Closed title");
        expect(cached.data.task.priority).toBe("urgent");
        expect(cached.data.task.description).toBe("Updated closing description");
        expect(cached.data.task.labels).toEqual(["shipped", "verified"]);
        expect(cached.data.task.updateCount).toBe(2);
        expect(cached.data.task.completedAt).toBe(200);
        expect((cached.data.task.latestUpdate as { body?: string } | null)?.body).toBe("Verified and closed");
      }
      // Zero extra lookupRef RPCs when full hydrated item was pushed.
      expect(lookupRef.mock.calls.length).toBe(callsAfterInit);

      // A delayed_subscribe catchUp refreshes cached chips once via single-item lookupRef.
      currentTitle = "Post-catchup title";
      act(() => {
        window.dispatchEvent(
          new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
            detail: { catchUp: true, reason: "delayed_subscribe" },
          }),
        );
      });
      act(() => {
        while (rafQueue.length > 0) rafQueue.shift()?.(performance.now());
      });
      await waitFor(() => {
        expect(lookupRef.mock.calls.length).toBe(callsAfterInit + 1);
      });
      expect(lookupRef.mock.calls.at(-1)).toEqual([sampleAlias]);
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
    }
  });

  it("patches TicketChip status in place from item.status_changed (0 RPCs, single-chip re-render) and ignores Jira/unmatched board events", async () => {
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    const rafQueue: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    window.cancelAnimationFrame = () => {};
    let primaryChipRenders = 0;
    let secondaryChipRenders = 0;
    let parentRenders = 0;
    function SpyTicketChip({ alias, onRender }: { alias: string; onRender: () => void }) {
      onRender();
      return <TicketChip alias={alias} />;
    }
    const MemoRow = ({ onRender }: { onRender: () => void }) => {
      onRender();
      return (
        <div>
          <SpyTicketChip alias="T-1897" onRender={() => { primaryChipRenders += 1; }} />
          <SpyTicketChip alias="T-1898" onRender={() => { secondaryChipRenders += 1; }} />
        </div>
      );
    };
    try {
      const lookupRef = vi.fn(async (alias: string) => ({
        kind: "task" as const,
        task: {
          id: alias === "T-1897" ? "uuid-1897" : "uuid-1898",
          ref: alias,
          title: `Ticket ${alias}`,
          status: "in_review",
          priority: "high",
          egregoreProjectId: "egregore",
          createdAt: 1,
          updatedAt: 1,
        },
      }));
      installLensRuntime(
        createTestRuntime({
          projects: { lookupRef },
          workspace: { getUserHomePath: async () => "/home/u", readFile: vi.fn() },
        } as never),
      );
      const view = render(
        <WorkbenchEngineProvider>
          <LayoutStoreProvider>
            <MemoRow onRender={() => { parentRenders += 1; }} />
          </LayoutStoreProvider>
        </WorkbenchEngineProvider>,
      );
      await waitFor(() => {
        const chips = view.container.querySelectorAll<HTMLElement>(".lens-refchip--ticket");
        expect(chips).toHaveLength(2);
        expect(chips[0]?.getAttribute("aria-description")).toBe("In Review");
        expect(chips[1]?.getAttribute("aria-description")).toBe("In Review");
      });

      const callsAfterInit = lookupRef.mock.calls.length;
      const parentBefore = parentRenders;
      const secondaryChipBefore = secondaryChipRenders;

      // 1. Jira chatter and unrelated ticket UUIDs must trigger 0 refetches and 0 re-renders.
      act(() => {
        window.dispatchEvent(
          new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
            detail: { id: "jira:133b", jira: true },
          }),
        );
        window.dispatchEvent(
          new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
            detail: { kind: "item", id: "uuid-unseen-999", updated: true },
          }),
        );
      });
      act(() => {
        while (rafQueue.length > 0) rafQueue.shift()?.(performance.now());
      });
      expect(lookupRef.mock.calls.length).toBe(callsAfterInit);

      // 2. Closing emits BOTH board.changed (UUID) and item.status_changed (itemId + itemRef + after.status).
      // Chip must flip to done IMMEDIATELY in place with 0 extra lookupRef calls and 0 parent/sibling re-renders!
      act(() => {
        window.dispatchEvent(
          new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
            detail: { kind: "item", id: "uuid-1897", updated: true },
          }),
        );
        window.dispatchEvent(
          new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
            detail: {
              itemId: "uuid-1897",
              itemRef: "T-1897",
              before: { status: "in_review" },
              after: { status: "done" },
            },
          }),
        );
      });
      act(() => {
        while (rafQueue.length > 0) rafQueue.shift()?.(performance.now());
      });

      const chipsAfter = view.container.querySelectorAll<HTMLElement>(".lens-refchip--ticket");
      expect(chipsAfter[0]?.dataset.chipState).toBe("done");
      expect(chipsAfter[0]?.getAttribute("aria-description")).toBe("Done");
      expect(chipsAfter[1]?.getAttribute("aria-description")).toBe("In Review");
      expect(lookupRef.mock.calls.length).toBe(callsAfterInit);
      expect(parentRenders).toBe(parentBefore);
      expect(secondaryChipRenders).toBe(secondaryChipBefore);
      expect(primaryChipRenders).toBeGreaterThan(0);

      // 3. UUID-only board.changed for (without item.status_changed) refreshes ONLY.
      act(() => {
        window.dispatchEvent(
          new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
            detail: { kind: "item", id: "uuid-1898", updated: true },
          }),
        );
      });
      act(() => {
        while (rafQueue.length > 0) rafQueue.shift()?.(performance.now());
      });
      await waitFor(() => {
        expect(lookupRef.mock.calls.length).toBe(callsAfterInit + 1);
      });
      expect(lookupRef.mock.calls.slice(callsAfterInit)).toEqual([["T-1898"]]);
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
    }
  });
});
