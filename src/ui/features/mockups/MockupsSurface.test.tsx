// @vitest-environment jsdom
import { createSurfaceStateStore } from "@/stores/workbench/engine";
import type { JsonObject } from "@/ui/workbench/contracts/surfaceInstanceState";
import { useEffect, useSyncExternalStore } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectIntegrationContribution, RegisteredExtension } from "@/ports";
import type { BoardLink, PersistedActionItem } from "@/runtime/types/projects";
import type { ProjectActionItemsReadStatus, ProjectActionItemsReadWitness } from "@/ports/extensions/ProjectIntegrationPort";
import { registerBundledExtension } from "@/ui/extensions/host";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { PhoneDrawerContext } from "@/ui/workbench/layout/PhoneDrawerContext";
import { resetSurfaceHeadersForTest } from "@/ui/workbench/frame/surfaceHeader";
import { requestMockupOpen } from "@/stores/workbench/mockups";
import { mockupHeaderDeclaration, type MockupHeaderState } from "./mockupHeader";
import { MockupsSurface, mockupFolder, mockupName } from "./MockupsSurface";

const fixture = vi.hoisted(() => ({
  headerState: null as MockupHeaderState | null,
  runtime: null as Record<string, unknown> | null,
  visit: 7,
}));

vi.mock("@/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/runtime")>(),
  useLensRuntimeOptional: () => fixture.runtime,
  lensRuntimeVisitFor: (runtime: unknown) => runtime && runtime === fixture.runtime ? fixture.visit : null,
}));

vi.mock("./MockupReviewHost", () => ({
  MockupReviewHost: ({
    path,
    name,
    inSurfaceFrame,
    onHeaderChange,
    sourceAgent,
  }: {
    path: string;
    name: string;
    inSurfaceFrame?: boolean;
    onHeaderChange?: (state: MockupHeaderState | null) => void;
    sourceAgent?: string | null;
  }) => {
    useEffect(() => {
      if (fixture.headerState) onHeaderChange?.(fixture.headerState);
      return () => {
        onHeaderChange?.(null);
      };
    }, [onHeaderChange]);
    return (
      <div
        data-in-frame={inSurfaceFrame ? "true" : "false"}
        data-source-agent={sourceAgent ?? ""}
        data-testid="mockup-review"
      >
        {`${name} ${path}`}
      </div>
    );
  },
}));

// The shared ticket chip (with its peek, which needs the full runtime) is tested with the
// references; here only which ticket the header names matters.
vi.mock("@/ui/features/references/chips/kindChips", () => ({
  TicketChip: ({ alias }: { alias: string }) => <span data-testid="ticket-chip">{alias}</span>,
}));

const contract = { identity: { surfaceId: "surface-mockups" } } as unknown as NonNullable<PaneContributionRenderProps["contract"]>;

const registered: RegisteredExtension[] = [];

afterEach(async () => {
  cleanup();
  resetSurfaceHeadersForTest();
  fixture.headerState = null;
  fixture.runtime = null;
  fixture.visit = 7;
  while (registered.length) await registered.pop()?.dispose();
});

function registerReviewBoard(ticket: PersistedActionItem | PersistedActionItem[], id = "lens.action-board") {
  let items = Array.isArray(ticket) ? ticket : [ticket];
  const listeners = new Set<() => void>();
  let readStatus: ProjectActionItemsReadStatus = { state: "current" };
  let witness: ProjectActionItemsReadWitness = { visit: fixture.visit, items };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const publish = (next: PersistedActionItem[]) => {
    items = next;
    for (const listener of listeners) listener();
  };
  const refresh = vi.fn(async () => items);
  const save = vi.fn<NonNullable<ProjectIntegrationContribution["ticketReview"]>["save"]>(async (_id, patch) => {
    const current = items.find((item) => item.id === _id)!;
    const updated = { ...current, ...patch, updatedAt: current.updatedAt + 1 };
    publish([updated]);
    return updated;
  });
  registered.push(registerBundledExtension({
    id, name: "Action Board", description: "Mockup integration fixture", status: "installed", Icon: () => null,
  }, (host) => host.projectIntegrations.register({
    id: "action-board", contract: "lens.project-action-board", version: 1, title: "Action Board",
    goToLabel: "Go to Action Board", Render: () => null,
    open: () => ({ extensionId: id, surfaceId: "action-board", params: {} }),
    actionItems: {
      getSnapshot: () => items, refresh, subscribe, readStatus: () => readStatus,
    },
    ticketReview: { Description: () => null, save, authoritativeItems: { getSnapshot: () => witness, subscribe } },
  })));
  function completeRead(visit: number, next: PersistedActionItem[]) {
    readStatus = { state: "current" };
    witness = { visit, items: next };
    publish(next);
  }
  function retainStale() {
    readStatus = { state: "stale", error: "Board unavailable" };
    for (const listener of listeners) listener();
  }
  const addBoardLink = vi.fn(async (input: Pick<BoardLink,"fromId"|"metadata"|"kind"|"toRef"|"toType"|"toVersion">) => {
    const link = { ...input, state:"active", id:"approved", createdAt:1, updatedAt:1 };
    completeRead(fixture.visit, items.map(item => item.id === input.fromId ? { ...item, boardLinks:[link] } : item));
    return link;
  });
  return { refresh, save, publish, completeRead, retainStale, addBoardLink };
}

async function openMockup(path: string, targetSurfaceId = "surface-mockups") {
  await act(async () => {
    requestMockupOpen(path, { ticketId: "T-1040", targetSurfaceId });
  });
}

function sampleHeaderState(overrides: Partial<MockupHeaderState> = {}): MockupHeaderState {
  return {
    versions: [
      { number: 1, author: "File" },
      { number: 2, author: "Operator" },
    ],
    version: 2,
    openNotes: 2,
    notesOpen: false,
    editingText: false,
    zoom: 1,
    fitZoom: true,
    onVersionChange: vi.fn(),
    onToggleEditText: vi.fn(),
    onToggleNotes: vi.fn(),
    onZoomOut: vi.fn(),
    onZoomIn: vi.fn(),
    onZoomReset: vi.fn(),
    onZoomFit: vi.fn(),
    ...overrides,
  };
}

describe("MockupsSurface (C47)", () => {
  function folderWith(...names: string[]) {
    const root = "/real/topic-mockups";
    fixture.runtime = { workspace: { readTree: vi.fn(async () => ({
      root: {
        path: root, is_dir: true,
        children: [
          ...names.map(name => ({ name, path: root + "/" + name, is_dir: false })),
          { name: "escaped.html", path: "/other/escaped.html", is_dir: false },
          { name: "folder.html", path: root + "/folder.html", is_dir: true },
        ],
      },
    })) } };
    fixture.headerState = sampleHeaderState();
  }

  it.each(["desktop", "phone"])("%s opens a native non-reviewable index and returns from a page", async (device) => {
    folderWith("index.html", "menu.htm", "Brief.html", "Channel.html", "notes.md", ".hidden.html");
    const pane = <MockupsSurface active contract={contract} />;
    render(device === "phone" ? <PhoneDrawerContext.Provider value={vi.fn()}>{pane}</PhoneDrawerContext.Provider> :
      <SurfaceFrame frameKey="surface-mockups" placement="main" title="Mock-ups"
        policy={() => ({ placement: "main", title: "Mock-ups", handlers: {} })}>{pane}</SurfaceFrame>);
    await act(async () => requestMockupOpen("/alias/topic-mockups/index.html", { sourceAgent: "Bravo" }));
    const menu = await screen.findByRole("navigation", { name: "Mock-up pages" });
    expect(within(menu).getAllByRole("button").map(button => button.textContent)).toEqual(["Brief", "Channel"]);
    expect(screen.queryByTestId("mockup-review")).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Note|Edit text|Approve)$/ })).toBeNull();
    fireEvent.click(within(menu).getByText("Brief"));
    const review = await screen.findByTestId("mockup-review");
    expect(review.textContent).toContain("/real/topic-mockups/Brief.html");
    expect(review.dataset.sourceAgent).toBe("Bravo");
    fireEvent.click(await screen.findByRole("button", { name: "Back to menu" }));
    expect(screen.queryByTestId("mockup-review")).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Note|Edit text|Approve)$/ })).toBeNull();
    expect(screen.getByRole("navigation", { name: "Mock-up pages" })).toBeTruthy();
    fireEvent.click(screen.getByText("Channel"));
    expect((await screen.findByTestId("mockup-review")).getAttribute("data-source-agent")).not.toBe("Bravo");
    await openMockup("/real/topic-mockups/Channel.html");
    expect(screen.getByTestId("mockup-review").textContent).toContain("Channel.html");
  });

  it.each(["desktop", "phone"])("resolves a restored single-page index once on %s", async device => {
    folderWith("index.html", "Actual.html");
    const store = createSurfaceStateStore();
    const id = contract.identity.surfaceId;
    const doc = { path: "/alias/topic-mockups/index.html", ticketId: "T-42", sourceAgent: "Bravo" };
    store.setState({ records: {
      [id]: { surfaceKey: "native:mockups", definition: null, initial: {}, snapshot: { doc, notesOpen: true } },
    } });
    const patch = vi.fn((changes: JsonObject) => {
      // Bound failures even without a desktop frame's nested update guard.
      if (patch.mock.calls.length > 2) throw new Error("Repeated Mock-ups restore");
      store.getState().patch(id, changes);
    });
    function Restored() {
      const snapshot = useSyncExternalStore(store.subscribe, () => store.getState().records[id]!.snapshot);
      const instanceState = { snapshot, patch, reset: vi.fn() };
      return <MockupsSurface active contract={{ ...contract, instanceState }} />;
    }
    const pane = device === "phone"
      ? <PhoneDrawerContext.Provider value={vi.fn()}><Restored /></PhoneDrawerContext.Provider>
      : <SurfaceFrame frameKey={id} placement="rail" title="Mock-ups"
          policy={() => ({ placement: "rail", title: "Mock-ups", handlers: {} })}><Restored /></SurfaceFrame>;
    const mounted = render(pane);
    const path = "/real/topic-mockups/Actual.html";
    expect((await screen.findByTestId("mockup-review")).textContent).toContain(path);
    mounted.unmount();
    render(pane);
    expect((await screen.findByTestId("mockup-review")).textContent).toContain(path);
    expect(store.getState().records[id]!.snapshot).toEqual({ doc: { ...doc, path }, notesOpen: true });
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it.each([["index.html"], ["index.html", "Actual.html"]])("skips the menu with only one reviewable page: %s", async (...names) => {
    folderWith(...names);
    render(<MockupsSurface active contract={contract} />);
    await openMockup("/real/topic-mockups/index.html");
    expect((await screen.findByTestId("mockup-review")).textContent).toContain(names.at(-1));
    expect(screen.queryByRole("navigation", { name: "Mock-up pages" })).toBeNull();
  });

  it("does not review an unresolved index on discovery failure and retries in place", async () => {
    folderWith("menu.htm", "A.html", "B.html");
    const workspace = fixture.runtime!.workspace as { readTree: ReturnType<typeof vi.fn> };
    workspace.readTree.mockRejectedValueOnce(new Error("temporarily unavailable"));
    render(<MockupsSurface active contract={contract} />);
    await openMockup("/alias/topic-mockups/menu.htm");
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("navigation", { name: "Mock-up pages" })).toBeTruthy();
    expect(screen.queryByTestId("mockup-review")).toBeNull();
  });

  it("phone drawer reopens the catalog and keeps its own header and close action", async () => {
    const close = vi.fn();
    fixture.headerState = sampleHeaderState();
    const { container } = render(
      <PhoneDrawerContext.Provider value={close}>
        <MockupsSurface active contract={contract} />
      </PhoneDrawerContext.Provider>,
    );
    await openMockup("/work/topic-mockups/test.html");
    expect(await screen.findByRole("button", { name: "Approve" })).toBeTruthy();
    expect(screen.getByText("test")).toBeTruthy();
    expect(screen.queryByText("Sandboxed")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "All mock-ups" }));
    expect(container.querySelector(".mockups-list-view")).toBeTruthy();
    await openMockup("/work/topic-mockups/other.html");
    expect(screen.getByText("other")).toBeTruthy();
    act(() => requestMockupOpen(null, { targetSurfaceId: "surface-mockups" }));
    expect(container.querySelector(".mockups-list-view")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close mock-ups drawer" }));
    expect(close).toHaveBeenCalledOnce();
  });

  it("waits for a mock-up, then reviews it", async () => {
    render(<MockupsSurface active contract={contract} />);
    expect(screen.getByText("Open a mock-up from a chat, a ticket or Files.")).toBeTruthy();
    await openMockup("/work/topic-mockups/notify-settings.html");
    expect((await screen.findByTestId("mockup-review")).textContent).toBe(
      "notify-settings /work/topic-mockups/notify-settings.html",
    );
    expect(screen.getByText("Sandboxed")).toBeTruthy();
  });

  it("hands the review the agent whose chat message opened the mock-up", async () => {
    render(<MockupsSurface active contract={contract} />);
    await act(async () => {
      requestMockupOpen("/work/topic-mockups/notify-settings.html", {
        sourceAgent: "coordinator",
        targetSurfaceId: "surface-mockups",
      });
    });
    expect((await screen.findByTestId("mockup-review")).getAttribute("data-source-agent")).toBe("coordinator");
  });

  it("shows the owner chip in the SurfaceFrame header", async () => {
    fixture.headerState = sampleHeaderState({ ownerControl: <button type="button">File owner: @coordinator</button> });
    render(
      <SurfaceFrame
        frameKey="surface-mockups"
        placement="main"
        title="Mock-ups"
        policy={() => ({ placement: "main", title: "Mock-ups", handlers: {} })}
      >
        <MockupsSurface active contract={contract} />
      </SurfaceFrame>,
    );
    await openMockup("/work/topic-mockups/notify-settings.html");
    await screen.findByTestId("mockup-review");
    const row = document.querySelector<HTMLElement>('[data-surface-frame-row="main"]')!;
    expect(within(row).getByRole("button", { name: "File owner: @coordinator" })).toBeTruthy();
  });

  it("never shows an address, host or port as text", async () => {
    const { container } = render(<MockupsSurface active contract={contract} />);
    await openMockup("/work/topic-mockups/notify-settings.html");
    await screen.findByTestId("mockup-review");
    expect(container.textContent ?? "").not.toMatch(/https?:|lens-mockups\.invalid|localhost|127\.0\.0\.1/);
  });

  it("ignores a request aimed at another Mock-ups pane", async () => {
    render(<MockupsSurface active contract={contract} />);
    await openMockup("/work/mockups/a.html", "surface-other");
    expect(screen.queryByTestId("mockup-review")).toBeNull();
    expect(screen.getByText("Open a mock-up from a chat, a ticket or Files.")).toBeTruthy();
  });

  it("declares controls in the SurfaceFrame header and renders bottom-left zoom + Sandboxed", async () => {
    const headerState = sampleHeaderState();
    fixture.headerState = headerState;
    render(
      <SurfaceFrame
        frameKey="surface-mockups"
        placement="main"
        title="Mock-ups"
        policy={() => ({ placement: "main", title: "Mock-ups", handlers: {} })}
      >
        <MockupsSurface active contract={contract} />
      </SurfaceFrame>,
    );
    await openMockup("/work/topic-mockups/notify-settings.html");
    const review = await screen.findByTestId("mockup-review");
    expect(review.getAttribute("data-in-frame")).toBe("true");

    const row = document.querySelector<HTMLElement>('[data-surface-frame-row="main"]')!;
    expect(within(row).getByText("topic-mockups")).toBeTruthy();
    expect(within(row).getByText("notify-settings")).toBeTruthy();
    expect(within(row).getByRole("group", { name: "Version" })).toBeTruthy();
    expect(within(row).getByRole("button", { name: "v1" })).toBeTruthy();
    expect(within(row).getByRole("button", { name: "v2" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(row).getByRole("button", { name: "Edit text" })).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Notes, 2" })).toBeTruthy();

    const zoom = screen.getByRole("group", { name: "Zoom" });
    const out = within(zoom).getByRole("button", { name: "Zoom out" });
    const reset = within(zoom).getByRole("button", { name: "100%" });
    const into = within(zoom).getByRole("button", { name: "Zoom in" });
    const fit = within(zoom).getByRole("button", { name: "Fit" });
    expect(fit.getAttribute("aria-pressed")).toBe("true");
    expect(reset.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(into);
    fireEvent.click(out);
    fireEvent.click(reset);
    fireEvent.click(fit);
    expect(headerState.onZoomIn).toHaveBeenCalledTimes(1);
    expect(headerState.onZoomOut).toHaveBeenCalledTimes(1);
    expect(headerState.onZoomReset).toHaveBeenCalledTimes(1);
    expect(headerState.onZoomFit).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Sandboxed")).toBeTruthy();
  });

  it("only renders the bottom-left zoom island when hosted inside SurfaceFrame", async () => {
    fixture.headerState = sampleHeaderState();
    render(<MockupsSurface active contract={contract} />);
    await openMockup("/work/topic-mockups/notify-settings.html");
    await screen.findByTestId("mockup-review");
    expect(screen.queryByRole("group", { name: "Zoom" })).toBeNull();
    expect(screen.getByText("Sandboxed")).toBeTruthy();
  });

  it("renders Compare in SurfaceFrameRow only when canCompare is true", async () => {
    fixture.headerState = sampleHeaderState({
      canCompare: true,
      comparing: false,
      onToggleCompare: vi.fn(),
    });
    render(
      <SurfaceFrame
        frameKey="surface-mockups"
        placement="main"
        title="Mock-ups"
        policy={() => ({ placement: "main", title: "Mock-ups", handlers: {} })}
      >
        <MockupsSurface active contract={contract} />
      </SurfaceFrame>,
    );
    await openMockup("/work/topic-mockups/notify-settings.html");
    await screen.findByTestId("mockup-review");

    const row = document.querySelector<HTMLElement>('[data-surface-frame-row="main"]')!;
    const compareBtn = within(row).getByRole("button", { name: "Compare" });
    expect(compareBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(compareBtn);
    expect(fixture.headerState.onToggleCompare).toHaveBeenCalledTimes(1);

    cleanup();
    resetSurfaceHeadersForTest();
    fixture.headerState = sampleHeaderState({ canCompare: false });
    render(
      <SurfaceFrame
        frameKey="surface-mockups"
        placement="main"
        title="Mock-ups"
        policy={() => ({ placement: "main", title: "Mock-ups", handlers: {} })}
      >
        <MockupsSurface active contract={contract} />
      </SurfaceFrame>,
    );
    await openMockup("/work/topic-mockups/notify-settings.html");
    await screen.findByTestId("mockup-review");
    const nextRow = document.querySelector<HTMLElement>('[data-surface-frame-row="main"]')!;
    expect(within(nextRow).queryByRole("button", { name: "Compare" })).toBeNull();
  });

  it("integrates Approve popover in SurfaceFrame, writes a typed link, and flips trigger on Board readback", async () => {
    const ticket = {
      id: "uuid-1040",
      ref: "T-1040",
      title: "Mockups approval",
      egregoreProjectId: "p1",
      updatedAt: 50,
      metadata: { existing: "keep" },
    } as unknown as PersistedActionItem;

    const { save, refresh, addBoardLink } = registerReviewBoard(ticket);
    const rawList = vi.fn();
    const rawUpdate = vi.fn();

    fixture.runtime = {
      projects: {
        list: vi.fn(async () => ({ projects: [{ id: "p1", name: "Lens", created_at: 1, updated_at: 1, session_count: 0 }] })),
        get: vi.fn(async () => ({ project: { id: "p1", name: "Lens" }, resources: [] })),
      },
      actionItems: {
        list: rawList,
        addBoardLink,
        update: rawUpdate,
      },
      workspace: {
        readTree: vi.fn(),
      },
    };
    fixture.headerState = sampleHeaderState({ versionLabel: "v2", sourceHash: "hash-2", openNotes: 1 });

    render(
      <SurfaceFrame
        frameKey="surface-mockups"
        placement="main"
        title="Mock-ups"
        policy={() => ({ placement: "main", title: "Mock-ups", handlers: {} })}
      >
        <MockupsSurface active contract={contract} />
      </SurfaceFrame>,
    );

    await openMockup("/work/topic-mockups/notify-settings.html");
    await screen.findByTestId("mockup-review");

    const row = document.querySelector<HTMLElement>('[data-surface-frame-row="main"]')!;
    const approveBtn = await within(row).findByRole("button", { name: "Approve" });
    fireEvent.click(approveBtn);

    expect(screen.getByText("Approve v2 of notify-settings?")).toBeTruthy();
    expect(screen.getByRole("note").textContent).toContain("1 open note");
    fireEvent.click(screen.getByRole("button", { name: "Approve v2" }));

    await waitFor(() => expect(addBoardLink).toHaveBeenCalledTimes(1));
    expect(addBoardLink).toHaveBeenCalledWith({
      fromId:"uuid-1040", kind:"documented_by", toType:"document", toRef:"/work/topic-mockups/notify-settings.html",
      toVersion:"v2", expectedProjectId:"p1", expectedUpdatedAt:50,
      metadata:{ docType:"mockup", docKind:"mockup", sourceHash:"hash-2", approved:true, approvedAt:expect.any(String) },
    });
    expect(save).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalled();
    expect(rawList).not.toHaveBeenCalled();
    expect(rawUpdate).not.toHaveBeenCalled();

    await within(row).findByRole("button", { name: "Approved" });
  });

  it("refuses a held approval click after the runtime visit changes", async () => {
    const { save, addBoardLink } = registerReviewBoard({
      id: "uuid-1040", ref: "T-1040", title: "Mockups approval", egregoreProjectId: "p1", updatedAt: 50,
    } as PersistedActionItem);
    fixture.runtime = { actionItems:{ addBoardLink } };
    fixture.headerState = sampleHeaderState({ versionLabel: "v2", sourceHash: "hash-2" });
    render(
      <SurfaceFrame frameKey="surface-mockups" placement="main" title="Mock-ups"
        policy={() => ({ placement: "main", title: "Mock-ups", handlers: {} })}>
        <MockupsSurface active contract={contract} />
      </SurfaceFrame>,
    );
    await openMockup("/work/topic-mockups/notify-settings.html");
    fireEvent.click(await screen.findByRole("button", { name: /^Approve$/ }));
    const confirm = screen.getByRole("button", { name: "Approve v2" });
    expect((confirm as HTMLButtonElement).disabled).toBe(false);
    fixture.visit += 1; // The host moved before the already-rendered control was refreshed.
    fireEvent.click(confirm);
    expect((await screen.findByRole("alert")).textContent).toContain("The Action Board changed");
    expect(addBoardLink).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("only enables approval for the proven ticket after a same-provider runtime change", async () => {
    const a = {
      id: "uuid-1040", ref: "T-1040", title: "Ticket A",
      egregoreProjectId: "p1", updatedAt: 50, metadata: { fromA: "old" },
    } as unknown as PersistedActionItem;
    const b = { ...a, title: "Ticket B", metadata: { fromB: "current" } };
    const { save, refresh, completeRead, retainStale, addBoardLink } = registerReviewBoard(a);
    fixture.runtime = { actionItems: { addBoardLink } };
    fixture.headerState = sampleHeaderState({ versionLabel: "v2", sourceHash: "hash-2" });
    const frame = () => (
      <SurfaceFrame frameKey="surface-mockups" placement="main" title="Mock-ups"
        policy={() => ({ placement: "main", title: "Mock-ups", handlers: {} })}>
        <MockupsSurface active contract={contract} />
      </SurfaceFrame>
    );
    const view = render(frame());
    await openMockup("/work/topic-mockups/notify-settings.html");
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    const openApproval = async () => fireEvent.click(await screen.findByRole("button", { name: /^Approve$/ }));
    const confirm = () => screen.getByRole("button", { name: "Approve v2" }) as HTMLButtonElement;
    await openApproval();
    expect(confirm().disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    let finishB!: (items: PersistedActionItem[]) => void;
    refresh.mockImplementationOnce(() => new Promise(resolve => { finishB = resolve; }));
    fixture.visit = 8;
    // Retain the contribution, source, exact ticket tuple, and old cached rows.
    view.rerender(frame());
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    await openApproval();
    expect(screen.queryByText(/Ticket A/)).toBeNull();
    expect(confirm().disabled).toBe(true);
    fireEvent.click(confirm());
    expect(addBoardLink).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();

    await act(async () => {
      retainStale();
      finishB([a]); // Refresh resolves with retained rows, without an authoritative read.
    });
    expect(confirm().disabled).toBe(true);
    expect(addBoardLink).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();

    act(() => completeRead(8, [b]));
    await waitFor(() => expect(confirm().disabled).toBe(false));
    expect(screen.getAllByText(/Ticket B/).length).toBeGreaterThan(0);
    fireEvent.click(confirm());
    await waitFor(() => expect(addBoardLink).toHaveBeenCalledTimes(1));
    expect(addBoardLink.mock.calls[0]![0]).toMatchObject({
      fromId:b.id, expectedProjectId:"p1", expectedUpdatedAt:50, metadata:{sourceHash:"hash-2"},
    });
    expect(save).not.toHaveBeenCalled();
  });

  it("never falls back to raw ticket calls or a lookalike integration", async () => {
    const { save, refresh } = registerReviewBoard({
      id: "uuid-1040", ref: "T-1040", title: "Imposter", egregoreProjectId: "p1", updatedAt: 50,
    } as PersistedActionItem, "lens.mockup-imposter");
    const rawList = vi.fn();
    const rawUpdate = vi.fn();
    fixture.runtime = { actionItems: { list: rawList, update: rawUpdate } };
    fixture.headerState = sampleHeaderState({ versionLabel: "v2", sourceHash: "hash-2" });
    render(
      <SurfaceFrame frameKey="surface-mockups" placement="main" title="Mock-ups"
        policy={() => ({ placement: "main", title: "Mock-ups", handlers: {} })}>
        <MockupsSurface active contract={contract} />
      </SurfaceFrame>,
    );
    await openMockup("/work/topic-mockups/notify-settings.html");
    fireEvent.click(await screen.findByRole("button", { name: /^Approve$/ }));
    const confirm = screen.getByRole("button", { name: "Approve v2" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Ticket updates are unavailable in this window.")).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(rawList).not.toHaveBeenCalled();
    expect(rawUpdate).not.toHaveBeenCalled();
  });

  it("toggles All mock-ups list view, opens a card, and switches via Switch mock-up menu without exposing addresses", async () => {
    const ticket = {
      id: "uuid-1040",
      ref: "T-1040",
      title: "Notify settings",
      egregoreProjectId: "p1",
      updatedAt: 50,
      metadata: { mockup_path: "/work/repo/topic-mockups/notify-settings.html" },
    } as unknown as PersistedActionItem;

    const { publish } = registerReviewBoard(ticket);
    fixture.runtime = {
      projects: {
        list: vi.fn(async () => ({ projects: [{ id: "p1", name: "Lens", created_at: 1, updated_at: 1, session_count: 0 }] })),
        get: vi.fn(async () => ({
          project: { id: "p1", name: "Lens" },
          resources: [{ id: "r1", project_id: "p1", kind: "repo", role: "primary", path: "/work/repo", metadata: {} }],
        })),
      },
      workspace: {
        readTree: vi.fn(async () => ({
          path: "/work/repo",
          updated_at: 1,
          root: {
            name: "repo",
            path: "/work/repo",
            is_dir: true,
            children: [
              {
                name: "topic-mockups",
                path: "/work/repo/topic-mockups",
                is_dir: true,
                children: [
                  { name: "notify-settings.html", path: "/work/repo/topic-mockups/notify-settings.html", is_dir: false },
                  { name: "billing.html", path: "/work/repo/topic-mockups/billing.html", is_dir: false },
                ],
              },
            ],
          },
        })),
      },
    };
    fixture.headerState = sampleHeaderState();

    const { container } = render(
      <SurfaceFrame
        frameKey="surface-mockups"
        placement="main"
        title="Mock-ups"
        policy={() => ({ placement: "main", title: "Mock-ups", handlers: {} })}
      >
        <MockupsSurface active contract={contract} />
      </SurfaceFrame>,
    );

    const browse = await screen.findByRole("button", { name: "Browse all mock-ups" });
    fireEvent.click(browse);

    expect(await screen.findByRole("button", { name: /billing/i })).toBeTruthy();
    act(() => publish([{ ...ticket, ref: "T-1042" }]));
    expect(screen.queryByText("Sandboxed")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /billing/i }));
    expect((await screen.findByTestId("mockup-review")).textContent).toBe(
      "billing /work/repo/topic-mockups/billing.html",
    );
    expect(screen.getByText("Sandboxed")).toBeTruthy();

    const row = document.querySelector<HTMLElement>('[data-surface-frame-row="main"]')!;
    fireEvent.click(within(row).getByRole("button", { name: "Switch mock-up" }));

    const filterInput = screen.getByLabelText("Filter mock-ups");
    fireEvent.change(filterInput, { target: { value: "T-1042" } });
    const list = screen.getByRole("list");
    expect(within(list).queryByRole("button", { name: /billing/i })).toBeNull();
    fireEvent.click(within(list).getByRole("button", { name: /notify-settings/i }));

    expect((await screen.findByTestId("mockup-review")).textContent).toBe(
      "notify-settings /work/repo/topic-mockups/notify-settings.html",
    );
    expect(container.textContent ?? "").not.toMatch(/https?:|lens-mockups\.invalid|localhost|127\.0\.0\.1/);
  });
});

describe("Approve finds the mock-up's ticket from the board's attached documents", () => {
  const folder = "/home/e/p/egregore-nexus/.git/internal-docs/mockups/gateway-signup-mockups";
  const legacyDlpmcg = `${folder}/signup-v1.html`;
  const legacyPlaenm = `${folder}/signup-v2.html`;

  function boardTicket(n: number, documentCount = 1): PersistedActionItem {
    return {
      id: `uuid-${n}`, ref: `T-${n}`, title: `Ticket ${n}`, egregoreProjectId: "p1", updatedAt: 50, documentCount, metadata: {},
    } as unknown as PersistedActionItem;
  }

  function associations(documents: Record<string, string[]>) {
    return vi.fn(async (itemId: string) => ({
      item_id: itemId,
      documents: (documents[itemId] ?? []).map((target, index) => ({
        id: `doc-${itemId}-${index}`, item_id: itemId, kind: "file" as const, target, label: "",
        file_name: target.split("/").pop() ?? "", location: "", exists: true, is_image: false, created_at: 1, created_by: "operator",
      })),
      links: [],
      blocked: false,
      blocked_by_refs: [],
    }));
  }

  function renderFramed() {
    render(
      <SurfaceFrame frameKey="surface-mockups" placement="main" title="Mock-ups"
        policy={() => ({ placement: "main", title: "Mock-ups", handlers: {} })}>
        <MockupsSurface active contract={contract} />
      </SurfaceFrame>,
    );
    return () => document.querySelector<HTMLElement>('[data-surface-frame-row="main"]')!;
  }

  async function openFromChat(path: string) {
    await act(async () => {
      requestMockupOpen(path, { sourceAgent: "coordinator", targetSurfaceId: "surface-mockups" });
    });
    await screen.findByTestId("mockup-review");
  }

  it("links the one ticket with an earlier version attached, shows its ref in the header and approves to it", async () => {
    const { addBoardLink } = registerReviewBoard([boardTicket(1108), boardTicket(1200, 0)]);
    const listAssociations = associations({ "uuid-1108": [legacyDlpmcg] });
    fixture.runtime = { actionItems: { listAssociations, addBoardLink } };
    fixture.headerState = sampleHeaderState({ versionLabel: "v2", sourceHash: "hash-2" });
    const row = renderFramed();
    await openFromChat(legacyPlaenm);

    await waitFor(() => expect(row().textContent).toContain("T-1108"));
    // Only tickets the board counts documents on are read.
    expect(listAssociations.mock.calls.map(([itemId]) => itemId)).toEqual(["uuid-1108"]);

    fireEvent.click(within(row()).getByRole("button", { name: /^Approve$/ }));
    expect(screen.getByText("T-1108 · Ticket 1108")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "Ticket" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Approve v2" }));
    await waitFor(() => expect(addBoardLink).toHaveBeenCalledTimes(1));
    expect(addBoardLink.mock.calls[0]![0]).toMatchObject({fromId:"uuid-1108", toRef:legacyPlaenm, toVersion:"v2"});
  });

  it("links the ticket with the exact file attached over one with another file in the folder", async () => {
    registerReviewBoard([boardTicket(1108), boardTicket(1200)]);
    fixture.runtime = { actionItems: { listAssociations: associations({ "uuid-1108": [legacyDlpmcg], "uuid-1200": [legacyPlaenm] }) } };
    fixture.headerState = sampleHeaderState({ versionLabel: "v2", sourceHash: "hash-2" });
    const row = renderFramed();
    await openFromChat(legacyPlaenm);

    await waitFor(() => expect(row().textContent).toContain("T-1200"));
    expect(row().textContent).not.toContain("T-1108");
    fireEvent.click(within(row()).getByRole("button", { name: /^Approve$/ }));
    expect(screen.getByText("T-1200 · Ticket 1200")).toBeTruthy();
  });

  it("asks which ticket when several tickets have files in the same folder", async () => {
    registerReviewBoard([boardTicket(1108), boardTicket(1200)]);
    const listAssociations = associations({ "uuid-1108": [legacyDlpmcg], "uuid-1200": [`${folder}/index.html`] });
    fixture.runtime = { actionItems: { listAssociations } };
    fixture.headerState = sampleHeaderState({ versionLabel: "v2", sourceHash: "hash-2" });
    const row = renderFramed();
    await openFromChat(legacyPlaenm);

    await waitFor(() => expect(listAssociations).toHaveBeenCalledTimes(2));
    await act(async () => undefined);
    expect(row().textContent).not.toMatch(/T-1108|T-1200/);
    fireEvent.click(within(row()).getByRole("button", { name: /^Approve$/ }));
    expect(screen.getByRole("combobox", { name: "Ticket" })).toBeTruthy();
  });

  it("keeps the ticket the pane was opened from over attached documents", async () => {
    registerReviewBoard([boardTicket(1040, 0), boardTicket(1108)]);
    const listAssociations = associations({ "uuid-1108": [legacyPlaenm] });
    fixture.runtime = { actionItems: { listAssociations } };
    fixture.headerState = sampleHeaderState({ versionLabel: "v2", sourceHash: "hash-2" });
    const row = renderFramed();
    await openMockup(legacyPlaenm);
    await screen.findByTestId("mockup-review");

    await waitFor(() => expect(row().textContent).toContain("T-1040"));
    fireEvent.click(within(row()).getByRole("button", { name: /^Approve$/ }));
    expect(screen.getByText("T-1040 · Ticket 1040")).toBeTruthy();
    expect(listAssociations).not.toHaveBeenCalled();
  });

  it("bounds concurrent listAssociations calls and caches per-ticket results across refreshes", async () => {
    const tickets = Array.from({ length: 80 }, (_, idx) => boardTicket(2000 + idx, 1));
    registerReviewBoard(tickets);

    let inFlight = 0;
    let maxInFlight = 0;
    const listAssociations = vi.fn(async (itemId: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return {
        item_id: itemId,
        documents: itemId === "uuid-2042"
          ? [{ id: "doc-42", item_id: itemId, kind: "file" as const, target: legacyDlpmcg, label: "v1", created_at: 1, created_by: "operator" }]
          : [],
        links: [],
        blocked: false,
        blocked_by_refs: [],
      };
    });
    fixture.runtime = { actionItems: { listAssociations } };
    fixture.headerState = sampleHeaderState({ versionLabel: "v2", sourceHash: "hash-2" });
    const row = renderFramed();
    await openFromChat(legacyPlaenm);

    await waitFor(() => expect(row().textContent).toContain("T-2042"), { timeout: 5000 });
    expect(listAssociations).toHaveBeenCalledTimes(80);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThanOrEqual(1);
  });
});

describe("mockupHeaderDeclaration", () => {
  it("declares versions, edit-text, notes with open count, and a host-free info card", () => {
    const state = sampleHeaderState();
    const decl = mockupHeaderDeclaration({ path: "/a/topic-mockups/notify-settings.html", ticketId: "T-1040" }, state);
    expect(decl.identity?.title).toBe("notify-settings");
    expect(decl.identity?.crumb).toBe("topic-mockups");
    expect(decl.items?.map((item) => item.id)).toEqual(["versions", "edit-text", "notes"]);
    const notes = decl.items?.find((item) => item.id === "notes");
    expect(notes?.state).toBe("2");
    expect(notes?.fold).toBeUndefined();

    const { container } = render(<>{decl.identity?.card}</>);
    expect(container.textContent).toContain("/a/topic-mockups/notify-settings.html");
    expect(container.textContent).toContain("T-1040");
    expect(container.textContent).toContain("v1 · v2 (current)");
    expect(container.textContent).toContain("Served by Lens · sandboxed, no network");
    expect(container.textContent ?? "").not.toMatch(/https?:|lens-mockups\.invalid|localhost|127\.0\.0\.1/);
  });

  it("uses a single plain version label when only v1 exists and omits state when openNotes is 0", () => {
    const decl = mockupHeaderDeclaration(
      { path: "/a/topic-mockups/notify-settings.html" },
      sampleHeaderState({ versions: [{ number: 1, author: "Operator" }], version: 1, openNotes: 0 }),
    );
    expect(decl.items?.map((item) => item.id)).toEqual(["version", "edit-text", "notes"]);
    expect(decl.items?.[0]).toMatchObject({ id: "version", label: "v1", display: "text", fold: 2 });
    expect(decl.items?.[2]?.state).toBeUndefined();
  });

  it("declares Look/Note in the SurfaceFrame header when canvasMode callbacks are provided", async () => {
    const onSelectLook = vi.fn();
    const onSelectNote = vi.fn();
    fixture.headerState = sampleHeaderState({
      canvasMode: "note",
      onSelectLook,
      onSelectNote,
    });
    render(
      <SurfaceFrame
        frameKey="surface-mockups"
        placement="main"
        title="Mock-ups"
        policy={() => ({ placement: "main", title: "Mock-ups", handlers: {} })}
      >
        <MockupsSurface active contract={contract} />
      </SurfaceFrame>,
    );
    await openMockup("/work/topic-mockups/notify-settings.html");
    await screen.findByTestId("mockup-review");

    const row = document.querySelector<HTMLElement>('[data-surface-frame-row="main"]')!;
    const canvasTool = within(row).getByRole("group", { name: "Canvas tool" });
    const lookBtn = within(canvasTool).getByRole("button", { name: "Look" });
    const noteBtn = within(canvasTool).getByRole("button", { name: "Note" });
    expect(lookBtn.getAttribute("aria-pressed")).toBe("false");
    expect(noteBtn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(lookBtn);
    expect(onSelectLook).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".mockups-tools-island")).toBeNull();
  });
  it("keeps Mock-ups right-rail header published when unfocused (active=false)", async () => {
    fixture.headerState = sampleHeaderState({
      canvasMode: "note",
      onSelectLook: vi.fn(),
      onSelectNote: vi.fn(),
    });
    render(
      <SurfaceFrame
        frameKey="surface-mockups"
        placement="rail"
        title="Mock-ups"
        policy={() => ({ placement: "rail", title: "Mock-ups", handlers: {} })}
      >
        <MockupsSurface active={false} contract={contract} />
      </SurfaceFrame>,
    );
    await openMockup("/work/topic-mockups/notify-settings.html");
    const review = await screen.findByTestId("mockup-review");
    expect(review.getAttribute("data-in-frame")).toBe("true");

    const row = document.querySelector<HTMLElement>('[data-surface-frame-row="rail"]')!;
    const canvasTool = within(row).getByRole("group", { name: "Canvas tool" });
    expect(within(canvasTool).getByRole("button", { name: "Look" })).toBeTruthy();
    expect(within(canvasTool).getByRole("button", { name: "Note" })).toBeTruthy();
    expect(document.querySelector(".mockups-tools-island")).toBeNull();
  });
});

describe("mock-up names", () => {
  it("names a mock-up by its file and folder", () => {
    expect(mockupName("/a/topic-mockups/notify-settings.html")).toBe("notify-settings");
    expect(mockupFolder("/a/topic-mockups/notify-settings.html")).toBe("topic-mockups");
  });
});
