// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectIntegrationContribution, RegisteredExtension } from "@/ports";
import type { PersistedActionItem } from "@/runtime/types/projects";
import type { ProjectActionItemsReadStatus, ProjectActionItemsReadWitness } from "@/ports/extensions/ProjectIntegrationPort";
import { registerBundledExtension } from "@/ui/extensions/host";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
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
  }: {
    path: string;
    name: string;
    inSurfaceFrame?: boolean;
    onHeaderChange?: (state: MockupHeaderState | null) => void;
  }) => {
    useEffect(() => {
      if (fixture.headerState) onHeaderChange?.(fixture.headerState);
      return () => {
        onHeaderChange?.(null);
      };
    }, [onHeaderChange]);
    return (
      <div data-in-frame={inSurfaceFrame ? "true" : "false"} data-testid="mockup-review">
        {`${name} ${path}`}
      </div>
    );
  },
}));

const contract = { identity: { surfaceId: "surface-mockups" } } as unknown as PaneContributionRenderProps["contract"];

const registered: RegisteredExtension[] = [];

afterEach(async () => {
  cleanup();
  resetSurfaceHeadersForTest();
  fixture.headerState = null;
  fixture.runtime = null;
  fixture.visit = 7;
  while (registered.length) await registered.pop()?.dispose();
});

function registerReviewBoard(ticket: PersistedActionItem, id = "lens.action-board") {
  let items = [ticket];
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
  return { refresh, save, publish, completeRead, retainStale };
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
  it("waits for a mock-up, then reviews it", async () => {
    render(<MockupsSurface active contract={contract} />);
    expect(screen.getByText("Open a mock-up from a chat, a ticket or Files.")).toBeTruthy();
    await openMockup("/work/topic-mockups/notify-settings.html");
    expect((await screen.findByTestId("mockup-review")).textContent).toBe(
      "notify-settings /work/topic-mockups/notify-settings.html",
    );
    expect(screen.getByText("Sandboxed")).toBeTruthy();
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

  it("integrates Approve popover in SurfaceFrame, records ticket metadata, and flips trigger to Approved", async () => {
    const ticket = {
      id: "uuid-1040",
      ref: "T-1040",
      title: "Mockups approval",
      egregoreProjectId: "p1",
      updatedAt: 50,
      metadata: { existing: "keep" },
    } as unknown as PersistedActionItem;

    const { save, refresh } = registerReviewBoard(ticket);
    const rawList = vi.fn();
    const rawUpdate = vi.fn();

    fixture.runtime = {
      projects: {
        list: vi.fn(async () => ({ projects: [{ id: "p1", name: "Lens", created_at: 1, updated_at: 1, session_count: 0 }] })),
        get: vi.fn(async () => ({ project: { id: "p1", name: "Lens" }, resources: [] })),
      },
      actionItems: {
        list: rawList,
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

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith(
      "uuid-1040",
      {
        metadata: expect.objectContaining({
          existing: "keep",
          mockup_approved_path: "/work/topic-mockups/notify-settings.html",
          mockup_approved_version: "v2",
          mockup_approved_hash: "hash-2",
        }),
      },
      expect.objectContaining({
        expectedProjectId: "p1",
        expectedUpdatedAt: 50,
        updateNote: expect.stringMatching(/^Approved notify-settings v2 · \d{4}-\d{2}-\d{2}$/),
      }),
      7,
    );
    expect(refresh).toHaveBeenCalled();
    expect(rawList).not.toHaveBeenCalled();
    expect(rawUpdate).not.toHaveBeenCalled();

    await within(row).findByRole("button", { name: "Approved" });
  });

  it("refuses a held approval click after the runtime visit changes", async () => {
    const { save } = registerReviewBoard({
      id: "uuid-1040", ref: "T-1040", title: "Mockups approval", egregoreProjectId: "p1", updatedAt: 50,
    } as PersistedActionItem);
    fixture.runtime = {};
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
    expect(save).not.toHaveBeenCalled();
  });

  it("only enables approval for the proven ticket after a same-provider runtime change", async () => {
    const a = {
      id: "uuid-1040", ref: "T-1040", title: "Ticket A",
      egregoreProjectId: "p1", updatedAt: 50, metadata: { fromA: "old" },
    } as unknown as PersistedActionItem;
    const b = { ...a, title: "Ticket B", metadata: { fromB: "current" } };
    const { save, refresh, completeRead, retainStale } = registerReviewBoard(a);
    fixture.runtime = {};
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
    expect(save).not.toHaveBeenCalled();

    await act(async () => {
      retainStale();
      finishB([a]); // Refresh resolves with retained rows, without an authoritative read.
    });
    expect(confirm().disabled).toBe(true);
    expect(save).not.toHaveBeenCalled();

    act(() => completeRead(8, [b]));
    await waitFor(() => expect(confirm().disabled).toBe(false));
    expect(screen.getAllByText(/Ticket B/).length).toBeGreaterThan(0);
    fireEvent.click(confirm());
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const [id, patch, options, visit] = save.mock.calls[0]!;
    expect(id).toBe(a.id);
    expect(options).toMatchObject({ expectedProjectId: "p1", expectedUpdatedAt: 50 });
    expect(visit).toBe(8);
    expect(patch.metadata).toMatchObject({ fromB: "current", mockup_approved_hash: "hash-2" });
    expect(patch.metadata).not.toHaveProperty("fromA");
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
