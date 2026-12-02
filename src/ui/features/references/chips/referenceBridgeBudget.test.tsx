// @vitest-environment jsdom
// T-662: Reference chips must stay lazy (viewport/hover), deduped/cached, and
// strictly concurrency-bounded so a long chat with hundreds of chips can never
// saturate Electron's 96-slot PendingInvokeRegistry or block board writes.
import { createRequire } from "node:module";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ReferenceText } from "../ReferenceLink";
import { FileChip, TicketChip, DecisionChip } from "./kindChips";
import {
  REFERENCE_MAX_CONCURRENT_LOADS,
  resetReferenceDataForTests,
} from "./referenceData";
import { FILE_METADATA_TTL_MS, fileKey, normalizeExactCandidates } from "./referenceLoaders";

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
          assignee: { type: "profile", id: "vega" },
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

describe("reference chip bridge budget & lazy resolution (T-662)", () => {
  it("strips trailing ): . , from candidate keys and deduplicates shared per-path probes", async () => {
    expect(
      normalizeExactCandidates("/home/u/doc.md", [
        "/home/u/doc.md.",
        "/home/u/doc.md,",
        "/home/u/doc.md):",
      ]),
    ).toEqual([]);
    expect(fileKey("/home/u/doc.md", ["/home/u/doc.md."])).toBe("file:/home/u/doc.md");
    expect(fileKey("/home/u/doc.md", ["/home/u/doc.md,"])).toBe("file:/home/u/doc.md");
    expect(fileKey("/home/u/doc.md", ["/home/u/doc.md):"])).toBe("file:/home/u/doc.md");
    // Preserves literal non-prose candidates like `!` and `)` while deduping trailing `,`/`.`/`):`.
    expect(
      normalizeExactCandidates("/home/u/doc.md", [
        "/home/u/doc.md):",
        "/home/u/doc.md).",
        "/home/u/doc.md),",
        "/home/u/doc.md)",
      ]),
    ).toEqual(["/home/u/doc.md)"]);

    const bridge = createBridgedRuntime(2);
    const path = "/home/user/Downloads/temp/handoff.md";
    render(
      <div>
        <StreamdownMarkdown content={`See ${path}. Also ${path}, and (note, ${path}): and ${path} again.`} />
      </div>,
    );

    await waitFor(() => expect(bridge.fileCalls.length).toBeGreaterThan(0));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    // Never probes trailing `.`, `,`, or `):`, and probes the canonical path exactly once.
    expect(bridge.fileCalls).not.toContain(`${path}.`);
    expect(bridge.fileCalls).not.toContain(`${path},`);
    expect(bridge.fileCalls).not.toContain(`${path}):`);
    expect(bridge.fileCalls.filter((called) => called === path)).toEqual([path]);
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

    // Wait for all 60 unique file paths and 100 unique tickets + 60 unique decisions to drain.
    await waitFor(
      () => {
        expect(new Set(bridge.fileCalls).size).toBe(60);
        expect(new Set(bridge.aliasCalls).size).toBe(160);
      },
      { timeout: 10_000 },
    );

    // Every duplicate/punctuated path collapsed to exactly 1 bridge call per unique path.
    expect(bridge.fileCalls).toHaveLength(60);
    expect(bridge.fileCalls.some((p) => p.endsWith(".") || p.endsWith(","))).toBe(false);
    // Chip probes NEVER exceeded REFERENCE_MAX_CONCURRENT_LOADS (4), and total bridge pending stayed far below 96.
    expect(bridge.getMaxConcurrentChipInvokes()).toBeLessThanOrEqual(REFERENCE_MAX_CONCURRENT_LOADS);
    expect(bridge.getMaxPendingTotal()).toBeLessThan(96);
    expect(bridge.getMaxPendingTotal()).toBeLessThanOrEqual(REFERENCE_MAX_CONCURRENT_LOADS + 16);
  }, 15_000);
});
